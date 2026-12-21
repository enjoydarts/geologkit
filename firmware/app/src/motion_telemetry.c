#include <errno.h>
#include <math.h>
#include <string.h>
#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/kernel.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/atomic.h>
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
#define MOTION_ACTIVITY_COOLDOWN_MS 10000
#define MOTION_SAMPLES (MOTION_WINDOW_MS / MOTION_SAMPLE_MS)
#define MOTION_JSON_CAPACITY 2048

static const struct device *const accel = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_lp));
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
static const struct device *const magnetometer = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(magnetometer));
#define MOTION_MAG_ODR_HZ 6.25
#endif
#if defined(CONFIG_BMI270)
static const struct device *const bmi = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_hp));
#endif
static char motion_payload[MOTION_JSON_CAPACITY];
static gl_motion_classifier motion_classifier;
static bool motion_classifier_initialized;
static struct k_spinlock motion_status_lock;
static gl_motion_state published_motion_state = GL_MOTION_UNKNOWN;
static uint64_t published_motion_ms;
static bool motion_status_available;
static bool published_motion_quiet;
static bool published_stationary_quiet_confirmed;
static uint32_t published_stationary_quiet_duration_s;
static K_SEM_DEFINE(motion_activity_wake, 0, 1);
static struct k_spinlock motion_activity_lock;
static uint64_t motion_activity_observed_ms;
static bool motion_activity_irq_available;
static atomic_t motion_activity_irq_count;
static atomic_t motion_sensor_quiet_reset_pending;
static const struct sensor_trigger motion_activity_trigger = {
	.type = SENSOR_TRIG_THRESHOLD,
	.chan = SENSOR_CHAN_ACCEL_XYZ,
};

static void motion_activity_trigger_handler(const struct device *dev,
						   const struct sensor_trigger *trigger)
{
	ARG_UNUSED(dev);
	ARG_UNUSED(trigger);
	/* Keep IRQ work bounded. Sampling and classification stay in our worker. */
	atomic_inc(&motion_activity_irq_count);
	k_spinlock_key_t key = k_spin_lock(&motion_activity_lock);
	motion_activity_observed_ms = (uint64_t)k_uptime_get();
	k_spin_unlock(&motion_activity_lock, key);
	k_sem_give(&motion_activity_wake);
}

static uint64_t motion_activity_timestamp(void)
{
	k_spinlock_key_t key = k_spin_lock(&motion_activity_lock);
	uint64_t timestamp_ms = motion_activity_observed_ms;
	k_spin_unlock(&motion_activity_lock, key);
	return timestamp_ms;
}

static int motion_activity_trigger_enable(void)
{
	if (!device_is_ready(accel)) return -ENODEV;
	/* ADXL367 retains this pointer after trigger_set returns. */
	return sensor_trigger_set(accel, &motion_activity_trigger, motion_activity_trigger_handler);
}

#if defined(CONFIG_BMI270)
static int bmi_set_gyro_odr(int hz)
{
    struct sensor_value odr = { .val1 = hz, .val2 = 0 };
    if (!device_is_ready(bmi)) return -ENODEV;
    return sensor_attr_set(bmi, SENSOR_CHAN_GYRO_XYZ,
                           SENSOR_ATTR_SAMPLING_FREQUENCY, &odr);
}

static int bmi_disable_unused_accel(void)
{
    struct sensor_value off = { .val1 = 0, .val2 = 0 };
    if (!device_is_ready(bmi)) return -ENODEV;
    return sensor_attr_set(bmi, SENSOR_CHAN_ACCEL_XYZ,
                           SENSOR_ATTR_SAMPLING_FREQUENCY, &off);
}
#endif

void gl_motion_telemetry_run(gl_batch_encoder *encoder)
{
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
    int mag_init_rc = 0;
    if (magnetometer && !device_is_ready(magnetometer)) {
#if DT_NODE_HAS_PROP(DT_NODELABEL(magnetometer), zephyr_deferred_init)
        mag_init_rc = device_init(magnetometer);
#else
        mag_init_rc = -ENODEV;
#endif
    }
    bool mag_ready = magnetometer && device_is_ready(magnetometer);
    struct sensor_value mag_odr = { .val1 = 6, .val2 = 250000 };
    int mag_enable_rc = mag_ready ? sensor_attr_set(magnetometer, SENSOR_CHAN_MAGN_XYZ,
                                     SENSOR_ATTR_SAMPLING_FREQUENCY, &mag_odr) : -ENODEV;
    printk("GEOLOGKIT_MOTION {\"status\":\"bmm350_%s\",\"init_rc\":%d}\n",
           mag_ready && mag_enable_rc == 0 ? "ready" : "unavailable",
           mag_enable_rc != 0 ? mag_enable_rc : mag_init_rc);
#endif
#if defined(CONFIG_BMI270)
    if (device_is_ready(bmi)) {
        int accel_off_rc = bmi_disable_unused_accel();
        int gyro_off_rc = bmi_set_gyro_odr(0);
        if (accel_off_rc != 0 || gyro_off_rc != 0)
            printk("GEOLOGKIT_MOTION {\"status\":\"bmi_idle_config_error\",\"accel_rc\":%d,\"gyro_rc\":%d}\n",
                   accel_off_rc, gyro_off_rc);
    }
#endif
    int64_t next_window = k_uptime_get() + MOTION_PERIOD_MS;
    int64_t last_activity_capture = 0;
    for (;;) {
        int64_t now = k_uptime_get();
        int64_t wait_ms = now < next_window ? next_window - now : 0;
        bool activity_wake = k_sem_take(&motion_activity_wake, K_MSEC(wait_ms)) == 0;
        atomic_val_t activity_irq_count = atomic_get(&motion_activity_irq_count);
        now = k_uptime_get();
        if (!activity_wake || now >= next_window) {
            /* Periodic sampling remains active as a bounded fallback. */
            next_window = now + MOTION_PERIOD_MS;
        } else if (last_activity_capture != 0 &&
                   now - last_activity_capture < MOTION_ACTIVITY_COOLDOWN_MS) {
            k_msleep((uint32_t)(MOTION_ACTIVITY_COOLDOWN_MS - (now - last_activity_capture)));
        }
        if (activity_wake) last_activity_capture = k_uptime_get();
        uint64_t activity_observed_ms = activity_wake ? motion_activity_timestamp() : 0;
#if defined(CONFIG_BMI270)
        bool bmi_ready = device_is_ready(bmi);
        int bmi_enable_rc = bmi_ready ? bmi_set_gyro_odr(25) : -ENODEV;
        if (bmi_enable_rc == 0) k_msleep(100);
#endif
        uint64_t start = (uint64_t)k_uptime_get();
        gl_motion_stats stats;
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
        gl_motion_stats mag_stats;
#endif
#if defined(CONFIG_BMI270)
        gl_motion_stats gyro_stats;
#endif
        (void)gl_motion_init(&stats, MOTION_SAMPLES, MOTION_WINDOW_MS, 5.0);
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
        (void)gl_motion_init(&mag_stats, MOTION_SAMPLES, MOTION_WINDOW_MS, MOTION_MAG_ODR_HZ);
        uint32_t mag_errors = mag_enable_rc == 0 ? 0u : 1u;
#endif
#if defined(CONFIG_BMI270)
        (void)gl_motion_init(&gyro_stats, MOTION_SAMPLES, MOTION_WINDOW_MS, 5.0);
#endif
        uint32_t errors = 0;
        uint32_t gyro_errors = 0;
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
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
            if (mag_enable_rc == 0) {
                struct sensor_value mag_values[3];
                int mag_rc = sensor_sample_fetch(magnetometer);
                if (mag_rc == 0) mag_rc = sensor_channel_get(magnetometer, SENSOR_CHAN_MAGN_XYZ, mag_values);
                if (mag_rc == 0) {
                    double mag_xyz[3];
                    for (int axis = 0; axis < 3; ++axis) {
                        /* The pinned Zephyr BMM350 driver returns Gauss. */
                        mag_xyz[axis] = sensor_value_to_double(&mag_values[axis]) * 100.0;
                    }
                    if (gl_motion_add_xyz(&mag_stats, (uint64_t)k_uptime_get(), mag_xyz) != 0) mag_errors++;
                } else mag_errors++;
            }
#endif
#if defined(CONFIG_BMI270)
            if (bmi_enable_rc == 0) {
                struct sensor_value gyro_values[3];
                int gyro_rc = sensor_sample_fetch(bmi);
                if (gyro_rc == 0) gyro_rc = sensor_channel_get(bmi, SENSOR_CHAN_GYRO_XYZ, gyro_values);
                if (gyro_rc == 0) {
                    double gyro_xyz[3];
                    for (int axis = 0; axis < 3; ++axis)
                        gyro_xyz[axis] = sensor_value_to_double(&gyro_values[axis]);
                    if (gl_motion_add_xyz(&gyro_stats, (uint64_t)k_uptime_get(), gyro_xyz) != 0) gyro_errors++;
                } else gyro_errors++;
            } else if (bmi_ready) gyro_errors++;
#endif
            k_sleep(K_MSEC(MOTION_SAMPLE_MS));
        }
#if defined(CONFIG_BMI270)
        int bmi_disable_rc = bmi_ready ? bmi_set_gyro_odr(0) : -ENODEV;
        if (bmi_disable_rc != 0 && bmi_ready) gyro_errors++;
#endif
        double gnss_speed_mps = 0.0;
        uint64_t gnss_pvt_ms = 0;
        bool gnss_fresh = gl_gnss_tracking_speed_snapshot(&gnss_speed_mps, &gnss_pvt_ms) == 1;
        uint64_t end = (uint64_t)k_uptime_get();
        uint64_t latest_activity_ms = motion_activity_timestamp();
        if (latest_activity_ms >= start && latest_activity_ms <= end) {
            activity_wake = true;
            activity_observed_ms = latest_activity_ms;
        }
        if (activity_wake && (int64_t)end >= next_window)
            next_window = (int64_t)end + MOTION_PERIOD_MS;
        gl_motion_summary result;
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
        gl_motion_summary mag_result;
#endif
#if defined(CONFIG_BMI270)
        gl_motion_summary gyro_result;
#endif
        (void)gl_motion_finish(&stats, &result);
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
        (void)gl_motion_finish(&mag_stats, &mag_result);
#endif
#if defined(CONFIG_BMI270)
        (void)gl_motion_finish(&gyro_stats, &gyro_result);
#endif
        if (!result.has_samples) {
            gl_motion_classifier_init(&motion_classifier);
            k_spinlock_key_t status_key = k_spin_lock(&motion_status_lock);
            motion_status_available = false;
            published_motion_state = GL_MOTION_UNKNOWN;
            published_motion_quiet = false;
            published_stationary_quiet_confirmed = false;
            published_stationary_quiet_duration_s = 0u;
            k_spin_unlock(&motion_status_lock, status_key);
            printk("GEOLOGKIT_MOTION {\"status\":\"no_samples\",\"errors\":%u,\"activity_irq_count\":%ld}\n",
                   errors, (long)activity_irq_count);
            continue;
        }
        uint32_t all_errors = errors > UINT32_MAX - gyro_errors ? UINT32_MAX : errors + gyro_errors;
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
        if (mag_errors > UINT32_MAX - all_errors) all_errors = UINT32_MAX;
        else all_errors += mag_errors;
#endif
        gl_motion_telemetry_summary summary = {
            .window_start_monotonic_ms = start,
            .window_end_monotonic_ms = end,
            .sample_count = result.sample_count,
            .drop_count = result.drop_count > UINT32_MAX - all_errors ? UINT32_MAX : result.drop_count + all_errors,
            .actual_odr_hz = result.actual_odr_hz,
            .norm_peak = result.norm_peak,
#if defined(CONFIG_BMI270)
            .gyro_sample_count = gyro_result.sample_count,
            .gyro_actual_odr_hz = gyro_result.actual_odr_hz,
            .gyro_supported = true,
            .gyro_has_samples = gyro_result.has_samples,
#endif
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
            .mag_sample_count = mag_result.sample_count,
            .mag_actual_odr_hz = mag_result.actual_odr_hz,
            .mag_norm_mean = mag_result.norm_mean,
            .mag_norm_peak = mag_result.norm_peak,
            .mag_supported = true,
            .mag_has_samples = mag_result.has_samples,
#endif
            .has_samples = true,
            .partial = errors != 0 || result.sample_count < MOTION_SAMPLES / 2 ||
#if defined(CONFIG_BMI270)
                       bmi_enable_rc != 0 || bmi_disable_rc != 0 || gyro_errors != 0 || gyro_result.sample_count < MOTION_SAMPLES / 2,
#else
                       false,
#endif
        };
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
        summary.partial = summary.partial || mag_errors != 0 || mag_result.sample_count == 0;
#endif
        result.drop_count = summary.drop_count;
        for (int axis = 0; axis < 3; ++axis) {
            summary.mean[axis] = result.mean[axis];
            summary.min[axis] = result.min[axis];
            summary.max[axis] = result.max[axis];
            summary.variance[axis] = result.population_variance[axis];
#if defined(CONFIG_BMI270)
            summary.gyro_mean[axis] = gyro_result.mean[axis];
            summary.gyro_min[axis] = gyro_result.min[axis];
            summary.gyro_max[axis] = gyro_result.max[axis];
            summary.gyro_variance[axis] = gyro_result.population_variance[axis];
#endif
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
            summary.mag_mean[axis] = mag_result.mean[axis];
            summary.mag_min[axis] = mag_result.min[axis];
            summary.mag_max[axis] = mag_result.max[axis];
            summary.mag_variance[axis] = mag_result.population_variance[axis];
#endif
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
        gl_motion_context context = {
            .gnss_fresh = gnss_fresh,
            .gnss_speed_mps = gnss_speed_mps,
            .gnss_observed_ms = gnss_pvt_ms,
            .window_start_ms = start,
            .window_end_ms = end,
            .activity_triggered = activity_wake,
        };
        /* Snapshot callers can observe movement before this 60s motion
         * worker wakes. Carry that veto into the next sensor window without
         * changing the GNSS-dependent public classifier state. */
        if (atomic_cas(&motion_sensor_quiet_reset_pending, 1, 0)) {
            motion_classifier.sensor_quiet_windows = 0u;
            motion_classifier.sensor_quiet_since_ms = 0u;
            motion_classifier.stationary_quiet_confirmed = false;
        }
        gl_motion_decision decision;
        if (gl_motion_classify_window(&motion_classifier, &result, &context, &decision) != 0) continue;
        summary.motion_state = decision.state == GL_MOTION_MOVING ? "moving" :
                               decision.state == GL_MOTION_STATIONARY ? "stationary" : "unknown";
        k_spinlock_key_t status_key = k_spin_lock(&motion_status_lock);
        published_motion_state = decision.state;
        published_motion_ms = end;
        published_motion_quiet = decision.quiet_motion;
        published_stationary_quiet_confirmed = decision.stationary_quiet_confirmed;
        published_stationary_quiet_duration_s = decision.stationary_quiet_duration_s;
        motion_status_available = true;
        k_spin_unlock(&motion_status_lock, status_key);
        gl_motion_telemetry_event events[2];
        size_t event_count = 0;
        if (decision.emit_motion_started) {
            events[event_count++] = (gl_motion_telemetry_event){ .event_type = "motion_started",
                .start_monotonic_ms = activity_observed_ms ? activity_observed_ms : start,
                .end_monotonic_ms = end, .partial = summary.partial,
                .uncalibrated = decision.activity_based };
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
        printk("GEOLOGKIT_MOTION {\"status\":\"%s\",\"wake_reason\":\"%s\",\"activity_irq_available\":%s,\"samples\":%u,\"errors\":%u,\"events\":%u,\"odr_hz_milli\":%u"
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
               ",\"mag_samples\":%u,\"mag_errors\":%u,\"mag_odr_hz_milli\":%u"
#endif
               ",\"activity_irq_count\":%ld}\n",
               rc ? "queue_error" : "queued", activity_wake ? "adxl367_activity" : "periodic_fallback",
               motion_activity_irq_available ? "true" : "false", result.sample_count, errors, (unsigned int)event_count,
               (unsigned int)(result.actual_odr_hz * 1000.0)
#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
               , mag_result.sample_count, mag_errors, (unsigned int)(mag_result.actual_odr_hz * 1000.0)
#endif
               , (long)activity_irq_count
               );
    }
}

bool gl_motion_state_snapshot(gl_motion_state_snapshot_data *snapshot)
{
    if (!snapshot) return false;
    k_spinlock_key_t key = k_spin_lock(&motion_status_lock);
    gl_motion_state state = published_motion_state;
    uint64_t observed_ms = published_motion_ms;
    bool available = motion_status_available;
    bool quiet = published_motion_quiet;
    bool stationary_quiet_confirmed = published_stationary_quiet_confirmed;
    uint32_t stationary_quiet_duration_s = published_stationary_quiet_duration_s;
    bool irq_available = motion_activity_irq_available;
    k_spin_unlock(&motion_status_lock, key);
    uint64_t now_ms = (uint64_t)k_uptime_get();
    bool fresh = available && observed_ms <= now_ms && now_ms - observed_ms <= 70000u;
    bool gnss_fresh = false;
    bool speed_available = false;
    double speed_mps = 0.0;
    uint64_t speed_observed_ms = 0u;
    if (fresh) {
        speed_available = gl_gnss_tracking_speed_snapshot(&speed_mps, &speed_observed_ms) == 1;
        gnss_fresh = speed_available && speed_mps <= 0.30;
        if (state == GL_MOTION_STATIONARY && !gnss_fresh) state = GL_MOTION_UNKNOWN;
        if (speed_available && speed_mps > 0.30) {
            atomic_set(&motion_sensor_quiet_reset_pending, 1);
            quiet = false;
            stationary_quiet_confirmed = false;
            stationary_quiet_duration_s = 0u;
        }
        if (speed_available && speed_mps >= 1.0) state = GL_MOTION_MOVING;
    }
    uint64_t activity_ms = motion_activity_timestamp();
    if (irq_available && activity_ms > observed_ms && activity_ms <= now_ms && now_ms - activity_ms <= 70000u) {
        atomic_set(&motion_sensor_quiet_reset_pending, 1);
        state = GL_MOTION_MOVING;
        quiet = false;
        stationary_quiet_confirmed = false;
        stationary_quiet_duration_s = 0u;
        fresh = true;
        observed_ms = activity_ms;
    }
    if (atomic_get(&motion_sensor_quiet_reset_pending)) {
        quiet = false;
        stationary_quiet_confirmed = false;
        stationary_quiet_duration_s = 0u;
    }
    snapshot->state = fresh ? state : GL_MOTION_UNKNOWN;
    snapshot->observed_monotonic_ms = observed_ms;
    snapshot->gnss_speed_fresh = gnss_fresh;
    snapshot->speed_available = fresh && speed_available;
    snapshot->speed_mps = speed_mps;
    snapshot->speed_observed_ms = speed_available ? speed_observed_ms : 0u;
    snapshot->quiet_motion = fresh && quiet;
    snapshot->stationary_quiet_confirmed = fresh && stationary_quiet_confirmed;
    snapshot->stationary_quiet_duration_s = fresh && stationary_quiet_confirmed ? stationary_quiet_duration_s : 0u;
    snapshot->activity_irq_available = irq_available;
    return fresh;
}

#if defined(CONFIG_GEOLOGKIT_MOTION_BMM350)
/* The three-sensor capture holds a third stats accumulator and serializes
 * three vectors; reserve stack headroom for the BMM350 RTIO call chain. */
K_THREAD_STACK_DEFINE(motion_stack, 4608);
#else
K_THREAD_STACK_DEFINE(motion_stack, 3072);
#endif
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
    int trigger_rc = motion_activity_trigger_enable();
    motion_activity_irq_available = trigger_rc == 0;
    printk("GEOLOGKIT_MOTION {\"status\":\"activity_irq_%s\",\"rc\":%d}\n",
           motion_activity_irq_available ? "ready" : "unavailable", trigger_rc);
    k_thread_create(&motion_thread, motion_stack, K_THREAD_STACK_SIZEOF(motion_stack),
                    motion_thread_entry, NULL, NULL, NULL, 10, 0, K_NO_WAIT);
    k_thread_name_set(&motion_thread, "motion_summary");
}
