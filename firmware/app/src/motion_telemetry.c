#include <errno.h>
#include <math.h>
#include <string.h>
#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/kernel.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/printk.h>

#include "autonomous_uplink.h"
#include "geologkit_core.h"
#include "geologkit_motion.h"

#define MOTION_PERIOD_MS 60000
#define MOTION_WINDOW_MS 5000
#define MOTION_SAMPLE_MS 200
#define MOTION_SAMPLES (MOTION_WINDOW_MS / MOTION_SAMPLE_MS)
#define MOTION_JSON_CAPACITY 2048

static const struct device *const accel = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_lp));
static char motion_payload[MOTION_JSON_CAPACITY];

void gl_motion_telemetry_run(gl_batch_encoder *encoder)
{
    int64_t next_window = k_uptime_get() + MOTION_PERIOD_MS;
    for (;;) {
        int64_t now = k_uptime_get();
        if (now < next_window) {
            k_sleep(K_MSEC((uint32_t)(next_window - now)));
            continue;
        }
        next_window += MOTION_PERIOD_MS;
        if (next_window < now) next_window = now + MOTION_PERIOD_MS;
        uint64_t start = (uint64_t)k_uptime_get();
        gl_motion_stats stats;
        (void)gl_motion_init(&stats, MOTION_SAMPLES, MOTION_WINDOW_MS, 5.0);
        uint32_t errors = 0;
        int64_t deadline = (int64_t)start + MOTION_WINDOW_MS;
        if (!device_is_ready(accel)) errors = MOTION_SAMPLES;
        while (device_is_ready(accel) && k_uptime_get() < deadline) {
            int rc = sensor_sample_fetch(accel);
            struct sensor_value values[3];
            if (rc == 0) rc = sensor_channel_get(accel, SENSOR_CHAN_ACCEL_XYZ, values);
            if (rc == 0) {
                double xyz[3];
                for (int axis = 0; axis < 3; ++axis) xyz[axis] = sensor_value_to_double(&values[axis]);
                if (gl_motion_add_xyz(&stats, (uint64_t)k_uptime_get(), xyz) != 0) errors++;
            } else errors++;
            k_sleep(K_MSEC(MOTION_SAMPLE_MS));
        }
        uint64_t end = (uint64_t)k_uptime_get();
        gl_motion_summary result;
        (void)gl_motion_finish(&stats, &result);
        if (!result.has_samples) {
            printk("GEOLOGKIT_MOTION {\"status\":\"no_samples\",\"errors\":%u}\n", errors);
            continue;
        }
        gl_motion_telemetry_summary summary = {
            .window_start_monotonic_ms = start,
            .window_end_monotonic_ms = end,
            .sample_count = result.sample_count,
            .drop_count = result.drop_count + errors,
            .actual_odr_hz = result.actual_odr_hz,
            .norm_peak = result.norm_peak,
            .has_samples = true,
            .partial = errors != 0 || result.sample_count < MOTION_SAMPLES / 2,
        };
        for (int axis = 0; axis < 3; ++axis) {
            summary.mean[axis] = result.mean[axis];
            summary.min[axis] = result.min[axis];
            summary.max[axis] = result.max[axis];
            summary.variance[axis] = result.population_variance[axis];
        }
        gl_observation_time time = {
            .monotonic_ms = end,
            .timestamp_known = false,
            .time_quality = "unknown",
        };
        char run_id[GL_AUTONOMOUS_RUN_ID_SIZE];
        gl_autonomous_observation(&time, run_id);
        if (time.test_run_id) continue;
        size_t length = 0;
        int rc = gl_encode_motion_batch(encoder, &time, &summary, motion_payload, sizeof(motion_payload), &length);
        if (!rc) rc = gl_autonomous_enqueue(encoder->boot_nonce, encoder->sequence - 1, 1, motion_payload, length, NULL);
        memset(motion_payload, 0, sizeof(motion_payload));
        printk("GEOLOGKIT_MOTION {\"status\":\"%s\",\"samples\":%u,\"errors\":%u,\"odr_hz_milli\":%u}\n",
               rc ? "queue_error" : "queued", result.sample_count, errors,
               (unsigned int)(result.actual_odr_hz * 1000.0));
    }
}

K_THREAD_STACK_DEFINE(motion_stack, 3072);
static struct k_thread motion_thread;
static gl_batch_encoder motion_encoder;

static void motion_thread_entry(void *a, void *b, void *c)
{
    ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);
    gl_motion_telemetry_run(&motion_encoder);
}

void gl_motion_telemetry_start(const gl_batch_encoder *encoder)
{
    if (!encoder || !device_is_ready(accel)) {
        printk("GEOLOGKIT_MOTION {\"status\":\"sensor_unavailable\"}\n");
        return;
    }
    motion_encoder = *encoder;
    motion_encoder.sequence = 0x80000000U;
    k_thread_create(&motion_thread, motion_stack, K_THREAD_STACK_SIZEOF(motion_stack),
                    motion_thread_entry, NULL, NULL, NULL, 10, 0, K_NO_WAIT);
    k_thread_name_set(&motion_thread, "motion_summary");
}
