#include "telemetry_queue.h"

#include <errno.h>
#include <string.h>

#include <zephyr/drivers/flash.h>
#include <zephyr/sys/byteorder.h>
#include <zephyr/sys/crc.h>
#include <zephyr/sys/time_units.h>

#define TQ_SLOT_BASE 0x4200U
#define TQ_SEQUENCE_ID 0x41f0U
#define TQ_BINDING_ID 0x41f1U
#define TQ_BLOCKED_ID 0x41f2U
#define TQ_TRIAL_ID 0x41f3U
#define TQ_MAGIC 0x47514b31U /* GQK1 */
#define TQ_VERSION 2U
#define TQ_VERSION_LEGACY 1U
#define TQ_HEADER_SIZE 20U
#define TQ_IDS_SIZE ((GL_TQ_RECORD_IDS_MAX + 1U) * (GL_TQ_ID_MAX + 1U))
#define TQ_RUN_OFFSET (TQ_HEADER_SIZE + TQ_IDS_SIZE)
#define TQ_LEGACY_PAYLOAD_OFFSET TQ_RUN_OFFSET
#define TQ_PAYLOAD_OFFSET (TQ_RUN_OFFSET + GL_TQ_ID_MAX + 1U)
#define TQ_RECORD_MAX (TQ_PAYLOAD_OFFSET + GL_TQ_PAYLOAD_MAX)
#define TQ_COUNTER_SIZE 16U
#define TQ_TRIAL_VERSION 3U
#define TQ_TRIAL_VERSION_LEGACY 2U
#define TQ_TRIAL_HEADER_SIZE 44U
#define TQ_TRIAL_SIZE (TQ_TRIAL_HEADER_SIZE + GL_TQ_ID_MAX + 1U)

struct slot_info {
    bool used;
    uint32_t sequence;
    char id[GL_TQ_ID_MAX + 1];
    char run_id[GL_TQ_ID_MAX + 1];
    size_t record_count;
    char record_ids[GL_TQ_RECORD_IDS_MAX][GL_TQ_ID_MAX + 1];
    size_t payload_len;
    size_t payload_offset;
};

struct trial_state {
    bool present;
    bool active;
    char run_id[GL_TQ_ID_MAX + 1];
    uint64_t started_uptime_ms;
    uint32_t dispatch_attempts;
    uint64_t estimated_bytes;
    uint32_t cumulative_dispatch_attempts;
    uint64_t cumulative_estimated_bytes;
};

struct queue_state {
    uint32_t max_sequence;
    uint32_t oldest_sequence;
    size_t count;
    unsigned oldest_slot;
    unsigned free_slot;
    unsigned duplicate_slot;
};

static int usable(const struct gl_telemetry_queue *q)
{
    return q && q->initialized ? 0 : -EINVAL;
}

static uint32_t entry_crc(const uint8_t *raw, size_t id_len, size_t record_count,
                          size_t run_id_len, size_t payload_len, size_t payload_offset)
{
    uint32_t crc = crc32_ieee_update(0, raw + 4, 12);
    crc = crc32_ieee_update(crc, raw + TQ_HEADER_SIZE, id_len);
    crc = crc32_ieee_update(crc, raw + TQ_HEADER_SIZE + GL_TQ_ID_MAX + 1U,
                            record_count * (GL_TQ_ID_MAX + 1U));
    if (run_id_len) crc = crc32_ieee_update(crc, raw + TQ_RUN_OFFSET, run_id_len);
    return crc32_ieee_update(crc, raw + payload_offset, payload_len);
}

static int slot_read(struct gl_telemetry_queue *q, unsigned slot, uint8_t *raw,
                     struct slot_info *info)
{
    ssize_t n = nvs_read(&q->fs, TQ_SLOT_BASE + slot, raw, TQ_RECORD_MAX);
    if (n == -ENOENT) return -ENOENT;
    if (n < 0) return (int)n;
    if (n < TQ_LEGACY_PAYLOAD_OFFSET || sys_get_le32(raw) != TQ_MAGIC) return -EILSEQ;
    uint16_t version = sys_get_le16(raw + 4);
    if (version != TQ_VERSION && version != TQ_VERSION_LEGACY) return -EILSEQ;
    uint16_t id_len = sys_get_le16(raw + 6);
    uint16_t payload_len = sys_get_le16(raw + 8);
    uint16_t record_count = version == TQ_VERSION ? raw[10] : sys_get_le16(raw + 10);
    uint16_t run_id_len = version == TQ_VERSION ? raw[11] : 0;
    uint32_t sequence = sys_get_le32(raw + 12);
    uint32_t crc = sys_get_le32(raw + 16);
    size_t payload_offset = version == TQ_VERSION ? TQ_PAYLOAD_OFFSET : TQ_LEGACY_PAYLOAD_OFFSET;
    if (!id_len || id_len > GL_TQ_ID_MAX || !record_count ||
        record_count > GL_TQ_RECORD_IDS_MAX || !sequence || payload_len > GL_TQ_PAYLOAD_MAX ||
        run_id_len > GL_TQ_ID_MAX || (size_t)n != payload_offset + payload_len ||
        memchr(raw + TQ_HEADER_SIZE, '\0', id_len) ||
        (run_id_len && memchr(raw + TQ_RUN_OFFSET, '\0', run_id_len)) ||
        entry_crc(raw, id_len, record_count, run_id_len, payload_len, payload_offset) != crc)
        return -EILSEQ;

    memset(info, 0, sizeof(*info));
    info->used = true;
    info->sequence = sequence;
    memcpy(info->id, raw + TQ_HEADER_SIZE, id_len);
    info->id[id_len] = '\0';
    if (run_id_len) {
        memcpy(info->run_id, raw + TQ_RUN_OFFSET, run_id_len);
        info->run_id[run_id_len] = '\0';
    }
    info->record_count = record_count;
    for (unsigned i = 0; i < record_count; ++i) {
        const uint8_t *src = raw + TQ_HEADER_SIZE + (i + 1U) * (GL_TQ_ID_MAX + 1U);
        size_t len = strnlen((const char *)src, GL_TQ_ID_MAX + 1U);
        if (!len || len > GL_TQ_ID_MAX) return -EILSEQ;
        memcpy(info->record_ids[i], src, len);
        info->record_ids[i][len] = '\0';
        for (unsigned j = 0; j < i; ++j)
            if (!strcmp(info->record_ids[j], info->record_ids[i])) return -EILSEQ;
    }
    info->payload_len = payload_len;
    info->payload_offset = payload_offset;
    return 0;
}

static int scan(struct gl_telemetry_queue *q, const char *find_id, const char *filter_run,
                uint32_t after_sequence,
                struct queue_state *state)
{
    uint8_t *raw = q->scratch;
    memset(state, 0, sizeof(*state));
    state->oldest_slot = GL_TQ_CAPACITY;
    state->free_slot = GL_TQ_CAPACITY;
    state->duplicate_slot = GL_TQ_CAPACITY;
    for (unsigned i = 0; i < GL_TQ_CAPACITY; ++i) {
        struct slot_info info = {0};
        int rc = slot_read(q, i, raw, &info);
        if (rc == -ENOENT) {
            if (state->free_slot == GL_TQ_CAPACITY) state->free_slot = i;
            continue;
        }
        if (rc) return rc;
        if (find_id && !strcmp(info.id, find_id)) state->duplicate_slot = i;
        if (info.sequence > state->max_sequence) state->max_sequence = info.sequence;
        if (info.sequence > after_sequence && (!filter_run || !strcmp(info.run_id, filter_run)) &&
            (state->oldest_slot == GL_TQ_CAPACITY || info.sequence < state->oldest_sequence)) {
            state->oldest_slot = i;
            state->oldest_sequence = info.sequence;
        }
        ++state->count;
    }
    return 0;
}

static int counter_read(struct gl_telemetry_queue *q, uint16_t id, uint32_t *value)
{
    uint8_t raw[TQ_COUNTER_SIZE];
    ssize_t n = nvs_read(&q->fs, id, raw, sizeof(raw));
    if (n == -ENOENT) { *value = 0; return 0; }
    if (n < 0) return (int)n;
    uint16_t version = sys_get_le16(raw + 4);
    if (n != TQ_COUNTER_SIZE || sys_get_le32(raw) != TQ_MAGIC ||
        (version != TQ_VERSION && version != TQ_VERSION_LEGACY) ||
        sys_get_le32(raw + 12) != crc32_ieee(raw, 12))
        return -EILSEQ;
    *value = sys_get_le32(raw + 8);
    return 0;
}

static int counter_write(struct gl_telemetry_queue *q, uint16_t id, uint32_t value)
{
    uint8_t raw[TQ_COUNTER_SIZE] = {0};
    sys_put_le32(TQ_MAGIC, raw);
    sys_put_le16(TQ_VERSION, raw + 4);
    sys_put_le32(value, raw + 8);
    sys_put_le32(crc32_ieee(raw, 12), raw + 12);
    ssize_t rc = nvs_write(&q->fs, id, raw, sizeof(raw));
    return rc < 0 ? (int)rc : ((size_t)rc == sizeof(raw) || rc == 0) ? 0 : -EIO;
}

static int trial_load(struct gl_telemetry_queue *q, struct trial_state *state)
{
    uint8_t raw[TQ_TRIAL_SIZE];
    memset(state, 0, sizeof(*state));
    ssize_t n = nvs_read(&q->fs, TQ_TRIAL_ID, raw, sizeof(raw));
    if (n == -ENOENT) return 0;
    if (n < 0) return (int)n;
    uint16_t version = sys_get_le16(raw + 4);
    uint8_t id_len = raw[7];
    if (sys_get_le32(raw) != TQ_MAGIC || id_len == 0 || id_len > GL_TQ_ID_MAX || raw[6] > 1)
        return -EILSEQ;
    if (version == TQ_TRIAL_VERSION_LEGACY) {
        if (n != 32U + GL_TQ_ID_MAX + 1U || memchr(raw + 32, '\0', id_len)) return -EILSEQ;
        uint8_t check[28U + GL_TQ_ID_MAX];
        memcpy(check, raw, 28);
        memcpy(check + 28, raw + 32, id_len);
        if (sys_get_le32(raw + 28) != crc32_ieee(check, 28U + id_len)) return -EILSEQ;
    } else if (version == TQ_TRIAL_VERSION) {
        if (n != TQ_TRIAL_SIZE || memchr(raw + TQ_TRIAL_HEADER_SIZE, '\0', id_len)) return -EILSEQ;
        uint8_t check[40U + GL_TQ_ID_MAX];
        memcpy(check, raw, 40);
        memcpy(check + 40, raw + TQ_TRIAL_HEADER_SIZE, id_len);
        if (sys_get_le32(raw + 40) != crc32_ieee(check, 40U + id_len)) return -EILSEQ;
    } else {
        return -EILSEQ;
    }
    state->present = true;
    state->active = raw[6] != 0;
    size_t run_offset = version == TQ_TRIAL_VERSION ? TQ_TRIAL_HEADER_SIZE : 32U;
    memcpy(state->run_id, raw + run_offset, id_len);
    state->run_id[id_len] = '\0';
    state->dispatch_attempts = sys_get_le32(raw + 8);
    state->estimated_bytes = sys_get_le64(raw + 12);
    state->started_uptime_ms = sys_get_le64(raw + 20);
    if (version == TQ_TRIAL_VERSION) {
        state->cumulative_dispatch_attempts = sys_get_le32(raw + 28);
        state->cumulative_estimated_bytes = sys_get_le64(raw + 32);
    } else {
        state->cumulative_dispatch_attempts = state->dispatch_attempts;
        state->cumulative_estimated_bytes = state->estimated_bytes;
    }
    return 0;
}

static int trial_store(struct gl_telemetry_queue *q, const struct trial_state *state)
{
    uint8_t raw[TQ_TRIAL_SIZE] = {0};
    size_t id_len = strlen(state->run_id);
    if (!id_len || id_len > GL_TQ_ID_MAX) return -EINVAL;
    sys_put_le32(TQ_MAGIC, raw);
    sys_put_le16(TQ_TRIAL_VERSION, raw + 4);
    raw[6] = state->active ? 1 : 0;
    raw[7] = id_len;
    sys_put_le32(state->dispatch_attempts, raw + 8);
    sys_put_le64(state->estimated_bytes, raw + 12);
    sys_put_le64(state->started_uptime_ms, raw + 20);
    sys_put_le32(state->cumulative_dispatch_attempts, raw + 28);
    sys_put_le64(state->cumulative_estimated_bytes, raw + 32);
    memcpy(raw + TQ_TRIAL_HEADER_SIZE, state->run_id, id_len);
    uint8_t check[40U + GL_TQ_ID_MAX];
    memcpy(check, raw, 40);
    memcpy(check + 40, raw + TQ_TRIAL_HEADER_SIZE, id_len);
    sys_put_le32(crc32_ieee(check, 40U + id_len), raw + 40);
    ssize_t rc = nvs_write(&q->fs, TQ_TRIAL_ID, raw, sizeof(raw));
    return rc < 0 ? (int)rc : ((size_t)rc == sizeof(raw) || rc == 0) ? 0 : -EIO;
}

int gl_telemetry_queue_init(struct gl_telemetry_queue *q, uint8_t partition_id)
{
    if (!q) return -EINVAL;
    memset(q, 0, sizeof(*q));
    int rc = flash_area_open(partition_id, &q->area);
    if (rc) return rc;
    if (!flash_area_device_is_ready(q->area)) { rc = -ENODEV; goto fail; }
    struct flash_pages_info page;
    rc = flash_get_page_info_by_offs(q->area->fa_dev, q->area->fa_off, &page);
    if (rc) goto fail;
    size_t sectors = page.size ? q->area->fa_size / page.size : 0;
    if (!page.size || q->area->fa_off % page.size || q->area->fa_size % page.size ||
        sectors < 3 || page.size > UINT16_MAX || sectors > UINT16_MAX) {
        rc = -EINVAL; goto fail;
    }
    q->fs.flash_device = q->area->fa_dev;
    q->fs.offset = q->area->fa_off;
    q->fs.sector_size = page.size;
    q->fs.sector_count = sectors;
    rc = nvs_mount(&q->fs);
    if (rc) goto fail;
    k_mutex_init(&q->lock);
    q->initialized = true;

    k_mutex_lock(&q->lock, K_FOREVER);
    struct queue_state state;
    uint32_t max_sequence, stored_sequence;
    rc = scan(q, NULL, NULL, 0, &state);
    max_sequence = state.max_sequence;
    if (!rc) rc = counter_read(q, TQ_SEQUENCE_ID, &stored_sequence);
    if (!rc && stored_sequence < max_sequence) rc = counter_write(q, TQ_SEQUENCE_ID, max_sequence);
    struct trial_state trial;
    if (!rc) rc = trial_load(q, &trial);
    if (!rc && trial.present && trial.active) {
        trial.active = false; /* Restart is a safety stop; never resume an old trial. */
        rc = trial_store(q, &trial);
    }
    k_mutex_unlock(&q->lock);
    if (rc) goto fail;
    return 0;
fail:
    flash_area_close(q->area);
    q->area = NULL;
    q->initialized = false;
    return rc;
}

void gl_telemetry_queue_close(struct gl_telemetry_queue *q)
{
    if (q && q->area) {
        q->initialized = false;
        flash_area_close(q->area);
        q->area = NULL;
    }
}

int gl_telemetry_queue_bind_device(struct gl_telemetry_queue *q, const char *uuid)
{
    if (usable(q) || !uuid || !uuid[0] || strlen(uuid) > GL_TQ_ID_MAX) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    uint8_t raw[GL_TQ_ID_MAX + 1U];
    ssize_t n = nvs_read(&q->fs, TQ_BINDING_ID, raw, sizeof(raw));
    int rc;
    if (n == -ENOENT) {
        rc = nvs_write(&q->fs, TQ_BINDING_ID, uuid, strlen(uuid) + 1) < 0 ? -EIO : 0;
    } else if (n < 0) rc = (int)n;
    else rc = n == (ssize_t)strlen(uuid) + 1 && !memcmp(raw, uuid, n) ? 0 : -EPERM;
    k_mutex_unlock(&q->lock);
    return rc;
}

static int append_internal(struct gl_telemetry_queue *q, const char *run_id, const char *batch_id,
                           const char *const *record_ids, size_t record_count,
                           const char *payload, size_t payload_len)
{
    if (usable(q) || !batch_id || !record_ids || !payload || !payload_len ||
        !batch_id[0] || strlen(batch_id) > GL_TQ_ID_MAX || !record_count ||
        record_count > GL_TQ_RECORD_IDS_MAX || payload_len > GL_TQ_PAYLOAD_MAX ||
        (run_id && (!run_id[0] || strlen(run_id) > GL_TQ_ID_MAX)) ||
        memchr(payload, '\0', payload_len)) return -EINVAL;
    for (size_t i = 0; i < record_count; ++i) {
        if (!record_ids[i] || !record_ids[i][0] || strlen(record_ids[i]) > GL_TQ_ID_MAX) return -EINVAL;
        for (size_t j = 0; j < i; ++j) if (!strcmp(record_ids[i], record_ids[j])) return -EINVAL;
    }
    k_mutex_lock(&q->lock, K_FOREVER);
    struct queue_state state;
    uint8_t *raw = q->scratch;
    uint8_t *old = q->scratch;
    uint32_t sequence;
    if (run_id) {
        struct trial_state trial;
        int trc = trial_load(q, &trial);
        if (trc) { k_mutex_unlock(&q->lock); return trc; }
        if (!trial.present || !trial.active || strcmp(trial.run_id, run_id)) {
            k_mutex_unlock(&q->lock);
            return -EPERM;
        }
        if ((uint64_t)k_uptime_get() - trial.started_uptime_ms >= GL_TQ_TRIAL_WINDOW_MS) {
            trial.active = false;
            trc = trial_store(q, &trial);
            k_mutex_unlock(&q->lock);
            return trc ? trc : -ETIME;
        }
    }
    int rc = scan(q, batch_id, NULL, 0, &state);
    if (rc) goto done;
    if (state.duplicate_slot != GL_TQ_CAPACITY) {
            struct slot_info info = {0};
            rc = slot_read(q, state.duplicate_slot, old, &info);
            if (rc) goto done;
            bool same = info.payload_len == payload_len && info.record_count == record_count &&
                        !strcmp(info.run_id, run_id ? run_id : "") &&
                        !memcmp(old + info.payload_offset, payload, payload_len);
            for (size_t j = 0; same && j < record_count; ++j)
                same = !strcmp(info.record_ids[j], record_ids[j]);
            rc = same ? 0 : -EEXIST;
            goto done;
    }
    if (state.count >= GL_TQ_CAPACITY) {
        uint32_t blocked;
        rc = counter_read(q, TQ_BLOCKED_ID, &blocked);
        if (!rc && blocked != UINT32_MAX) rc = counter_write(q, TQ_BLOCKED_ID, blocked + 1);
        if (!rc) rc = -ENOSPC;
        goto done;
    }
    if (state.free_slot >= GL_TQ_CAPACITY) { rc = -EILSEQ; goto done; }
    rc = counter_read(q, TQ_SEQUENCE_ID, &sequence);
    if (rc) goto done;
    if (sequence < state.max_sequence) sequence = state.max_sequence;
    if (sequence == UINT32_MAX) { rc = -EOVERFLOW; goto done; }
    ++sequence;
    rc = counter_write(q, TQ_SEQUENCE_ID, sequence); /* A power cut can leave a harmless gap. */
    if (rc) goto done;

    memset(raw, 0, TQ_RECORD_MAX);
    size_t id_len = strlen(batch_id);
    sys_put_le32(TQ_MAGIC, raw);
    sys_put_le16(TQ_VERSION, raw + 4);
    sys_put_le16(id_len, raw + 6);
    sys_put_le16(payload_len, raw + 8);
    raw[10] = record_count;
    size_t run_id_len = run_id ? strlen(run_id) : 0;
    raw[11] = run_id_len;
    sys_put_le32(sequence, raw + 12);
    memcpy(raw + TQ_HEADER_SIZE, batch_id, id_len);
    for (size_t i = 0; i < record_count; ++i)
        memcpy(raw + TQ_HEADER_SIZE + (i + 1U) * (GL_TQ_ID_MAX + 1U), record_ids[i], strlen(record_ids[i]));
    if (run_id_len) memcpy(raw + TQ_RUN_OFFSET, run_id, run_id_len);
    memcpy(raw + TQ_PAYLOAD_OFFSET, payload, payload_len);
    sys_put_le32(entry_crc(raw, id_len, record_count, run_id_len,
                           payload_len, TQ_PAYLOAD_OFFSET), raw + 16);
    ssize_t wr = nvs_write(&q->fs, TQ_SLOT_BASE + state.free_slot, raw, TQ_PAYLOAD_OFFSET + payload_len);
    rc = wr < 0 ? (int)wr : ((size_t)wr == TQ_PAYLOAD_OFFSET + payload_len || wr == 0) ? 0 : -EIO;
done:
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_append(struct gl_telemetry_queue *q, const char *batch_id,
                              const char *const *record_ids, size_t record_count,
                              const char *payload, size_t payload_len)
{
    return append_internal(q, NULL, batch_id, record_ids, record_count, payload, payload_len);
}

int gl_telemetry_queue_append_run(struct gl_telemetry_queue *q, const char *run_id,
                                  const char *batch_id, const char *const *record_ids,
                                  size_t record_count, const char *payload, size_t payload_len)
{
    return append_internal(q, run_id, batch_id, record_ids, record_count, payload, payload_len);
}

static int peek_locked(struct gl_telemetry_queue *q, const char *run_id, uint32_t after_sequence,
                       struct gl_telemetry_batch *batch)
{
    struct queue_state state;
    uint8_t *raw = q->scratch;
    int rc = scan(q, NULL, run_id, after_sequence, &state);
    if (rc) return rc;
    if (state.oldest_slot == GL_TQ_CAPACITY) return -ENOENT;
    unsigned oldest = state.oldest_slot;
    struct slot_info info = {0};
    rc = slot_read(q, oldest, raw, &info);
    if (rc) return rc;
    memset(batch, 0, sizeof(*batch));
    memcpy(batch->id, info.id, strlen(info.id) + 1);
    batch->queue_sequence = info.sequence;
    batch->record_count = info.record_count;
    memcpy(batch->record_ids, info.record_ids, sizeof(batch->record_ids));
    batch->payload_len = info.payload_len;
    memcpy(batch->payload, raw + info.payload_offset, batch->payload_len);
    batch->payload[batch->payload_len] = '\0';
    return 0;
}

int gl_telemetry_queue_peek(struct gl_telemetry_queue *q, struct gl_telemetry_batch *batch)
{
    return gl_telemetry_queue_peek_after(q, 0, batch);
}

int gl_telemetry_queue_peek_after(struct gl_telemetry_queue *q, uint32_t sequence,
                                 struct gl_telemetry_batch *batch)
{
    if (usable(q) || !batch) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    int rc = peek_locked(q, NULL, sequence, batch);
    k_mutex_unlock(&q->lock);
    return rc;
}

struct visit_ref {
    uint32_t sequence;
    unsigned slot;
};

int gl_telemetry_queue_visit_oldest(struct gl_telemetry_queue *q, size_t limit,
                                    struct gl_telemetry_batch *scratch,
                                    gl_telemetry_queue_visitor visitor, void *context)
{
    enum { MAX_VISIT = 32 };
    if (usable(q) || !scratch || !visitor || limit == 0 || limit > MAX_VISIT) return -EINVAL;
    struct visit_ref refs[MAX_VISIT];
    size_t ref_count = 0;
    uint8_t *raw = q->scratch;
    int rc = 0;
    k_mutex_lock(&q->lock, K_FOREVER);
    for (unsigned slot = 0; slot < GL_TQ_CAPACITY; ++slot) {
        struct slot_info info = {0};
        rc = slot_read(q, slot, raw, &info);
        if (rc == -ENOENT) { rc = 0; continue; }
        if (rc) break;

        size_t insert = 0;
        while (insert < ref_count && refs[insert].sequence < info.sequence) ++insert;
        if (insert >= limit) continue;
        if (ref_count < limit) ++ref_count;
        for (size_t move = ref_count - 1; move > insert; --move) refs[move] = refs[move - 1];
        refs[insert] = (struct visit_ref){ .sequence = info.sequence, .slot = slot };
    }
    for (size_t i = 0; !rc && i < ref_count; ++i) {
        struct slot_info info = {0};
        rc = slot_read(q, refs[i].slot, raw, &info);
        if (rc) break;
        if (info.sequence != refs[i].sequence) { rc = -EILSEQ; break; }
        memset(scratch, 0, sizeof(*scratch));
        memcpy(scratch->id, info.id, strlen(info.id) + 1);
        scratch->queue_sequence = info.sequence;
        scratch->record_count = info.record_count;
        memcpy(scratch->record_ids, info.record_ids, sizeof(scratch->record_ids));
        scratch->payload_len = info.payload_len;
        memcpy(scratch->payload, raw + info.payload_offset, info.payload_len);
        scratch->payload[info.payload_len] = '\0';
        int visitor_rc = visitor(scratch, context);
        if (visitor_rc == 1) break;
        if (visitor_rc < 0) rc = visitor_rc;
    }
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_peek_run(struct gl_telemetry_queue *q, const char *run_id,
                                struct gl_telemetry_batch *batch)
{
    if (usable(q) || !run_id || !run_id[0] || strlen(run_id) > GL_TQ_ID_MAX || !batch) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    int rc = peek_locked(q, run_id, 0, batch);
    k_mutex_unlock(&q->lock);
    return rc;
}

static int ack_internal(struct gl_telemetry_queue *q, const char *run_id,
                        uint32_t sequence, const char *batch_id)
{
    if (usable(q) || !batch_id) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    struct queue_state state;
    int rc = scan(q, NULL, run_id, 0, &state);
    if (!rc && state.oldest_slot == GL_TQ_CAPACITY) rc = -ENOENT;
    struct slot_info info = {0};
    if (!rc) rc = slot_read(q, state.oldest_slot, q->scratch, &info);
    if (!rc && (info.sequence != sequence || strcmp(info.id, batch_id))) rc = -EPERM;
    if (!rc) rc = nvs_delete(&q->fs, TQ_SLOT_BASE + state.oldest_slot);
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_ack(struct gl_telemetry_queue *q, uint32_t sequence, const char *batch_id)
{
    return ack_internal(q, NULL, sequence, batch_id);
}

int gl_telemetry_queue_ack_many(struct gl_telemetry_queue *q, const uint32_t *sequences,
                                const char *const *batch_ids, size_t count)
{
    enum { MAX_ACK = 32 };
    if (usable(q) || !sequences || !batch_ids || !count || count > MAX_ACK) return -EINVAL;
    struct visit_ref refs[MAX_ACK];
    char ids[MAX_ACK][GL_TQ_ID_MAX + 1];
    size_t found = 0;
    int rc = 0;
    k_mutex_lock(&q->lock, K_FOREVER);
    for (unsigned slot = 0; slot < GL_TQ_CAPACITY; ++slot) {
        struct slot_info info = {0};
        rc = slot_read(q, slot, q->scratch, &info);
        if (rc == -ENOENT) { rc = 0; continue; }
        if (rc) break;
        size_t insert = 0;
        while (insert < found && refs[insert].sequence < info.sequence) ++insert;
        if (insert >= count) continue;
        if (found < count) ++found;
        for (size_t move = found - 1; move > insert; --move) {
            refs[move] = refs[move - 1];
            memcpy(ids[move], ids[move - 1], sizeof(ids[move]));
        }
        refs[insert] = (struct visit_ref){ .sequence = info.sequence, .slot = slot };
        memcpy(ids[insert], info.id, strlen(info.id) + 1);
    }
    if (!rc && found < count) rc = -ENOENT;
    for (size_t i = 0; !rc && i < count; ++i) {
        if (!batch_ids[i] || !batch_ids[i][0] || strlen(batch_ids[i]) > GL_TQ_ID_MAX) {
            rc = -EINVAL;
            break;
        }
        if (refs[i].sequence != sequences[i] || strcmp(ids[i], batch_ids[i])) rc = -EPERM;
    }
    if (!rc) {
        for (size_t i = 0; i < count; ++i) {
            rc = nvs_delete(&q->fs, TQ_SLOT_BASE + refs[i].slot);
            if (rc) break;
        }
    }
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_ack_run(struct gl_telemetry_queue *q, const char *run_id,
                               uint32_t sequence, const char *batch_id)
{
    if (!run_id || !run_id[0] || strlen(run_id) > GL_TQ_ID_MAX) return -EINVAL;
    return ack_internal(q, run_id, sequence, batch_id);
}

int gl_telemetry_queue_count(struct gl_telemetry_queue *q, size_t *count)
{
    if (usable(q) || !count) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    struct queue_state state;
    int rc = scan(q, NULL, NULL, 0, &state);
    *count = state.count;
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_blocked_count(struct gl_telemetry_queue *q, uint32_t *count)
{
    if (usable(q) || !count) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    int rc = counter_read(q, TQ_BLOCKED_ID, count);
    k_mutex_unlock(&q->lock);
    return rc;
}

static void trial_export(const struct trial_state *state, struct gl_telemetry_trial_status *out)
{
    memset(out, 0, sizeof(*out));
    if (!state->present) return;
    memcpy(out->run_id, state->run_id, strlen(state->run_id) + 1);
    out->active = state->active;
    out->started_uptime_ms = state->started_uptime_ms;
    out->dispatch_attempts = state->dispatch_attempts;
    out->estimated_bytes = state->estimated_bytes;
    out->cumulative_dispatch_attempts = state->cumulative_dispatch_attempts;
    out->cumulative_estimated_bytes = state->cumulative_estimated_bytes;
}

int gl_telemetry_queue_trial_begin(struct gl_telemetry_queue *q, const char *run_id)
{
    if (usable(q) || !run_id || !run_id[0] || strlen(run_id) > GL_TQ_ID_MAX) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    struct trial_state state;
    int rc = trial_load(q, &state);
    if (!rc && state.present && state.active) rc = -EBUSY;
    if (!rc && state.present && !strcmp(state.run_id, run_id)) rc = -EEXIST;
    if (!rc) {
        uint32_t cumulative_attempts = state.cumulative_dispatch_attempts;
        uint64_t cumulative_bytes = state.cumulative_estimated_bytes;
        memset(&state, 0, sizeof(state));
        state.present = true;
        state.active = true;
        state.cumulative_dispatch_attempts = cumulative_attempts;
        state.cumulative_estimated_bytes = cumulative_bytes;
        memcpy(state.run_id, run_id, strlen(run_id) + 1);
        state.started_uptime_ms = (uint64_t)k_uptime_get();
        rc = trial_store(q, &state);
    }
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_trial_finish(struct gl_telemetry_queue *q, const char *run_id)
{
    if (usable(q) || !run_id || !run_id[0] || strlen(run_id) > GL_TQ_ID_MAX) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    struct trial_state state;
    int rc = trial_load(q, &state);
    if (!rc && (!state.present || strcmp(state.run_id, run_id))) rc = -EPERM;
    if (!rc && state.active) { state.active = false; rc = trial_store(q, &state); }
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_trial_status(struct gl_telemetry_queue *q,
                                    struct gl_telemetry_trial_status *out)
{
    if (usable(q) || !out) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    struct trial_state state;
    int rc = trial_load(q, &state);
    if (!rc && state.present && state.active &&
        (uint64_t)k_uptime_get() - state.started_uptime_ms >= GL_TQ_TRIAL_WINDOW_MS) {
        state.active = false;
        rc = trial_store(q, &state);
    }
    if (!rc) trial_export(&state, out);
    k_mutex_unlock(&q->lock);
    return rc;
}

int gl_telemetry_queue_trial_reserve_dispatch(struct gl_telemetry_queue *q,
                                               const char *run_id, uint32_t bytes,
                                               struct gl_telemetry_trial_status *out)
{
    if (usable(q) || !run_id || !run_id[0] || strlen(run_id) > GL_TQ_ID_MAX ||
        !bytes || bytes > GL_TQ_TRIAL_DISPATCH_BYTES) return -EINVAL;
    k_mutex_lock(&q->lock, K_FOREVER);
    struct trial_state state;
    int rc = trial_load(q, &state);
    if (!rc && (!state.present || !state.active || strcmp(state.run_id, run_id))) rc = -EPERM;
    if (!rc && (uint64_t)k_uptime_get() - state.started_uptime_ms >= GL_TQ_TRIAL_WINDOW_MS) {
        state.active = false;
        rc = trial_store(q, &state);
        if (!rc) rc = -ETIME;
    }
    if (!rc && (state.dispatch_attempts >= GL_TQ_TRIAL_MAX_DISPATCHES ||
                state.estimated_bytes > GL_TQ_TRIAL_MAX_BYTES - bytes)) {
        state.active = false;
        rc = trial_store(q, &state);
        if (!rc) rc = -EDQUOT;
    }
    if (!rc) {
        if (state.cumulative_dispatch_attempts == UINT32_MAX ||
            state.cumulative_estimated_bytes > UINT64_MAX - bytes) {
            k_mutex_unlock(&q->lock);
            return -EOVERFLOW;
        }
        ++state.dispatch_attempts;
        state.estimated_bytes += bytes;
        ++state.cumulative_dispatch_attempts;
        state.cumulative_estimated_bytes += bytes;
        rc = trial_store(q, &state); /* Reserve durably before network attach/request. */
    }
    if (!rc && out) trial_export(&state, out);
    k_mutex_unlock(&q->lock);
    return rc;
}
