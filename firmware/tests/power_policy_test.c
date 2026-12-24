#include "power_policy.h"
#include "pmic_observation.h"

#include <assert.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

static void test_pmic_sampling(void)
{
	assert(gl_pmic_sample_period_ms(false) == 1000);
	assert(gl_pmic_sample_period_ms(true) == 5000);
	/* GNSS is intentionally paused during stationary sampling, so UNKNOWN is
	 * acceptable when quiet ADXL evidence is trusted and no recent speed says moving. */
	assert(gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_UNKNOWN,
		true, true, false, 0.0));
	assert(gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_STATIONARY,
		true, true, false, 0.0));
	assert(!gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_MOVING,
		true, true, false, 0.0));
	assert(!gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_UNKNOWN,
		false, true, false, 0.0));
	assert(!gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_UNKNOWN,
		true, false, false, 0.0));
	assert(!gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_UNKNOWN,
		true, true, true, 0.31));
	assert(gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_UNKNOWN,
		true, true, true, 0.30));
	assert(!gl_pmic_motion_allows_slow_sampling(GL_POWER_MOTION_UNKNOWN,
		true, true, true, NAN));
	assert(gl_pmic_sample_due(0, -1, 5000));
	assert(!gl_pmic_sample_due(4999, 0, 5000));
	assert(gl_pmic_sample_due(5000, 0, 5000));
	assert(gl_pmic_sample_due(2000, 1000, 1000));
	assert(gl_pmic_sample_due(500, 1000, 5000));

	gl_pmic_observation observation;
	gl_pmic_observation_reset(&observation, 0);
	gl_pmic_observation_record(&observation, 0, 1000, true, 2.0);
	gl_pmic_observation_record(&observation, 1000, 1000, true, 4.0);
	gl_pmic_observation_record(&observation, 1000, 1000, true, 99.0);
	gl_pmic_observation_record(&observation, 6000, 5000, true, 8.0);
	gl_pmic_observation_break(&observation);
	gl_pmic_observation_record(&observation, 7000, 1000, true, 0.0);
	gl_pmic_observation_record(&observation, 8000, 1000, true, NAN);
	gl_pmic_observation_record(&observation, 9000, 1000, true, -1.0);
	gl_pmic_observation_record(&observation, 10000, 1000, false, 2.0);
	gl_pmic_observation_record(&observation, 11000, 1000, true, 4.0);
	gl_pmic_observation_record(&observation, 18000, 5000, true, 4.0);
	gl_power_data power = { .has_battery_current_ma = true, .has_current_sample_count = true,
		.has_current_coverage_ratio = true, .has_elapsed_battery_only_s = true };
	gl_pmic_observation_finish(&observation, 19000, &power);
	assert(!power.has_battery_current_ma && !power.has_current_sample_count &&
	       !power.has_current_coverage_ratio && !power.has_elapsed_battery_only_s);
	assert(power.pmic_sampling.enabled && power.pmic_sampling.window_ms == 19000);
	assert(power.pmic_sampling.covered_ms == 6000 && power.pmic_sampling.sample_count == 6);
	assert(power.pmic_sampling.slow_sample_count == 2);
	assert(fabs(power.pmic_sampling.estimated_current_ma - 5.5) < 0.001);

	gl_pmic_observation_record(&observation, 19500, 1000, true, 5.0);
	gl_pmic_observation_record(&observation, 100, 1000, true, 0.0);
	gl_pmic_observation_record(&observation, 1100, 1000, true, 0.0);
	gl_pmic_observation_finish(&observation, 1100, &power);
	assert(power.pmic_sampling.window_ms == 1000 && power.pmic_sampling.covered_ms == 1000);
	assert(power.pmic_sampling.sample_count == 2 && power.pmic_sampling.estimated_current_ma == 0);
	gl_pmic_observation_finish(&observation, (int64_t)UINT32_MAX + 1200, &power);
	assert(!power.pmic_sampling.enabled);
}

static void test_reused_soc_sample(void)
{
	gl_power_policy_state state = {0};
	gl_power_policy_result result;
	gl_power_policy_input input = { .automatic_enabled = true,
		.requested_mode = "normal_moving", .soc_known = true, .soc_pct = 4.0 };
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(state.critical_count == 1 && state.warning_count == 1);
	input.soc_sample_reused = true;
	for (unsigned i = 1; i < 5; ++i) {
		input.monotonic_ms = i * 1000;
		assert(gl_power_policy_update(&state, &input, &result) == 0);
		assert(!result.warning_active && !result.critical);
	}
	input.soc_sample_reused = false;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(result.warning_active && result.critical);
}

static gl_power_policy_result update(gl_power_policy_state *state, bool automatic,
				    const char *mode, bool soc_known, double soc)
{
	gl_power_policy_input input = { .automatic_enabled = automatic,
		.requested_mode = mode, .soc_known = soc_known, .soc_pct = soc };
	gl_power_policy_result result;
	assert(gl_power_policy_update(state, &input, &result) == 0);
	return result;
}

static void begin_vehicle(gl_power_policy_state *state, gl_power_policy_input *input)
{
	*state = (gl_power_policy_state){0};
	*input = (gl_power_policy_input){
		.automatic_enabled = true, .requested_mode = "normal_moving",
		.soc_known = true, .soc_pct = 90.0, .motion_fresh = true,
		.motion_state = GL_POWER_MOTION_MOVING, .activity_irq_available = true,
		.speed_available = true, .speed_mps = 12.0,
		.monotonic_ms = 1000, .speed_observed_ms = 1000,
	};
	gl_power_policy_result result;
	assert(gl_power_policy_update(state, input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	input->monotonic_ms = input->speed_observed_ms = 2000;
	assert(gl_power_policy_update(state, input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0);
}

static void test_vehicle_hold_precedence(void)
{
	gl_power_policy_state state;
	gl_power_policy_input input;
	gl_power_policy_result result;
	begin_vehicle(&state, &input);
	/* A new PVT inside the vehicle hysteresis margin renews the bound. */
	input.speed_mps = 7.0;
	input.monotonic_ms = input.speed_observed_ms = 30000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.mode_reason, "automatic_speed_class") == 0);
	input.monotonic_ms = 65001; /* same PVT has aged past 35s */
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.mode_reason, "automatic_vehicle_hold") == 0);
	input.speed_available = false;
	input.monotonic_ms = 119999;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0);
	input.monotonic_ms = 120000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	begin_vehicle(&state, &input);
	input.speed_available = false;
	input.motion_fresh = false;
	input.monotonic_ms = 3000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	input.motion_fresh = true;
	input.monotonic_ms = 4000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	begin_vehicle(&state, &input);
	input.speed_available = false;
	input.motion_state = GL_POWER_MOTION_UNKNOWN;
	input.stationary_quiet_confirmed = true;
	input.quiet_duration_s = 1800;
	input.monotonic_ms = 3000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "long_stationary") == 0 && result.gnss_allowed &&
	       result.gnss_interval_s == 3600 && result.environment_interval_s == 300 &&
	       result.upload_interval_s == 900);
	input.stationary_quiet_confirmed = false;
	input.motion_state = GL_POWER_MOTION_MOVING;
	input.monotonic_ms = 4000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	begin_vehicle(&state, &input);
	input.speed_available = false;
	input.requested_mode = "eco_moving";
	input.monotonic_ms = 3000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "eco_moving") == 0);
	input.requested_mode = "normal_moving";
	input.monotonic_ms = 4000;
	assert(gl_power_policy_update(&state, &input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	begin_vehicle(&state, &input);
	input.speed_available = false;
	input.soc_pct = 10.0;
	for (unsigned i = 0; i < 3; ++i) {
		input.monotonic_ms += 1000;
		assert(gl_power_policy_update(&state, &input, &result) == 0);
	}
	assert(strcmp(result.effective_mode, "low_power") == 0);
	input.soc_pct = 15.0;
	for (unsigned i = 0; i < 3; ++i) {
		input.monotonic_ms += 1000;
		assert(gl_power_policy_update(&state, &input, &result) == 0);
	}
	assert(strcmp(result.effective_mode, "normal_moving") == 0);

	begin_vehicle(&state, &input);
	input.speed_available = false;
	input.soc_pct = 5.0;
	for (unsigned i = 0; i < 3; ++i) {
		input.monotonic_ms += 1000;
		assert(gl_power_policy_update(&state, &input, &result) == 0);
	}
	assert(strcmp(result.effective_mode, "critical_reserve") == 0 &&
	       !result.gnss_allowed && !result.upload_allowed);
}

static void test_gnss_duty_cycling_selection(void)
{
	gl_power_policy_result result = {
		.effective_mode = "normal_moving", .gnss_interval_s = 30,
		.gnss_allowed = true,
	};
	assert(!gl_power_gnss_duty_cycling_enabled(&result, false));
	assert(gl_power_gnss_duty_cycling_enabled(&result, true));
	result.effective_mode = "walking";
	result.gnss_interval_s = 20;
	assert(gl_power_gnss_duty_cycling_enabled(&result, true));
	result.effective_mode = "cycling";
	result.gnss_interval_s = 10;
	assert(gl_power_gnss_duty_cycling_enabled(&result, true));
	result.effective_mode = "vehicle";
	result.gnss_interval_s = 5;
	assert(gl_power_gnss_duty_cycling_enabled(&result, true));

	const char *excluded[] = { "high_accuracy", "usb_power", "stationary",
		"long_stationary", "eco_moving", "low_power", "critical_reserve", "unknown" };
	for (size_t i = 0; i < sizeof(excluded) / sizeof(excluded[0]); ++i) {
		result.effective_mode = excluded[i];
		assert(!gl_power_gnss_duty_cycling_enabled(&result, true));
	}
	result.effective_mode = "normal_moving";
	result.gnss_interval_s = 0;
	assert(!gl_power_gnss_duty_cycling_enabled(&result, true));
	result.gnss_interval_s = 31;
	assert(!gl_power_gnss_duty_cycling_enabled(&result, true));
	result.gnss_interval_s = 30;
	result.gnss_allowed = false;
	assert(!gl_power_gnss_duty_cycling_enabled(&result, true));
	assert(!gl_power_gnss_duty_cycling_enabled(NULL, true));
}

int main(void)
{
	test_gnss_duty_cycling_selection();
	test_vehicle_hold_precedence();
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
	assert(strcmp(result.effective_mode, "long_stationary") == 0 && result.gnss_allowed &&
	       result.gnss_interval_s == 3600 && result.environment_interval_s == 300 &&
	       result.upload_interval_s == 900);
	/* Critical reserve keeps precedence over the hourly long-stationary fix.
	 * After battery recovery, fresh movement returns to normal cadence. */
	motion_input.soc_pct = 4.0;
	for (unsigned i = 0; i < 3; ++i)
		assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "critical_reserve") == 0 &&
	       !result.gnss_allowed && !result.upload_allowed);
	motion_input.soc_pct = 10.0;
	for (unsigned i = 0; i < 3; ++i)
		assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "low_power") == 0 && result.gnss_allowed &&
	       result.gnss_interval_s == 3600);
	motion_input.soc_pct = 15.0;
	for (unsigned i = 0; i < 3; ++i)
		assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	motion_input.stationary_quiet_confirmed = false;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	motion_input.monotonic_ms += 1000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 && result.gnss_allowed &&
	       result.gnss_interval_s == 30);
	motion_input.quiet_duration_s = 60;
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
	assert(strcmp(result.mode_reason, "automatic_speed_class") == 0);
	motion_input.speed_available = false;
	motion_input.monotonic_ms = 7000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0 && result.gnss_interval_s == 2 &&
	       strcmp(result.mode_reason, "automatic_vehicle_hold") == 0);
	/* A duplicate qualifying PVT cannot renew the hold's timestamp. */
	motion_input.speed_available = true;
	motion_input.speed_mps = 12.0;
	motion_input.speed_observed_ms = 6000;
	motion_input.monotonic_ms = 12000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0);
	/* Fresh slow/unknown samples preserve the committed vehicle cadence, while
	 * repeating the same PVT timestamp cannot extend its 90 second lease. */
	motion_input.speed_available = true;
	motion_input.speed_mps = 2.0;
	motion_input.monotonic_ms = 13000;
	motion_input.speed_observed_ms = 13000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0 &&
	       strcmp(result.mode_reason, "automatic_vehicle_hold") == 0);
	motion_input.speed_available = false;
	motion_input.monotonic_ms = 95000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0);
	motion_input.monotonic_ms = 96000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0 && result.gnss_interval_s == 30 &&
	       strcmp(result.mode_reason, "automatic_moving") == 0);
	/* Expiry requires two fresh, distinct PVTs before a slower class can commit. */
	motion_input.speed_available = true;
	motion_input.speed_mps = 5.0;
	motion_input.monotonic_ms = 97000;
	motion_input.speed_observed_ms = 7000; /* stale prior observation */
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.speed_observed_ms = 97000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.monotonic_ms = 98000;
	motion_input.speed_observed_ms = 98000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "cycling") == 0 && result.gnss_interval_s == 7);
	/* Two fresh vehicle observations start a new bounded hold. */
	motion_input.speed_mps = 12.0;
	motion_input.monotonic_ms = 99000;
	motion_input.speed_observed_ms = 99000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	motion_input.monotonic_ms = 100000;
	motion_input.speed_observed_ms = 100000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0);
	/* Confirmed stationary and stale motion override/reset the vehicle hold. */
	motion_input.speed_available = false;
	motion_input.motion_state = GL_POWER_MOTION_STATIONARY;
	motion_input.stationary_quiet_confirmed = true;
	motion_input.stationary_duration_s = 60;
	motion_input.quiet_duration_s = 60;
	motion_input.monotonic_ms = 101000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "stationary") == 0);
	motion_input.stationary_quiet_confirmed = false;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	motion_input.motion_fresh = false;
	motion_input.motion_age_s = 71;
	motion_input.monotonic_ms = 102000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	/* A fresh unknown-motion interval may hold cadence after a real vehicle PVT. */
	motion_input.motion_fresh = true;
	motion_input.motion_age_s = 1;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	motion_input.speed_available = true;
	motion_input.speed_mps = 12.0;
	motion_input.monotonic_ms = 103000;
	motion_input.speed_observed_ms = 103000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	motion_input.monotonic_ms = 104000;
	motion_input.speed_observed_ms = 104000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	motion_input.speed_available = false;
	motion_input.motion_state = GL_POWER_MOTION_UNKNOWN;
	motion_input.monotonic_ms = 105000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "vehicle") == 0 &&
	       strcmp(result.mode_reason, "automatic_vehicle_hold") == 0);
	motion_input.usb_powered = true;
	motion_input.controlled_stationary_sleep = true;
	motion_input.monotonic_ms = 106000;
	assert(gl_power_policy_update(&state, &motion_input, &result) == 0);
	assert(strcmp(result.effective_mode, "normal_moving") == 0);
	motion_input.usb_powered = false;
	motion_input.controlled_stationary_sleep = false;
	motion_input.gnss_fresh = true;
	motion_input.motion_state = GL_POWER_MOTION_MOVING;
	motion_input.speed_available = false;
	motion_input.monotonic_ms = 107000;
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
	test_pmic_sampling();
	test_reused_soc_sample();
	puts("power_policy_test: ok");
	return 0;
}
