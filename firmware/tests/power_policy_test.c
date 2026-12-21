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

	/* Quiet sensor confirmation enables stationary mode without a GNSS anchor. */
	gl_power_policy_input motion_input = {
		.automatic_enabled = true, .requested_mode = "normal_moving",
		.soc_known = true, .soc_pct = 80.0,
		.motion_fresh = true, .gnss_fresh = true,
		.activity_irq_available = true,
		.stationary_quiet_confirmed = false,
		.motion_state = GL_POWER_MOTION_STATIONARY,
		.motion_age_s = 1, .stationary_duration_s = 59,
		.quiet_duration_s = 59,
	};
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.stationary_duration_s = 60;
	motion_input.quiet_duration_s = 60;
	motion_input.stationary_quiet_confirmed = true;
	motion_input.speed_available = true;
	motion_input.speed_mps = 0.5;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.speed_available = false;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "stationary") == 0 && result.gnss_interval_s == 600 &&
	       result.upload_interval_s == 900 && result.automatic_override);
	motion_input.adaptive_stationary_gps_interval_s = 420;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "stationary") == 0 && result.gnss_interval_s == 420);
	motion_input.adaptive_long_stationary_after_s = 2400;
	motion_input.quiet_duration_s = 1800;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "stationary") == 0 && result.gnss_allowed &&
	       result.gnss_interval_s == 420);
	motion_input.quiet_duration_s = 2400;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "long_stationary") == 0 && !result.gnss_allowed &&
	       result.environment_interval_s == 300 && result.upload_interval_s == 900);
	motion_input.quiet_duration_s = 60;
	motion_input.stationary_quiet_confirmed = false;
	/* A successful, scheduled GNSS stop can hold stationary cadence only while
	 * quiet motion is fresh and an activity IRQ can wake the sensor. */
	motion_input.controlled_stationary_sleep = true;
	motion_input.gnss_fresh = false;
	motion_input.quiet_motion = true;
	motion_input.activity_irq_available = true;
	motion_input.motion_state = GL_POWER_MOTION_UNKNOWN;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "stationary") == 0 &&
	       strcmp(result.mode_reason, "automatic_stationary_hold") == 0);
	motion_input.quiet_motion = false;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.quiet_motion = true;
	motion_input.activity_irq_available = false;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.activity_irq_available = true;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 &&
	       strcmp(result.mode_reason, "automatic_moving") == 0);
	motion_input.motion_state = GL_POWER_MOTION_STATIONARY;
	motion_input.controlled_stationary_sleep = false;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	/* Speed classification requires two fresh distinct PVTs. */
	motion_input.automatic_enabled = true;
	motion_input.usb_powered = false;
	motion_input.speed_available = true;
	motion_input.adaptive_walking_gps_interval_s = 25;
	motion_input.adaptive_cycling_gps_interval_s = 7;
	motion_input.adaptive_vehicle_gps_interval_s = 2;
	motion_input.speed_mps = 1.2;
	motion_input.monotonic_ms = 1000;
	motion_input.speed_observed_ms = 1000;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.monotonic_ms = 2000;
	motion_input.speed_observed_ms = 2000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "walking") == 0 && result.gnss_interval_s == 25);
	motion_input.speed_mps = 5.0;
	motion_input.monotonic_ms = 3000;
	motion_input.speed_observed_ms = 3000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	motion_input.monotonic_ms = 4000;
	motion_input.speed_observed_ms = 4000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "cycling") == 0 && result.gnss_interval_s == 7);
	motion_input.speed_mps = 12.0;
	motion_input.monotonic_ms = 5000;
	motion_input.speed_observed_ms = 5000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	motion_input.monotonic_ms = 6000;
	motion_input.speed_observed_ms = 6000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0 && result.gnss_interval_s == 2);
	motion_input.speed_available = false;
	motion_input.monotonic_ms = 7000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 && result.gnss_interval_s == 30);
	motion_input.usb_powered = true;
	motion_input.controlled_stationary_sleep = true;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.usb_powered = false;
	motion_input.controlled_stationary_sleep = false;
	motion_input.gnss_fresh = true;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 &&
	       strcmp(result.mode_reason, "automatic_moving") == 0 && !result.automatic_override);
	motion_input.motion_state = GL_POWER_MOTION_STATIONARY;
	motion_input.motion_age_s = 71;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.automatic_enabled = false;
	motion_input.motion_age_s = 1;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	/* High accuracy expiry falls back to the ordinary schedule. */
	motion_input.requested_mode = "high_accuracy";
	motion_input.high_accuracy_expired = true;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 &&
	       strcmp(result.mode_reason, "high_accuracy_expired") == 0 &&
	       result.upload_interval_s == 300 && result.automatic_override);

	/* USB power must stay stable for 30 monotonic seconds before it clears a
	 * low-battery protection stage. It also suppresses new battery triggers. */
	gl_power_policy_state usb_state = {0};
	for (unsigned i = 0; i < 3; ++i) result = update(&usb_state, true, "normal_moving", true, 10.0);
	assert(strcmp(result.effective_mode, "low_power") == 0);
	gl_power_policy_input usb_input = { .automatic_enabled = true,
		.requested_mode = "normal_moving", .soc_known = true, .soc_pct = 4.0,
		.usb_powered = true, .monotonic_ms = 1000 };
	assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
	assert(strcmp(result.effective_mode, "low_power") == 0);
	usb_input.monotonic_ms = 30999;
	assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
	assert(strcmp(result.effective_mode, "low_power") == 0);
	usb_input.monotonic_ms = 31000;
	assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	for (unsigned i = 0; i < 4; ++i) {
		usb_input.monotonic_ms += 1000;
		assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
		assert(strcmp(result.effective_mode, "normal_moving") == 0);
	}
	usb_input.soc_known = false;
	for (unsigned i = 0; i < 30; ++i) {
		usb_input.monotonic_ms += 1000;
		assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
	}
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	usb_input.usb_powered = false;
	assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
	usb_input.soc_known = true;
	for (unsigned i = 0; i < 3; ++i) {
		assert(gl_power_policy_update(&usb_state, &usb_input, &result) == 0);
	}
	assert(strcmp(result.effective_mode, "critical_reserve") == 0);
	gl_power_policy_state usb_unknown_state = {0};
	for (unsigned i = 0; i < 3; ++i)
		result = update(&usb_unknown_state, true, "normal_moving", true, 10.0);
	usb_input = (gl_power_policy_input){ .automatic_enabled = true,
		.requested_mode = "normal_moving", .soc_known = false,
		.usb_powered = true, .monotonic_ms = 2000 };
	assert(gl_power_policy_update(&usb_unknown_state, &usb_input, &result) == 0);
	assert(strcmp(result.effective_mode, "low_power") == 0);
	usb_input.monotonic_ms = 32000;
	assert(gl_power_policy_update(&usb_unknown_state, &usb_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	usb_input.usb_powered = false;
	usb_input.monotonic_ms = 33000;
	assert(gl_power_policy_update(&usb_unknown_state, &usb_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	gl_power_policy_input invalid = { .automatic_enabled = true, .soc_known = true, .soc_pct = 101.0 };
	assert(gl_power_policy_update(&state, &invalid, &result) == -EINVAL);
	invalid.soc_known = false;
	invalid.motion_state = (gl_power_motion_state)9;
	assert(gl_power_policy_update(&state, &invalid, &result) == -EINVAL);
	puts("power_policy_test: ok");
	return 0;
}
