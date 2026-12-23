#include "location_fallback.h"

#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK) && CONFIG_GEOLOGKIT_LOCATION_FALLBACK

#include <errno.h>
#include <math.h>
#include <string.h>
#include <time.h>

#include <date_time.h>
#include <modem/location.h>
#include <modem/lte_lc.h>
#include <modem/modem_key_mgmt.h>
#include <net/nrf_cloud_rest.h>
#include <zephyr/drivers/flash.h>
#include <zephyr/fs/nvs.h>
#include <zephyr/kernel.h>
#include <zephyr/storage/flash_map.h>
#include <zephyr/sys/byteorder.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/crc.h>
#include <zephyr/sys/printk.h>

#define GL_LF_RECORD_ID 0x4A10U
#define GL_LF_MAGIC 0x474C4631U /* GLF1 */
#define GL_LF_VERSION 1U
#define GL_LF_RECORD_SIZE 40U
#define GL_LF_CRC_OFFSET 36U
#define GL_LF_MIN_VALID_UTC_MS INT64_C(1577836800000) /* 2020-01-01 UTC */
#define GL_LF_COOLDOWN_MS INT64_C(900000)
#define GL_LF_REQUEST_TIMEOUT_MS 120000
#define GL_LF_WIFI_SCAN_TIMEOUT_MS 25000
#define GL_LF_CELL_SCAN_TIMEOUT_MS 25000
#define GL_LF_CELL_COUNT 5U

struct budget_state {
	int64_t last_utc_ms;
	int64_t last_request_utc_ms;
	uint32_t utc_day;
	uint16_t day_count;
	uint16_t month_count;
	uint32_t utc_month;
};

static struct nvs_fs budget_fs;
static const struct flash_area *budget_area;
static struct k_mutex request_lock;
static struct k_sem result_ready;

/* This private form avoids sharing mutable SDK event memory with the caller. */
static struct location_data last_location;
static const char *last_fulfilled_with;
static enum location_event_id last_event;
static atomic_t cloud_location_type = ATOMIC_INIT(LOCATION_TYPE__INVALID);

/* NCS's Location facade currently drops nRF Cloud's result.type. Capture the
 * value from its one existing REST response; this wrapper never issues a request. */
int __real_nrf_cloud_rest_location_get(
	struct nrf_cloud_rest_context *const rest_ctx,
	struct nrf_cloud_rest_location_request const *const request,
	struct nrf_cloud_location_result *const result);

int __wrap_nrf_cloud_rest_location_get(
	struct nrf_cloud_rest_context *const rest_ctx,
	struct nrf_cloud_rest_location_request const *const request,
	struct nrf_cloud_location_result *const result)
{
	int rc = __real_nrf_cloud_rest_location_get(rest_ctx, request, result);
	atomic_set(&cloud_location_type, rc == 0 && result ? result->type : LOCATION_TYPE__INVALID);
	return rc;
}

static const char *fulfilled_with_get(void)
{
	switch (atomic_set(&cloud_location_type, LOCATION_TYPE__INVALID)) {
	case LOCATION_TYPE_WIFI: return "wifi";
	case LOCATION_TYPE_SINGLE_CELL: return "scell";
	case LOCATION_TYPE_MULTI_CELL: return "mcell";
	default: return NULL;
	}
}
static bool initialized;
/* A caller-side timeout cannot prove that an in-flight REST worker stopped.
 * After cancellation, fail closed until reboot instead of risking late-result
 * attribution to a later request. */
static bool request_tainted;

static void budget_encode(const struct budget_state *state, uint8_t raw[GL_LF_RECORD_SIZE])
{
	memset(raw, 0, GL_LF_RECORD_SIZE);
	sys_put_le32(GL_LF_MAGIC, raw);
	sys_put_le16(GL_LF_VERSION, raw + 4);
	sys_put_le64((uint64_t)state->last_utc_ms, raw + 8);
	sys_put_le64((uint64_t)state->last_request_utc_ms, raw + 16);
	sys_put_le32(state->utc_day, raw + 24);
	sys_put_le16(state->day_count, raw + 28);
	sys_put_le16(state->month_count, raw + 30);
	sys_put_le32(state->utc_month, raw + 32);
	sys_put_le32(crc32_ieee(raw, GL_LF_CRC_OFFSET), raw + GL_LF_CRC_OFFSET);
}

static int budget_decode(const uint8_t raw[GL_LF_RECORD_SIZE], struct budget_state *state)
{
	if (sys_get_le32(raw) != GL_LF_MAGIC || sys_get_le16(raw + 4) != GL_LF_VERSION ||
	    sys_get_le16(raw + 6) != 0 ||
	    sys_get_le32(raw + GL_LF_CRC_OFFSET) != crc32_ieee(raw, GL_LF_CRC_OFFSET)) {
		return -EILSEQ;
	}
	state->last_utc_ms = (int64_t)sys_get_le64(raw + 8);
	state->last_request_utc_ms = (int64_t)sys_get_le64(raw + 16);
	state->utc_day = sys_get_le32(raw + 24);
	state->day_count = sys_get_le16(raw + 28);
	state->month_count = sys_get_le16(raw + 30);
	state->utc_month = sys_get_le32(raw + 32);
	/* Warning-only day/month thresholds do not invalidate durable counters. */
	if (state->last_utc_ms < 0 || state->last_request_utc_ms < 0 ||
	    state->last_request_utc_ms > state->last_utc_ms) {
		return -EILSEQ;
	}
	return 0;
}

static int budget_read(struct budget_state *state)
{
	uint8_t raw[GL_LF_RECORD_SIZE];
	ssize_t n = nvs_read(&budget_fs, GL_LF_RECORD_ID, raw, sizeof(raw));
	if (n == -ENOENT) {
		memset(state, 0, sizeof(*state));
		return 0;
	}
	if (n < 0) return (int)n;
	if (n != sizeof(raw)) return -EILSEQ;
	return budget_decode(raw, state);
}

static int budget_write(const struct budget_state *state)
{
	uint8_t raw[GL_LF_RECORD_SIZE];
	budget_encode(state, raw);
	ssize_t n = nvs_write(&budget_fs, GL_LF_RECORD_ID, raw, sizeof(raw));
	return n < 0 ? (int)n : ((size_t)n == sizeof(raw) || n == 0) ? 0 : -EIO;
}

static int utc_periods(int64_t utc_ms, uint32_t *day, uint32_t *month)
{
	time_t seconds = (time_t)(utc_ms / 1000);
	struct tm tm_utc;
	if (gmtime_r(&seconds, &tm_utc) == NULL || tm_utc.tm_year < 120 || tm_utc.tm_mon < 0 ||
	    tm_utc.tm_mon > 11 || tm_utc.tm_mday < 1 || tm_utc.tm_mday > 31) {
		return -ERANGE;
	}
	*day = (uint32_t)(utc_ms / INT64_C(86400000));
	*month = (uint32_t)(tm_utc.tm_year + 1900) * 12U + (uint32_t)tm_utc.tm_mon;
	return 0;
}

static int reserve_request(void)
{
	int64_t now_ms;
	if (!date_time_is_valid() || date_time_now(&now_ms) != 0 || now_ms < GL_LF_MIN_VALID_UTC_MS) {
		return -ETIME;
	}
	uint32_t today, month;
	int rc = utc_periods(now_ms, &today, &month);
	if (rc) return rc;

	struct budget_state next;
	rc = budget_read(&next);
	if (rc) return rc; /* Corrupt/unknown persistent state must never be erased. */
	if (next.last_utc_ms && now_ms < next.last_utc_ms) return -ETIME;
	if (next.last_request_utc_ms && now_ms - next.last_request_utc_ms < GL_LF_COOLDOWN_MS)
		return -EAGAIN;
	if ((next.utc_day && today < next.utc_day) || (next.utc_month && month < next.utc_month))
		return -ETIME;
	if (today > next.utc_day) {
		next.utc_day = today;
		next.day_count = 0;
	}
	if (month > next.utc_month) {
		next.utc_month = month;
		next.month_count = 0;
	}
	/* Spend before starting Wi-Fi/cellular scans or any cloud request. */
	next.last_utc_ms = now_ms;
	next.last_request_utc_ms = now_ms;
	/* Counts remain durable for server reconciliation and warnings. The owner may
	 * explicitly choose warn-only overage; cooldown and authenticated grant are
	 * independent hard gates. Saturate to prevent rollover from looking unused. */
	if (next.day_count < UINT16_MAX) next.day_count++;
	if (next.month_count < UINT16_MAX) next.month_count++;
	return budget_write(&next);
}

static void location_event_handler(const struct location_event_data *event)
{
	if (!event) return;
	switch (event->id) {
	case LOCATION_EVT_LOCATION:
		last_location = event->location;
		last_fulfilled_with = fulfilled_with_get();
		last_event = event->id;
		k_sem_give(&result_ready);
		break;
	case LOCATION_EVT_TIMEOUT:
	case LOCATION_EVT_ERROR:
	case LOCATION_EVT_RESULT_UNKNOWN:
		last_event = event->id;
		k_sem_give(&result_ready);
		break;
	default:
		/* Wi-Fi/cell collection and fallback notices are intermediate. */
		break;
	}
}

int gl_location_fallback_init(uint8_t partition_id)
{
	if (initialized) return -EALREADY;
	bool ca_present = false, key_present = false;
	int credential_rc = modem_key_mgmt_exists(CONFIG_NRF_CLOUD_SEC_TAG,
		MODEM_KEY_MGMT_CRED_TYPE_CA_CHAIN, &ca_present);
	if (!credential_rc) credential_rc = modem_key_mgmt_exists(CONFIG_NRF_CLOUD_SEC_TAG,
		MODEM_KEY_MGMT_CRED_TYPE_PRIVATE_CERT, &key_present);
	printk("GEOLOGKIT_GROUNDFIX {\"status\":\"credentials\",\"ca\":%s,\"key\":%s,\"code\":%d}\n",
		ca_present ? "true" : "false", key_present ? "true" : "false", credential_rc);
	if (credential_rc) return credential_rc;
	if (!ca_present || !key_present) return -ENOENT;
	int rc = flash_area_open(partition_id, &budget_area);
	if (rc) return rc;
	if (!flash_area_device_is_ready(budget_area)) { rc = -ENODEV; goto fail; }
	struct flash_pages_info page;
	rc = flash_get_page_info_by_offs(budget_area->fa_dev, budget_area->fa_off, &page);
	if (rc) goto fail;
	if (!page.size || budget_area->fa_off % page.size || budget_area->fa_size % page.size ||
	    budget_area->fa_size / page.size < 3U || page.size > UINT16_MAX ||
	    budget_area->fa_size / page.size > UINT16_MAX) {
		rc = -EINVAL;
		goto fail;
	}
	budget_fs.flash_device = budget_area->fa_dev;
	budget_fs.offset = budget_area->fa_off;
	budget_fs.sector_size = page.size;
	budget_fs.sector_count = budget_area->fa_size / page.size;
	rc = nvs_mount(&budget_fs);
	if (rc) goto fail;
	k_mutex_init(&request_lock);
	k_sem_init(&result_ready, 0, 1);

	/* NCS requires location_init before LTE enters normal operation. */
	rc = location_init(location_event_handler);
	if (rc) goto fail;
	struct budget_state state;
	rc = budget_read(&state);
	if (rc) goto fail; /* No reset-on-corruption path. */
	initialized = true;
	return 0;
fail:
	flash_area_close(budget_area);
	budget_area = NULL;
	memset(&budget_fs, 0, sizeof(budget_fs));
	return rc;
}

int gl_location_fallback_request(gl_location *location, const char *budget_attempt_id)
{
	if (!location) return -EINVAL;
#if defined(CONFIG_GEOLOGKIT_LOCATION_CELL_ONLY) && CONFIG_GEOLOGKIT_LOCATION_CELL_ONLY
	*location = (gl_location){ .method = "cell", .status = "error" };
#else
	*location = (gl_location){ .method = "groundfix", .status = "error" };
#endif
	if (!initialized) return -EPERM;
	/* The server-grant reservation is owned by the caller's cloud-usage ledger.
	 * No id means plan/grant is unknown or the attempt was not durably reserved. */
	if (!budget_attempt_id) return -EACCES;
	size_t attempt_id_len = 0;
	while (attempt_id_len <= 64U && budget_attempt_id[attempt_id_len]) attempt_id_len++;
	if (attempt_id_len == 0U || attempt_id_len > 64U) return -EACCES;
	int rc = k_mutex_lock(&request_lock, K_NO_WAIT);
	if (rc) return -EBUSY;
	if (request_tainted) {
		rc = -EPIPE;
		goto done;
	}

	enum lte_lc_nw_reg_status registration;
	rc = lte_lc_nw_reg_status_get(&registration);
	if (rc || (registration != LTE_LC_NW_REG_REGISTERED_HOME &&
		   registration != LTE_LC_NW_REG_REGISTERED_ROAMING)) {
		rc = rc ? rc : -ENETDOWN;
		goto done;
	}
	rc = reserve_request();
	if (rc) goto done;

	/* Keep the production request combined unless the verification overlay is
	 * explicitly enabled. Both variants use the same grant, budget and cooldown
	 * reservation path above. */
#if defined(CONFIG_GEOLOGKIT_LOCATION_CELL_ONLY) && CONFIG_GEOLOGKIT_LOCATION_CELL_ONLY
	enum location_method methods[] = { LOCATION_METHOD_CELLULAR };
	printk("GEOLOGKIT_GROUNDFIX {\"status\":\"request\",\"method\":\"cell\"}\n");
#else
	enum location_method methods[] = { LOCATION_METHOD_WIFI, LOCATION_METHOD_CELLULAR };
#endif
	struct location_config config;
	location_config_defaults_set(&config, ARRAY_SIZE(methods), methods);
	config.mode = LOCATION_REQ_MODE_FALLBACK;
	config.timeout = GL_LF_REQUEST_TIMEOUT_MS;
#if !defined(CONFIG_GEOLOGKIT_LOCATION_CELL_ONLY) || !CONFIG_GEOLOGKIT_LOCATION_CELL_ONLY
	config.methods[0].wifi.timeout = GL_LF_WIFI_SCAN_TIMEOUT_MS;
#endif
	config.methods[ARRAY_SIZE(methods) - 1U].cellular.timeout = GL_LF_CELL_SCAN_TIMEOUT_MS;
	config.methods[ARRAY_SIZE(methods) - 1U].cellular.cell_count = GL_LF_CELL_COUNT;
	last_location = (struct location_data){0};
	last_fulfilled_with = NULL;
	atomic_set(&cloud_location_type, LOCATION_TYPE__INVALID);
	last_event = 0;
	k_sem_reset(&result_ready);
	rc = location_request(&config);
	if (rc) goto done; /* Reservation remains spent; do not retry automatically. */
	rc = k_sem_take(&result_ready, K_MSEC(GL_LF_REQUEST_TIMEOUT_MS + 1000));
	if (rc) {
		(void)location_request_cancel();
		request_tainted = true;
		location->status = "timeout";
		rc = -ETIMEDOUT;
		goto done;
	}
	if (last_event == LOCATION_EVT_LOCATION && isfinite(last_location.latitude) &&
	    isfinite(last_location.longitude) && last_location.latitude >= -90.0 &&
	    last_location.latitude <= 90.0 && last_location.longitude >= -180.0 &&
	    last_location.longitude <= 180.0 && isfinite(last_location.accuracy) &&
	    last_location.accuracy >= 0.0f) {
		location->latitude = last_location.latitude;
		location->longitude = last_location.longitude;
		location->accuracy_m = last_location.accuracy;
		location->has_accuracy = true;
		location->fulfilled_with = last_fulfilled_with;
		location->status = "ok";
		rc = 0;
	} else {
		location->status = last_event == LOCATION_EVT_TIMEOUT ? "timeout" : "no_fix";
		rc = last_event == LOCATION_EVT_TIMEOUT ? -ETIMEDOUT : -ENODATA;
	}
done:
	k_mutex_unlock(&request_lock);
	return rc;
}

#endif /* CONFIG_GEOLOGKIT_LOCATION_FALLBACK */
