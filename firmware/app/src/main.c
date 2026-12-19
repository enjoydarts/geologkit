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
#endif

#define SAMPLE_PERIOD_SECONDS 60
#define FUEL_GAUGE_PERIOD_SECONDS 1
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
#define FIRMWARE_VERSION "0.1.3"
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

    if (!device_is_ready(charger) || sensor_sample_fetch(charger) != 0) {
        return health;
    }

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

    if (fuel_gauge_ready) {
        struct sensor_value voltage_value, current_value, temperature_value;
        if (sensor_channel_get(charger, SENSOR_CHAN_GAUGE_VOLTAGE, &voltage_value) == 0 &&
            sensor_channel_get(charger, SENSOR_CHAN_GAUGE_AVG_CURRENT, &current_value) == 0 &&
            sensor_channel_get(charger, SENSOR_CHAN_GAUGE_TEMP, &temperature_value) == 0) {
            const float voltage = (float)sensor_value_to_double(&voltage_value);
            const float current = -(float)sensor_value_to_double(&current_value);
            const float temperature = (float)sensor_value_to_double(&temperature_value);
            const float delta = (float)(k_uptime_get() - fuel_gauge_reference_ms) / 1000.0f;
            const float percentage = nrf_fuel_gauge_process(voltage, current, temperature, delta, NULL);
            fuel_gauge_reference_ms = k_uptime_get();
            if (isfinite(percentage) && percentage >= 0.0f && percentage <= 100.0f) {
                health.battery_pct = (int)(percentage + 0.5f);
                health.has_battery_pct = true;
            }
        }
    }

    return health;
}

static void report(gl_batch_encoder *encoder, const gl_location *location,
                   const gl_environment *environment, gl_health *health,
                   uint64_t gnss_time_ms)
{
    gl_observation_time timestamp = {
        .monotonic_ms = k_uptime_get(),
        .time_quality = "unknown",
    };
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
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
    if (gl_encode_batch(encoder, &timestamp, location, environment, health,
                        batch, sizeof(batch), NULL) != 0) {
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
    static bool tracking, had_fix;
    static int64_t next_attempt, next_report;
    if (!gl_autonomous_modem_ready()) return;
    int64_t now = k_uptime_get();
    struct gl_gnss_fix fix = {0};
    int rc;
    if (!tracking) {
        if (now < next_attempt) return;
        next_attempt = now + 5000;
        rc = gl_gnss_tracking_start();
        if (rc == -EBUSY) rc = gl_gnss_tracking_resume();
        if (rc) return;
        tracking = true;
        next_report = now + 30000;
    }
    rc = gl_gnss_tracking_poll(&fix);
    if (rc < 0) {
        /* Local provisioning can briefly deactivate the GNSS engine. */
        tracking = false;
        next_attempt = now + 5000;
        return;
    }
    const bool fresh_fix = rc > 0 && fix.valid;
    /* Publish the first fix promptly, then observe at the normal 30 s cadence. */
    const bool first_fix = fresh_fix && !had_fix;
    if (rc > 0) had_fix = fresh_fix;
    if (!first_fix && now < next_report) return;
    next_report = now + 30000;
    gl_location location = { .method = "gnss", .status = "error" };
    uint64_t gnss_time_ms = 0;
    if (fresh_fix) {
        location.status = "ok";
        location.latitude = fix.latitude;
        location.longitude = fix.longitude;
        location.accuracy_m = fix.accuracy_m;
        location.has_accuracy = isfinite(fix.accuracy_m) && fix.accuracy_m >= 0;
        if (fix.year >= 2020 && fix.month >= 1 && fix.month <= 12 && fix.day >= 1 && fix.day <= 31 &&
            fix.hour < 24 && fix.minute < 60 && fix.second < 60 && fix.millisecond < 1000) {
            const struct tm utc = {
                .tm_year = fix.year - 1900, .tm_mon = fix.month - 1, .tm_mday = fix.day,
                .tm_hour = fix.hour, .tm_min = fix.minute, .tm_sec = fix.second,
            };
            gnss_time_ms = (uint64_t)timeutil_timegm64(&utc) * 1000 + fix.millisecond;
        }
    } else if (rc == 0) location.status = "timeout";
    else if (fix.result == GL_GNSS_NO_FIX) location.status = "no_fix";
    printk("GEOLOGKIT_GNSS {\"status\":\"%s\",\"satellites_visible\":%u,\"satellites_used\":%u,\"blocked\":%s,\"window_time_limited\":%s}\n",
           location.status, fix.satellites_visible, fix.satellites_used,
           fix.blocked ? "true" : "false", fix.window_time_limited ? "true" : "false");
    report(encoder, &location, NULL, NULL, gnss_time_ms);
}
#endif

int main(void)
{
#if defined(CONFIG_GEOLOGKIT_MOTION_PROBE)
    printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"main_started\"}\n");
#endif
    const uint64_t boot_nonce = ((uint64_t)sys_rand32_get() << 32) | sys_rand32_get();
    gl_batch_encoder encoder = {
        .boot_nonce = boot_nonce,
        .sequence = 0,
        .firmware_version = FIRMWARE_VERSION,
    };

    if (!device_is_ready(sensor)) {
        printk("BME680 device unavailable; environmental records will report error\n");
    }
    fuel_gauge_ready = initialize_fuel_gauge();
    if (!fuel_gauge_ready) printk("Fuel gauge unavailable; battery percentage will be omitted\n");
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
    (void)gl_autonomous_init();
#endif

    uint32_t seconds_until_report = 0;
    gl_health health = {0};
    for (;;) {
        health = sample_health();
#if defined(CONFIG_GEOLOGKIT_AUTONOMOUS_UPLINK)
        poll_location(&encoder);
#endif
        seconds_until_report += FUEL_GAUGE_PERIOD_SECONDS;
        if (seconds_until_report < SAMPLE_PERIOD_SECONDS) {
            k_sleep(K_SECONDS(FUEL_GAUGE_PERIOD_SECONDS));
            continue;
        }
        gl_environment next_environment = sample_environment();
        report(&encoder, NULL, &next_environment, &health, 0);
        seconds_until_report = 0;
        k_sleep(K_SECONDS(FUEL_GAUGE_PERIOD_SECONDS));
    }
    return 0;
}
