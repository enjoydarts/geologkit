#include "power_policy.h"

#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

static gl_power_policy_result update(gl_power_policy_state *state, bool automatic,
				    const char *mode, bool soc_known, double soc)
{
	gl_power_policy_input input = { .automatic_enabled = automatic,
		.requested_mode = mode, .soc_known = soc_known, .soc_pct = soc };
	gl_power_policy_result result;
	assert(gl_power_policy_update(state, &input, &result) == 0);
	return result;
}

int main(void)
{
	gl_power_policy_state state = {0};
	gl_power_policy_state warning_state = {0};
	gl_power_policy_result result;

	/* Automatic protection defaults off and leaves current production cadence. */
	result = update(&state, false, "normal_moving", true, 4.0);
	assert(!result.warning_active && !result.automatic_override && !result.critical);
	assert(result.gnss_interval_s == 30 && result.environment_interval_s == 60 && result.upload_interval_s == 300);

	/* A manual eco request is explicit; no automatic low-battery override. */
	result = update(&state, false, "eco_moving", true, 4.0);
	assert(strcmp(result.effective_mode, "eco_moving") == 0 && result.gnss_interval_s == 300);
	result = update(&warning_state, false, "normal_moving", true, 20.0);
	result = update(&warning_state, false, "normal_moving", true, 20.0);
	assert(!result.warning_active);
	result = update(&warning_state, false, "normal_moving", true, 20.0);
	assert(result.warning_active && strcmp(result.mode_reason, "battery_warning_20_percent") == 0);
	result = update(&warning_state, false, "normal_moving", false, 0.0);
	assert(result.warning_active && !result.automatic_override);
	for (unsigned i = 0; i < 3; ++i) result = update(&warning_state, false, "normal_moving", true, 25.0);
	assert(!result.warning_active);

	/* Unknown SOC does not trigger protection. Warning and low modes debounce. */
	result = update(&state, true, "high_accuracy", false, 0.0);
	assert(!result.warning_active && !result.automatic_override);
	result = update(&state, true, "normal_moving", true, 20.0);
	assert(!result.warning_active);
	result = update(&state, true, "normal_moving", true, 20.0);
	assert(!result.warning_active);
	result = update(&state, true, "normal_moving", true, 20.0);
	assert(result.warning_active && !result.automatic_override);
	result = update(&state, true, "normal_moving", true, 10.0);
	result = update(&state, true, "normal_moving", true, 10.0);
	result = update(&state, true, "normal_moving", false, 0.0);
	result = update(&state, true, "normal_moving", true, 10.0);
	result = update(&state, true, "normal_moving", true, 10.0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 && !result.automatic_override);
	result = update(&state, true, "normal_moving", true, 10.0);
	assert(strcmp(result.effective_mode, "low_power") == 0 && result.automatic_override);
	assert(result.gnss_interval_s == 3600 && result.upload_interval_s == 3600);
	for (unsigned i = 0; i < 3; ++i) result = update(&state, true, "high_accuracy", true, 5.0);
	assert(strcmp(result.effective_mode, "critical_reserve") == 0 && result.critical);
	assert(!result.gnss_allowed && !result.upload_allowed);
	/* Critical recovers to low at +5 pp, then low recovers at +5 pp. */
	for (unsigned i = 0; i < 3; ++i) result = update(&state, true, "normal_moving", true, 10.0);
	assert(strcmp(result.effective_mode, "low_power") == 0 && !result.critical);
	for (unsigned i = 0; i < 3; ++i) result = update(&state, true, "normal_moving", true, 15.0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 && !result.automatic_override);
	for (unsigned i = 0; i < 3; ++i) result = update(&state, true, "normal_moving", true, 25.0);
	assert(!result.warning_active);

	gl_power_policy_input invalid = { .automatic_enabled = true, .soc_known = true, .soc_pct = 101.0 };
	assert(gl_power_policy_update(&state, &invalid, &result) == -EINVAL);
	puts("power_policy_test: ok");
	return 0;
}
