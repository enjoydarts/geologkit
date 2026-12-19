#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/printk.h>
#include <modem/lte_lc.h>
#include <modem/nrf_modem_lib.h>
#include <nrf_modem_at.h>
#include <date_time.h>
#include <pm_config.h>

#include "autonomous_uplink.h"
#include "lte_transport.h"
#include "provision.h"
#include "telemetry_ack.h"
#include "telemetry_queue.h"

#define UPLOAD_INTERVAL_SECONDS 300u
#define UPLOAD_BURST_MAX 2u
#define UPLOAD_BATCH_MAX 32u
#define UPLOAD_RECORD_MAX (UPLOAD_BATCH_MAX * GL_TQ_RECORD_IDS_MAX)
#define UPLOAD_PAYLOAD_MAX 32768u
#define UPLOAD_METADATA_RESERVE 256u
#define UPLOAD_OPERATION_BUDGET_MS 120000u
#define EPOCH_2020_MS INT64_C(1577836800000)

static struct gl_telemetry_queue queue, trial_queue;
static struct gl_telemetry_batch pending_batch;
static struct gl_lte_response response;
static char upload_payload[UPLOAD_PAYLOAD_MAX];
static struct {
    uint32_t sequence;
    char batch_id[GL_TQ_ID_MAX + 1];
} upload_batches[UPLOAD_BATCH_MAX];
static char upload_record_ids[UPLOAD_RECORD_MAX][GL_TQ_ID_MAX + 1];
static size_t upload_batch_count, upload_record_count;
static bool queue_ready, trial_queue_ready;
static atomic_t modem_ready;
static char active_trial[GL_TQ_ID_MAX + 1];
static int64_t trial_deadline;
static uint64_t server_time_ms;
static int64_t server_time_uptime_ms;
K_MUTEX_DEFINE(trial_lock);
K_MUTEX_DEFINE(clock_lock);
K_SEM_DEFINE(queue_initialized, 0, 1);

int gl_autonomous_init(void)
{
    int rc = gl_telemetry_queue_init(&queue, PM_GEOLOGKIT_QUEUE_ID);
    queue_ready = rc == 0;
    int trial_rc = gl_telemetry_queue_init(&trial_queue, PM_GEOLOGKIT_TRIAL_QUEUE_ID);
    trial_queue_ready = trial_rc == 0;
    printk("GEOLOGKIT_UPLINK {\"status\":\"storage\",\"normal\":%d,\"trial\":%d}\n", rc, trial_rc);
    k_sem_give(&queue_initialized);
    return rc ? rc : trial_rc;
}

bool gl_autonomous_modem_ready(void)
{
    return atomic_get(&modem_ready) != 0;
}

void gl_autonomous_observation(gl_observation_time *time, char run_id[GL_AUTONOMOUS_RUN_ID_SIZE])
{
    int64_t now;
    if (date_time_is_valid() && date_time_now(&now) == 0 && now >= EPOCH_2020_MS) {
        time->observed_at_ms = (uint64_t)now;
        time->timestamp_known = true;
        time->time_quality = "network";
    } else {
        k_mutex_lock(&clock_lock, K_FOREVER);
        if (server_time_ms) {
            time->observed_at_ms = server_time_ms + (uint64_t)(k_uptime_get() - server_time_uptime_ms);
            time->timestamp_known = true;
            time->time_quality = "network";
        }
        k_mutex_unlock(&clock_lock);
    }
    run_id[0] = '\0';
    k_mutex_lock(&trial_lock, K_FOREVER);
    if (active_trial[0] && k_uptime_get() < trial_deadline && gl_provision_is_started()) {
        strcpy(run_id, active_trial);
        time->test_run_id = run_id;
    }
    k_mutex_unlock(&trial_lock);
}

int gl_autonomous_enqueue(uint64_t boot_nonce, uint32_t first_sequence,
                          size_t record_count, const char *payload, size_t payload_len,
                          const char *run_id)
{
    if (!queue_ready) return -ENODEV;
    if (record_count == 0 || record_count > GL_TQ_RECORD_IDS_MAX ||
        record_count - 1 > UINT32_MAX - first_sequence) return -EINVAL;
    char ids[GL_TQ_RECORD_IDS_MAX][GL_TQ_ID_MAX + 1];
    const char *record_ids[GL_TQ_RECORD_IDS_MAX];
    for (size_t i = 0; i < record_count; ++i) {
        int written = snprintf(ids[i], sizeof(ids[i]), "%016" PRIx64 "-%" PRIu32,
                               boot_nonce, first_sequence + (uint32_t)i);
        if (written < 0 || (size_t)written >= sizeof(ids[i])) return -EINVAL;
        record_ids[i] = ids[i];
    }
    if (run_id) {
        if (!trial_queue_ready) return -ENODEV;
        return gl_telemetry_queue_append_run(&trial_queue, run_id, record_ids[0],
                                             record_ids, record_count, payload, payload_len);
    }
    return gl_telemetry_queue_append(&queue, record_ids[0], record_ids, record_count,
                                     payload, payload_len);
}

void gl_autonomous_queue_health(gl_health *health)
{
    if (!queue_ready) return;
    size_t count, trial_count = 0;
    uint32_t blocked, trial_blocked = 0;
    if (gl_telemetry_queue_count(&queue, &count) == 0 &&
        (!trial_queue_ready || gl_telemetry_queue_count(&trial_queue, &trial_count) == 0)) {
        health->queue_pending = (uint32_t)(count + trial_count);
        health->has_queue_pending = true;
    }
    if (gl_telemetry_queue_blocked_count(&queue, &blocked) == 0 &&
        (!trial_queue_ready || gl_telemetry_queue_blocked_count(&trial_queue, &trial_blocked) == 0)) {
        uint64_t total = (uint64_t)blocked + trial_blocked;
        health->queue_dropped_total = total > UINT32_MAX ? UINT32_MAX : (uint32_t)total;
        health->has_queue_dropped_total = true;
    }
}

/* Upload metadata is independent of the immutable, persisted observations. */
static int make_upload_payload(const struct gl_provision_snapshot *provision, size_t *length)
{
    upload_batch_count = 0;
    upload_record_count = 0;
    size_t offset = 0;
    unsigned limit = provision->trial_only ? 1 : UPLOAD_BATCH_MAX;
    for (unsigned i = 0; i < limit; ++i) {
        /* Every queue payload is the CRC-checked output of the local encoder.
         * Preserve the complete JSON bytes of each individual record. */
        const char *records = strstr(pending_batch.payload, "\"records\":[");
        if (!records || pending_batch.payload_len < 2 ||
            strcmp(pending_batch.payload + pending_batch.payload_len - 2, "]}") != 0) return -EBADMSG;
        records += sizeof("\"records\":[") - 1;
        const char *end = pending_batch.payload + pending_batch.payload_len - 2;
        const char *begin = i == 0 ? pending_batch.payload : records;
        if (records >= end || begin >= end) return -EBADMSG;
        size_t fragment_len = (size_t)(end - begin);
        if (fragment_len + (i != 0) + UPLOAD_METADATA_RESERVE > sizeof(upload_payload) - offset ||
            pending_batch.record_count > UPLOAD_RECORD_MAX - upload_record_count) {
            if (i == 0) return -EMSGSIZE;
            break;
        }
        if (i) upload_payload[offset++] = ',';
        memcpy(upload_payload + offset, begin, fragment_len);
        offset += fragment_len;
        upload_batches[upload_batch_count].sequence = pending_batch.queue_sequence;
        strcpy(upload_batches[upload_batch_count].batch_id, pending_batch.id);
        ++upload_batch_count;
        for (size_t j = 0; j < pending_batch.record_count; ++j)
            strcpy(upload_record_ids[upload_record_count++], pending_batch.record_ids[j]);
        if (i + 1 == limit) break;
        int rc = gl_telemetry_queue_peek_after(&queue, pending_batch.queue_sequence, &pending_batch);
        if (rc == -ENOENT) break;
        if (rc) return rc;
    }
    int written;
    if (provision->trial_only) {
        written = snprintf(upload_payload + offset, sizeof(upload_payload) - offset,
                           "],\"uplink\":{\"profile_id\":\"onomondo_trial\",\"rat\":\"lte-m\",\"test_run_id\":\"%s\"}}",
                           provision->test_run_id);
    } else {
        const char *profile = provision->profile == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION ?
            "onomondo_production" : "soracom_air_jp";
        written = snprintf(upload_payload + offset, sizeof(upload_payload) - offset,
                           "],\"uplink\":{\"profile_id\":\"%s\",\"rat\":\"lte-m\"}}", profile);
    }
    if (written < 0 || (size_t)written >= sizeof(upload_payload) - offset) return -EMSGSIZE;
    *length = offset + (size_t)written;
    return 0;
}

static int configure_pdn(const struct gl_provision_snapshot *provision)
{
    int rc = lte_lc_pdn_ctx_configure(0, provision->apn, LTE_LC_PDN_FAM_IPV4, NULL);
    if (rc) return rc;
    if (provision->profile == GL_PROVISION_PROFILE_ONOMONDO_TRIAL ||
        provision->profile == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION) {
        /* The SDK's AUTH_NONE helper is a no-op. Clear prior CHAP/PAP settings. */
        rc = nrf_modem_at_printf("AT+CGAUTH=0,0");
        return rc > 0 ? -EIO : rc;
    }
    if (provision->profile != GL_PROVISION_PROFILE_SORACOM) return -EPERM;
    return lte_lc_pdn_ctx_auth_set(0, LTE_LC_PDN_AUTH_CHAP, "sora", "sora");
}

static void erase_snapshot(struct gl_provision_snapshot *snapshot)
{
    volatile unsigned char *p = (volatile unsigned char *)snapshot;
    for (size_t i = 0; i < sizeof(*snapshot); ++i) p[i] = 0;
}

static void finish_trial(void)
{
    k_mutex_lock(&trial_lock, K_FOREVER);
    if (active_trial[0]) {
        int rc = gl_telemetry_queue_trial_finish(&trial_queue, active_trial);
        printk("GEOLOGKIT_UPLINK {\"status\":\"trial_finished\",\"code\":%d}\n", rc);
        active_trial[0] = '\0';
        trial_deadline = 0;
    }
    k_mutex_unlock(&trial_lock);
}

static int begin_trial(const struct gl_provision_snapshot *provision)
{
    if (!trial_queue_ready) return -ENODEV;
    k_mutex_lock(&trial_lock, K_FOREVER);
    int rc = 0;
    if (strcmp(active_trial, provision->test_run_id) != 0) {
        if (active_trial[0]) rc = gl_telemetry_queue_trial_finish(&trial_queue, active_trial);
        if (!rc) rc = gl_telemetry_queue_bind_device(&trial_queue, provision->device_uuid);
        if (!rc) rc = gl_telemetry_queue_trial_begin(&trial_queue, provision->test_run_id);
        if (!rc) {
            strcpy(active_trial, provision->test_run_id);
            trial_deadline = provision->trial_deadline_ms;
            printk("GEOLOGKIT_UPLINK {\"status\":\"trial_started\"}\n");
        }
    }
    k_mutex_unlock(&trial_lock);
    return rc;
}

static int peek_next(const struct gl_provision_snapshot *provision)
{
    if (provision->trial_only)
        return gl_telemetry_queue_peek_run(&trial_queue, provision->test_run_id, &pending_batch);
    return gl_telemetry_queue_peek(&queue, &pending_batch);
}

static int upload_one(const struct gl_provision_snapshot *provision, bool attach)
{
    size_t upload_len;
    int rc = make_upload_payload(provision, &upload_len);
    if (rc) return rc;
    uint32_t operation_budget = UPLOAD_OPERATION_BUDGET_MS;
    if (provision->trial_only) {
        int64_t remaining = provision->trial_deadline_ms - k_uptime_get();
        if (remaining < 1000) return -ETIME;
        if (remaining < operation_budget) operation_budget = (uint32_t)remaining;
        struct gl_telemetry_trial_status status;
        rc = gl_telemetry_queue_trial_reserve_dispatch(&trial_queue, provision->test_run_id,
                                                       GL_TQ_TRIAL_DISPATCH_BYTES, &status);
        if (rc) return rc;
        printk("GEOLOGKIT_UPLINK {\"status\":\"dispatch\",\"attempt\":%u,\"reserved_bytes\":%" PRIu64 "}\n",
               status.dispatch_attempts, status.estimated_bytes);
    }
    if (!gl_provision_is_started()) return -ECANCELED;
    const struct gl_lte_request request = {
        .device_uuid = provision->device_uuid,
        .bearer_token = provision->bearer_token,
        .ca_sec_tag = (int)provision->ca_sec_tag,
        .batch_json = upload_payload,
        .batch_len = upload_len,
        .profile = GL_LTE_PROFILE_LTEM,
        .operation_budget_ms = operation_budget,
        .allow_network_attach = attach,
        .keep_gnss_active = true,
    };
    rc = gl_lte_transport_post(&request, &response);
    printk("GEOLOGKIT_LTE {\"stage\":%d,\"code\":%d,\"registration\":%d,\"rat\":%d,\"attach_ms\":%u,\"http\":%d}\n",
           response.stage, rc, response.registration, response.serving_rat,
           response.attach_duration_ms, response.http_status);
    if (rc) return rc;
    if (response.http_status != 200) return -EPROTO;
    const char *record_ids[UPLOAD_RECORD_MAX];
    for (size_t i = 0; i < upload_record_count; ++i) record_ids[i] = upload_record_ids[i];
    uint64_t acknowledged_time = 0;
    rc = gl_telemetry_ack_validate(response.body, response.body_len, upload_batches[0].batch_id,
                                   record_ids, upload_record_count, &acknowledged_time);
    if (rc) return rc;
    if (acknowledged_time >= EPOCH_2020_MS && acknowledged_time < UINT64_C(4102444800000)) {
        k_mutex_lock(&clock_lock, K_FOREVER);
        server_time_ms = acknowledged_time;
        server_time_uptime_ms = k_uptime_get();
        k_mutex_unlock(&clock_lock);
    }
    for (size_t i = 0; i < upload_batch_count; ++i) {
        if (provision->trial_only)
            rc = gl_telemetry_queue_ack_run(&trial_queue, provision->test_run_id, upload_batches[i].sequence, upload_batches[i].batch_id);
        else rc = gl_telemetry_queue_ack(&queue, upload_batches[i].sequence, upload_batches[i].batch_id);
        if (rc) return rc;
    }
    printk("GEOLOGKIT_UPLINK {\"status\":\"acknowledged\",\"records\":%u,\"batches\":%u}\n",
           (unsigned)upload_record_count, (unsigned)upload_batch_count);
    return 0;
}

static int start_modem(void)
{
    int rc = nrf_modem_lib_init();
    if (!rc) rc = lte_lc_system_mode_set(LTE_LC_SYSTEM_MODE_LTEM_GPS, LTE_LC_SYSTEM_MODE_PREFER_AUTO);
    if (!rc) rc = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_ACTIVATE_GNSS);
    if (!rc) atomic_set(&modem_ready, 1);
    return rc;
}

static void uplink_worker(void *a, void *b, void *c)
{
    ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);
    k_sem_take(&queue_initialized, K_FOREVER);
    int rc = start_modem();
    printk("GEOLOGKIT_UPLINK {\"status\":\"modem_init\",\"code\":%d}\n", rc);
    if (rc || !queue_ready || gl_provision_receiver_start() != 0) return;
    uint32_t failures = 0;
    int64_t next_attempt = 0;
    for (;;) {
        struct gl_provision_snapshot provision;
        if (!gl_provision_is_started()) {
            finish_trial();
            next_attempt = 0;
            failures = 0;
            k_sleep(K_SECONDS(1));
            continue;
        }
        gl_provision_set_busy(true);
        rc = gl_provision_snapshot(&provision);
        if (!rc) rc = gl_telemetry_queue_bind_device(&queue, provision.device_uuid);
        if (!rc && provision.trial_only) {
            if (k_uptime_get() >= provision.trial_deadline_ms) rc = -ETIME;
            else rc = begin_trial(&provision);
        } else if (!rc) finish_trial();
        if (rc) goto stop;
        if (k_uptime_get() < next_attempt) goto idle;
        rc = peek_next(&provision);
        if (rc == -ENOENT) goto idle;
        if (!rc) rc = gl_provision_verify_current_sim();
        if (!rc) rc = configure_pdn(&provision);
        if (rc) goto stop;

        unsigned limit = provision.trial_only ? 1 : UPLOAD_BURST_MAX;
        int http_status = 0;
        uint32_t retry_after = 0;
        for (unsigned sent = 0; sent < limit; ++sent) {
            if (!gl_provision_is_started()) break;
            memset(&response, 0, sizeof(response));
            rc = upload_one(&provision, sent == 0);
            http_status = response.http_status;
            retry_after = response.retry_after_s;
            if (rc) break;
            if (sent + 1 == limit) break;
            rc = peek_next(&provision);
            if (rc == -ENOENT) { rc = 0; break; }
            if (rc) break;
        }
        if (date_time_is_valid() == false) (void)date_time_update_async(NULL);
        int mode_rc = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_DEACTIVATE_LTE);
        if (mode_rc) {
            printk("GEOLOGKIT_UPLINK {\"status\":\"deactivate_error\",\"code\":%d}\n", mode_rc);
            (void)lte_lc_func_mode_set(LTE_LC_FUNC_MODE_OFFLINE);
            atomic_set(&modem_ready, 0);
            rc = mode_rc;
            goto stop;
        }
        uint32_t wait_seconds = UPLOAD_INTERVAL_SECONDS;
        if (rc) {
            printk("GEOLOGKIT_UPLINK {\"status\":\"retry_or_stop\",\"code\":%d,\"http\":%d}\n", rc, http_status);
            if (rc == -EDQUOT || rc == -ETIME || rc == -ECANCELED ||
                (http_status != 0 && http_status != 200 && gl_classify_http_status((unsigned)http_status) == GL_RETRY_PERMANENT)) goto stop;
            gl_retry retry = { .attempts = failures, .retry_after_s = retry_after };
            if (failures < 16u) ++failures;
            wait_seconds = gl_retry_delay(&retry, sys_rand32_get() % 11u);
        } else failures = 0;
        if (provision.trial_only) {
            struct gl_telemetry_trial_status status;
            rc = gl_telemetry_queue_trial_status(&trial_queue, &status);
            if (rc || !status.active || status.dispatch_attempts >= GL_TQ_TRIAL_MAX_DISPATCHES) goto stop;
            if (wait_seconds < 60) wait_seconds = 60;
        }
        next_attempt = k_uptime_get() + (int64_t)wait_seconds * 1000;
        goto idle;
stop:
        printk("GEOLOGKIT_UPLINK {\"status\":\"stopped\",\"code\":%d}\n", rc);
        gl_provision_stop();
        finish_trial();
idle:
        erase_snapshot(&provision);
        gl_provision_set_busy(false);
        k_sleep(K_SECONDS(1));
    }
}

K_THREAD_DEFINE(geologkit_uplink_tid, 12288, uplink_worker, NULL, NULL, NULL, 8, 0, 0);
