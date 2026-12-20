#include "power_policy.h"

#include <errno.h>
#include <math.h>
#include <string.h>

static bool mode_valid(const char *mode)
{
	static const char *const modes[] = {
		"normal_moving", "stationary", "high_accuracy", "eco_moving",
		"low_power", "usb_power", "critical_reserve", "unknown",
	};
	if (!mode) return false;
	for (size_t i = 0; i < sizeof(modes) / sizeof(modes[0]); ++i)
		if (strcmp(mode, modes[i]) == 0) return true;
	return false;
}

static uint8_t sample_count(uint8_t count, bool condition)
{
	if (!condition) return 0;
	return count < 3U ? count + 1U : 3U;
}

static void update_battery_state(gl_power_policy_state *state, const gl_power_policy_input *input)
{
	if (input->soc_known) {
		double soc = input->soc_pct;
		state->warning_count = sample_count(state->warning_count, soc <= 20.0);
		state->warning_recovery_count = sample_count(state->warning_recovery_count, soc >= 25.0);
		if (!state->warning_active && state->warning_count >= 3U) state->warning_active = true;
		if (state->warning_active && state->warning_recovery_count >= 3U) state->warning_active = false;
	} else {
		state->low_count = state->critical_count = state->recovery_count = 0;
		state->warning_count = state->warning_recovery_count = 0;
	}
	if (!input->automatic_enabled) {
		state->stage = 0;
		state->low_count = state->critical_count = state->recovery_count = 0;
		state->usb_seen = false;
		state->usb_since_ms = 0;
		return;
	}
	if (input->usb_powered) {
		if (!state->usb_seen || input->monotonic_ms < state->usb_since_ms) {
			state->usb_seen = true;
			state->usb_since_ms = input->monotonic_ms;
		}
		state->low_count = state->critical_count = state->recovery_count = 0;
		if (input->monotonic_ms - state->usb_since_ms >= UINT64_C(30000)) {
			state->stage = 0;
		}
		return;
	}
	state->usb_seen = false;
	state->usb_since_ms = 0;
	if (!input->soc_known) return;
	double soc = input->soc_pct;

	if (state->stage == 2U) {
		state->recovery_count = sample_count(state->recovery_count, soc >= 10.0);
		if (state->recovery_count >= 3U) {
			state->stage = soc >= 15.0 ? 0U : 1U;
			state->recovery_count = 0;
		}
		return;
	}
	if (soc <= 5.0) state->critical_count = sample_count(state->critical_count, true);
	else state->critical_count = 0;
	if (state->critical_count >= 3U) {
		state->stage = 2U;
		state->critical_count = 0;
		state->recovery_count = 0;
		return;
	}
	if (state->stage == 1U) {
		state->recovery_count = sample_count(state->recovery_count, soc >= 15.0);
		if (state->recovery_count >= 3U) {
			state->stage = 0U;
			state->recovery_count = 0;
		}
		return;
	}
	state->low_count = sample_count(state->low_count, soc <= 10.0);
	if (state->low_count >= 3U) {
		state->stage = 1U;
		state->low_count = 0;
		state->recovery_count = 0;
	}
}

static void set_schedule(gl_power_policy_result *r)
{
	/* These are target schedules from v1.3, not a claim about achieved GNSS
	 * fixes or battery life. Caller applies only capabilities actually present. */
	r->gnss_allowed = true;
	r->upload_allowed = true;
	if (strcmp(r->effective_mode, "stationary") == 0) {
		r->gnss_interval_s = 1800; r->environment_interval_s = 300; r->upload_interval_s = 1800;
	} else if (strcmp(r->effective_mode, "high_accuracy") == 0 ||
		   strcmp(r->effective_mode, "usb_power") == 0) {
		r->gnss_interval_s = 5; r->environment_interval_s = 30; r->upload_interval_s = 60;
	} else if (strcmp(r->effective_mode, "eco_moving") == 0) {
		r->gnss_interval_s = 300; r->environment_interval_s = 300; r->upload_interval_s = 900;
	} else if (strcmp(r->effective_mode, "low_power") == 0) {
		r->gnss_interval_s = 3600; r->environment_interval_s = 900; r->upload_interval_s = 3600;
	} else if (strcmp(r->effective_mode, "critical_reserve") == 0) {
		r->gnss_interval_s = 0; r->environment_interval_s = 300; r->upload_interval_s = 0;
		r->gnss_allowed = false;
		r->upload_allowed = false;
	} else {
		r->gnss_interval_s = 30; r->environment_interval_s = 60; r->upload_interval_s = 300;
	}
}

int gl_power_policy_update(gl_power_policy_state *state,
			   const gl_power_policy_input *input,
			   gl_power_policy_result *result)
{
	if (!state || !input || !result || (input->soc_known &&
	    (!isfinite(input->soc_pct) || input->soc_pct < 0.0 || input->soc_pct > 100.0))) return -EINVAL;
	if (input->requested_mode && !mode_valid(input->requested_mode)) return -EINVAL;
	if (input->motion_state < GL_POWER_MOTION_UNKNOWN ||
	    input->motion_state > GL_POWER_MOTION_STATIONARY) return -EINVAL;
	update_battery_state(state, input);
	const char *requested = input->requested_mode ? input->requested_mode : "normal_moving";
	*result = (gl_power_policy_result){ .requested_mode = requested,
		.effective_mode = requested, .mode_reason = "manual_mode",
		.warning_active = state->warning_active };
	if (!strcmp(requested, "high_accuracy") && input->high_accuracy_expired) {
		result->effective_mode = "normal_moving";
		result->mode_reason = "high_accuracy_expired";
		result->automatic_override = true;
	} else if (input->automatic_enabled && !input->usb_powered && !strcmp(requested, "normal_moving")) {
		bool fresh_motion = input->motion_fresh && input->motion_age_s <= 70U;
		bool enter_stationary = fresh_motion && input->motion_state == GL_POWER_MOTION_STATIONARY &&
		    input->gnss_fresh && input->stationary_duration_s >= 60U && input->activity_irq_available;
		if (enter_stationary || (input->controlled_stationary_sleep && fresh_motion &&
		    input->quiet_motion && input->activity_irq_available &&
		    input->motion_state != GL_POWER_MOTION_MOVING)) {
			result->effective_mode = "stationary";
			result->mode_reason = enter_stationary ? "automatic_stationary" : "automatic_stationary_hold";
			result->automatic_override = true;
		} else if (fresh_motion && input->motion_state == GL_POWER_MOTION_MOVING) {
			result->effective_mode = "normal_moving";
			result->mode_reason = "automatic_moving";
		}
	}
	if (state->warning_active && !strcmp(result->mode_reason, "manual_mode"))
		result->mode_reason = "battery_warning_20_percent";
	if (input->automatic_enabled && state->stage == 2U) {
		result->effective_mode = "critical_reserve";
		result->mode_reason = "battery_critical_5_percent";
		result->critical = true;
		result->automatic_override = true;
	} else if (input->automatic_enabled && state->stage == 1U) {
		result->effective_mode = "low_power";
		result->mode_reason = "battery_low_10_percent";
		result->automatic_override = true;
	}
	set_schedule(result);
	return 0;
}
