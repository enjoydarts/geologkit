#include <errno.h>
#include <math.h>
#include <string.h>
#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/kernel.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/printk.h>
#include <zephyr/spinlock.h>

#include "autonomous_uplink.h"
#include "gnss.h"
#include "motion_telemetry.h"
#include "geologkit_core.h"
#include "geologkit_motion.h"

#define MOTION_PERIOD_MS 60000
#define MOTION_WINDOW_MS 5000
#define MOTION_SAMPLE_MS 200
#define MOTION_SAMPLES (MOTION_WINDOW_MS / MOTION_SAMPLE_MS)
#define MOTION_JSON_CAPACITY 2048

static const struct device *const accel = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_lp));
static char motion_payload[MOTION_JSON_CAPACITY];
static gl_motion_classifier motion_classifier;
static bool motion_classifier_initialized;
static struct k_spinlock motion_status_lock;
static gl_motion_state published_motion_state = GL_MOTION_UNKNOWN;
static uint64_t published_motion_ms;
static bool motion_status_available;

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
        result.drop_count = result.drop_count > UINT32_MAX - errors ? UINT32_MAX : result.drop_count + errors;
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
        if (!motion_classifier_initialized) {
            gl_motion_classifier_init(&motion_classifier);
            motion_classifier_initialized = true;
        }
        double gnss_speed_mps = 0.0;
        uint64_t gnss_pvt_ms = 0;
        gl_motion_context context = {
            .gnss_fresh = gl_gnss_tracking_speed_snapshot(&gnss_speed_mps, &gnss_pvt_ms) == 1,
            .gnss_speed_mps = gnss_speed_mps,
            .gnss_observed_ms = gnss_pvt_ms,
            .window_start_ms = start,
            .window_end_ms = end,
        };
        ARG_UNUSED(gnss_pvt_ms);
        gl_motion_decision decision;
        if (gl_motion_classify_window(&motion_classifier, &result, &context, &decision) != 0) continue;
        summary.motion_state = decision.state == GL_MOTION_MOVING ? "moving" :
                               decision.state == GL_MOTION_STATIONARY ? "stationary" : "unknown";
        k_spinlock_key_t status_key = k_spin_lock(&motion_status_lock);
        published_motion_state = decision.state;
        published_motion_ms = end;
        motion_status_available = true;
        k_spin_unlock(&motion_status_lock, status_key);
        gl_motion_telemetry_event events[2];
        size_t event_count = 0;
        if (decision.emit_motion_started) {
            events[event_count++] = (gl_motion_telemetry_event){ .event_type = "motion_started",
                .start_monotonic_ms = start, .end_monotonic_ms = end, .partial = summary.partial };
        }
        if (decision.emit_stationary_candidate) {
            events[event_count++] = (gl_motion_telemetry_event){ .event_type = "stationary_candidate",
                .start_monotonic_ms = start, .end_monotonic_ms = end, .partial = summary.partial };
        }
        if (decision.emit_high_accel && event_count < 2u) {
            events[event_count++] = (gl_motion_telemetry_event){ .event_type = "high_accel",
                .start_monotonic_ms = start, .end_monotonic_ms = end,
                .peak_accel_mps2 = result.norm_peak, .threshold_mps2 = 19.6133,
                .has_peak_accel = true, .has_threshold = true, .partial = summary.partial,
                .uncalibrated = true };
        }
        char run_id[GL_AUTONOMOUS_RUN_ID_SIZE];
        gl_autonomous_observation(&time, run_id);
        if (time.test_run_id) continue;
        size_t length = 0;
        int rc = gl_encode_motion_batch_with_events(encoder, &time, &summary, events, event_count,
                                                    motion_payload, sizeof(motion_payload), &length);
        if (!rc) rc = gl_autonomous_enqueue(encoder->boot_nonce,
                    encoder->sequence - (uint32_t)event_count - 1u,
                    (uint8_t)(event_count + 1u), motion_payload, length, NULL);
        memset(motion_payload, 0, sizeof(motion_payload));
        printk("GEOLOGKIT_MOTION {\"status\":\"%s\",\"samples\":%u,\"errors\":%u,\"events\":%u,\"odr_hz_milli\":%u}\n",
               rc ? "queue_error" : "queued", result.sample_count, errors, (unsigned int)event_count,
               (unsigned int)(result.actual_odr_hz * 1000.0));
    }
}

bool gl_motion_state_snapshot(gl_motion_state_snapshot_data *snapshot)
{
    if (!snapshot) return false;
    k_spinlock_key_t key = k_spin_lock(&motion_status_lock);
    gl_motion_state state = published_motion_state;
    uint64_t observed_ms = published_motion_ms;
    bool available = motion_status_available;
    k_spin_unlock(&motion_status_lock, key);
    uint64_t now_ms = (uint64_t)k_uptime_get();
    bool fresh = available && observed_ms <= now_ms && now_ms - observed_ms <= 70000u;
    bool gnss_fresh = false;
    if (fresh && state == GL_MOTION_STATIONARY) {
        double speed_mps;
        uint64_t pvt_ms;
        gnss_fresh = gl_gnss_tracking_speed_snapshot(&speed_mps, &pvt_ms) == 1;
        if (!gnss_fresh) state = GL_MOTION_UNKNOWN;
    }
    snapshot->state = fresh ? state : GL_MOTION_UNKNOWN;
    snapshot->observed_monotonic_ms = observed_ms;
    snapshot->gnss_speed_fresh = gnss_fresh;
    return fresh;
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
