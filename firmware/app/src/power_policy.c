#include "power_policy.h"

#include <errno.h>
#include <math.h>
#include <string.h>

bool gl_power_gnss_duty_cycling_enabled(const gl_power_policy_result *result,
					 bool battery_powered)
{
	if (!result || !battery_powered || !result->gnss_allowed ||
	    result->gnss_interval_s < 1U || result->gnss_interval_s > 30U ||
	    !result->effective_mode) return false;

	return strcmp(result->effective_mode, "normal_moving") == 0 ||
	       strcmp(result->effective_mode, "walking") == 0 ||
	       strcmp(result->effective_mode, "cycling") == 0 ||
	       strcmp(result->effective_mode, "vehicle") == 0;
}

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
	if (input->soc_known && !input->soc_sample_reused) {
		double soc = input->soc_pct;
		state->warning_count = sample_count(state->warning_count, soc <= 20.0);
		state->warning_recovery_count = sample_count(state->warning_recovery_count, soc >= 25.0);
		if (!state->warning_active && state->warning_count >= 3U) state->warning_active = true;
		if (state->warning_active && state->warning_recovery_count >= 3U) state->warning_active = false;
	} else if (!input->soc_sample_reused) {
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
	if (!input->soc_known || input->soc_sample_reused) return;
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

static void set_schedule(gl_power_policy_result *r, const gl_power_policy_input *input)
{
	/* These are target schedules from v1.3, not a claim about achieved GNSS
	 * fixes or battery life. Caller applies only capabilities actually present. */
	r->gnss_allowed = true;
	r->upload_allowed = true;
	if (strcmp(r->effective_mode, "stationary") == 0) {
		r->gnss_interval_s = 600; r->environment_interval_s = 300; r->upload_interval_s = 900;
	} else if (strcmp(r->effective_mode, "long_stationary") == 0) {
		/* Keep a bounded GNSS observation window once per hour during an
		 * extended stationary hold. Battery reserve can still override this. */
		r->gnss_interval_s = 3600; r->environment_interval_s = 300; r->upload_interval_s = 900;
	} else if (strcmp(r->effective_mode, "walking") == 0) {
		r->gnss_interval_s = 20; r->environment_interval_s = 60; r->upload_interval_s = 300;
	} else if (strcmp(r->effective_mode, "cycling") == 0) {
		r->gnss_interval_s = 10; r->environment_interval_s = 60; r->upload_interval_s = 120;
	} else if (strcmp(r->effective_mode, "vehicle") == 0) {
		r->gnss_interval_s = 5; r->environment_interval_s = 30; r->upload_interval_s = 60;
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
	/* Remote cadence settings apply only to automatically selected movement
	 * classes. Manual modes, USB requests and battery protection retain their
	 * established schedules and precedence. */
	if (r->automatic_override && !strcmp(r->effective_mode, "stationary") &&
	    input->adaptive_stationary_gps_interval_s >= 300U && input->adaptive_stationary_gps_interval_s <= 900U)
		r->gnss_interval_s = input->adaptive_stationary_gps_interval_s;
	if (r->automatic_override && !strcmp(r->effective_mode, "walking") &&
	    input->adaptive_walking_gps_interval_s >= 15U && input->adaptive_walking_gps_interval_s <= 30U)
		r->gnss_interval_s = input->adaptive_walking_gps_interval_s;
	if (r->automatic_override && !strcmp(r->effective_mode, "cycling") &&
	    input->adaptive_cycling_gps_interval_s >= 5U && input->adaptive_cycling_gps_interval_s <= 10U)
		r->gnss_interval_s = input->adaptive_cycling_gps_interval_s;
	if (r->automatic_override && !strcmp(r->effective_mode, "vehicle") &&
	    input->adaptive_vehicle_gps_interval_s >= 1U && input->adaptive_vehicle_gps_interval_s <= 5U)
		r->gnss_interval_s = input->adaptive_vehicle_gps_interval_s;
}

static const char *speed_mode(double speed)
{
	if (speed < 0.30) return "normal_moving";
	if (speed < 2.5) return "walking";
	if (speed < 8.0) return "cycling";
	return "vehicle";
}

#define VEHICLE_SPEED_HOLD_MS UINT64_C(90000)

static void reset_speed_class(gl_power_policy_state *state)
{
	state->motion_candidate_mode = NULL;
	state->motion_candidate_count = 0;
	state->motion_committed_mode = "normal_moving";
	state->motion_last_observed_ms = 0;
	state->vehicle_last_speed_ms = 0;
}

static bool vehicle_committed(const gl_power_policy_state *state)
{
	return state->motion_committed_mode && !strcmp(state->motion_committed_mode, "vehicle");
}

static const char *stable_speed_mode(gl_power_policy_state *state,
				     const gl_power_policy_input *input, bool *vehicle_held)
{
	*vehicle_held = false;
	const bool fresh_speed = input->speed_available && isfinite(input->speed_mps) &&
		input->speed_mps >= 0.0 && input->speed_mps <= 100.0 &&
		input->speed_observed_ms && input->speed_observed_ms <= input->monotonic_ms &&
		input->monotonic_ms - input->speed_observed_ms <= UINT64_C(35000) &&
		input->speed_observed_ms >= state->motion_last_observed_ms;
	const bool new_speed = fresh_speed && input->speed_observed_ms > state->motion_last_observed_ms;
	if (new_speed) state->motion_last_observed_ms = input->speed_observed_ms;

	/* A vehicle keeps its 15% lower speed margin. For temporary low speeds
	 * or missing PVTs, retain its cadence for at most 90 seconds from the
	 * timestamp of the last supporting GNSS observation, never from a poll. */
	if (vehicle_committed(state)) {
		if (fresh_speed && input->speed_mps >= 6.8) {
			if (new_speed) state->vehicle_last_speed_ms = input->speed_observed_ms;
			state->motion_candidate_mode = NULL;
			state->motion_candidate_count = 0;
			return "vehicle";
		}
		if (input->motion_state != GL_POWER_MOTION_STATIONARY &&
		    state->vehicle_last_speed_ms &&
		    input->monotonic_ms >= state->vehicle_last_speed_ms &&
		    input->monotonic_ms - state->vehicle_last_speed_ms < VEHICLE_SPEED_HOLD_MS) {
			state->motion_candidate_mode = NULL;
			state->motion_candidate_count = 0;
			*vehicle_held = true;
			return "vehicle";
		}
		/* The hold is bounded even if lower speed is persistent or missing.
		 * Re-enter any speed band through the usual distinct PVT debounce. */
		state->motion_committed_mode = "normal_moving";
		state->motion_candidate_mode = NULL;
		state->motion_candidate_count = 0;
		state->vehicle_last_speed_ms = 0;
	}
	if (!fresh_speed) {
		state->motion_candidate_mode = NULL;
		state->motion_candidate_count = 0;
		state->motion_committed_mode = "normal_moving";
		return "normal_moving";
	}
	const char *raw = speed_mode(input->speed_mps);
	/* Keep the committed band inside a 15% hysteresis margin. */
	if (state->motion_committed_mode) {
		if (!strcmp(state->motion_committed_mode, "walking") && input->speed_mps >= 2.125 && input->speed_mps <= 2.875) raw = "walking";
		else if (!strcmp(state->motion_committed_mode, "cycling") && input->speed_mps >= 2.125 && input->speed_mps <= 9.2) raw = "cycling";
	}
	if (!state->motion_committed_mode) state->motion_committed_mode = "normal_moving";
	if (!strcmp(raw, state->motion_committed_mode)) {
		state->motion_candidate_mode = NULL;
		state->motion_candidate_count = 0;
		return state->motion_committed_mode;
	}
	if (new_speed) {
		if (state->motion_candidate_mode && !strcmp(state->motion_candidate_mode, raw)) {
			if (state->motion_candidate_count < 2U) ++state->motion_candidate_count;
		} else {
			state->motion_candidate_mode = raw;
			state->motion_candidate_count = 1U;
		}
		if (state->motion_candidate_count >= 2U) {
			state->motion_committed_mode = raw;
			state->motion_candidate_mode = NULL;
			state->motion_candidate_count = 0;
			if (vehicle_committed(state)) state->vehicle_last_speed_ms = input->speed_observed_ms;
		}
	}
	return state->motion_committed_mode;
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
	if (!input->automatic_enabled || input->usb_powered ||
	    !input->requested_mode || strcmp(input->requested_mode, "normal_moving") != 0) {
		reset_speed_class(state);
	}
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
		bool quiet_confirmed = fresh_motion && input->stationary_quiet_confirmed &&
		    input->quiet_duration_s >= 60U &&
		    input->activity_irq_available && input->motion_state != GL_POWER_MOTION_MOVING;
		if (input->speed_available && input->speed_mps > 0.30) quiet_confirmed = false;
		if (quiet_confirmed) {
			reset_speed_class(state);
			uint32_t quiet_s = input->quiet_duration_s > input->stationary_duration_s ?
				input->quiet_duration_s : input->stationary_duration_s;
			const uint32_t long_stationary_after = input->adaptive_long_stationary_after_s >= 1800U &&
				input->adaptive_long_stationary_after_s <= 86400U ? input->adaptive_long_stationary_after_s : 1800U;
			result->effective_mode = quiet_s >= long_stationary_after ? "long_stationary" : "stationary";
			result->mode_reason = quiet_s >= long_stationary_after ? "automatic_long_stationary" : "automatic_stationary";
			result->automatic_override = true;
		} else if (input->controlled_stationary_sleep && fresh_motion &&
		    input->quiet_motion && input->activity_irq_available &&
		    input->motion_state != GL_POWER_MOTION_MOVING &&
		    (!input->speed_available || input->speed_mps <= 0.30)) {
			reset_speed_class(state);
			result->effective_mode = "stationary";
			result->mode_reason = "automatic_stationary_hold";
			result->automatic_override = true;
		} else if (fresh_motion && (input->motion_state == GL_POWER_MOTION_MOVING ||
		    input->speed_available || (vehicle_committed(state) && input->motion_state != GL_POWER_MOTION_STATIONARY))) {
			bool vehicle_held;
			result->effective_mode = stable_speed_mode(state, input, &vehicle_held);
			result->mode_reason = vehicle_held ? "automatic_vehicle_hold" :
				strcmp(result->effective_mode, "normal_moving") == 0 ?
				"automatic_moving" : "automatic_speed_class";
			result->automatic_override = strcmp(result->effective_mode, "normal_moving") != 0;
		} else {
			reset_speed_class(state);
		}
	}
	if (state->warning_active && !strcmp(result->mode_reason, "manual_mode"))
		result->mode_reason = "battery_warning_20_percent";
	if (input->automatic_enabled && state->stage == 2U) {
		reset_speed_class(state);
		result->effective_mode = "critical_reserve";
		result->mode_reason = "battery_critical_5_percent";
		result->critical = true;
		result->automatic_override = true;
	} else if (input->automatic_enabled && state->stage == 1U) {
		reset_speed_class(state);
		result->effective_mode = "low_power";
		result->mode_reason = "battery_low_10_percent";
		result->automatic_override = true;
	}
	set_schedule(result, input);
	return 0;
}
