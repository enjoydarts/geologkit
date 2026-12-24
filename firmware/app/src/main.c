#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/drivers/sensor/npm13xx_charger.h>
#include <zephyr/drivers/mfd/npm13xx.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/printk.h>
#include <math.h>
#include <string.h>
#include <nrf_fuel_gauge.h>
#include "geologkit_core.h"
#include "lp803448_model.h"
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
#include <zephyr/sys/timeutil.h>
#include "autonomous_uplink.h"
#include "gnss.h"
#if defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY)
#include "motion_telemetry.h"
#endif
#endif
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
#include "power_policy.h"
#endif
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
#include "pmic_observation.h"
#endif
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
#include "status_led_settings.h"
#include <pm_config.h>
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
#include "device_config.h"
#endif
#endif

#define SAMPLE_PERIOD_SECONDS 60
#define FUEL_GAUGE_PERIOD_SECONDS 1
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
#if defined(CONFIG_GEOLOGKIT_SECURE_FOTA)
#define FIRMWARE_VERSION CONFIG_MCUBOOT_IMGTOOL_SIGN_VERSION
#elif defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS) || (defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY) && defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY) && defined(CONFIG_GEOLOGKIT_STATUS_LED))
#define FIRMWARE_VERSION "0.1.24"
#elif defined(CONFIG_GEOLOGKIT_STATUS_LED) || defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
#define FIRMWARE_VERSION "0.1.5"
#elif defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
#define FIRMWARE_VERSION "0.1.4"
#else
#define FIRMWARE_VERSION "0.1.3"
#endif
#else
#define FIRMWARE_VERSION "0.1.1"
#endif
#define TELEMETRY_BUFFER_SIZE 2048
#define NPM13XX_CHARGE_COMPLETE_MASK BIT(1)
#define NPM13XX_CHARGE_TRICKLE_MASK BIT(2)
#define NPM13XX_CHARGE_CC_MASK BIT(3)
#define NPM13XX_CHARGE_CV_MASK BIT(4)

static const struct device *const sensor = DEVICE_DT_GET_ANY(bosch_bme680);
static const struct device *const charger = DEVICE_DT_GET(DT_NODELABEL(npm1300_charger));
static const struct device *const pmic = DEVICE_DT_GET(DT_NODELABEL(pmic_main));
static char batch[TELEMETRY_BUFFER_SIZE];
static bool fuel_gauge_ready;
static int64_t fuel_gauge_reference_ms;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
static gl_power_policy_state power_policy_state;
static gl_power_policy_result power_policy = {
    .requested_mode = "normal_moving",
    .effective_mode = "normal_moving",
    .mode_reason = "automatic_policy_disabled",
    .gnss_interval_s = 30,
    .environment_interval_s = 60,
    .upload_interval_s = 300,
    .gnss_allowed = true,
    .upload_allowed = true,
};
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
static struct gl_device_config active_remote_config = {
    .mode = "normal_moving", .gps_interval_s = 30,
    .env_interval_s = 60, .upload_interval_s = 300,
};
#endif
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
static gl_pmic_observation pmic_observation;
static int64_t pmic_last_health_sample_ms = -1;
static bool pmic_force_fast_sample;
static uint8_t fuel_gauge_restart_failures;
static int64_t fuel_gauge_retry_after_ms;
#else
static double power_current_sum_ma;
static uint32_t power_current_sample_count;
static int64_t power_window_start_ms;
static int64_t power_last_state_sample_ms;
static uint64_t power_window_classified_ms;
static uint64_t power_window_battery_only_ms;
static bool power_window_started;
static bool power_last_source_known;
static bool power_last_battery_only;
#endif
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
static bool location_tracking_started;
static bool location_intermittent;
static int64_t location_acquisition_deadline_ms;
static int64_t location_next_attempt_ms;
static int64_t location_last_attempt_ms;
static uint32_t previous_gnss_interval_s;
static bool controlled_stationary_sleep;
static bool location_battery_powered;
static bool location_duty_cycling_requested;
static bool location_tracking_duty_cycling_requested;
#endif

static void power_add_flag(gl_power_data *power, const char *flag)
{
    for (size_t i = 0; i < power->quality_flag_count; ++i)
        if (strcmp(power->quality_flags[i], flag) == 0) return;
    if (power->quality_flag_count < sizeof power->quality_flags / sizeof power->quality_flags[0])
        power->quality_flags[power->quality_flag_count++] = flag;
}

static void power_initialize(gl_power_data *power)
{
    power->enabled = true;
    power->soc_quality = fuel_gauge_ready ? "initializing" : "unavailable";
    power->model_id = "lp803448-nordic-asset-tracker-v1.2.9";
    power->power_source = "unknown";
    power->charging_state = "unknown";
    power->requested_mode = "normal_moving";
    power->effective_mode = "normal_moving";
    power->mode_reason = "automatic_policy_disabled";
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    power->policy_version = 8;
#else
    power->policy_version = 4;
#endif
    power->has_policy_version = true;
    power->has_current_sample_count = true;
    power->current_sample_count = 0;
    power_add_flag(power, "model_accuracy_unverified");
}

#if !defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
static void power_record_source_sample(const gl_power_data *power, int64_t sampled_ms)
{
    if (!power_window_started) {
        power_window_start_ms = sampled_ms;
        power_window_started = true;
    }
    const bool source_known = strcmp(power->power_source, "unknown") != 0;
    const bool battery_only = strcmp(power->power_source, "battery") == 0;
    if (power_last_state_sample_ms > 0 && source_known && power_last_source_known) {
        const int64_t elapsed = sampled_ms - power_last_state_sample_ms;
        /* Do not interpolate across long sample gaps or an observed source
         * transition: the exact transition time is unavailable. */
        if (elapsed > 0 && elapsed <= 2 * FUEL_GAUGE_PERIOD_SECONDS * 1000 &&
            battery_only == power_last_battery_only) {
            power_window_classified_ms += (uint64_t)elapsed;
            if (battery_only) power_window_battery_only_ms += (uint64_t)elapsed;
        }
    }
    power_last_state_sample_ms = sampled_ms;
    power_last_source_known = source_known;
    power_last_battery_only = battery_only;
}
#endif

static void power_apply_policy(gl_health *health, bool soc_sample_reused)
{
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    gl_device_config_get(&active_remote_config);
#endif
    gl_power_policy_input input = {
#if defined(CONFIG_GEOLOGKIT_ADAPTIVE_POWER)
        .automatic_enabled = true,
#else
        .automatic_enabled = false,
#endif
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
        .requested_mode = active_remote_config.mode,
#else
        .requested_mode = "normal_moving",
#endif
        .soc_known = health->power.has_soc_pct,
        .soc_pct = health->power.soc_pct,
        .soc_sample_reused = soc_sample_reused,
        .usb_powered = health->power.enabled && strcmp(health->power.power_source, "usb") == 0,
        .monotonic_ms = (uint64_t)k_uptime_get(),
    };
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    input.automatic_enabled = active_remote_config.automatic_enabled;
    input.adaptive_stationary_gps_interval_s = active_remote_config.adaptive_stationary_gps_interval_s;
    input.adaptive_walking_gps_interval_s = active_remote_config.adaptive_walking_gps_interval_s;
    input.adaptive_cycling_gps_interval_s = active_remote_config.adaptive_cycling_gps_interval_s;
    input.adaptive_vehicle_gps_interval_s = active_remote_config.adaptive_vehicle_gps_interval_s;
    input.adaptive_long_stationary_after_s = active_remote_config.adaptive_long_stationary_after_s;
    if (strcmp(active_remote_config.mode, "high_accuracy") == 0) {
        gl_observation_time clock = { .monotonic_ms = input.monotonic_ms, .time_quality = "unknown" };
        char run_id[GL_AUTONOMOUS_RUN_ID_SIZE];
        gl_autonomous_observation(&clock, run_id);
        input.high_accuracy_expired = !clock.timestamp_known || !active_remote_config.high_accuracy_until_ms ||
            clock.observed_at_ms >= active_remote_config.high_accuracy_until_ms;
    }
#endif
#if defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    health->power.has_motion_evidence = true;
#endif
    gl_motion_state_snapshot_data motion;
    const bool motion_fresh = gl_motion_state_snapshot(&motion);
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    health->power.motion_irq_available = motion.activity_irq_available;
#endif
    if (motion_fresh && input.monotonic_ms >= motion.observed_monotonic_ms) {
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        health->power.motion_fresh = input.monotonic_ms - motion.observed_monotonic_ms <= UINT64_C(70000);
        health->power.stationary_quiet_confirmed = motion.stationary_quiet_confirmed;
        health->power.stationary_quiet_duration_s = motion.stationary_quiet_duration_s;
#endif
        if (input.automatic_enabled && strcmp(input.requested_mode, "normal_moving") == 0) {
            input.motion_fresh = true;
            input.motion_age_s = (uint32_t)((input.monotonic_ms - motion.observed_monotonic_ms) / 1000);
            input.gnss_fresh = motion.gnss_speed_fresh;
            input.quiet_motion = motion.quiet_motion;
            input.stationary_quiet_confirmed = motion.stationary_quiet_confirmed;
            input.quiet_duration_s = motion.stationary_quiet_duration_s;
            input.speed_available = motion.speed_available;
            input.speed_mps = motion.speed_mps;
            input.speed_observed_ms = motion.speed_observed_ms;
            input.activity_irq_available = motion.activity_irq_available;
            input.controlled_stationary_sleep = controlled_stationary_sleep &&
                !location_tracking_started && power_policy.automatic_override &&
                strcmp(power_policy.effective_mode, "stationary") == 0 &&
                location_next_attempt_ms > (int64_t)input.monotonic_ms;
            if (motion.state == GL_MOTION_MOVING) input.motion_state = GL_POWER_MOTION_MOVING;
            else if (motion.state == GL_MOTION_STATIONARY) {
                input.motion_state = GL_POWER_MOTION_STATIONARY;
                /* The classifier requires fresh GNSS and quiet windows spanning at least 60 seconds. */
                input.stationary_duration_s = 60;
            }
        }
    }
#endif
    gl_power_policy_result next;
    if (gl_power_policy_update(&power_policy_state, &input, &next) != 0) return;
    power_policy = next;
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    if (strcmp(power_policy.effective_mode, "stationary") != 0 || input.usb_powered ||
        power_policy_state.stage != 0U || !input.automatic_enabled ||
        strcmp(input.requested_mode, "normal_moving") != 0) {
        controlled_stationary_sleep = false;
    }
#endif
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    /* Keep manual schedules tied to the device config. The existing power
     * policy still overrides these values for low and critical battery. */
    if (!power_policy.automatic_override && strcmp(active_remote_config.mode, "usb_power") == 0 &&
        !input.usb_powered) {
        power_policy.effective_mode = "normal_moving";
        power_policy.mode_reason = "usb_power_unavailable";
        power_policy.gnss_interval_s = 30;
        power_policy.environment_interval_s = 60;
        power_policy.upload_interval_s = 300;
    } else if (!power_policy.automatic_override) {
        power_policy.gnss_interval_s = active_remote_config.gps_interval_s;
        power_policy.environment_interval_s = active_remote_config.env_interval_s;
        power_policy.upload_interval_s = active_remote_config.upload_interval_s;
    }
#endif
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    /* Keep the last confirmed source through a transient gauge read error.
     * At startup, unknown power uses the full-performance profile. */
    if (strcmp(health->power.power_source, "battery") == 0)
        location_battery_powered = true;
    else if (input.usb_powered)
        location_battery_powered = false;
    location_duty_cycling_requested = gl_power_gnss_duty_cycling_enabled(
        &power_policy, location_battery_powered);
    const bool allow_battery_catchup = input.automatic_enabled && !input.usb_powered &&
        input.soc_known && input.soc_pct > 20.0 && !power_policy.warning_active &&
        power_policy_state.stage == 0U && strcmp(power_policy.requested_mode, "normal_moving") == 0;
    gl_autonomous_set_power_policy(power_policy.upload_interval_s, power_policy.upload_allowed,
        input.usb_powered, allow_battery_catchup,
        strcmp(power_policy.effective_mode, "long_stationary") == 0);
#endif
    health->power.requested_mode = power_policy.requested_mode;
    health->power.effective_mode = power_policy.effective_mode;
    health->power.mode_reason = power_policy.mode_reason;
    health->power.has_schedule = true;
    health->power.gps_interval_s = power_policy.gnss_allowed ? power_policy.gnss_interval_s : 0;
    health->power.env_interval_s = power_policy.environment_interval_s;
    health->power.upload_interval_s = power_policy.upload_allowed ? power_policy.upload_interval_s : 0;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    health->power.has_config_version = active_remote_config.applied_version > 0;
    health->power.config_version = active_remote_config.applied_version;
#endif
    if (power_policy.warning_active) power_add_flag(&health->power, "battery_warning_20_percent");
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    gl_status_led_set_condition(GL_STATUS_LED_LOW_BATTERY, power_policy.warning_active);
    gl_status_led_set_low_power(power_policy.critical);
#endif
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    if (!power_policy.gnss_allowed && location_tracking_started) {
        if (gl_gnss_tracking_pause() == 0) location_tracking_started = false;
    }
#endif
}

static void power_finish_window(gl_health *health)
{
    if (!health->power.enabled) return;
    const int64_t now = k_uptime_get();
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
    gl_pmic_observation_finish(&pmic_observation, now, &health->power);
#else
    const uint64_t elapsed_ms = power_window_started && now > power_window_start_ms
        ? (uint64_t)(now - power_window_start_ms) : 0;
    health->power.current_sample_count = power_current_sample_count;
    if (power_current_sample_count) {
        health->power.battery_current_ma = power_current_sum_ma / power_current_sample_count;
        health->power.has_battery_current_ma = isfinite(health->power.battery_current_ma);
        const uint64_t expected_samples = elapsed_ms ? (elapsed_ms + 999U) / 1000U : 0;
        health->power.current_coverage_ratio = expected_samples
            ? fmin(1.0, (double)power_current_sample_count / (double)expected_samples) : 0.0;
        health->power.has_current_coverage_ratio = true;
        if (health->power.current_coverage_ratio < 1.0)
            power_add_flag(&health->power, "current_partial_coverage");
    } else {
        power_add_flag(&health->power, "current_unavailable");
    }
    if (elapsed_ms && power_window_classified_ms >= (elapsed_ms * 9U) / 10U) {
        const uint64_t battery_only_s = power_window_battery_only_ms / 1000U;
        health->power.elapsed_battery_only_s = battery_only_s > UINT32_MAX
            ? UINT32_MAX : (uint32_t)battery_only_s;
        health->power.has_elapsed_battery_only_s = true;
    } else if (power_window_classified_ms) {
        power_add_flag(&health->power, "battery_only_time_partial");
    }
#endif
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    if (gl_gnss_tracking_power_saving_active())
        power_add_flag(&health->power, "gnss_psm_performance_configured");
    else if (location_duty_cycling_requested && location_tracking_started)
        power_add_flag(&health->power, "gnss_psm_performance_unavailable");
#endif
#if !defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
    power_current_sum_ma = 0.0;
    power_current_sample_count = 0;
    power_window_classified_ms = 0;
    power_window_battery_only_ms = 0;
    power_window_start_ms = now;
    power_window_started = true;
    power_last_state_sample_ms = 0;
    power_last_source_known = false;
#endif
}
#endif

static void inform_charging_state(int status)
{
    enum nrf_fuel_gauge_charge_state charge_state = NRF_FUEL_GAUGE_CHARGE_STATE_IDLE;
    if (status & NPM13XX_CHARGE_COMPLETE_MASK) {
        charge_state = NRF_FUEL_GAUGE_CHARGE_STATE_COMPLETE;
    } else if (status & NPM13XX_CHARGE_TRICKLE_MASK) {
        charge_state = NRF_FUEL_GAUGE_CHARGE_STATE_TRICKLE;
    } else if (status & NPM13XX_CHARGE_CC_MASK) {
        charge_state = NRF_FUEL_GAUGE_CHARGE_STATE_CC;
    } else if (status & NPM13XX_CHARGE_CV_MASK) {
        charge_state = NRF_FUEL_GAUGE_CHARGE_STATE_CV;
    }
    union nrf_fuel_gauge_ext_state_info_data state = {.charge_state = charge_state};
    (void)nrf_fuel_gauge_ext_state_update(NRF_FUEL_GAUGE_EXT_STATE_INFO_CHARGE_STATE_CHANGE, &state);
}

static bool initialize_fuel_gauge(void)
{
    struct sensor_value value;
    if (!device_is_ready(pmic) || !device_is_ready(charger) || sensor_sample_fetch(charger) != 0) {
        return false;
    }
    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_VOLTAGE, &value) != 0) return false;
    struct nrf_fuel_gauge_init_parameters parameters = {
        .model = &battery_model,
        .v0 = (float)sensor_value_to_double(&value),
    };
    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_AVG_CURRENT, &value) != 0) return false;
    parameters.i0 = -(float)sensor_value_to_double(&value);
    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_TEMP, &value) != 0) return false;
    parameters.t0 = (float)sensor_value_to_double(&value);
    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_DESIRED_CHARGING_CURRENT, &value) != 0) return false;
    const float max_charge_current = (float)sensor_value_to_double(&value);
    if (nrf_fuel_gauge_init(&parameters, NULL) < 0 ||
        nrf_fuel_gauge_ext_state_update(NRF_FUEL_GAUGE_EXT_STATE_INFO_CHARGE_CURRENT_LIMIT,
                                        &(union nrf_fuel_gauge_ext_state_info_data){
                                            .charge_current_limit = max_charge_current}) < 0 ||
        nrf_fuel_gauge_ext_state_update(NRF_FUEL_GAUGE_EXT_STATE_INFO_TERM_CURRENT,
                                        &(union nrf_fuel_gauge_ext_state_info_data){
                                            .charge_term_current = max_charge_current / 10.0f}) < 0) return false;
    fuel_gauge_reference_ms = k_uptime_get();
    return true;
}

#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
static bool restart_fuel_gauge(int64_t now_ms)
{
    if (initialize_fuel_gauge()) {
        fuel_gauge_restart_failures = 0;
        return true;
    }
    ++fuel_gauge_restart_failures;
    fuel_gauge_retry_after_ms = now_ms + 30 * 1000;
    return false;
}
#endif

static bool read_channel(enum sensor_channel channel, double *result)
{
    struct sensor_value sample;
    if (!device_is_ready(sensor) || sensor_channel_get(sensor, channel, &sample) != 0) {
        return false;
    }
    *result = sensor_value_to_double(&sample);
    return isfinite(*result);
}

static gl_environment sample_environment(void)
{
    gl_environment environment = {
        .status = "error",
    };
    if (!device_is_ready(sensor) || sensor_sample_fetch(sensor) != 0) {
        return environment;
    }

    environment.has_temperature = read_channel(SENSOR_CHAN_AMBIENT_TEMP, &environment.temperature_c);
    environment.has_humidity = read_channel(SENSOR_CHAN_HUMIDITY, &environment.humidity_pct);
    double pressure_kpa;
    if (read_channel(SENSOR_CHAN_PRESS, &pressure_kpa)) {
        environment.pressure_hpa = pressure_kpa * 10.0;
        environment.has_pressure = true;
    }
    environment.status = environment.has_temperature && environment.has_humidity && environment.has_pressure
        ? "ok" : (environment.has_temperature || environment.has_humidity || environment.has_pressure
            ? "partial" : "error");
    return environment;
}

static gl_health sample_health(void)
{
    gl_health health = {0};
    struct sensor_value value;
    bool fuel_gauge_reinitialized = false;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    power_initialize(&health.power);
#endif

    if (!device_is_ready(charger) || sensor_sample_fetch(charger) != 0) {
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        power_add_flag(&health.power, "charger_unavailable");
#if !defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
        power_record_source_sample(&health.power, k_uptime_get());
#endif
#endif
        return health;
    }
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
    const int64_t health_read_ms = k_uptime_get();
    if (!fuel_gauge_ready && fuel_gauge_restart_failures < 3U &&
        health_read_ms >= fuel_gauge_retry_after_ms) {
        fuel_gauge_ready = restart_fuel_gauge(health_read_ms);
        fuel_gauge_reinitialized = fuel_gauge_ready;
    }
#endif

    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_VOLTAGE, &value) == 0) {
        health.battery_mv = value.val1 * 1000 + value.val2 / 1000;
        health.has_battery_mv = true;
    }

    if (sensor_channel_get(charger, SENSOR_CHAN_NPM13XX_CHARGER_STATUS, &value) == 0) {
        const int status = value.val1;
        health.charging = !(status & NPM13XX_CHARGE_COMPLETE_MASK) &&
                          (status & (NPM13XX_CHARGE_TRICKLE_MASK |
                                     NPM13XX_CHARGE_CC_MASK |
                                     NPM13XX_CHARGE_CV_MASK));
        health.has_charging = true;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        if (status & NPM13XX_CHARGE_COMPLETE_MASK) health.power.charging_state = "charged";
        else if (status & (NPM13XX_CHARGE_TRICKLE_MASK | NPM13XX_CHARGE_CC_MASK |
                           NPM13XX_CHARGE_CV_MASK)) health.power.charging_state = "charging";
        else health.power.charging_state = "not_charging";
#endif
        if (fuel_gauge_ready) {
            inform_charging_state(status);
            struct sensor_value vbus;
            if (sensor_channel_get(charger, SENSOR_CHAN_NPM13XX_CHARGER_VBUS_STATUS, &vbus) == 0) {
                (void)nrf_fuel_gauge_ext_state_update(
                    vbus.val1 & BIT(0) ? NRF_FUEL_GAUGE_EXT_STATE_INFO_VBUS_CONNECTED
                                       : NRF_FUEL_GAUGE_EXT_STATE_INFO_VBUS_DISCONNECTED,
                    NULL);
            }
        }
    }

#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    struct sensor_value vbus_presence;
    if (sensor_attr_get(charger, SENSOR_CHAN_NPM13XX_CHARGER_VBUS_STATUS,
                        SENSOR_ATTR_NPM13XX_CHARGER_VBUS_PRESENT, &vbus_presence) == 0) {
        health.power.power_source = vbus_presence.val1 ? "usb" : "battery";
    } else {
        power_add_flag(&health.power, "vbus_status_unavailable");
    }
    struct sensor_value power_current, battery_temperature;
    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_AVG_CURRENT, &power_current) == 0) {
        /* NPM13xx reports charging current as positive and discharge as
         * negative. Normalize the telemetry contract to discharge positive. */
        const double current_ma = -gl_power_current_a_to_ma(
            sensor_value_to_double(&power_current));
        if (isfinite(current_ma) && current_ma >= -10000.0 && current_ma <= 10000.0) {
#if !defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
            power_current_sum_ma += current_ma;
            if (power_current_sample_count < UINT32_MAX) ++power_current_sample_count;
#else
            health.power.battery_current_ma = current_ma;
            health.power.has_battery_current_ma = true;
#endif
        } else {
            power_add_flag(&health.power, "current_out_of_range");
        }
    } else {
        power_add_flag(&health.power, "current_unavailable");
    }
    if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_TEMP, &battery_temperature) == 0) {
        const double temp_c = sensor_value_to_double(&battery_temperature);
        if (isfinite(temp_c) && temp_c >= -50.0 && temp_c <= 100.0) {
            health.power.battery_temp_c = temp_c;
            health.power.has_battery_temp_c = true;
        } else {
            power_add_flag(&health.power, "battery_temp_out_of_range");
        }
    } else {
        power_add_flag(&health.power, "battery_temp_unavailable");
    }
#if !defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
    power_record_source_sample(&health.power, k_uptime_get());
#endif
#endif

    if (fuel_gauge_ready && !fuel_gauge_reinitialized) {
        struct sensor_value voltage_value, current_value, temperature_value;
        if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_VOLTAGE, &voltage_value) == 0 &&
            sensor_channel_get(charger, SENSOR_CHAN_GAUGE_AVG_CURRENT, &current_value) == 0 &&
            sensor_channel_get(charger, SENSOR_CHAN_GAUGE_TEMP, &temperature_value) == 0) {
            const float voltage = (float)sensor_value_to_double(&voltage_value);
            const float current = -(float)sensor_value_to_double(&current_value);
            const float temperature = (float)sensor_value_to_double(&temperature_value);
            float percentage = 0.0f;
            bool percentage_available = false;
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
            const int64_t now_ms = k_uptime_get();
            const int64_t elapsed_ms = now_ms - fuel_gauge_reference_ms;
            if (elapsed_ms <= 0 || elapsed_ms >
                (int64_t)(GL_PMIC_SAMPLE_IDLE_MS + 2U * GL_PMIC_SAMPLE_FAST_MS)) {
                /* Rebase the estimator after a missed interval instead of
                 * integrating one instantaneous load across an unknown gap. */
                fuel_gauge_ready = restart_fuel_gauge(now_ms);
                fuel_gauge_reinitialized = fuel_gauge_ready;
            } else {
                percentage = nrf_fuel_gauge_process(voltage, current, temperature,
                    (float)elapsed_ms / 1000.0f, NULL);
                fuel_gauge_reference_ms = now_ms;
                percentage_available = true;
            }
#else
            percentage = nrf_fuel_gauge_process(voltage, current, temperature,
                (float)(k_uptime_get() - fuel_gauge_reference_ms) / 1000.0f, NULL);
            fuel_gauge_reference_ms = k_uptime_get();
            percentage_available = true;
#endif
            if (percentage_available && isfinite(percentage) &&
                percentage >= 0.0f && percentage <= 100.0f) {
                    health.battery_pct = (int)(percentage + 0.5f);
                    health.has_battery_pct = true;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
                    health.power.soc_pct = percentage;
                    health.power.has_soc_pct = true;
                    health.power.soc_quality = "estimated";
#endif
            }
        }
    }

#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    if (!health.power.has_soc_pct) {
        health.power.soc_quality = fuel_gauge_ready ? "initializing" : "unavailable";
        power_add_flag(&health.power, "soc_not_ready");
    }
#endif

    return health;
}

#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
static bool pmic_health_sampling_stable_and_safe(const gl_health *health)
{
    if (!health->has_charging || health->charging ||
        strcmp(health->power.power_source, "battery") != 0 ||
        strcmp(health->power.charging_state, "not_charging") != 0 ||
        !health->power.has_soc_pct || health->power.soc_pct <= 30.0 ||
        !health->power.has_battery_temp_c || health->power.battery_temp_c < 5.0 ||
        health->power.battery_temp_c > 40.0 ||
        power_policy_state.stage != 0U || power_policy.warning_active ||
        !power_policy.automatic_override ||
        (strcmp(power_policy.effective_mode, "stationary") != 0 &&
         strcmp(power_policy.effective_mode, "long_stationary") != 0)) {
        return false;
    }
#if defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY)
    gl_motion_state_snapshot_data motion = {0};
    const uint64_t now_ms = (uint64_t)k_uptime_get();
    const bool has_motion = gl_motion_state_snapshot(&motion);
    const gl_power_motion_state motion_state = motion.state == GL_MOTION_MOVING
        ? GL_POWER_MOTION_MOVING
        : motion.state == GL_MOTION_STATIONARY ? GL_POWER_MOTION_STATIONARY
        : GL_POWER_MOTION_UNKNOWN;
    return has_motion &&
        gl_pmic_motion_allows_slow_sampling(motion_state,
            motion.stationary_quiet_confirmed, motion.activity_irq_available,
            motion.speed_available, motion.speed_mps) &&
        now_ms >= motion.observed_monotonic_ms &&
        now_ms - motion.observed_monotonic_ms <= UINT64_C(70000) &&
        !location_tracking_started && location_next_attempt_ms > (int64_t)now_ms &&
        !gl_autonomous_power_sensitive_work_active();
#else
    return false;
#endif
}

static void take_pmic_health(gl_health *health, uint32_t interval_ms, bool discontinuity)
{
    const char *previous_source = health->power.power_source;
    *health = sample_health();
    const int64_t sampled_ms = k_uptime_get();
    const bool source_transition = discontinuity || (previous_source &&
        strcmp(previous_source, "unknown") != 0 &&
        strcmp(health->power.power_source, "unknown") != 0 &&
        strcmp(previous_source, health->power.power_source) != 0);
    if (source_transition) gl_pmic_observation_break(&pmic_observation);
    const bool valid_battery_observation = !source_transition &&
        strcmp(health->power.power_source, "battery") == 0 &&
        health->has_charging && !health->charging &&
        strcmp(health->power.charging_state, "not_charging") == 0 &&
        health->power.has_battery_current_ma &&
        isfinite(health->power.battery_current_ma) &&
        health->power.battery_current_ma >= 0.0;
    gl_pmic_observation_record(&pmic_observation, sampled_ms, interval_ms,
        valid_battery_observation, health->power.battery_current_ma);
    pmic_last_health_sample_ms = sampled_ms;
    pmic_force_fast_sample = source_transition;
}
#endif

static void report(gl_batch_encoder *encoder, const gl_location *location,
                   const gl_environment *environment, gl_health *health,
                   uint64_t gnss_time_ms)
{
    gl_observation_time timestamp = {
        .monotonic_ms = k_uptime_get(),
        .time_quality = "unknown",
    };
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    if (gnss_time_ms) (void)gl_autonomous_time_sync_gnss(gnss_time_ms);
    char run_id[GL_AUTONOMOUS_RUN_ID_SIZE];
    gl_autonomous_observation(&timestamp, run_id);
    if (health) gl_autonomous_queue_health(health);
    if (gnss_time_ms) {
        timestamp.observed_at_ms = gnss_time_ms;
        timestamp.timestamp_known = true;
        timestamp.time_quality = "gnss";
    }
    uint32_t first_sequence = encoder->sequence;
#else
    ARG_UNUSED(gnss_time_ms);
#endif
    int encode_rc = gl_encode_batch(encoder, &timestamp, location, environment, health,
                                    batch, sizeof(batch), NULL);
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
    if (encode_rc != 0 && health && health->power.pmic_sampling.enabled) {
        /* Keep the telemetry envelope bounded when additive diagnostics do
         * not fit. The legacy current summary remains suppressed in this mode. */
        health->power.pmic_sampling.enabled = false;
        encode_rc = gl_encode_batch(encoder, &timestamp, location, environment, health,
                                    batch, sizeof(batch), NULL);
    }
#endif
    if (encode_rc != 0) {
        printk("Telemetry encoding failed\n");
        return;
    }
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    int rc = gl_autonomous_enqueue(encoder->boot_nonce, first_sequence,
                                   encoder->sequence - first_sequence, batch, strlen(batch),
                                   timestamp.test_run_id);
    if (rc) printk("GEOLOGKIT_UPLINK {\"status\":\"queue_error\",\"code\":%d}\n", rc);
#endif
    printk("GEOLOGKIT_TELEMETRY %s\n", batch);
}

#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
static void poll_location(gl_batch_encoder *encoder)
{
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    static bool had_fix;
    static int64_t next_report;
    bool tracking = location_tracking_started;
    const uint32_t gnss_interval = power_policy.gnss_interval_s;
    const bool long_stationary = strcmp(power_policy.effective_mode, "long_stationary") == 0;
    const bool automatic_stationary = power_policy.automatic_override &&
        (strcmp(power_policy.effective_mode, "stationary") == 0 ||
         strcmp(power_policy.effective_mode, "long_stationary") == 0) &&
        strcmp(power_policy.requested_mode, "normal_moving") == 0;
    bool intermittent = gnss_interval > 30U;
    int64_t now = k_uptime_get();
    if (!automatic_stationary || now >= location_next_attempt_ms) {
        controlled_stationary_sleep = false;
    }
    if (gnss_interval != previous_gnss_interval_s) {
        if (!location_tracking_started) {
            /* Entering long stationary must not force another fix just after
             * the shorter stationary schedule has completed an acquisition. */
            location_next_attempt_ms = now;
            if (long_stationary && location_last_attempt_ms > 0) {
                const int64_t next_hourly_attempt = location_last_attempt_ms + (int64_t)gnss_interval * 1000;
                if (next_hourly_attempt > now) location_next_attempt_ms = next_hourly_attempt;
            }
        }
        if (location_tracking_started && intermittent && !location_intermittent) {
            location_intermittent = true;
            location_acquisition_deadline_ms = now + 120000;
        } else if (location_tracking_started && !intermittent && location_intermittent) {
            location_intermittent = false;
            location_acquisition_deadline_ms = 0;
            next_report = now + (int64_t)gnss_interval * 1000;
        } else if (location_tracking_started && !intermittent &&
                   gnss_interval > 0U && next_report > now + (int64_t)gnss_interval * 1000) {
            /* Apply a faster walking/cycling/vehicle cadence promptly even if
             * GNSS was already tracking on a slower continuous schedule. */
            next_report = now + (int64_t)gnss_interval * 1000;
        }
        previous_gnss_interval_s = gnss_interval;
    }
#else
    static bool tracking, had_fix;
    static int64_t next_attempt, next_report;
    const bool intermittent = false;
    int64_t now = k_uptime_get();
#endif
    if (!gl_autonomous_modem_ready()) return;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    if (!power_policy.gnss_allowed) {
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
        gl_status_led_set_condition(GL_STATUS_LED_GNSS_SEEKING, false);
#endif
        return;
    }
    /* Modem GNSS power mode can only change while tracking is stopped.
     * Restart once when switching continuous profiles. Let an already
     * running bounded stationary acquisition finish before changing its
     * profile; USB and explicit high-accuracy requests take effect promptly. */
    const bool full_accuracy_requested = !location_battery_powered ||
        strcmp(power_policy.effective_mode, "high_accuracy") == 0 ||
        strcmp(power_policy.effective_mode, "usb_power") == 0;
    if (tracking && (!intermittent || full_accuracy_requested) &&
        location_tracking_duty_cycling_requested != location_duty_cycling_requested) {
        const int stop_rc = gl_gnss_tracking_stop();
        location_tracking_started = false;
        location_intermittent = false;
        controlled_stationary_sleep = false;
        tracking = false;
        location_next_attempt_ms = now + (stop_rc ? 5000 : 0);
        if (stop_rc) return;
    }
#endif
    struct gl_gnss_fix fix = {0};
    int rc;
    if (!tracking) {
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        if (now < location_next_attempt_ms) return;
        location_next_attempt_ms = now + 5000;
        gl_gnss_tracking_set_power_saving(location_duty_cycling_requested);
#else
        if (now < next_attempt) return;
        next_attempt = now + 5000;
#endif
        rc = gl_gnss_tracking_start();
        if (rc == -EBUSY) rc = gl_gnss_tracking_resume();
        if (rc) {
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
            if (long_stationary) {
                location_last_attempt_ms = now;
                location_next_attempt_ms = now + (int64_t)gnss_interval * 1000;
            }
#endif
            return;
        }
        tracking = true;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
        gl_status_led_set_condition(GL_STATUS_LED_GNSS_SEEKING, true);
#endif
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        location_tracking_started = true;
        location_tracking_duty_cycling_requested = location_duty_cycling_requested;
        location_intermittent = intermittent;
        if (intermittent) location_acquisition_deadline_ms = now + 120000;
#endif
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        if (!intermittent) next_report = now + (int64_t)gnss_interval * 1000;
#else
        next_report = now + 30000;
#endif
    }
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    intermittent = location_intermittent;
#endif
    rc = gl_gnss_tracking_poll(&fix);
    if (rc < 0) {
        /* Local provisioning can briefly deactivate the GNSS engine. */
        tracking = false;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        location_tracking_started = false;
        location_intermittent = false;
        if (long_stationary) location_last_attempt_ms = now;
        location_next_attempt_ms = now + (long_stationary ? (int64_t)gnss_interval * 1000 : 5000);
        controlled_stationary_sleep = false;
#endif
#if !defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        next_attempt = now + 5000;
#endif
        return;
    }
    bool acquisition_timeout = false;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    if (intermittent) {
        acquisition_timeout = now >= location_acquisition_deadline_ms;
        if (rc == 0 && !acquisition_timeout) return;
        if (rc > 0 && !fix.valid && !acquisition_timeout) return;
    } else
#endif
    {
        /* A missing PVT event is not a GNSS timeout and must not fabricate a
         * failure observation. The modem reports invalid fixes as fresh PVTs. */
        if (rc == 0) return;
    }
    const bool fresh_fix = rc > 0 && fix.valid;
    const bool has_ttff = fresh_fix && !acquisition_timeout && fix.has_ttff;
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    gl_status_led_set_condition(GL_STATUS_LED_GNSS_SEEKING, !fresh_fix);
#endif
    /* Publish the first fix promptly, then observe at the normal 30 s cadence. */
    const bool first_fix = fresh_fix && !had_fix;
    if (rc > 0) had_fix = fresh_fix;
    if (!intermittent && !first_fix && !has_ttff && now < next_report) return;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    if (!gnss_interval) return;
    if (!intermittent) next_report = now + (int64_t)gnss_interval * 1000;
#else
    next_report = now + 30000;
#endif
    gl_location location = {
        .method = "gnss", .status = "error",
        .ttff_ms = fix.ttff_ms, .has_ttff_ms = has_ttff,
    };
    uint64_t gnss_time_ms = 0;
    if (acquisition_timeout) {
        location.status = "timeout";
    } else if (fresh_fix) {
        location.status = "ok";
        location.latitude = fix.latitude;
        location.longitude = fix.longitude;
        location.accuracy_m = fix.accuracy_m;
        location.has_accuracy = isfinite(fix.accuracy_m) && fix.accuracy_m >= 0;
        /* The Nordic PVT API defines altitude above WGS-84 ellipsoid. */
        location.altitude_m = fix.altitude_m;
        location.has_altitude = isfinite(fix.altitude_m) && fabs(fix.altitude_m) <= 100000;
        location.altitude_datum = location.has_altitude ? "ellipsoid" : NULL;
        location.altitude_accuracy_m = fix.altitude_accuracy_m;
        location.has_altitude_accuracy = location.has_altitude &&
            isfinite(fix.altitude_accuracy_m) && fix.altitude_accuracy_m >= 0 &&
            fix.altitude_accuracy_m <= 100000;
        location.speed_mps = fix.speed_mps;
        location.has_speed = isfinite(fix.speed_mps) && fix.speed_mps >= 0 && fix.speed_mps <= 1000;
        if (fix.year >= 2020 && fix.month >= 1 && fix.month <= 12 && fix.day >= 1 && fix.day <= 31 &&
            fix.hour < 24 && fix.minute < 60 && fix.second < 60 && fix.millisecond < 1000) {
            const struct tm utc = {
                .tm_year = fix.year - 1900, .tm_mon = fix.month - 1, .tm_mday = fix.day,
                .tm_hour = fix.hour, .tm_min = fix.minute, .tm_sec = fix.second,
            };
            gnss_time_ms = (uint64_t)timeutil_timegm64(&utc) * 1000 + fix.millisecond;
        }
    } else if (fix.result == GL_GNSS_NO_FIX) location.status = "no_fix";
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
    if (intermittent) {
        const int stop_rc = gl_gnss_tracking_stop();
        location_tracking_started = false;
        location_intermittent = false;
        location_last_attempt_ms = now;
        location_next_attempt_ms = now + (int64_t)gnss_interval * 1000;
        /* A bounded no-fix window is still safe to stop when the sensor has
         * confirmed quiet; policy will wake GNSS immediately on activity. */
        controlled_stationary_sleep = stop_rc == 0 && automatic_stationary &&
            power_policy.effective_mode && strcmp(power_policy.effective_mode, "stationary") == 0;
    }
#endif
    if (rc > 0) {
        printk("GEOLOGKIT_GNSS {\"status\":\"%s\",\"satellites_visible\":%u,\"satellites_used\":%u,\"blocked\":%s,\"window_time_limited\":%s}\n",
               location.status, fix.satellites_visible, fix.satellites_used,
               fix.blocked ? "true" : "false", fix.window_time_limited ? "true" : "false");
    } else {
        printk("GEOLOGKIT_GNSS {\"status\":\"%s\",\"satellites_visible\":null,\"satellites_used\":null,\"blocked\":%s,\"window_time_limited\":null}\n",
               location.status, fix.blocked ? "true" : "false");
    }
    gl_autonomous_note_gnss_result(strcmp(location.status, "ok") == 0);
    report(encoder, &location, NULL, NULL, gnss_time_ms);
}
#endif

int main(void)
{
#if defined(CONFIG_GEOLOGKIT_STATUS_LED)
    int led_rc = gl_led_settings_init(PM_GEOLOGKIT_LED_SETTINGS_ID);
    if (led_rc) printk("GEOLOGKIT_LED {\"status\":\"init\",\"code\":%d}\n", led_rc);
#endif
#if defined(CONFIG_GEOLOGKIT_MOTION_PROBE)
    printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"main_started\"}\n");
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
    /* The dedicated USB probe owns the sensors and UART during raw capture. */
    return 0;
#endif
#endif
    const uint64_t boot_nonce = ((uint64_t)sys_rand32_get() << 32) | sys_rand32_get();
#if defined(CONFIG_GEOLOGKIT_STATUS_LED) && defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    if (gl_device_config_init() != 0) printk("GEOLOGKIT_CONFIG {\"status\":\"storage_error\"}\n");
#endif
    gl_batch_encoder encoder = {
        .boot_nonce = boot_nonce,
        .sequence = 0,
        .firmware_version = FIRMWARE_VERSION,
    };
#if defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY)
    gl_motion_telemetry_start(&encoder);
#endif

    if (!device_is_ready(sensor)) {
        printk("BME680 device unavailable; environmental records will report error\n");
    }
    fuel_gauge_ready = initialize_fuel_gauge();
    if (!fuel_gauge_ready) printk("Fuel gauge unavailable; battery percentage will be omitted\n");
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    (void)gl_autonomous_init(boot_nonce);
#endif

    int64_t last_report_ms = k_uptime_get();
    gl_health health = {0};
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
    gl_pmic_observation_reset(&pmic_observation, last_report_ms);
#endif
    for (;;) {
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        const uint32_t sampling_report_interval = power_policy.environment_interval_s != 0
            ? power_policy.environment_interval_s : SAMPLE_PERIOD_SECONDS;
#else
        const uint32_t sampling_report_interval = SAMPLE_PERIOD_SECONDS;
#endif
        const int64_t loop_ms = k_uptime_get();
        const bool report_due = loop_ms - last_report_ms >= (int64_t)sampling_report_interval * 1000;
        const bool stable_and_safe = !pmic_force_fast_sample &&
            pmic_health_sampling_stable_and_safe(&health);
        const uint32_t health_period_ms = gl_pmic_sample_period_ms(stable_and_safe);
        const int64_t sample_check_ms = k_uptime_get();
        bool health_sampled = report_due || gl_pmic_sample_due(
            sample_check_ms, pmic_last_health_sample_ms, health_period_ms);
        bool observation_break = false;
        if (!health_sampled) {
            struct sensor_value vbus_presence;
            if (sensor_attr_get(charger, SENSOR_CHAN_NPM13XX_CHARGER_VBUS_STATUS,
                                SENSOR_ATTR_NPM13XX_CHARGER_VBUS_PRESENT,
                                &vbus_presence) != 0) {
                health_sampled = true;
                observation_break = true;
            } else {
                const char *source = vbus_presence.val1 ? "usb" : "battery";
                if (strcmp(health.power.power_source, source) != 0) {
                    health_sampled = true;
                    observation_break = true;
                }
            }
        }
        if (health_sampled) {
            take_pmic_health(&health, health_period_ms, observation_break);
        }
#else
        health = sample_health();
#endif
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        power_apply_policy(&health,
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
            !health_sampled
#else
            false
#endif
        );
#endif
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
        gl_autonomous_note_health_ready(health.has_battery_mv && health.has_charging);
        poll_location(&encoder);
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK)
        gl_location groundfix;
        if (gl_autonomous_take_groundfix(&groundfix))
            report(&encoder, &groundfix, NULL, NULL, 0);
#endif
#endif
        uint32_t report_interval = SAMPLE_PERIOD_SECONDS;
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        if (power_policy.environment_interval_s != 0)
            report_interval = power_policy.environment_interval_s;
#endif
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
        const int64_t now_ms = k_uptime_get();
        if (now_ms - last_report_ms >= (int64_t)report_interval * 1000 && !health_sampled) {
            /* The policy may have changed this loop's environment deadline.
             * Sample fresh health before constructing the outgoing record. */
            const bool stable_and_safe = pmic_health_sampling_stable_and_safe(&health);
            take_pmic_health(&health, gl_pmic_sample_period_ms(stable_and_safe), false);
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
            power_apply_policy(&health, false);
            if (power_policy.environment_interval_s != 0)
                report_interval = power_policy.environment_interval_s;
#endif
        }
#endif
        const int64_t report_check_ms = k_uptime_get();
        if (report_check_ms - last_report_ms < (int64_t)report_interval * 1000) {
            k_sleep(K_SECONDS(FUEL_GAUGE_PERIOD_SECONDS));
            continue;
        }
        /* Flash or modem work may delay a loop iteration. Base the next
         * observation on elapsed uptime, without generating catch-up samples. */
        last_report_ms = report_check_ms;
        gl_environment next_environment = sample_environment();
#if defined(CONFIG_GEOLOGKIT_POWER_TELEMETRY)
        power_finish_window(&health);
#endif
        report(&encoder, NULL, &next_environment, &health, 0);
        k_sleep(K_SECONDS(FUEL_GAUGE_PERIOD_SECONDS));
    }
    return 0;
}
