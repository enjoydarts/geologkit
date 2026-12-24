#ifndef GEOLOGKIT_CLOUD_USAGE_BUDGET_H
#define GEOLOGKIT_CLOUD_USAGE_BUDGET_H

/* Rate-independent, fail-closed local admission state for nRF Cloud requests.
 * The caller must persist the mutated state before performing network I/O.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GL_CUB_DEVICE_ID_MAX 64U
#define GL_CUB_PERIOD_ID_MAX 32U
#define GL_CUB_GRANT_ID_MAX 64U
#define GL_CUB_ATTEMPT_ID_MAX 80U
#define GL_CUB_MAX_GRANT_TTL_S UINT64_C(86400)
#define GL_CUB_FALLBACK_COOLDOWN_S UINT32_C(900)
#define GL_CUB_LONG_STATIONARY_COOLDOWN_S UINT32_C(3600)
#define GL_CUB_SERIALIZED_SIZE 1400U
#define GL_CUB_METER_COUNT 4U

enum gl_cub_meter {
	GL_CUB_METER_WIFI_CELL = 1,
	GL_CUB_METER_AGNSS = 2,
	GL_CUB_METER_REVERSE_GEO = 3,
	GL_CUB_METER_GROUNDFIX = 4,
};

struct gl_cub_grant {
	char device_id[GL_CUB_DEVICE_ID_MAX + 1U];
	char period_id[GL_CUB_PERIOD_ID_MAX + 1U];
	char grant_id[GL_CUB_GRANT_ID_MAX + 1U];
	enum gl_cub_meter meter;
	uint32_t version;
	uint64_t issued_at_utc_s;
	uint64_t expires_at_utc_s;
	uint32_t max_allocation;
	uint32_t max_per_day;
	uint32_t fallback_cooldown_s; /* Ground-fix only; zero selects 15 minutes. */
	bool warn_only; /* Verified Pro policy: daily planning cap warns; grant stays hard. */
};

struct gl_cub_meter_state {
	struct gl_cub_grant grant;
	uint32_t total_reserved;
	uint32_t day_reserved;
	uint64_t day_start_utc_s;
	uint64_t last_groundfix_utc_s;
	uint32_t attempt_seq;
	bool grant_valid;
	bool pending;
	char pending_attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1U];
};

struct gl_cloud_usage_budget {
	char device_id[GL_CUB_DEVICE_ID_MAX + 1U];
	char period_id[GL_CUB_PERIOD_ID_MAX + 1U];
	uint64_t last_seen_utc_s;
	uint32_t magic;
	struct gl_cub_meter_state meters[GL_CUB_METER_COUNT];
};

/* Effective Ground Fix UTC cooldown. Zero grant cooldown selects the minimum;
 * local and long-stationary policies can only lengthen it. */
uint32_t gl_cub_groundfix_cooldown_s(uint32_t grant_cooldown_s,
				     uint32_t local_cooldown_s,
				     bool long_stationary);

/* Initialize an empty state. Call decode() instead when restoring persisted state. */
int gl_cub_init(struct gl_cloud_usage_budget *state, const char *device_id,
		const char *period_id);

/* Start a provider-confirmed new billing period. Keeps attempt sequences and
 * UTC rollback watermark; refuses rollover while any attempt is unresolved.
 */
int gl_cub_rollover_period(struct gl_cloud_usage_budget *state, const char *period_id,
			   uint64_t now_utc_s, bool time_valid);

/* Installs a signed/verified grant supplied by the caller. Identical duplicate
 * grant IDs are idempotent and never reset counters. New versions must increase.
 */
int gl_cub_install_grant(struct gl_cloud_usage_budget *state,
			 const struct gl_cub_grant *grant, uint64_t now_utc_s,
			 bool time_valid);

/* Reserve before attach/request. This updates state; encode and persist it before
 * network I/O. offline/unknown time/expiry/quota/pending all fail closed.
 */
int gl_cub_reserve(struct gl_cloud_usage_budget *state, enum gl_cub_meter meter,
		   uint64_t now_utc_s, bool time_valid, bool online,
		   char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1U]);

/* Uncertain outcomes stay pending and cannot be replayed. Only authoritative
 * reconciliation clears a pending attempt. Reservations are never refunded.
 */
int gl_cub_reconcile(struct gl_cloud_usage_budget *state, enum gl_cub_meter meter,
		     const char *attempt_id, bool authoritative);

/* A reservation can be closed without provider dispatch only for the API's
 * explicit expiry response to the initial reserved report. */
bool gl_cub_is_expired_reservation_response(unsigned int http_status,
					   const char *error_code,
					   const char *result);

/* Fixed-size versioned encoding with CRC. Output is exactly GL_CUB_SERIALIZED_SIZE.
 * Decode rejects corrupt, incompatible, or malformed persisted records.
 */
int gl_cub_encode(const struct gl_cloud_usage_budget *state,
		  uint8_t out[GL_CUB_SERIALIZED_SIZE]);
int gl_cub_decode(struct gl_cloud_usage_budget *state,
		  const uint8_t in[GL_CUB_SERIALIZED_SIZE]);

#endif
