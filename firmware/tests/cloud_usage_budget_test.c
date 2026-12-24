#include "../app/src/cloud_usage_budget.h"
#include "../app/src/gnss_assistance_policy.h"

#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

static struct gl_cub_grant grant(enum gl_cub_meter meter, const char *id,
				uint32_t version, uint64_t issued, uint64_t expiry,
				uint32_t total, uint32_t daily, uint32_t cooldown)
{
	struct gl_cub_grant g = {0};
	strcpy(g.device_id, "thingy-test-001");
	strcpy(g.period_id, "2026-12");
	strcpy(g.grant_id, id);
	g.meter = meter; g.version = version; g.issued_at_utc_s = issued;
	g.expires_at_utc_s = expiry; g.max_allocation = total;
	g.max_per_day = daily; g.fallback_cooldown_s = cooldown;
	return g;
}

static void install(struct gl_cloud_usage_budget *s, struct gl_cub_grant *g, uint64_t now)
{
	int rc = gl_cub_install_grant(s, g, now, true);
	if (rc != 0) fprintf(stderr, "install %s at %llu failed: %d\n", g->grant_id,
			(unsigned long long)now, rc);
	assert(rc == 0);
}

static void test_expired_groundfix_recovery(void)
{
	struct gl_cloud_usage_budget state, restored;
	struct gl_cub_grant old = grant(GL_CUB_METER_GROUNDFIX, "grant-gf-old", 1,
		10000, 11800, 10, 10, 900);
	struct gl_cub_grant renewed = grant(GL_CUB_METER_GROUNDFIX, "grant-gf-new", 2,
		11800, 13600, 10, 10, 900);
	char pending[GL_CUB_ATTEMPT_ID_MAX + 1U], next[sizeof(pending)];
	uint8_t encoded[GL_CUB_SERIALIZED_SIZE];
	assert(gl_cub_init(&state, "thingy-test-001", "2026-12") == 0);
	install(&state, &old, 10000);
	assert(gl_cub_reserve(&state, GL_CUB_METER_GROUNDFIX, 10001, true, true, pending) == 0);
	assert(gl_cub_encode(&state, encoded) == 0);
	assert(gl_cub_decode(&restored, encoded) == 0);
	assert(gl_cub_install_grant(&restored, &renewed, 11800, true) == -EINPROGRESS);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_GROUNDFIX, pending,
		gl_cub_is_expired_reservation_response(409, "attempt_denied", "reserved")) == -EAGAIN);
	assert(gl_cub_install_grant(&restored, &renewed, 11800, true) == -EINPROGRESS);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_GROUNDFIX, pending,
		gl_cub_is_expired_reservation_response(409, "reservation_expired", "reserved")) == 0);
	install(&restored, &renewed, 11800);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_GROUNDFIX, 11801, true, true, next) == 0);
	assert(strcmp(pending, next) != 0);
}

int main(void)
{
	test_expired_groundfix_recovery();
	assert(gl_cub_is_expired_reservation_response(409U, "reservation_expired", "reserved"));
	assert(!gl_cub_is_expired_reservation_response(409U, "reservation_expired", "uncertain"));
	assert(!gl_cub_is_expired_reservation_response(409U, "conflict", "reserved"));
	assert(!gl_cub_is_expired_reservation_response(0U, "reservation_expired", "reserved"));
	assert(!gl_cub_is_expired_reservation_response(409U, NULL, "reserved"));
	/* A persisted dispatch watermark has the same meaning after a reset.
	 * Clock rollback cannot bypass it. */
	const uint64_t last = 100000U;
	assert(gl_assistance_interval_elapsed(last, 0, GL_AGNSS_INTERVAL_S));
	assert(!gl_assistance_interval_elapsed(last - 1, last, GL_AGNSS_INTERVAL_S));
	assert(!gl_assistance_interval_elapsed(last + 14399, last, GL_AGNSS_INTERVAL_S));
	assert(gl_assistance_interval_elapsed(last + 14400, last, GL_AGNSS_INTERVAL_S));
	assert(!gl_assistance_interval_elapsed(last + 7199, last, GL_AGNSS_RECOVERY_INTERVAL_S));
	assert(gl_assistance_interval_elapsed(last + 7200, last, GL_AGNSS_RECOVERY_INTERVAL_S));
	assert(!gl_assistance_interval_elapsed(last + 7199, last, GL_PGPS_RETRY_INTERVAL_S));
	assert(gl_assistance_interval_elapsed(last + 7200, last, GL_PGPS_RETRY_INTERVAL_S));
	assert(!gl_agnss_recovery_needed(2000, 0, 2000));
	assert(!gl_agnss_recovery_needed(2000, 201, 2000));
	assert(gl_agnss_recovery_needed(2000, 200, 2000));
	assert(!gl_agnss_recovery_needed(2301, 200, 2000));
	assert(!gl_agnss_recovery_needed(1999, 200, 2000));

	assert(gl_cub_groundfix_cooldown_s(0U, 0U, false) == GL_CUB_FALLBACK_COOLDOWN_S);
	assert(gl_cub_groundfix_cooldown_s(60U, 0U, false) == GL_CUB_FALLBACK_COOLDOWN_S);
	assert(gl_cub_groundfix_cooldown_s(1800U, 1200U, false) == 1800U);
	assert(gl_cub_groundfix_cooldown_s(900U, 5400U, false) == 5400U);
	assert(gl_cub_groundfix_cooldown_s(900U, 0U, true) ==
	       GL_CUB_LONG_STATIONARY_COOLDOWN_S);
	assert(gl_cub_groundfix_cooldown_s(7200U, 0U, true) == 7200U);

	struct gl_cloud_usage_budget s, restored;
	char attempt[GL_CUB_ATTEMPT_ID_MAX + 1U];
	uint8_t encoded[GL_CUB_SERIALIZED_SIZE];
	assert(gl_cub_init(&s, "thingy-test-001", "2026-12") == 0);
	struct gl_cub_grant ground = grant(GL_CUB_METER_GROUNDFIX, "grant-gf-1", 1,
					   80000, 80000 + GL_CUB_MAX_GRANT_TTL_S, 3, 2, 900);
	install(&s, &ground, 80100);

	/* Grant identity mismatch, invalid/unknown time, offline, and excessive TTL fail closed. */
	struct gl_cub_grant wrong = ground;
	strcpy(wrong.device_id, "other-device");
	assert(gl_cub_install_grant(&s, &wrong, 80200, true) == -EACCES);
	assert(gl_cub_reserve(&s, GL_CUB_METER_GROUNDFIX, 80200, false, true, attempt) == -EAGAIN);
	assert(gl_cub_reserve(&s, GL_CUB_METER_GROUNDFIX, 80200, true, false, attempt) == -ENETDOWN);
	wrong = grant(GL_CUB_METER_WIFI_CELL, "long", 1, 80000, 80000 + GL_CUB_MAX_GRANT_TTL_S + 1, 1, 1, 0);
	assert(gl_cub_install_grant(&s, &wrong, 80200, true) == -ETIME);
	assert(gl_cub_reserve(&s, GL_CUB_METER_WIFI_CELL, 80200, true, true, attempt) == -EACCES);

	/* Persist-before-send reservation produces a stable ID and pending blocks replay. */
	assert(gl_cub_reserve(&s, GL_CUB_METER_GROUNDFIX, 81000, true, true, attempt) == 0);
	char first[sizeof(attempt)]; strcpy(first, attempt);
	assert(gl_cub_reserve(&s, GL_CUB_METER_GROUNDFIX, 81001, true, true, attempt) == -EINPROGRESS);
	assert(gl_cub_reconcile(&s, GL_CUB_METER_GROUNDFIX, first, false) == -EAGAIN);
	assert(gl_cub_encode(&s, encoded) == 0);
	assert(gl_cub_decode(&restored, encoded) == 0);
	assert(restored.meters[3].pending);
	assert(strcmp(restored.meters[3].pending_attempt_id, first) == 0);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_GROUNDFIX, 100202, true, true, attempt) == -EINPROGRESS);

	/* Identical grant replay cannot reset quota or pending; conflicting replay is rejected. */
	install(&restored, &ground, 81003);
	assert(restored.meters[3].total_reserved == 1U && restored.meters[3].pending);
	wrong = ground; wrong.max_allocation++;
	assert(gl_cub_install_grant(&restored, &wrong, 81004, true) == -EALREADY);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_GROUNDFIX, "wrong-attempt", true) == -ENOENT);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_GROUNDFIX, first, true) == 0);

	/* Cooldown and daily cap are enforced; next UTC day clears only the daily counter. */
	assert(gl_cub_reserve(&restored, GL_CUB_METER_GROUNDFIX, 81900, true, true, attempt) == 0);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_GROUNDFIX, attempt, true) == 0);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_GROUNDFIX, 82800, true, true, attempt) == -EDQUOT);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_GROUNDFIX, 86400, true, true, attempt) == 0);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_GROUNDFIX, attempt, true) == 0);

	/* Rollback, expired grants, corrupt persistence, and non-increasing versions fail closed. */
	assert(gl_cub_reserve(&restored, GL_CUB_METER_GROUNDFIX, 86399, true, true, attempt) == -ERANGE);
	assert(gl_cub_encode(&restored, encoded) == 0);
	encoded[42] ^= 0x80;
	assert(gl_cub_decode(&s, encoded) == -EBADMSG);

	/* Per-meter allocation and daily ceilings are independent and monotonic. */
	struct gl_cub_grant wifi = grant(GL_CUB_METER_WIFI_CELL, "grant-wifi-1", 1,
					 86400, 86400 + 3600, 1, 1, 0);
	install(&restored, &wifi, 86400);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_WIFI_CELL, 86401, true, true, attempt) == 0);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_WIFI_CELL, attempt, true) == 0);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_WIFI_CELL, 86402, true, true, attempt) == -EDQUOT);
	assert(gl_cub_rollover_period(&restored, "2027-01", 86403, true) == 0);
	wifi = grant(GL_CUB_METER_WIFI_CELL, "grant-wifi-jan", 1, 86403, 90000, 2, 2, 0);
	strcpy(wifi.period_id, "2027-01");
	install(&restored, &wifi, 86403);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_WIFI_CELL, 86404, true, true, attempt) == 0);
	assert(strstr(attempt, "-2") != NULL); /* Sequence survives period rollover. */
	assert(gl_cub_rollover_period(&restored, "2027-02", 86405, true) == -EINPROGRESS);
	assert(gl_cub_reconcile(&restored, GL_CUB_METER_WIFI_CELL, attempt, true) == 0);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_WIFI_CELL, 86403, true, true, attempt) == -ERANGE);
	assert(gl_cub_reserve(&restored, GL_CUB_METER_WIFI_CELL, 90000, true, true, attempt) == -ETIME);
	wrong = grant(GL_CUB_METER_WIFI_CELL, "grant-wifi-old", 1, 86400, 90000, 1, 1, 0);
	assert(gl_cub_install_grant(&restored, &wrong, 90000, true) == -EACCES);

	/* Verified warn-only bypasses the soft daily planning cap, never grant capacity. */
	struct gl_cloud_usage_budget soft;
	assert(gl_cub_init(&soft, "thingy-test-001", "2026-12") == 0);
	struct gl_cub_grant soft_grant = grant(GL_CUB_METER_WIFI_CELL, "grant-soft", 1,
						      100000, 103600, 3, 1, 0);
	soft_grant.warn_only = true;
	install(&soft, &soft_grant, 100000);
	for (unsigned int i = 0; i < 3; ++i) {
		assert(gl_cub_reserve(&soft, GL_CUB_METER_WIFI_CELL, 100001U + i, true, true, attempt) == 0);
		assert(gl_cub_reconcile(&soft, GL_CUB_METER_WIFI_CELL, attempt, true) == 0);
	}
	assert(gl_cub_reserve(&soft, GL_CUB_METER_WIFI_CELL, 100004, true, true, attempt) == -EDQUOT);
	/* A renewed grant gets its own allocation while retaining sequence and daily history. */
	struct gl_cub_grant renewed = grant(GL_CUB_METER_WIFI_CELL, "grant-soft-renewed", 2,
						     100005, 103605, 3, 1, 0);
	renewed.warn_only = true;
	assert(gl_cub_install_grant(&soft, &renewed, 100005, true) == 0);
	assert(soft.meters[0].total_reserved == 0U);
	assert(soft.meters[0].day_reserved == 3U);
	assert(gl_cub_reserve(&soft, GL_CUB_METER_WIFI_CELL, 100006, true, true, attempt) == 0);
	assert(strstr(attempt, "-4") != NULL);
	assert(gl_cub_reconcile(&soft, GL_CUB_METER_WIFI_CELL, attempt, true) == 0);

	puts("cloud_usage_budget_test: OK");
	return 0;
}
