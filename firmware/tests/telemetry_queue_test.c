#include "telemetry_queue.h"

#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <sched.h>
#include <string.h>

/* Exercise the actual queue implementation against an in-memory NVS adapter.
 * Storage survives a queue close/reopen; injected failures can commit before
 * returning an error, as a conservative model of ambiguous flash operations. */
#define SLOT_BASE 0x4200U
#define SEQUENCE_ID 0x41f0U
#define METADATA_COUNT 4U

struct stored_record {
    size_t len;
    uint8_t bytes[GL_TQ_STORAGE_RECORD_MAX];
};
struct mock_storage {
    struct stored_record records[GL_TQ_CAPACITY + METADATA_COUNT];
    unsigned slot_reads;
    unsigned metadata_reads;
    unsigned delete_attempts;
    unsigned fail_delete_after;
    bool fail_next_slot_write;
};
static struct mock_storage storage[2];
static const struct flash_area areas[] = {
    { &storage[0], 0, 1024U * 1024U },
    { &storage[1], 0, 1024U * 1024U },
};
static int64_t uptime_ms;

static struct mock_storage *get_storage(struct nvs_fs *fs)
{
    return (struct mock_storage *)fs->flash_device;
}

static struct stored_record *get_record(struct mock_storage *s, uint16_t id)
{
    if (id >= SLOT_BASE && id < SLOT_BASE + GL_TQ_CAPACITY)
        return &s->records[id - SLOT_BASE];
    assert(id >= SEQUENCE_ID && id < SEQUENCE_ID + METADATA_COUNT);
    return &s->records[GL_TQ_CAPACITY + id - SEQUENCE_ID];
}

int nvs_mount(struct nvs_fs *fs) { assert(fs->flash_device); return 0; }

ssize_t nvs_read(struct nvs_fs *fs, uint16_t id, void *data, size_t len)
{
    struct mock_storage *s = get_storage(fs);
    if (id >= SLOT_BASE) ++s->slot_reads;
    else ++s->metadata_reads;
    struct stored_record *record = get_record(s, id);
    if (!record->len) return -ENOENT;
    memcpy(data, record->bytes, len < record->len ? len : record->len);
    sched_yield();
    return (ssize_t)record->len;
}

ssize_t nvs_write(struct nvs_fs *fs, uint16_t id, const void *data, size_t len)
{
    struct mock_storage *s = get_storage(fs);
    struct stored_record *record = get_record(s, id);
    assert(len <= sizeof(record->bytes));
    if (record->len == len && !memcmp(record->bytes, data, len)) return 0;
    sched_yield();
    memcpy(record->bytes, data, len);
    record->len = len;
    if (id >= SLOT_BASE && s->fail_next_slot_write) {
        s->fail_next_slot_write = false;
        return -EIO;
    }
    return (ssize_t)len;
}

int nvs_delete(struct nvs_fs *fs, uint16_t id)
{
    struct mock_storage *s = get_storage(fs);
    get_record(s, id)->len = 0;
    ++s->delete_attempts;
    if (s->fail_delete_after && s->delete_attempts == s->fail_delete_after) return -EIO;
    return 0;
}

int flash_area_open(uint8_t id, const struct flash_area **area)
{
    if (id >= sizeof(areas) / sizeof(areas[0])) return -EINVAL;
    *area = &areas[id];
    return 0;
}
void flash_area_close(const struct flash_area *area) { assert(area); }
bool flash_area_device_is_ready(const struct flash_area *area) { return area != NULL; }
int flash_get_page_info_by_offs(const void *device, size_t offset, struct flash_pages_info *info)
{
    assert(device && offset == 0);
    info->size = 4096;
    return 0;
}
void k_mutex_init(struct k_mutex *mutex) { assert(pthread_mutex_init(&mutex->mutex, NULL) == 0); }
void k_mutex_lock(struct k_mutex *mutex, int timeout)
{
    assert(timeout == K_FOREVER);
    assert(pthread_mutex_lock(&mutex->mutex) == 0);
}
void k_mutex_unlock(struct k_mutex *mutex) { assert(pthread_mutex_unlock(&mutex->mutex) == 0); }
int64_t k_uptime_get(void) { return uptime_ms; }

static int append(struct gl_telemetry_queue *q, const char *id, const char *payload)
{
    const char *ids[] = { id };
    return gl_telemetry_queue_append(q, id, ids, 1, payload, strlen(payload));
}

static size_t count(struct gl_telemetry_queue *q)
{
    size_t count = SIZE_MAX;
    assert(gl_telemetry_queue_count(q, &count) == 0);
    return count;
}

struct visited {
    uint32_t sequences[32];
    char ids[32][GL_TQ_ID_MAX + 1];
    size_t count;
};

static int visit(const struct gl_telemetry_batch *batch, void *context)
{
    struct visited *result = context;
    assert(result->count < 32);
    if (result->count) assert(batch->queue_sequence > result->sequences[result->count - 1]);
    result->sequences[result->count] = batch->queue_sequence;
    strcpy(result->ids[result->count++], batch->id);
    return 0;
}

static void test_index_and_reads(void)
{
    struct gl_telemetry_queue q;
    struct gl_telemetry_batch scratch;
    struct mock_storage *s = &storage[0];
    assert(gl_telemetry_queue_init(&q, 0) == 0);
    assert(s->slot_reads == GL_TQ_CAPACITY);
    s->slot_reads = s->metadata_reads = 0;
    assert(gl_telemetry_queue_bind_device(&q, "device-1") == 0);
    const unsigned binding_reads = s->metadata_reads;
    assert(gl_telemetry_queue_bind_device(&q, "device-1") == 0);
    assert(gl_telemetry_queue_bind_device(&q, "device-2") == -EPERM);
    assert(s->metadata_reads == binding_reads);

    for (unsigned i = 0; i < 12; ++i) {
        char id[24];
        snprintf(id, sizeof(id), "batch-%u", i);
        assert(append(&q, id, "{}") == 0);
    }
    assert(s->slot_reads == 0);
    assert(count(&q) == 12 && s->slot_reads == 0);
    assert(append(&q, "batch-0", "{}") == 0 && s->slot_reads == 1);
    assert(append(&q, "batch-0", "{\"new\":1}") == -EEXIST);

    struct visited result = {0};
    s->slot_reads = 0;
    assert(gl_telemetry_queue_visit_oldest(&q, 10, &scratch, visit, &result) == 0);
    assert(result.count == 10 && s->slot_reads == 10);
    assert(!strcmp(result.ids[0], "batch-0") && !strcmp(result.ids[9], "batch-9"));
    const char *ids[10];
    for (size_t i = 0; i < 10; ++i) ids[i] = result.ids[i];
    ids[9] = "wrong-id";
    assert(gl_telemetry_queue_ack_many(&q, result.sequences, ids, 10) == -EPERM);
    assert(count(&q) == 12 && s->delete_attempts == 0);
    ids[9] = result.ids[9];
    s->slot_reads = 0;
    assert(gl_telemetry_queue_ack_many(&q, result.sequences, ids, 10) == 0);
    assert(s->slot_reads == 10 && s->delete_attempts == 10 && count(&q) == 2);
    assert(append(&q, "new-in-reused-slot", "{}") == 0);
    assert(gl_telemetry_queue_peek(&q, &scratch) == 0 && !strcmp(scratch.id, "batch-10"));
    assert(gl_telemetry_queue_peek_after(&q, scratch.queue_sequence, &scratch) == 0);
    assert(!strcmp(scratch.id, "batch-11"));

    /* These distinct batch IDs have the same 16-bit fingerprint. */
    assert(append(&q, "collision-1263", "{}") == 0);
    assert(append(&q, "collision-2060", "{}") == 0);
    assert(count(&q) == 5);
    assert(append(&q, "collision-2060", "{}") == 0 && count(&q) == 5);
    gl_telemetry_queue_close(&q);
    s->slot_reads = 0;
    assert(gl_telemetry_queue_init(&q, 0) == 0 && s->slot_reads == GL_TQ_CAPACITY);
    assert(count(&q) == 5 && s->slot_reads == GL_TQ_CAPACITY);
    gl_telemetry_queue_close(&q);
}

static void test_recovery(void)
{
    struct gl_telemetry_queue q;
    struct gl_telemetry_batch scratch;
    struct mock_storage *s = &storage[0];
    memset(s, 0, sizeof(*s));
    assert(gl_telemetry_queue_init(&q, 0) == 0);
    assert(append(&q, "first", "{}") == 0);
    s->fail_next_slot_write = true;
    assert(append(&q, "committed-with-error", "{}") == -EIO);
    s->slot_reads = 0;
    assert(count(&q) == 2 && s->slot_reads == GL_TQ_CAPACITY);
    assert(append(&q, "committed-with-error", "{}") == 0 && count(&q) == 2);
    assert(append(&q, "third", "{}") == 0);

    struct visited result = {0};
    assert(gl_telemetry_queue_visit_oldest(&q, 3, &scratch, visit, &result) == 0);
    const char *ids[] = { result.ids[0], result.ids[1], result.ids[2] };
    s->fail_delete_after = 2;
    assert(gl_telemetry_queue_ack_many(&q, result.sequences, ids, 3) == -EIO);
    s->slot_reads = 0;
    assert(count(&q) == 1 && s->slot_reads == GL_TQ_CAPACITY);
    assert(gl_telemetry_queue_peek(&q, &scratch) == 0 && !strcmp(scratch.id, "third"));

    /* Corruption is still rejected before payload delivery or retirement. */
    struct stored_record *record = get_record(s, SLOT_BASE + 2);
    record->bytes[record->len - 1] ^= 1;
    assert(gl_telemetry_queue_peek(&q, &scratch) == -EILSEQ);
    size_t remaining;
    assert(gl_telemetry_queue_count(&q, &remaining) == -EILSEQ);
    record->bytes[record->len - 1] ^= 1;
    assert(count(&q) == 1);
    gl_telemetry_queue_close(&q);
    assert(gl_telemetry_queue_init(&q, 0) == 0 && count(&q) == 1);
    assert(gl_telemetry_queue_peek(&q, &scratch) == 0 && !strcmp(scratch.id, "third"));
    gl_telemetry_queue_close(&q);
}

static void test_trial_isolation(void)
{
    struct gl_telemetry_queue q;
    struct gl_telemetry_batch scratch;
    struct gl_telemetry_trial_status status;
    struct mock_storage *s = &storage[1];
    assert(gl_telemetry_queue_init(&q, 1) == 0);
    assert(gl_telemetry_queue_trial_begin(&q, "old-run") == 0);
    const char *old[] = { "old-item" };
    assert(gl_telemetry_queue_append_run(&q, "old-run", old[0], old, 1, "{}", 2) == 0);
    assert(gl_telemetry_queue_trial_finish(&q, "old-run") == 0);
    assert(gl_telemetry_queue_trial_begin(&q, "new-run") == 0);
    const char *current[] = { "new-item" };
    assert(gl_telemetry_queue_append_run(&q, "new-run", current[0], current, 1, "{}", 2) == 0);
    s->slot_reads = 0;
    assert(count(&q) == 2 && s->slot_reads == 0);
    assert(gl_telemetry_queue_peek_run(&q, "new-run", &scratch) == 0);
    assert(!strcmp(scratch.id, "new-item") && s->slot_reads <= 3);
    assert(gl_telemetry_queue_ack_run(&q, "old-run", scratch.queue_sequence, scratch.id) == -EPERM);
    assert(gl_telemetry_queue_ack_run(&q, "new-run", scratch.queue_sequence, scratch.id) == 0);
    assert(count(&q) == 1);
    assert(gl_telemetry_queue_trial_reserve_dispatch(&q, "new-run", 1024, &status) == 0);
    assert(status.dispatch_attempts == 1 && status.active);
    gl_telemetry_queue_close(&q);
    assert(gl_telemetry_queue_init(&q, 1) == 0);
    assert(gl_telemetry_queue_trial_status(&q, &status) == 0 && !status.active);
    assert(gl_telemetry_queue_peek_run(&q, "old-run", &scratch) == 0);
    assert(!strcmp(scratch.id, "old-item") && count(&q) == 1);
    gl_telemetry_queue_close(&q);
}

static void test_legacy_record_and_capacity(void)
{
    struct gl_telemetry_queue q;
    struct gl_telemetry_batch scratch;
    struct mock_storage *s = &storage[0];
    memset(s, 0, sizeof(*s));
    assert(gl_telemetry_queue_init(&q, 0) == 0);
    assert(append(&q, "legacy", "{\"a\":1}") == 0);
    gl_telemetry_queue_close(&q);

    /* Version 1 used the same CRC-protected metadata without the run ID. */
    struct stored_record *record = get_record(s, SLOT_BASE);
    const size_t id_bytes = GL_TQ_ID_MAX + 1U;
    const size_t legacy_payload = 20U + (GL_TQ_RECORD_IDS_MAX + 1U) * id_bytes;
    const size_t payload_len = sys_get_le16(record->bytes + 8);
    memmove(record->bytes + legacy_payload, record->bytes + legacy_payload + id_bytes, payload_len);
    record->len -= id_bytes;
    sys_put_le16(1, record->bytes + 4);
    uint32_t crc = crc32_ieee_update(0, record->bytes + 4, 12);
    crc = crc32_ieee_update(crc, record->bytes + 20, sys_get_le16(record->bytes + 6));
    crc = crc32_ieee_update(crc, record->bytes + 20 + id_bytes, id_bytes);
    crc = crc32_ieee_update(crc, record->bytes + legacy_payload, payload_len);
    sys_put_le32(crc, record->bytes + 16);

    assert(gl_telemetry_queue_init(&q, 0) == 0 && count(&q) == 1);
    assert(gl_telemetry_queue_peek(&q, &scratch) == 0);
    assert(!strcmp(scratch.id, "legacy") && !strcmp(scratch.payload, "{\"a\":1}"));
    for (unsigned i = 1; i < GL_TQ_CAPACITY; ++i) {
        char id[24];
        snprintf(id, sizeof(id), "capacity-%u", i);
        assert(append(&q, id, "{}") == 0);
    }
    assert(count(&q) == GL_TQ_CAPACITY);
    assert(append(&q, "full-queue", "{}") == -ENOSPC);
    uint32_t blocked = 0;
    assert(gl_telemetry_queue_blocked_count(&q, &blocked) == 0 && blocked == 1);
    assert(gl_telemetry_queue_ack(&q, scratch.queue_sequence, scratch.id) == 0);
    assert(append(&q, "replacement", "{}") == 0 && count(&q) == GL_TQ_CAPACITY);
    assert(gl_telemetry_queue_peek(&q, &scratch) == 0 && !strcmp(scratch.id, "capacity-1"));
    gl_telemetry_queue_close(&q);
    assert(gl_telemetry_queue_init(&q, 0) == 0 && count(&q) == GL_TQ_CAPACITY);
    gl_telemetry_queue_close(&q);
}

static void test_sequence_limit(void)
{
    struct gl_telemetry_queue q;
    struct gl_telemetry_batch scratch;
    struct mock_storage *s = &storage[0];
    memset(s, 0, sizeof(*s));
    struct stored_record *counter = get_record(s, SEQUENCE_ID);
    counter->len = 16;
    sys_put_le32(0x47514b31U, counter->bytes);
    sys_put_le16(2, counter->bytes + 4);
    sys_put_le32(UINT32_MAX - 1, counter->bytes + 8);
    sys_put_le32(crc32_ieee(counter->bytes, 12), counter->bytes + 12);
    assert(gl_telemetry_queue_init(&q, 0) == 0);
    assert(append(&q, "final-sequence", "{}") == 0);
    assert(gl_telemetry_queue_peek(&q, &scratch) == 0 && scratch.queue_sequence == UINT32_MAX);
    assert(append(&q, "overflow", "{}") == -EOVERFLOW);
    assert(gl_telemetry_queue_ack(&q, scratch.queue_sequence, scratch.id) == 0);
    assert(count(&q) == 0);
    gl_telemetry_queue_close(&q);
}

struct concurrent_queue {
    struct gl_telemetry_queue *queue;
    unsigned partition;
};

static void *exercise_queue(void *context)
{
    struct concurrent_queue *input = context;
    struct gl_telemetry_queue *q = input->queue;
    struct gl_telemetry_batch batch;
    char id[GL_TQ_ID_MAX + 1];
    char payload[GL_TQ_PAYLOAD_MAX + 1];
    memset(payload, input->partition ? 'T' : 'N', sizeof(payload) - 1);
    payload[sizeof(payload) - 1] = '\0';
    for (unsigned i = 0; i < 100; ++i) {
        snprintf(id, sizeof(id), "queue-%u-%u", input->partition, i);
        assert(append(q, id, payload) == 0);
        assert(count(q) == 1);
        assert(gl_telemetry_queue_peek(q, &batch) == 0);
        assert(!strcmp(batch.id, id) && !strcmp(batch.payload, payload));
        assert(gl_telemetry_queue_ack(q, batch.queue_sequence, batch.id) == 0);
    }
    return NULL;
}

static void test_shared_workspace(void)
{
    memset(storage, 0, sizeof(storage));
    struct gl_telemetry_queue queues[2];
    pthread_t threads[2];
    struct concurrent_queue inputs[2] = {{ &queues[0], 0 }, { &queues[1], 1 }};
    for (unsigned i = 0; i < 2; ++i) {
        assert(gl_telemetry_queue_init(&queues[i], i) == 0);
        assert(pthread_create(&threads[i], NULL, exercise_queue, &inputs[i]) == 0);
    }
    for (unsigned i = 0; i < 2; ++i) {
        assert(pthread_join(threads[i], NULL) == 0);
        assert(count(&queues[i]) == 0);
        gl_telemetry_queue_close(&queues[i]);
    }
}

int main(void)
{
    test_index_and_reads();
    test_recovery();
    test_trial_isolation();
    test_legacy_record_and_capacity();
    test_sequence_limit();
    test_shared_workspace();
    puts("telemetry_queue_test: OK (count 0 slot reads; visit/ACK 10 reads for 10 batches)");
    return 0;
}
