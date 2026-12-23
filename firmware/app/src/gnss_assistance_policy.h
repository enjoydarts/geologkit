#ifndef GEOLOGKIT_GNSS_ASSISTANCE_POLICY_H
#define GEOLOGKIT_GNSS_ASSISTANCE_POLICY_H

#include <stdbool.h>
#include <stdint.h>

#define GL_AGNSS_INTERVAL_S UINT64_C(14400)
#define GL_AGNSS_RECOVERY_INTERVAL_S UINT64_C(7200)
#define GL_AGNSS_FAILURE_DURATION_S UINT64_C(1800)
#define GL_AGNSS_FAILURE_FRESHNESS_S UINT64_C(300)
#define GL_PGPS_RETRY_INTERVAL_S UINT64_C(7200)

/* A recovery request needs a recent, uninterrupted series of actual no-fix
 * observations. Sleeping or a stale report cannot trigger it. */
static inline bool gl_agnss_recovery_needed(uint64_t now_s, uint64_t first_failure_s,
					   uint64_t last_failure_s)
{
	return first_failure_s != 0 && last_failure_s >= first_failure_s &&
		now_s >= last_failure_s && now_s - last_failure_s <= GL_AGNSS_FAILURE_FRESHNESS_S &&
		last_failure_s - first_failure_s >= GL_AGNSS_FAILURE_DURATION_S;
}

static inline bool gl_assistance_interval_elapsed(uint64_t now_s, uint64_t last_s,
						  uint64_t interval_s)
{
	return now_s != 0 && (last_s == 0 || (now_s >= last_s && now_s - last_s >= interval_s));
}

#endif
