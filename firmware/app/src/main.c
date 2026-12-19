#include <zephyr/kernel.h>
#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/printk.h>
#include <math.h>
#include "geologkit_core.h"

#define SAMPLE_PERIOD_SECONDS 60
#define FIRMWARE_VERSION "0.1.0"
#define TELEMETRY_BUFFER_SIZE 2048

static const struct device *const sensor = DEVICE_DT_GET_ANY(bosch_bme680);
static char batch[TELEMETRY_BUFFER_SIZE];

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

int main(void)
{
    const uint64_t boot_nonce = ((uint64_t)sys_rand32_get() << 32) | sys_rand32_get();
    gl_batch_encoder encoder = {
        .boot_nonce = boot_nonce,
        .sequence = 0,
        .firmware_version = FIRMWARE_VERSION,
    };

    if (!device_is_ready(sensor)) {
        printk("BME680 device unavailable; environmental records will report error\n");
    }

    for (;;) {
        gl_environment environment = sample_environment();
        uint64_t monotonic_ms = k_uptime_get();
        gl_observation_time timestamp = {
            .observed_at_ms = 0,
            .monotonic_ms = monotonic_ms,
            .timestamp_known = false,
            .time_quality = "unknown",
        };
        if (gl_encode_batch(&encoder, &timestamp, NULL, &environment, NULL,
                            batch, sizeof(batch), NULL) != 0) {
            printk("Telemetry encoding failed\n");
        } else {
            printk("GEOLOGKIT_TELEMETRY %s\n", batch);
        }
        k_sleep(K_SECONDS(SAMPLE_PERIOD_SECONDS));
    }
    return 0;
}
