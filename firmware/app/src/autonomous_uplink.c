#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include <zephyr/kernel.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/printk.h>
#include <zephyr/sys/reboot.h>
#include <zephyr/sys/util.h>
#include <modem/lte_lc.h>
#include <modem/nrf_modem_lib.h>
#include <nrf_modem_at.h>
#include <date_time.h>
#include <pm_config.h>
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
#include <zephyr/settings/settings.h>
#include <net/fota_download.h>
#include "secure_fota.h"
#endif

#include "autonomous_uplink.h"
#include "lte_transport.h"
#include "provision.h"
#include "telemetry_ack.h"
#include "telemetry_queue.h"
#include "uplink_catchup.h"
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
#include "device_identity_http.h"
#endif
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) || defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
#include <zephyr/data/json.h>
#endif
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
#include "led_remote_sync.h"
#include "device_config.h"
#include "status_led.h"
#endif
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
#include "location_fallback.h"
#include "cloud_usage_store.h"
#endif
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
#include "nrf_cloud_assistance.h"
#include "gnss_assistance_policy.h"
#endif
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_PGPS)
#include "nrf_cloud_pgps_assistance.h"
#endif

#define UPLOAD_INTERVAL_SECONDS GL_UPLINK_NORMAL_INTERVAL_SECONDS
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK) && defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY)
/* Motion adds five normal batches per dispatch. Allow another request in the
 * same LTE session while retaining the smaller RAM-bounded envelopes. */
#define UPLOAD_BURST_MAX 3u
#else
#define UPLOAD_BURST_MAX 2u
#endif
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
/* The Wi-Fi scan/REST SDK occupies additional static RAM. Preserve bounded
 * bursts and queue durability with smaller individual HTTPS envelopes. */
#if defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY)
#define UPLOAD_BATCH_MAX 10u
#define UPLOAD_PAYLOAD_MAX 8192u
#elif defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && defined(CONFIG_GEOLOGKIT_STATUS_LED)
#define UPLOAD_BATCH_MAX 12u
#define UPLOAD_PAYLOAD_MAX 12288u
#else
#define UPLOAD_BATCH_MAX 16u
#define UPLOAD_PAYLOAD_MAX 16384u
#endif
#else
#define UPLOAD_BATCH_MAX 32u
#define UPLOAD_PAYLOAD_MAX 32768u
#endif
#define UPLOAD_RECORD_MAX (UPLOAD_BATCH_MAX * GL_TQ_RECORD_IDS_MAX)
#define UPLOAD_METADATA_RESERVE 256u
#define UPLOAD_OPERATION_BUDGET_MS 120000u
#define CATCHUP_QUEUE_THRESHOLD 30u
#define CATCHUP_WINDOW_MS 120000u
#define EPOCH_2020_MS INT64_C(1577836800000)
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
#define FOTA_DOWNLOAD_TIMEOUT_MS (15LL * 60LL * 1000LL)
#define FOTA_BOOT_TEST_TIMEOUT_MS (10LL * 60LL * 1000LL)
#define FOTA_OFFER_POLL_INTERVAL_MS (15LL * 60LL * 1000LL)
#endif

static struct gl_telemetry_queue queue, trial_queue;
/* The uplink worker finishes copying queue data before starting a transport
 * request. Share these two large buffers; neither is used by other threads. */
static union {
    struct gl_telemetry_batch pending_batch;
    struct gl_lte_response response;
} uplink_workspace;
static char upload_payload[UPLOAD_PAYLOAD_MAX];
BUILD_ASSERT(sizeof(uplink_workspace.response.body) >= 2048U, "A-GNSS REST RX scratch needs 2048 bytes");
BUILD_ASSERT(sizeof(upload_payload) >= 4096U + 600U,
	     "A-GNSS data and JWT scratch need 4696 bytes");
static struct {
    uint32_t sequence;
    char batch_id[GL_TQ_ID_MAX + 1];
} upload_batches[UPLOAD_BATCH_MAX];
static char upload_record_ids[UPLOAD_RECORD_MAX][GL_TQ_ID_MAX + 1];
static size_t upload_batch_count, upload_record_count;
static bool queue_ready, trial_queue_ready;
static atomic_t modem_ready;
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
static atomic_t power_sensitive_work = ATOMIC_INIT(1);
#endif
static atomic_t power_upload_interval = ATOMIC_INIT(UPLOAD_INTERVAL_SECONDS);
static atomic_t battery_catchup_allowed;
static atomic_t power_upload_allowed = ATOMIC_INIT(1);
static atomic_t power_long_stationary;
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
static int64_t last_groundfix_uptime_ms;
#endif
static atomic_t usb_powered = ATOMIC_INIT(0);
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
static atomic_t agnss_provider_started;
static atomic_t agnss_assistance_applied;
static atomic_t agnss_provider_uncertain;
static struct k_spinlock gnss_failure_lock;
static uint64_t first_gnss_failure_s, last_gnss_failure_s;
#endif
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
static atomic_t fota_health_ready;
static atomic_t fota_authenticated_ack_ready;
static bool fota_initialized, fota_boot_confirmation_done;
static int64_t fota_next_offer_poll_ms;
static int64_t fota_boot_confirmation_deadline_ms;
K_SEM_DEFINE(fota_state_sem, 0, 1);

static void fota_status_changed(gl_fota_state state, int detail, void *context)
{
    ARG_UNUSED(detail);
    ARG_UNUSED(context);
    if (state == GL_FOTA_REBOOT_PENDING || state == GL_FOTA_IDLE)
        k_sem_give(&fota_state_sem);
}
#endif
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
static atomic_t gnss_needs_fallback;
static bool location_fallback_ready;
K_MSGQ_DEFINE(groundfix_results, sizeof(gl_location), 1, 4);
static bool cloud_grant_ready;
static int64_t device_config_fallback_ms;
#endif
static char active_trial[GL_TQ_ID_MAX + 1];
static int64_t trial_deadline;
static uint64_t server_time_ms;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
static uint64_t active_boot_nonce;
#endif
static int64_t server_time_uptime_ms;
static int64_t last_trusted_clock_sync_uptime_ms;
static gl_network_data last_network;
static uint32_t network_failures;
static uint64_t network_tx_bytes, network_rx_bytes;
static int64_t network_sample_ms;
K_MUTEX_DEFINE(network_lock);
K_MUTEX_DEFINE(trial_lock);
K_MUTEX_DEFINE(clock_lock);
K_MUTEX_DEFINE(clock_sync_lock);
K_SEM_DEFINE(queue_initialized, 0, 1);

static int sync_sdk_clock(uint64_t utc_ms, const char *source, int64_t tolerance_ms)
{
	if (utc_ms < (uint64_t)EPOCH_2020_MS || utc_ms >= UINT64_C(4102444800000) ||
	    tolerance_ms < 0) return -EINVAL;
	k_mutex_lock(&clock_sync_lock, K_FOREVER);
	int rc = 0;
	int64_t now_ms = 0;
	bool current_valid = date_time_is_valid() && date_time_now(&now_ms) == 0 &&
		now_ms >= EPOCH_2020_MS;
	if (current_valid) {
		int64_t delta = (int64_t)utc_ms - now_ms;
		if (delta <= tolerance_ms && delta >= -tolerance_ms) goto done;
		/* GNSS PVT can arrive after its measurement epoch. Never move a valid
		 * SDK clock backwards from a delayed fix. */
		if (source && strcmp(source, "gnss") == 0 && delta < -10000) {
			rc = -ESTALE;
			goto done;
		}
	}
	/* date_time_now already advances from monotonic uptime after a set. This
	 * short guard coalesces duplicate trusted reports in the same LTE cycle. */
	int64_t uptime_ms = k_uptime_get();
	if (last_trusted_clock_sync_uptime_ms > 0 && uptime_ms >= last_trusted_clock_sync_uptime_ms &&
	    uptime_ms - last_trusted_clock_sync_uptime_ms < 1000) {
		rc = -EAGAIN;
		goto done;
	}
	time_t seconds = (time_t)(utc_ms / 1000U);
	struct tm utc;
	if (!gmtime_r(&seconds, &utc)) {
		rc = -ERANGE;
		goto done;
	}
	rc = date_time_set(&utc);
	if (!rc) {
		last_trusted_clock_sync_uptime_ms = uptime_ms;
		printk("GEOLOGKIT_TIME {\"status\":\"sdk_clock_set\",\"source\":\"%s\"}\n",
		       source ? source : "trusted_server");
	}
	done:
	k_mutex_unlock(&clock_sync_lock);
	return rc;
}

int gl_autonomous_time_sync_gnss(uint64_t utc_ms)
{
	return sync_sdk_clock(utc_ms, "gnss", 5000);
}

int gl_autonomous_init(uint64_t boot_nonce)
{
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    active_boot_nonce = boot_nonce;
#else
    ARG_UNUSED(boot_nonce);
#endif
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
    int settings_rc = settings_subsys_init();
    if (settings_rc && settings_rc != -EALREADY) return settings_rc;
    settings_rc = settings_load();
    if (settings_rc) return settings_rc;
#endif
    const int64_t mount_start_ms = k_uptime_get();
    int rc = gl_telemetry_queue_init(&queue, PM_GEOLOGKIT_QUEUE_ID);
    const int64_t normal_mount_end_ms = k_uptime_get();
    queue_ready = rc == 0;
    int trial_rc = gl_telemetry_queue_init(&trial_queue, PM_GEOLOGKIT_TRIAL_QUEUE_ID);
    trial_queue_ready = trial_rc == 0;
    printk("GEOLOGKIT_UPLINK {\"status\":\"storage\",\"normal\":%d,\"trial\":%d,\"normal_mount_ms\":%" PRId64 ",\"trial_mount_ms\":%" PRId64 "}\n",
           rc, trial_rc, normal_mount_end_ms - mount_start_ms, k_uptime_get() - normal_mount_end_ms);
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    if (rc || trial_rc) gl_status_led_set_condition(GL_STATUS_LED_ERROR, true);
#endif
    k_sem_give(&queue_initialized);
    return rc ? rc : trial_rc;
}

bool gl_autonomous_modem_ready(void)
{
    return atomic_get(&modem_ready) != 0;
}

#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
bool gl_autonomous_power_sensitive_work_active(void)
{
    return atomic_get(&modem_ready) == 0 || atomic_get(&power_sensitive_work) != 0;
}
#endif

void gl_autonomous_note_health_ready(bool ready)
{
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
    atomic_set(&fota_health_ready, ready ? 1 : 0);
#else
    ARG_UNUSED(ready);
#endif
}

#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
static void fota_candidate_self_test(void)
{
    if (fota_boot_confirmation_done) return;
    if (atomic_get(&fota_health_ready) && atomic_get(&fota_authenticated_ack_ready) &&
        queue_ready && gl_provision_is_started()) {
        struct gl_provision_snapshot provision;
        if (gl_provision_snapshot(&provision) == 0 && !provision.trial_only &&
            provision.identity_auth && provision.send_enabled) {
            uint32_t running_version;
            int rc = gl_secure_fota_running_version_get(&running_version);
            if (!rc) rc = gl_secure_fota_confirm_boot(running_version, true);
            if (rc == 0 || rc == -ENOENT) {
                fota_boot_confirmation_done = true;
                return;
            }
            if (rc == -EPERM || rc == -ECANCELED) {
                printk("GEOLOGKIT_FOTA {\"status\":\"self_test_failed\",\"code\":%d}\n", rc);
                sys_reboot(SYS_REBOOT_COLD);
                return;
            }
        }
    }
    if (k_uptime_get() >= fota_boot_confirmation_deadline_ms) {
        uint32_t current_version = 0u;
        (void)gl_secure_fota_running_version_get(&current_version);
        int rc = gl_secure_fota_confirm_boot(current_version, false);
        if (rc == -ECANCELED) {
            printk("GEOLOGKIT_FOTA {\"status\":\"self_test_timeout_rollback\"}\n");
            sys_reboot(SYS_REBOOT_COLD);
            return;
        }
        fota_boot_confirmation_done = true;
    }
}

static int fota_poll_and_download(const struct gl_provision_snapshot *provision)
{
    if (k_uptime_get() < fota_next_offer_poll_ms || !fota_boot_confirmation_done ||
        provision->trial_only || !provision->identity_auth ||
        !provision->send_enabled || !atomic_get(&usb_powered) ||
        !atomic_get(&fota_health_ready) || !atomic_get(&power_upload_allowed)) return 0;

    /* Check for newly activated offers during existing LTE bursts. A missing
     * offer or bounded failed attempt must not disable future remote updates
     * until the device reboots. */
    fota_next_offer_poll_ms = k_uptime_get() + FOTA_OFFER_POLL_INTERVAL_MS;

    if (!fota_initialized) {
        const gl_secure_fota_config config = {
            .policy = {
                .boot_chain_trusted = IS_ENABLED(CONFIG_GEOLOGKIT_FOTA_BOOT_CHAIN_AUDITED),
                .independent_release_key_present = false,
            },
            .api_host = CONFIG_GEOLOGKIT_FOTA_API_HOST,
            .tls_security_tag = (int)provision->ca_sec_tag,
            .status_callback = fota_status_changed,
        };
        int init_rc = gl_secure_fota_init(&config);
        if (init_rc) return init_rc;
        fota_initialized = true;
    }

    static const char body[] = "{}";
    const struct gl_lte_request request = {
        .device_uuid = provision->device_uuid,
        .bearer_token = provision->bearer_token,
        .ca_sec_tag = (int)provision->ca_sec_tag,
        .batch_json = body,
        .batch_len = sizeof(body) - 1u,
        .profile = GL_LTE_PROFILE_LTEM,
        .operation_budget_ms = 25000u,
        .allow_network_attach = false,
        .keep_gnss_active = true,
        .api_path = GL_LTE_API_FOTA_OFFER,
        .identity_auth = true,
    };
    int rc = gl_lte_transport_post(&request, &uplink_workspace.response);
    if (rc) return rc;
    if (uplink_workspace.response.http_status == 404) return 0;
    if (uplink_workspace.response.http_status != 200 || uplink_workspace.response.body_len != GL_FOTA_MANIFEST_WIRE_SIZE) {
        return -EPROTO;
    }
    int64_t now_ms = 0;
    if (!date_time_is_valid() || date_time_now(&now_ms) != 0 || now_ms < EPOCH_2020_MS)
        return -ETIME;
    uint32_t running_version = 0;
    rc = gl_secure_fota_running_version_get(&running_version);
    if (rc) return rc;

    k_sem_reset(&fota_state_sem);
    rc = gl_secure_fota_start((const uint8_t *)uplink_workspace.response.body,
                              (uint64_t)now_ms / 1000u, running_version,
                              atomic_get(&usb_powered) != 0);
    if (rc) return rc;
    printk("GEOLOGKIT_FOTA {\"status\":\"download_started\"}\n");
    int64_t deadline = k_uptime_get() + FOTA_DOWNLOAD_TIMEOUT_MS;
    while (k_uptime_get() < deadline) {
        gl_fota_state state = gl_secure_fota_state_get();
        if (state == GL_FOTA_REBOOT_PENDING) {
            printk("GEOLOGKIT_FOTA {\"status\":\"scheduled_reboot\"}\n");
            sys_reboot(SYS_REBOOT_COLD);
            return 0;
        }
        if (state == GL_FOTA_IDLE) break;
        if (!atomic_get(&usb_powered) || !atomic_get(&power_upload_allowed) ||
            !gl_provision_is_started()) {
            (void)fota_download_cancel();
            return -ECANCELED;
        }
        (void)k_sem_take(&fota_state_sem, K_SECONDS(1));
    }
    if (gl_secure_fota_state_get() == GL_FOTA_DOWNLOADING) {
        (void)fota_download_cancel();
        printk("GEOLOGKIT_FOTA {\"status\":\"download_timeout\"}\n");
        return -ETIMEDOUT;
    }
    return -EIO;
}
#endif

void gl_autonomous_set_power_policy(uint32_t upload_interval_seconds, bool upload_allowed,
                                    bool usb, bool allow_battery_catchup,
                                    bool long_stationary)
{
    if (upload_interval_seconds >= 60U && upload_interval_seconds <= 3600U)
        atomic_set(&power_upload_interval, (atomic_val_t)upload_interval_seconds);
    atomic_set(&power_upload_allowed, upload_allowed ? 1 : 0);
    atomic_set(&usb_powered, usb ? 1 : 0);
    atomic_set(&battery_catchup_allowed, allow_battery_catchup ? 1 : 0);
    atomic_set(&power_long_stationary, long_stationary ? 1 : 0);
}

void gl_autonomous_note_gnss_result(bool valid)
{
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
    uint64_t now_s = (uint64_t)k_uptime_get() / 1000U + 1U;
    k_spinlock_key_t key = k_spin_lock(&gnss_failure_lock);
    if (valid) {
        first_gnss_failure_s = 0;
        last_gnss_failure_s = 0;
    } else {
        if (!last_gnss_failure_s || now_s - last_gnss_failure_s > GL_AGNSS_FAILURE_FRESHNESS_S)
            first_gnss_failure_s = now_s;
        last_gnss_failure_s = now_s;
    }
    k_spin_unlock(&gnss_failure_lock, key);
#endif
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
    atomic_set(&gnss_needs_fallback, valid ? 0 : 1);
#else
    ARG_UNUSED(valid);
#endif
}

bool gl_autonomous_take_groundfix(gl_location *location)
{
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
    if (k_msgq_get(&groundfix_results, location, K_NO_WAIT) != 0) return false;
    return atomic_get(&gnss_needs_fallback) != 0;
#else
    ARG_UNUSED(location);
    return false;
#endif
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
    k_mutex_lock(&network_lock, K_FOREVER);
    /* A modem measurement is useful until the next normal uplink interval.
     * Offline samples retain the profile/counters and omit stale radio data. */
    if (network_sample_ms && k_uptime_get() - network_sample_ms <= 600000) {
        health->network = last_network;
        last_network.has_attach_ms = false;
    } else {
        health->network.profile_id = last_network.profile_id;
    }
    health->network.has_session_failures = last_network.profile_id != NULL;
    health->network.session_failures_total = network_failures;
    health->network.has_byte_totals = last_network.profile_id != NULL;
    health->network.uplink_tx_bytes_total = network_tx_bytes;
    health->network.uplink_rx_bytes_total = network_rx_bytes;
    k_mutex_unlock(&network_lock);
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
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
    struct gl_nrf_cloud_agnss_stats stats;
    gl_nrf_cloud_agnss_stats_get(&stats);
    health->has_gnss_assistance = true;
    health->gnss_assistance.agnss_enabled = true;
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_PGPS)
    health->gnss_assistance.pgps_enabled = true;
    struct gl_nrf_cloud_pgps_stats pgps;
    gl_nrf_cloud_pgps_stats_get(&pgps);
    static const char *const pgps_stages[] = {
        "idle", "init", "request", "jwt", "rest", "process", "ready", "stored",
        "inject", "grant", "ledger", "ledger_reserve", "ledger_report",
        "ledger_reconcile", "ledger_ack"
    };
    health->gnss_assistance.has_pgps = true;
    health->gnss_assistance.pgps.stage = pgps_stages[(unsigned int)pgps.stage <= GL_PGPS_LEDGER_ACK ? pgps.stage : GL_PGPS_IDLE];
    health->gnss_assistance.pgps.code = pgps.code;
    health->gnss_assistance.pgps.cache_ready = pgps.cache_ready;
    health->gnss_assistance.pgps.fill_started = pgps.fill_started;
    health->gnss_assistance.pgps.fill_stored = pgps.fill_stored;
    health->gnss_assistance.pgps.fill_failed = pgps.fill_failed;
    health->gnss_assistance.pgps.inject_applied = pgps.inject_applied;
    health->gnss_assistance.pgps.inject_failed = pgps.inject_failed;
    health->gnss_assistance.pgps.http_status = pgps.http_status;
    health->gnss_assistance.pgps.ledger_http_status = pgps.ledger_http_status;
    health->gnss_assistance.pgps.response_bytes = pgps.response_bytes;
    health->gnss_assistance.pgps.has_http_status = pgps.has_http_status;
    health->gnss_assistance.pgps.has_response_bytes = pgps.has_response_bytes;
    health->gnss_assistance.pgps.has_ledger_http_status = pgps.has_ledger_http_status;
#endif
    health->gnss_assistance.events = stats.events;
    health->gnss_assistance.read_errors = stats.read_errors;
    health->gnss_assistance.queued = stats.queued;
    health->gnss_assistance.queue_drops = stats.queue_drops;
    health->gnss_assistance.expiry_checks = stats.expiry_checks;
    health->gnss_assistance.expiry_errors = stats.expiry_errors;
    health->gnss_assistance.expiry_requests = stats.expiry_requests;
    health->gnss_assistance.provider_started = (uint32_t)atomic_get(&agnss_provider_started);
    health->gnss_assistance.assistance_applied = (uint32_t)atomic_get(&agnss_assistance_applied);
    health->gnss_assistance.provider_uncertain = (uint32_t)atomic_get(&agnss_provider_uncertain);
#else
    health->has_gnss_assistance = true;
#endif
}

/* Preserve the CRC-checked bytes of each individual observation while the
 * queue visitor walks a single ordered snapshot of the oldest entries. */
static int append_upload_batch(const struct gl_telemetry_batch *item, void *context)
{
    size_t *offset = context;
    bool first = upload_batch_count == 0;
    const char *records = strstr(item->payload, "\"records\":[");
    if (!records || item->payload_len < 2 ||
        strcmp(item->payload + item->payload_len - 2, "]}") != 0) return -EBADMSG;
    records += sizeof("\"records\":[") - 1;
    const char *end = item->payload + item->payload_len - 2;
    const char *begin = first ? item->payload : records;
    if (records >= end || begin >= end) return -EBADMSG;
    size_t fragment_len = (size_t)(end - begin);
    if (fragment_len + !first + UPLOAD_METADATA_RESERVE > sizeof(upload_payload) - *offset ||
        item->record_count > UPLOAD_RECORD_MAX - upload_record_count) return first ? -EMSGSIZE : 1;
    if (!first) upload_payload[(*offset)++] = ',';
    memcpy(upload_payload + *offset, begin, fragment_len);
    *offset += fragment_len;
    upload_batches[upload_batch_count].sequence = item->queue_sequence;
    strcpy(upload_batches[upload_batch_count].batch_id, item->id);
    ++upload_batch_count;
    for (size_t j = 0; j < item->record_count; ++j)
        strcpy(upload_record_ids[upload_record_count++], item->record_ids[j]);
    return 0;
}

/* Upload metadata is independent of the immutable, persisted observations. */
static int make_upload_payload(const struct gl_provision_snapshot *provision, size_t *length)
{
    upload_batch_count = 0;
    upload_record_count = 0;
    size_t offset = 0;
    int rc;
    if (provision->trial_only) {
        /* A transport response may have reused the workspace since peek_next. */
        rc = gl_telemetry_queue_peek_run(&trial_queue, provision->test_run_id,
                                         &uplink_workspace.pending_batch);
        if (!rc) rc = append_upload_batch(&uplink_workspace.pending_batch, &offset);
    } else rc = gl_telemetry_queue_visit_oldest(&queue, UPLOAD_BATCH_MAX, &uplink_workspace.pending_batch,
                                            append_upload_batch, &offset);
    if (rc < 0) return rc;
    if (!upload_batch_count) return -ENOENT;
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
        return gl_telemetry_queue_peek_run(&trial_queue, provision->test_run_id, &uplink_workspace.pending_batch);
    return gl_telemetry_queue_peek(&queue, &uplink_workspace.pending_batch);
}

static int upload_one(const struct gl_provision_snapshot *provision, bool attach,
                      int64_t extra_deadline)
{
    if (!atomic_get(&power_upload_allowed)) return -EAGAIN;
    const int64_t prepare_start_ms = k_uptime_get();
    if (extra_deadline && ((!atomic_get(&usb_powered) && !atomic_get(&battery_catchup_allowed)) ||
        extra_deadline - prepare_start_ms < 1000)) return -EINTR;
    size_t upload_len;
    int rc = make_upload_payload(provision, &upload_len);
    /* Queue scratch is no longer live, including on preparation failure.
     * Keep the response stage/status clear until transport actually starts. */
    memset(&uplink_workspace.response, 0, sizeof(uplink_workspace.response));
    if (rc) return rc;
    printk("GEOLOGKIT_UPLINK {\"status\":\"payload_ready\",\"batches\":%u,\"bytes\":%u,\"prepare_ms\":%" PRId64 "}\n",
           (unsigned)upload_batch_count, (unsigned)upload_len, k_uptime_get() - prepare_start_ms);
    if (!atomic_get(&power_upload_allowed)) return -EAGAIN;
    uint32_t operation_budget = UPLOAD_OPERATION_BUDGET_MS;
    if (extra_deadline) {
        int64_t remaining = extra_deadline - k_uptime_get();
        if ((!atomic_get(&usb_powered) && !atomic_get(&battery_catchup_allowed)) || remaining < 1000)
            return -EINTR;
        if (remaining < operation_budget) operation_budget = (uint32_t)remaining;
    }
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
        .identity_auth = provision->identity_auth,
    };
    const int64_t transport_start_ms = k_uptime_get();
    rc = gl_lte_transport_post(&request, &uplink_workspace.response);
    const int64_t transport_end_ms = k_uptime_get();
    k_mutex_lock(&network_lock, K_FOREVER);
    /* Count completed telemetry HTTP payloads, excluding protocol overhead. */
    if (!rc) {
        network_tx_bytes += upload_len;
        network_rx_bytes += uplink_workspace.response.body_len;
    }
    if (attach) {
        last_network = (gl_network_data){0};
        last_network.profile_id = provision->trial_only ? "onomondo_trial" :
            provision->profile == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION ? "onomondo_production" : "soracom_air_jp";
        last_network.rat = uplink_workspace.response.serving_rat == GL_LTE_RAT_LTEM ? "lte-m" :
            uplink_workspace.response.serving_rat == GL_LTE_RAT_NBIOT ? "nb-iot" : NULL;
        memcpy(last_network.serving_plmn, uplink_workspace.response.serving_plmn, sizeof last_network.serving_plmn);
        last_network.has_rsrp = uplink_workspace.response.has_rsrp;
        last_network.rsrp_dbm = uplink_workspace.response.rsrp_dbm;
        last_network.has_rsrq = uplink_workspace.response.has_rsrq;
        last_network.rsrq_db = uplink_workspace.response.rsrq_db;
        last_network.has_snr = uplink_workspace.response.has_snr;
        last_network.snr_db = uplink_workspace.response.snr_db;
        last_network.has_roaming = uplink_workspace.response.registration == GL_LTE_REGISTRATION_HOME ||
            uplink_workspace.response.registration == GL_LTE_REGISTRATION_ROAMING;
        last_network.roaming = uplink_workspace.response.registration == GL_LTE_REGISTRATION_ROAMING;
        last_network.has_attach_ms = uplink_workspace.response.attach_duration_ms > 0 && last_network.has_roaming;
        last_network.attach_ms = uplink_workspace.response.attach_duration_ms;
        if ((rc || uplink_workspace.response.http_status != 200) && network_failures < UINT32_MAX) network_failures++;
        network_sample_ms = k_uptime_get();
    }
    k_mutex_unlock(&network_lock);
    printk("GEOLOGKIT_LTE {\"stage\":%d,\"code\":%d,\"registration\":%d,\"rat\":%d,\"attach_ms\":%u,\"http\":%d,\"transport_ms\":%" PRId64 "}\n",
           uplink_workspace.response.stage, rc, uplink_workspace.response.registration, uplink_workspace.response.serving_rat,
           uplink_workspace.response.attach_duration_ms, uplink_workspace.response.http_status, transport_end_ms - transport_start_ms);
    if (rc) return rc;
    if (uplink_workspace.response.http_status != 200) return -EPROTO;
    const char *record_ids[UPLOAD_RECORD_MAX];
    for (size_t i = 0; i < upload_record_count; ++i) record_ids[i] = upload_record_ids[i];
    uint64_t acknowledged_time = 0;
    rc = gl_telemetry_ack_validate(uplink_workspace.response.body, uplink_workspace.response.body_len, upload_batches[0].batch_id,
                                   record_ids, upload_record_count, &acknowledged_time);
    if (rc) return rc;
    if (acknowledged_time >= EPOCH_2020_MS && acknowledged_time < UINT64_C(4102444800000)) {
        k_mutex_lock(&clock_lock, K_FOREVER);
        server_time_ms = acknowledged_time;
        server_time_uptime_ms = k_uptime_get();
        k_mutex_unlock(&clock_lock);
        int time_rc = sync_sdk_clock(acknowledged_time, "https_ack", 120000);
        if (time_rc && time_rc != -EAGAIN)
            printk("GEOLOGKIT_TIME {\"status\":\"ack_clock_sync\",\"code\":%d}\n", time_rc);
    }
    const int64_t retire_start_ms = k_uptime_get();
    if (provision->trial_only) {
        rc = gl_telemetry_queue_ack_run(&trial_queue, provision->test_run_id,
                                       upload_batches[0].sequence, upload_batches[0].batch_id);
    } else {
        uint32_t sequences[UPLOAD_BATCH_MAX];
        const char *batch_ids[UPLOAD_BATCH_MAX];
        for (size_t i = 0; i < upload_batch_count; ++i) {
            sequences[i] = upload_batches[i].sequence;
            batch_ids[i] = upload_batches[i].batch_id;
        }
        rc = gl_telemetry_queue_ack_many(&queue, sequences, batch_ids, upload_batch_count);
    }
    if (rc) return rc;
    const int64_t retire_end_ms = k_uptime_get();
    printk("GEOLOGKIT_UPLINK {\"status\":\"acknowledged\",\"records\":%u,\"batches\":%u,\"ack_ms\":%" PRId64 ",\"retire_ms\":%" PRId64 "}\n",
           (unsigned)upload_record_count, (unsigned)upload_batch_count,
           retire_end_ms - transport_end_ms, retire_end_ms - retire_start_ms);
    return 0;
}

#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
struct identity_enrollment_ack {
    bool ok;
    uint32_t key_version;
    char auth_method[24];
};
static const struct json_obj_descr identity_ack_descr[] = {
    JSON_OBJ_DESCR_PRIM(struct identity_enrollment_ack, ok, JSON_TOK_TRUE),
    JSON_OBJ_DESCR_PRIM(struct identity_enrollment_ack, key_version, JSON_TOK_UINT),
    JSON_OBJ_DESCR_PRIM(struct identity_enrollment_ack, auth_method, JSON_TOK_STRING_BUF),
};

static void enroll_identity(const struct gl_provision_snapshot *provision)
{
    if (!provision->identity_pending || provision->identity_auth || provision->trial_only ||
        !gl_provision_is_started()) return;
    uint8_t public_der[GL_DEVICE_IDENTITY_PUBLIC_DER_MAX];
    size_t der_len = 0;
    char public_key[180], nonce[33], audience[80];
    char proof[GL_DEVICE_IDENTITY_JWT_MAX + 1] = {0};
    char body[1500] = {0};
    int rc = gl_provision_identity_public_der(public_der, sizeof(public_der), &der_len);
    if (!rc) rc = gl_device_identity_base64url(public_der, der_len, public_key, sizeof(public_key));
    if (!rc) rc = gl_device_identity_nonce(nonce);
    if (!rc) {
        int len = snprintf(audience, sizeof(audience), "geologkit:identity:%s", nonce);
        if (len < 0 || (size_t)len >= sizeof(audience)) rc = -EMSGSIZE;
    }
    if (!rc) rc = gl_device_identity_jwt_generate(provision->device_uuid, audience, 120, proof, sizeof(proof));
    int body_len = 0;
    if (!rc) {
        body_len = snprintf(body, sizeof(body),
            "{\"public_key_spki_b64url\":\"%s\",\"proof_nonce\":\"%s\",\"proof_jwt\":\"%s\"}",
            public_key, nonce, proof);
        if (body_len < 0 || (size_t)body_len >= sizeof(body)) rc = -EMSGSIZE;
    }
    memset(proof, 0, sizeof(proof));
    if (!rc) {
        const struct gl_lte_request request = {
            .device_uuid = provision->device_uuid, .bearer_token = provision->bearer_token,
            .ca_sec_tag = (int)provision->ca_sec_tag, .batch_json = body, .batch_len = (size_t)body_len,
            .profile = GL_LTE_PROFILE_LTEM, .operation_budget_ms = 25000,
            .allow_network_attach = false, .keep_gnss_active = true, .api_path = GL_LTE_API_IDENTITY,
        };
        rc = gl_lte_transport_post(&request, &uplink_workspace.response);
        if (!rc && uplink_workspace.response.http_status != 200 && uplink_workspace.response.http_status != 201) rc = -EACCES;
        if (!rc) {
            struct identity_enrollment_ack ack = {0};
            int64_t fields = json_obj_parse(uplink_workspace.response.body, uplink_workspace.response.body_len, identity_ack_descr,
                                             ARRAY_SIZE(identity_ack_descr), &ack);
            if (fields != ((INT64_C(1) << ARRAY_SIZE(identity_ack_descr)) - 1) ||
                !ack.ok || !ack.key_version || strcmp(ack.auth_method, "modem_es256")) rc = -EBADMSG;
        }
    }
    memset(body, 0, sizeof(body));
    if (!rc) rc = gl_provision_identity_activate();
    printk("GEOLOGKIT_IDENTITY {\"status\":\"enrollment\",\"code\":%d}\n", rc);
}
#endif

#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
struct grant_wire {
    char device_id[GL_CUB_DEVICE_ID_MAX + 1];
    char period_id[GL_CUB_PERIOD_ID_MAX + 1];
    char grant_id[GL_CUB_GRANT_ID_MAX + 1];
    char meter[16];
    uint32_t version, max_allocation, max_per_day, fallback_cooldown_s;
    uint64_t issued_at_utc_s, expires_at_utc_s;
    bool warn_only;
};
static const struct json_obj_descr grant_descr[] = {
    JSON_OBJ_DESCR_PRIM(struct grant_wire, device_id, JSON_TOK_STRING_BUF),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, period_id, JSON_TOK_STRING_BUF),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, grant_id, JSON_TOK_STRING_BUF),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, meter, JSON_TOK_STRING_BUF),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, version, JSON_TOK_UINT),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, issued_at_utc_s, JSON_TOK_UINT64),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, expires_at_utc_s, JSON_TOK_UINT64),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, max_allocation, JSON_TOK_UINT),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, max_per_day, JSON_TOK_UINT),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, fallback_cooldown_s, JSON_TOK_UINT),
    JSON_OBJ_DESCR_PRIM(struct grant_wire, warn_only, JSON_TOK_TRUE),
};

static bool safe_cloud_id(const char *value, size_t size)
{
    size_t n = strnlen(value, size);
    if (!n || n == size) return false;
    for (size_t i = 0; i < n; ++i) {
        char c = value[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == ':')) return false;
    }
    return true;
}

static int cloud_post(const struct gl_provision_snapshot *provision,
                      enum gl_lte_api_path api_path, const char *body)
{
    uplink_workspace.response.http_status = 0;
    if (!gl_provision_is_started() || !atomic_get(&power_upload_allowed) || provision->trial_only)
        return -ECANCELED;
    const struct gl_lte_request request = {
        .device_uuid = provision->device_uuid,
        .bearer_token = provision->bearer_token,
        .ca_sec_tag = (int)provision->ca_sec_tag,
        .batch_json = body,
        .batch_len = strlen(body),
        .profile = GL_LTE_PROFILE_LTEM,
        .operation_budget_ms = 20000,
        .allow_network_attach = false,
        .keep_gnss_active = true,
        .api_path = api_path,
        .identity_auth = provision->identity_auth,
    };
    int rc = gl_lte_transport_post(&request, &uplink_workspace.response);
    if (rc) return rc;
    return (uplink_workspace.response.http_status == 200 || uplink_workspace.response.http_status == 201) ? 0 : -EACCES;
}

static int fetch_cloud_grant(const struct gl_provision_snapshot *provision,
			     enum gl_cub_meter meter, const char *meter_name,
			     uint64_t utc_s)
{
	char body[48];
	int body_len = snprintf(body, sizeof(body), "{\"meter\":\"%s\"}", meter_name);
	if (body_len < 0 || (size_t)body_len >= sizeof(body)) return -EMSGSIZE;
	int rc = cloud_post(provision, GL_LTE_API_CLOUD_BUDGET, body);
    if (rc) return rc;
    struct grant_wire wire = {0};
    int64_t fields = json_obj_parse(uplink_workspace.response.body, uplink_workspace.response.body_len, grant_descr, ARRAY_SIZE(grant_descr), &wire);
    if (fields != ((INT64_C(1) << ARRAY_SIZE(grant_descr)) - 1) ||
	    strcmp(wire.device_id, provision->device_uuid) || strcmp(wire.meter, meter_name) ||
        !safe_cloud_id(wire.grant_id, sizeof(wire.grant_id)) || !safe_cloud_id(wire.period_id, sizeof(wire.period_id)))
        return -EBADMSG;
    struct gl_cub_grant grant = {
		.meter = meter, .version = wire.version,
        .issued_at_utc_s = wire.issued_at_utc_s, .expires_at_utc_s = wire.expires_at_utc_s,
        .max_allocation = wire.max_allocation, .max_per_day = wire.max_per_day,
        .fallback_cooldown_s = wire.fallback_cooldown_s, .warn_only = wire.warn_only,
    };
    strcpy(grant.device_id, wire.device_id);
    strcpy(grant.period_id, wire.period_id);
    strcpy(grant.grant_id, wire.grant_id);
    int64_t now_ms;
    if (!date_time_is_valid() || date_time_now(&now_ms) || now_ms < EPOCH_2020_MS ||
        (uint64_t)now_ms / 1000U < utc_s) return -ETIME;
    utc_s = (uint64_t)now_ms / 1000U;
    return gl_cloud_store_install(&grant, utc_s);
}

struct attempt_wire {
    char grant_id[GL_CUB_GRANT_ID_MAX + 1];
    char request_id[GL_CUB_ATTEMPT_ID_MAX + 1];
    char status[20];
};
struct cloud_error_wire { char code[32]; };
static const struct json_obj_descr attempt_descr[] = {
    JSON_OBJ_DESCR_PRIM(struct attempt_wire, grant_id, JSON_TOK_STRING_BUF),
    JSON_OBJ_DESCR_PRIM(struct attempt_wire, request_id, JSON_TOK_STRING_BUF),
    JSON_OBJ_DESCR_PRIM(struct attempt_wire, status, JSON_TOK_STRING_BUF),
};
static const struct json_obj_descr cloud_error_descr[] = {
	JSON_OBJ_DESCR_PRIM(struct cloud_error_wire, code, JSON_TOK_STRING_BUF),
};

static int report_cloud_attempt_ex(const struct gl_provision_snapshot *provision, const char *grant_id,
				   const char *request_id, const char *meter, const char *result,
				   bool *expired_reservation)
{
    uplink_workspace.response.http_status = 0;
	if (expired_reservation) *expired_reservation = false;
    if (!safe_cloud_id(grant_id, GL_CUB_GRANT_ID_MAX + 1) ||
	    !safe_cloud_id(request_id, GL_CUB_ATTEMPT_ID_MAX + 1) ||
	    !safe_cloud_id(meter, 16U)) return -EINVAL;
    char body[320];
    int len = snprintf(body, sizeof(body),
		"{\"grant_id\":\"%s\",\"request_id\":\"%s\",\"meter\":\"%s\",\"result\":\"%s\"}",
		grant_id, request_id, meter, result);
    if (len < 0 || (size_t)len >= sizeof(body)) return -EMSGSIZE;
    int rc = cloud_post(provision, GL_LTE_API_CLOUD_ATTEMPT, body);
    if (rc) {
		struct cloud_error_wire error = {0};
		int64_t fields = uplink_workspace.response.stage == GL_LTE_STAGE_COMPLETE &&
			uplink_workspace.response.http_status == 409 &&
			uplink_workspace.response.body_len > 0U ?
			json_obj_parse(uplink_workspace.response.body, uplink_workspace.response.body_len,
				       cloud_error_descr, ARRAY_SIZE(cloud_error_descr), &error) : 0;
		bool expired = fields == 1 && gl_cub_is_expired_reservation_response(
			uplink_workspace.response.http_status, error.code, result);
		if (expired_reservation) *expired_reservation = expired;
		printk("GEOLOGKIT_CLOUD_LEDGER {\"status\":\"http_error\",\"meter\":\"%s\",\"phase\":\"%s\",\"code\":%d,\"http\":%d,\"class\":\"%s\"}\n",
		       meter, result, rc, uplink_workspace.response.http_status,
		       expired ? "reservation_expired" : "request_error");
        return rc;
    }
    struct attempt_wire wire = {0};
    int64_t fields = json_obj_parse(uplink_workspace.response.body, uplink_workspace.response.body_len, attempt_descr, ARRAY_SIZE(attempt_descr), &wire);
    if (fields != ((INT64_C(1) << ARRAY_SIZE(attempt_descr)) - 1) ||
        strcmp(wire.grant_id, grant_id) || strcmp(wire.request_id, request_id)) return -EBADMSG;
    if (strcmp(wire.status, result) == 0) return 0;
    if (!strcmp(wire.status, "succeeded") || !strcmp(wire.status, "uncertain") ||
        !strcmp(wire.status, "failed") || !strcmp(wire.status, "reconciled")) return -EALREADY;
    return -EBADMSG;
}

static int report_cloud_attempt(const struct gl_provision_snapshot *provision, const char *grant_id,
				const char *request_id, const char *meter, const char *result)
{
	return report_cloud_attempt_ex(provision, grant_id, request_id, meter, result, NULL);
}

static int reconcile_pending_cloud_attempt(const struct gl_provision_snapshot *provision,
					    enum gl_cub_meter meter, const char *meter_name,
					    const struct gl_cub_meter_state *state,
					    bool *ack_failed)
{
	if (ack_failed) *ack_failed = false;
	uplink_workspace.response.http_status = 0;
	if (!state || !state->pending || strcmp(state->grant.device_id, provision->device_uuid))
		return -EINVAL;
	bool expired_reservation = false;
	int rc = report_cloud_attempt_ex(provision, state->grant.grant_id,
					 state->pending_attempt_id, meter_name, "reserved",
					 &expired_reservation);
	if (expired_reservation) {
		int ack_rc = gl_cloud_store_ack(meter, state->pending_attempt_id);
		if (ack_failed) *ack_failed = ack_rc != 0;
		printk("GEOLOGKIT_CLOUD_LEDGER {\"status\":\"expired_reservation_closed\",\"meter\":\"%s\",\"phase\":\"reserved\",\"ack\":%d}\n",
		       meter_name, ack_rc);
		return ack_rc;
	}
	if (!rc) rc = report_cloud_attempt(provision, state->grant.grant_id,
					   state->pending_attempt_id, meter_name, "uncertain");
	if (!rc || rc == -EALREADY) {
		int ack_rc = gl_cloud_store_ack(meter, state->pending_attempt_id);
		if (ack_failed) *ack_failed = ack_rc != 0;
		printk("GEOLOGKIT_CLOUD_LEDGER {\"status\":\"reconcile\",\"code\":%d,\"ack\":%d}\n",
		       rc, ack_rc);
		return ack_rc;
	}
	printk("GEOLOGKIT_CLOUD_LEDGER {\"status\":\"reconcile_error\",\"code\":%d,\"http\":%d}\n",
	       rc, uplink_workspace.response.http_status);
	return rc;
}

static bool groundfix_cooldown_active(const struct gl_cub_meter_state *meter,
				      uint64_t utc_s, uint32_t local_cooldown_s)
{
	bool long_stationary = atomic_get(&power_long_stationary) != 0;
	uint32_t cooldown_s = gl_cub_groundfix_cooldown_s(
		meter && meter->grant_valid ? meter->grant.fallback_cooldown_s : 0U,
		local_cooldown_s, long_stationary);
	if (meter && meter->last_groundfix_utc_s && utc_s >= meter->last_groundfix_utc_s &&
	    utc_s - meter->last_groundfix_utc_s < cooldown_s) return true;
	if (long_stationary && last_groundfix_uptime_ms != 0 &&
	    k_uptime_get() - last_groundfix_uptime_ms <
	    (int64_t)GL_CUB_LONG_STATIONARY_COOLDOWN_S * 1000) return true;
	return false;
}

static void try_groundfix(const struct gl_provision_snapshot *provision)
{
    int64_t utc_ms;
    if (!cloud_grant_ready || !date_time_is_valid() || date_time_now(&utc_ms) || utc_ms < EPOCH_2020_MS) return;
    uint64_t utc_s = (uint64_t)utc_ms / 1000U;
    const struct gl_cub_meter_state *meter = gl_cloud_store_meter(GL_CUB_METER_GROUNDFIX);
    if (meter && meter->pending) {
        /* After a reset or uncertain response, account for the attempt without replaying it. */
        if (strcmp(meter->grant.device_id, provision->device_uuid)) return;
		(void)reconcile_pending_cloud_attempt(provision, GL_CUB_METER_GROUNDFIX, "groundfix", meter, NULL);
        return;
    }
    if (!atomic_get(&gnss_needs_fallback) || !k_msgq_num_free_get(&groundfix_results)) return;
    uint32_t local_cooldown_s = 0U;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    struct gl_device_config local_config;
    gl_device_config_get(&local_config);
    local_cooldown_s = local_config.fallback_cooldown_s;
    int64_t now_ms = k_uptime_get();
    if (device_config_fallback_ms && now_ms - device_config_fallback_ms <
        (int64_t)local_config.fallback_cooldown_s * 1000) return;
#endif
    if (groundfix_cooldown_active(meter, utc_s, local_cooldown_s)) return;
    if (!meter || !meter->grant_valid || utc_s >= meter->grant.expires_at_utc_s ||
        meter->total_reserved >= meter->grant.max_allocation) {
		int rc = fetch_cloud_grant(provision, GL_CUB_METER_GROUNDFIX, "groundfix", utc_s);
        if (rc) { printk("GEOLOGKIT_GROUNDFIX {\"status\":\"grant_blocked\",\"code\":%d}\n", rc); return; }
        if (!date_time_is_valid() || date_time_now(&utc_ms) || utc_ms < EPOCH_2020_MS) return;
        utc_s = (uint64_t)utc_ms / 1000U;
    }
    meter = gl_cloud_store_meter(GL_CUB_METER_GROUNDFIX);
    if (!meter || strcmp(meter->grant.device_id, provision->device_uuid)) return;
    if (groundfix_cooldown_active(meter, utc_s, local_cooldown_s)) return;
    char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1];
    int rc = gl_cloud_store_reserve(GL_CUB_METER_GROUNDFIX, utc_s, attempt_id);
    if (rc) return;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    device_config_fallback_ms = k_uptime_get();
#endif
    meter = gl_cloud_store_meter(GL_CUB_METER_GROUNDFIX);
    /* Commit a device-scoped reservation to the organization ledger before SDK I/O. */
	bool expired_reservation = false;
	rc = report_cloud_attempt_ex(provision, meter->grant.grant_id, attempt_id,
				     "groundfix", "reserved", &expired_reservation);
	if (expired_reservation) {
		int ack_rc = gl_cloud_store_ack(GL_CUB_METER_GROUNDFIX, attempt_id);
		printk("GEOLOGKIT_CLOUD_LEDGER {\"status\":\"expired_reservation_closed\",\"meter\":\"groundfix\",\"phase\":\"reserved\",\"ack\":%d}\n",
		       ack_rc);
		return;
	}
    if (rc == -EALREADY) { (void)gl_cloud_store_ack(GL_CUB_METER_GROUNDFIX, attempt_id); return; }
    if (rc) return;
    if (!gl_provision_is_started() || !atomic_get(&power_upload_allowed)) return;
    last_groundfix_uptime_ms = k_uptime_get();
    gl_location fix;
    int fallback_rc = gl_location_fallback_request(&fix, attempt_id);
    if (fallback_rc == 0 || fallback_rc == -ENODATA || fallback_rc == -ETIMEDOUT)
        (void)k_msgq_put(&groundfix_results, &fix, K_NO_WAIT);
    rc = report_cloud_attempt(provision, meter->grant.grant_id, attempt_id, "groundfix",
			      fallback_rc == 0 ? "succeeded" : "uncertain");
    if (!rc || rc == -EALREADY) (void)gl_cloud_store_ack(GL_CUB_METER_GROUNDFIX, attempt_id);
    printk("GEOLOGKIT_GROUNDFIX {\"status\":\"result\",\"code\":%d,\"ledger\":%d}\n", fallback_rc, rc);
}

#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
static bool agnss_recovery_needed(void)
{
	uint64_t now_s = (uint64_t)k_uptime_get() / 1000U + 1U;
	k_spinlock_key_t key = k_spin_lock(&gnss_failure_lock);
	bool needed = gl_agnss_recovery_needed(now_s, first_gnss_failure_s, last_gnss_failure_s);
	k_spin_unlock(&gnss_failure_lock, key);
	return needed;
}

static bool try_agnss_assistance(const struct gl_provision_snapshot *provision)
{
	/* Leave modem requests queued until the authenticated cloud path, grant
	 * store, power policy, and wall clock are ready for a metered attempt. */
	if (!location_fallback_ready || !cloud_grant_ready || provision->trial_only ||
	    !atomic_get(&power_upload_allowed) || !date_time_is_valid()) return false;
	int64_t now_ms;
	if (date_time_now(&now_ms) || now_ms < EPOCH_2020_MS) return false;
	uint64_t utc_s = (uint64_t)now_ms / 1000U;
	const struct gl_cub_meter_state *meter = gl_cloud_store_meter(GL_CUB_METER_AGNSS);
	if (meter && meter->pending) {
		/* Reconcile interrupted requests even while the cooldown is active. */
		(void)reconcile_pending_cloud_attempt(provision, GL_CUB_METER_AGNSS, "agnss_pgnss", meter, NULL);
		return true;
	}
	struct nrf_modem_gnss_agnss_data_frame request;
	bool request_from_event = gl_nrf_cloud_agnss_take(&request);
	if (!request_from_event) {
		if (atomic_get(&power_long_stationary) && !atomic_get(&gnss_needs_fallback))
			return false;
		int expiry_rc = gl_nrf_cloud_agnss_expiry_request(&request);
		if (expiry_rc == -ENODATA) return false;
		if (expiry_rc) {
			printk("GEOLOGKIT_AGNSS {\"status\":\"expiry_check\",\"code\":%d}\n", expiry_rc);
			return false;
		}
	}
	printk("GEOLOGKIT_AGNSS {\"status\":\"request_ready\",\"source\":\"%s\",\"flags\":%u,\"systems\":%u}\n",
	       request_from_event ? "modem_event" : "modem_expiry", (unsigned)request.data_flags,
	       (unsigned)request.system_count);
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_PGPS)
	int pgps_rc = gl_nrf_cloud_pgps_apply_request(&request);
	if (!pgps_rc) {
		bool has_other_need = request.data_flags != 0;
		for (size_t i = 0; i < request.system_count; ++i)
			has_other_need = has_other_need || request.system[i].sv_mask_ephe ||
				request.system[i].sv_mask_alm;
		if (!has_other_need) return true;
	}
#endif
	uint64_t last_dispatch_s;
	int history_rc = gl_cloud_store_assistance_last(GL_ASSISTANCE_AGNSS, &last_dispatch_s);
	bool recovery = !atomic_get(&power_long_stationary) && agnss_recovery_needed();
	uint64_t interval_s = recovery ? GL_AGNSS_RECOVERY_INTERVAL_S : GL_AGNSS_INTERVAL_S;
	if (history_rc || !gl_assistance_interval_elapsed(utc_s, last_dispatch_s, interval_s)) {
		/* The modem's expiry information is checked again on the next
		 * session, so obsolete requests do not need to be replayed. */
		printk("GEOLOGKIT_AGNSS {\"status\":\"cooldown\",\"recovery\":%s,\"code\":%d}\n",
		       recovery ? "true" : "false", history_rc);
		return false;
	}
	if (!meter || !meter->grant_valid || utc_s >= meter->grant.expires_at_utc_s ||
	    meter->total_reserved >= meter->grant.max_allocation) {
		int rc = fetch_cloud_grant(provision, GL_CUB_METER_AGNSS, "agnss_pgnss", utc_s);
		if (rc) {
			printk("GEOLOGKIT_AGNSS {\"status\":\"grant_blocked\",\"code\":%d}\n", rc);
			return true;
		}
		if (!date_time_is_valid() || date_time_now(&now_ms) || now_ms < EPOCH_2020_MS) return true;
		utc_s = (uint64_t)now_ms / 1000U;
	}
	meter = gl_cloud_store_meter(GL_CUB_METER_AGNSS);
	if (!meter || strcmp(meter->grant.device_id, provision->device_uuid)) return true;
	struct gl_nrf_cloud_agnss_scratch scratch = {
		.response = uplink_workspace.response.body,
		.response_size = 2048U,
		.data = upload_payload,
		.data_size = 4096U,
		/* Keep preflight JWT outside the shared transport response, which is
		 * overwritten when the reserved attempt is reported before REST I/O. */
		.jwt = upload_payload + 4096U,
		.jwt_size = 600U,
	};
	int rc = gl_nrf_cloud_agnss_prepare(&request, &scratch);
	if (rc) {
		printk("GEOLOGKIT_AGNSS {\"status\":\"preflight_error\",\"code\":%d}\n", rc);
		return true;
	}
	char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1];
	rc = gl_cloud_store_reserve(GL_CUB_METER_AGNSS, utc_s, attempt_id);
	if (rc) {
		gl_nrf_cloud_agnss_cancel();
		printk("GEOLOGKIT_AGNSS {\"status\":\"reservation_blocked\",\"code\":%d}\n", rc);
		return true;
	}
	meter = gl_cloud_store_meter(GL_CUB_METER_AGNSS);
	rc = report_cloud_attempt(provision, meter->grant.grant_id, attempt_id,
				  "agnss_pgnss", "reserved");
	if (rc) {
		gl_nrf_cloud_agnss_cancel();
		printk("GEOLOGKIT_AGNSS {\"status\":\"ledger_blocked\",\"code\":%d}\n", rc);
		return true;
	}
	/* Persist before contacting nRF Cloud, including interrupted attempts. */
	int provider_rc = gl_cloud_store_assistance_mark(GL_ASSISTANCE_AGNSS, utc_s);
	if (provider_rc) {
		gl_nrf_cloud_agnss_cancel();
	} else {
		atomic_inc(&agnss_provider_started);
		provider_rc = gl_nrf_cloud_agnss_process();
		if (provider_rc) atomic_inc(&agnss_provider_uncertain);
		else atomic_inc(&agnss_assistance_applied);
	}
	rc = report_cloud_attempt(provision, meter->grant.grant_id, attempt_id,
				  "agnss_pgnss", provider_rc ? "uncertain" : "succeeded");
	if (!rc || rc == -EALREADY) (void)gl_cloud_store_ack(GL_CUB_METER_AGNSS, attempt_id);
	printk("GEOLOGKIT_AGNSS {\"status\":\"%s\",\"code\":%d,\"ledger\":%d}\n",
	       provider_rc ? "uncertain" : "processed", provider_rc, rc);
	return true;
}

static void log_agnss_observability(void)
{
	struct gl_nrf_cloud_agnss_stats stats;
	gl_nrf_cloud_agnss_stats_get(&stats);
	printk("GEOLOGKIT_AGNSS {\"status\":\"request_stats\",\"events\":%u,\"read_errors\":%u,\"queued\":%u,\"queue_drops\":%u,\"expiry_checks\":%u,\"expiry_errors\":%u,\"expiry_requests\":%u}\n",
	       stats.events, stats.read_errors, stats.queued, stats.queue_drops,
	       stats.expiry_checks, stats.expiry_errors, stats.expiry_requests);
}
#endif
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_PGPS)
static bool try_pgps_cache_fill(const struct gl_provision_snapshot *provision)
{
	if (!location_fallback_ready || !cloud_grant_ready || provision->trial_only ||
	    !atomic_get(&power_upload_allowed)) return false;
	int64_t now_ms;
	if (!date_time_is_valid() || date_time_now(&now_ms) || now_ms < EPOCH_2020_MS) return false;
	uint64_t utc_s = (uint64_t)now_ms / 1000U;
	if (!gl_nrf_cloud_pgps_needs_fill()) return false;
	uint64_t last_dispatch_s;
	int history_rc = gl_cloud_store_assistance_last(GL_ASSISTANCE_PGPS, &last_dispatch_s);
	if (history_rc || !gl_assistance_interval_elapsed(utc_s, last_dispatch_s, GL_PGPS_RETRY_INTERVAL_S))
		return false;
	int prepare_rc = gl_nrf_cloud_pgps_prepare_request();
	if (prepare_rc) {
		if (prepare_rc != -EALREADY && prepare_rc != -ENODATA)
			printk("GEOLOGKIT_PGPS {\"status\":\"prepare_error\",\"code\":%d}\n", prepare_rc);
		return false;
	}
	gl_nrf_cloud_pgps_note_ledger_http(0);
	const struct gl_cub_meter_state *meter = gl_cloud_store_meter(GL_CUB_METER_AGNSS);
	if (meter && meter->pending) {
		bool ack_failed;
		int rc = reconcile_pending_cloud_attempt(provision, GL_CUB_METER_AGNSS, "agnss_pgnss", meter, &ack_failed);
		gl_nrf_cloud_pgps_note_ledger_http(uplink_workspace.response.http_status);
		gl_nrf_cloud_pgps_note_stage(ack_failed ? GL_PGPS_LEDGER_ACK : GL_PGPS_LEDGER_RECONCILE, rc);
		return true;
	}
	if (!meter || !meter->grant_valid || utc_s >= meter->grant.expires_at_utc_s ||
	    meter->total_reserved >= meter->grant.max_allocation) {
		int rc = fetch_cloud_grant(provision, GL_CUB_METER_AGNSS, "agnss_pgnss", utc_s);
		if (rc) {
			gl_nrf_cloud_pgps_note_stage(GL_PGPS_GRANT, rc);
			printk("GEOLOGKIT_PGPS {\"status\":\"grant_blocked\",\"code\":%d}\n", rc);
			return true;
		}
		if (!date_time_is_valid() || date_time_now(&now_ms) || now_ms < EPOCH_2020_MS) return true;
		utc_s = (uint64_t)now_ms / 1000U;
	}
	meter = gl_cloud_store_meter(GL_CUB_METER_AGNSS);
	if (!meter || strcmp(meter->grant.device_id, provision->device_uuid)) return true;
	char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1];
	int rc = gl_cloud_store_reserve(GL_CUB_METER_AGNSS, utc_s, attempt_id);
	if (rc) {
		gl_nrf_cloud_pgps_note_stage(GL_PGPS_LEDGER_RESERVE, rc);
		printk("GEOLOGKIT_PGPS {\"status\":\"ledger_reserve_error\",\"code\":%d}\n", rc);
		return true;
	}
	meter = gl_cloud_store_meter(GL_CUB_METER_AGNSS);
	rc = report_cloud_attempt(provision, meter->grant.grant_id, attempt_id,
				  "agnss_pgnss", "reserved");
	gl_nrf_cloud_pgps_note_ledger_http(uplink_workspace.response.http_status);
	if (rc) {
		if (rc == -EALREADY) {
			int ack_rc = gl_cloud_store_ack(GL_CUB_METER_AGNSS, attempt_id);
			gl_nrf_cloud_pgps_note_stage(GL_PGPS_LEDGER_ACK, ack_rc);
		} else {
			gl_nrf_cloud_pgps_note_stage(GL_PGPS_LEDGER_REPORT, rc);
		}
		return true;
	}
	struct gl_nrf_cloud_pgps_scratch scratch = {
		.response = uplink_workspace.response.body,
		.response_size = sizeof(uplink_workspace.response.body),
		.jwt = upload_payload + 4096U,
		.jwt_size = 600U,
	};
	int provider_rc = gl_cloud_store_assistance_mark(GL_ASSISTANCE_PGPS, utc_s);
	if (!provider_rc) provider_rc = gl_nrf_cloud_pgps_fill(&scratch);
	rc = report_cloud_attempt(provision, meter->grant.grant_id, attempt_id,
				  "agnss_pgnss", provider_rc ? "uncertain" : "succeeded");
	gl_nrf_cloud_pgps_note_ledger_http(uplink_workspace.response.http_status);
	if (!provider_rc && rc && rc != -EALREADY) gl_nrf_cloud_pgps_note_stage(GL_PGPS_LEDGER_REPORT, rc);
	if (!rc || rc == -EALREADY) {
		int ack_rc = gl_cloud_store_ack(GL_CUB_METER_AGNSS, attempt_id);
		if (ack_rc) {
			if (!provider_rc) gl_nrf_cloud_pgps_note_stage(GL_PGPS_LEDGER_ACK, ack_rc);
			printk("GEOLOGKIT_PGPS {\"status\":\"ledger_ack_error\",\"code\":%d}\n", ack_rc);
		}
	}
	printk("GEOLOGKIT_PGPS {\"status\":\"%s\",\"code\":%d,\"ledger\":%d}\n",
	       provider_rc ? "uncertain" : "stored", provider_rc, rc);
	return true;
}
#endif
#endif

static int start_modem(void)
{
    int rc = nrf_modem_lib_init();
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
    if (!rc) {
        int fallback_rc = gl_location_fallback_init(PM_GEOLOGKIT_LOCATION_BUDGET_ID);
        location_fallback_ready = fallback_rc == 0;
        cloud_grant_ready = gl_cloud_store_init(PM_GEOLOGKIT_CLOUD_GRANT_ID) == 0;
        printk("GEOLOGKIT_GROUNDFIX {\"status\":\"init\",\"code\":%d}\n", fallback_rc);
    }
#endif
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_PGPS)
    if (!rc) {
        int pgps_rc = gl_nrf_cloud_pgps_init();
        printk("GEOLOGKIT_PGPS {\"status\":\"init\",\"code\":%d}\n", pgps_rc);
    }
#endif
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
    if (rc || !queue_ready || gl_provision_receiver_start() != 0) {
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
        if (gl_secure_fota_confirm_boot(0u, false) == -ECANCELED) {
            printk("GEOLOGKIT_FOTA {\"status\":\"startup_self_test_failed\"}\n");
            sys_reboot(SYS_REBOOT_COLD);
        }
#endif
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
        gl_status_led_set_condition(GL_STATUS_LED_ERROR, true);
#endif
        return;
    }
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
    fota_boot_confirmation_deadline_ms = k_uptime_get() + FOTA_BOOT_TEST_TIMEOUT_MS;
#endif
    uint32_t failures = 0;
    int64_t next_attempt = 0;
    int64_t last_dispatch_completed = 0;
    bool catchup_waiting = false;
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
    int64_t last_groundfix_dispatch = 0;
#endif
    bool retry_waiting = false;
    for (;;) {
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
        fota_candidate_self_test();
#endif
        struct gl_provision_snapshot provision;
        if (!gl_provision_is_started()) {
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
            gl_status_led_set_condition(GL_STATUS_LED_OFFLINE, true);
#endif
            finish_trial();
            next_attempt = 0;
            last_dispatch_completed = 0;
            retry_waiting = false;
            catchup_waiting = false;
            failures = 0;
            k_sleep(K_SECONDS(1));
            continue;
        }
        if (!atomic_get(&power_upload_allowed)) {
            k_sleep(K_SECONDS(1));
            continue;
        }
        gl_provision_set_busy(true);
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
        atomic_set(&power_sensitive_work, 1);
#endif
        rc = gl_provision_snapshot(&provision);
        if (!rc) rc = gl_telemetry_queue_bind_device(&queue, provision.device_uuid);
        if (!rc && provision.trial_only) {
            if (k_uptime_get() >= provision.trial_deadline_ms) rc = -ETIME;
            else rc = begin_trial(&provision);
        } else if (!rc) finish_trial();
        if (rc) goto stop;
        if (last_dispatch_completed) {
            uint32_t interval = (uint32_t)atomic_get(&power_upload_interval);
            if (catchup_waiting && !provision.trial_only)
                interval = gl_uplink_catchup_interval(interval, atomic_get(&usb_powered),
                    atomic_get(&battery_catchup_allowed));
            const int64_t policy_deadline = last_dispatch_completed + (int64_t)interval * 1000;
            if (!retry_waiting || (interval > UPLOAD_INTERVAL_SECONDS && policy_deadline > next_attempt))
                next_attempt = policy_deadline;
        }
        if (k_uptime_get() < next_attempt) goto idle;
        rc = peek_next(&provision);
        if (rc == -ENOENT) goto idle;
        if (!rc) printk("GEOLOGKIT_UPLINK {\"status\":\"verify_sim\"}\n");
        if (!rc) rc = gl_provision_verify_current_sim();
        if (rc == -EAGAIN) {
            /* Retain the active configuration when UICC access is temporarily unavailable. */
            retry_waiting = true;
            next_attempt = k_uptime_get() + 30000;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
            gl_status_led_set_condition(GL_STATUS_LED_OFFLINE, true);
#endif
            goto idle;
        }
        if (!rc) {
            printk("GEOLOGKIT_UPLINK {\"status\":\"configure_pdn\"}\n");
            rc = configure_pdn(&provision);
        }
        if (rc) goto stop;

        const unsigned normal_limit = provision.trial_only ? 1 : UPLOAD_BURST_MAX;
        unsigned limit = normal_limit;
        size_t queued_at_start = 0;
        if (!provision.trial_only && (atomic_get(&usb_powered) || atomic_get(&battery_catchup_allowed))) {
            if (gl_telemetry_queue_count(&queue, &queued_at_start) == 0 &&
                queued_at_start >= CATCHUP_QUEUE_THRESHOLD) {
                bool usb = atomic_get(&usb_powered);
                limit = gl_uplink_catchup_limit(normal_limit, usb, atomic_get(&battery_catchup_allowed));
                if (limit > normal_limit)
                    printk("GEOLOGKIT_UPLINK {\"status\":\"%s\",\"queued\":%u,\"max_requests\":%u}\n",
                           usb ? "usb_catchup" : "battery_catchup", (unsigned)queued_at_start, limit);
            }
        }
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
        gl_status_led_set_condition(GL_STATUS_LED_SENDING, true);
#endif
        int http_status = 0;
        uint32_t retry_after = 0;
        int64_t catchup_deadline = 0;
        for (unsigned sent = 0; sent < limit; ++sent) {
            if (!gl_provision_is_started() || !atomic_get(&power_upload_allowed)) break;
            if (sent >= normal_limit) {
                unsigned active_limit = gl_uplink_catchup_limit(normal_limit, atomic_get(&usb_powered),
                    atomic_get(&battery_catchup_allowed));
                if (sent >= active_limit) break;
                int64_t now = k_uptime_get();
                if (!catchup_deadline) catchup_deadline = now + CATCHUP_WINDOW_MS;
                int64_t remaining = catchup_deadline - now;
                if (remaining < 1000) break;
            }
            memset(&uplink_workspace.response, 0, sizeof(uplink_workspace.response));
            printk("GEOLOGKIT_UPLINK {\"status\":\"upload_begin\"}\n");
            rc = upload_one(&provision, sent == 0, catchup_deadline);
            http_status = uplink_workspace.response.http_status;
            retry_after = uplink_workspace.response.retry_after_s;
            /* The production visitor already selects the oldest prefix.
             * An empty queue before transport starts is a successful drain. */
            if (limit > normal_limit && sent > 0 && rc == -ENOENT && uplink_workspace.response.stage == GL_LTE_STAGE_NONE) {
                rc = 0;
                break;
            }
            if (catchup_deadline && rc == -EINTR && uplink_workspace.response.stage == GL_LTE_STAGE_NONE) {
                rc = 0;
                break;
            }
            if (rc) break;
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
            if (!provision.trial_only && provision.identity_auth && uplink_workspace.response.http_status == 200)
                atomic_set(&fota_authenticated_ack_ready, 1);
#endif
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
            /* Apply owner controls once during a successful LTE session, even
             * when a large backlog requires additional upload batches. */
            if (sent == 0 && !provision.trial_only && gl_provision_is_started() && atomic_get(&power_upload_allowed)) {
                int config_rc = gl_device_config_remote_sync(&provision, &uplink_workspace.response, active_boot_nonce);
                struct gl_device_config applied;
                gl_device_config_get(&applied);
                printk("GEOLOGKIT_CONFIG {\"status\":\"sync\",\"code\":%d,\"version\":%u}\n", config_rc, applied.applied_version);
                if (atomic_get(&power_upload_allowed) && gl_provision_is_started())
                    (void)gl_led_remote_sync(&provision, &uplink_workspace.response);
            }
#endif
            if (sent + 1 == limit) break;
            if (limit > normal_limit) continue;
            rc = peek_next(&provision);
            if (rc == -ENOENT) { rc = 0; break; }
            if (rc) break;
        }
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
        if (!rc && gl_provision_is_started() && atomic_get(&power_upload_allowed)) enroll_identity(&provision);
#endif
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
        fota_candidate_self_test();
        if (!rc && provision.identity_auth && !provision.trial_only &&
            atomic_get(&fota_authenticated_ack_ready)) {
            int fota_rc = fota_poll_and_download(&provision);
            printk("GEOLOGKIT_FOTA {\"status\":\"offer_poll\",\"code\":%d}\n", fota_rc);
        }
#endif
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
        bool assistance_requested = false;
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_PGPS)
        /* Cache refill is a separately reserved provider call. Do it first,
         * then service any real modem assistance request on a later session. */
        if (rc == 0 && !provision.trial_only && gl_provision_is_started() &&
            atomic_get(&power_upload_allowed))
            assistance_requested = try_pgps_cache_fill(&provision);
#endif
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
        if (!assistance_requested && rc == 0 && !provision.trial_only && gl_provision_is_started() &&
            atomic_get(&power_upload_allowed))
            assistance_requested = try_agnss_assistance(&provision);
        if (rc == 0) log_agnss_observability();
#endif
        if (!assistance_requested && rc == 0 && location_fallback_ready && !provision.trial_only &&
            atomic_get(&power_upload_allowed) && gl_provision_is_started() &&
            (!catchup_waiting || !last_groundfix_dispatch || k_uptime_get() - last_groundfix_dispatch >= (int64_t)UPLOAD_INTERVAL_SECONDS * 1000)) {
            try_groundfix(&provision);
            last_groundfix_dispatch = k_uptime_get();
        }
#endif
        if (date_time_is_valid() == false) (void)date_time_update_async(NULL);
        int mode_rc = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_DEACTIVATE_LTE);
        if (mode_rc) {
            printk("GEOLOGKIT_UPLINK {\"status\":\"deactivate_error\",\"code\":%d}\n", mode_rc);
            (void)lte_lc_func_mode_set(LTE_LC_FUNC_MODE_OFFLINE);
            atomic_set(&modem_ready, 0);
            rc = mode_rc;
            goto stop;
        }
        uint32_t wait_seconds = (uint32_t)atomic_get(&power_upload_interval);
        retry_waiting = rc != 0;
        catchup_waiting = false;
        if (rc) {
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
            gl_status_led_set_condition(GL_STATUS_LED_OFFLINE, true);
#endif
            printk("GEOLOGKIT_UPLINK {\"status\":\"retry_or_stop\",\"code\":%d,\"http\":%d}\n", rc, http_status);
            if (rc == -EDQUOT || rc == -ETIME || rc == -ECANCELED ||
                (http_status != 0 && http_status != 200 && gl_classify_http_status((unsigned)http_status) == GL_RETRY_PERMANENT)) goto stop;
            gl_retry retry = { .attempts = failures, .retry_after_s = retry_after };
            if (failures < 16u) ++failures;
            wait_seconds = gl_retry_delay(&retry, sys_rand32_get() % 11u);
        } else {
            failures = 0;
            size_t queued_after_dispatch = 0;
            bool usb_catchup = limit > normal_limit && atomic_get(&usb_powered) &&
                wait_seconds == UPLOAD_INTERVAL_SECONDS;
            bool battery_catchup = !provision.trial_only && !atomic_get(&usb_powered) &&
                atomic_get(&battery_catchup_allowed);
            if ((usb_catchup || battery_catchup) &&
                gl_telemetry_queue_count(&queue, &queued_after_dispatch) == 0 &&
                queued_after_dispatch >= CATCHUP_QUEUE_THRESHOLD) {
                catchup_waiting = true;
                wait_seconds = gl_uplink_catchup_interval(wait_seconds, usb_catchup, battery_catchup);
            }
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
            gl_status_led_set_condition(GL_STATUS_LED_OFFLINE, false);
#endif
        }
        if (provision.trial_only) {
            struct gl_telemetry_trial_status status;
            rc = gl_telemetry_queue_trial_status(&trial_queue, &status);
            if (rc || !status.active || status.dispatch_attempts >= GL_TQ_TRIAL_MAX_DISPATCHES) goto stop;
            if (wait_seconds < 60) wait_seconds = 60;
        }
        last_dispatch_completed = k_uptime_get();
        next_attempt = last_dispatch_completed + (int64_t)wait_seconds * 1000;
        goto idle;
stop:
        printk("GEOLOGKIT_UPLINK {\"status\":\"stopped\",\"code\":%d}\n", rc);
        gl_provision_stop();
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
        gl_status_led_set_condition(GL_STATUS_LED_OFFLINE, true);
#endif
        finish_trial();
idle:
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
        gl_status_led_set_condition(GL_STATUS_LED_SENDING, false);
#endif
        erase_snapshot(&provision);
        gl_provision_set_busy(false);
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
        atomic_set(&power_sensitive_work, fota_boot_confirmation_done ? 0 : 1);
#else
        atomic_set(&power_sensitive_work, 0);
#endif
#endif
        k_sleep(K_SECONDS(1));
    }
}

K_THREAD_DEFINE(geologkit_uplink_tid, 12288, uplink_worker, NULL, NULL, NULL, 8, 0, 0);
