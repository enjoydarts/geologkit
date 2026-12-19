#include <zephyr/device.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/printk.h>
#include <errno.h>
#include <math.h>
#include "geologkit_motion.h"

#define PROBE_WINDOW_MS 5000
#define PROBE_PERIOD_MS 200
#define PROBE_MAX_SAMPLES (PROBE_WINDOW_MS / PROBE_PERIOD_MS)

static const struct device *const accel_lp = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_lp));
static const struct device *const accel_hp = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_hp));
static const struct device *const magnetometer = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(magnetometer));

struct probe_result {
	int samples;
	int errors;
	gl_motion_stats stats;
};

static bool read_xyz(const struct device *dev, enum sensor_channel channel,
		     double xyz[3], int *error)
{
	struct sensor_value values[3];
	int rc = sensor_sample_fetch(dev);
	if (rc == 0) {
		rc = sensor_channel_get(dev, channel, values);
	}
	if (rc != 0) {
		*error = rc;
		return false;
	}
	for (int i = 0; i < 3; ++i) {
		xyz[i] = sensor_value_to_double(&values[i]);
		const double limit = channel == SENSOR_CHAN_ACCEL_XYZ ? 200.0 :
		                     channel == SENSOR_CHAN_GYRO_XYZ ? 100.0 : 20.0;
		if (!isfinite(xyz[i]) || fabs(xyz[i]) > limit) {
			*error = -ERANGE;
			return false;
		}
	}
	return true;
}

static void emit_vector(const char *name, const char *unit, int64_t elapsed_ms,
			bool valid, const double xyz[3], int error)
{
	if (valid) {
		/* The separate prefix keeps diagnostics out of server telemetry ingestion. */
		printk("GEOLOGKIT_MOTION_PROBE {\"sensor\":\"%s\",\"monotonic_ms\":%lld,"
		       "\"unit\":\"%s\",\"x_milli\":%lld,\"y_milli\":%lld,\"z_milli\":%lld}\n",
		       name, (long long)elapsed_ms, unit, (long long)(xyz[0] * 1000.0),
		       (long long)(xyz[1] * 1000.0), (long long)(xyz[2] * 1000.0));
	} else {
		printk("GEOLOGKIT_MOTION_PROBE {\"sensor\":\"%s\",\"monotonic_ms\":%lld,"
		       "\"unit\":\"%s\",\"x_milli\":null,\"y_milli\":null,\"z_milli\":null,\"error\":%d}\n",
		       name, (long long)elapsed_ms, unit, error);
	}
}

static void emit_stats(const char *name, const char *unit, const gl_motion_summary *summary)
{
	if (!summary->has_samples) {
		printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"stats\",\"sensor\":\"%s\","
		       "\"sample_count\":0,\"drop_count\":%u,\"mean_milli\":null}\n",
		       name, summary->drop_count);
		return;
	}
	printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"stats\",\"sensor\":\"%s\","
	       "\"unit\":\"%s\",\"sample_count\":%u,\"drop_count\":%u,"
	       "\"mean_milli\":[%lld,%lld,%lld],\"min_milli\":[%lld,%lld,%lld],"
	       "\"max_milli\":[%lld,%lld,%lld],\"variance_micro\":[%lld,%lld,%lld],"
	       "\"norm_mean_milli\":%lld,\"norm_peak_milli\":%lld}\n",
	       name, unit, summary->sample_count, summary->drop_count,
	       (long long)(summary->mean[0] * 1000.0), (long long)(summary->mean[1] * 1000.0),
	       (long long)(summary->mean[2] * 1000.0), (long long)(summary->min[0] * 1000.0),
	       (long long)(summary->min[1] * 1000.0), (long long)(summary->min[2] * 1000.0),
	       (long long)(summary->max[0] * 1000.0), (long long)(summary->max[1] * 1000.0),
	       (long long)(summary->max[2] * 1000.0),
	       (long long)(summary->population_variance[0] * 1000000.0),
	       (long long)(summary->population_variance[1] * 1000000.0),
	       (long long)(summary->population_variance[2] * 1000000.0),
	       (long long)(summary->norm_mean * 1000.0), (long long)(summary->norm_peak * 1000.0));
}

static void probe_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);
	/* Leave time to reopen the USB serial port after MCUboot has rebooted. */
	k_sleep(K_SECONDS(15));
	printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"probe_thread_ready\"}\n");
#if DT_NODE_HAS_PROP(DT_NODELABEL(magnetometer), zephyr_deferred_init)
	if (magnetometer && !device_is_ready(magnetometer)) {
		printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"magnetometer_init_started\"}\n");
		int rc = device_init(magnetometer);
		printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"magnetometer_init_finished\",\"result\":%d}\n", rc);
	}
#endif
	const int64_t start_ms = k_uptime_get();
	struct probe_result lp = {0}, hp_accel = {0}, hp_gyro = {0}, mag = {0};
	(void)gl_motion_init(&lp.stats, PROBE_MAX_SAMPLES, PROBE_WINDOW_MS, 5.0);
	(void)gl_motion_init(&hp_accel.stats, PROBE_MAX_SAMPLES, PROBE_WINDOW_MS, 5.0);
	(void)gl_motion_init(&hp_gyro.stats, PROBE_MAX_SAMPLES, PROBE_WINDOW_MS, 5.0);
	(void)gl_motion_init(&mag.stats, PROBE_MAX_SAMPLES, PROBE_WINDOW_MS, 5.0);
	const bool lp_ready = device_is_ready(accel_lp);
	const bool hp_ready = device_is_ready(accel_hp);
	const bool mag_ready = device_is_ready(magnetometer);
	struct sensor_value odr_25hz = {.val1 = 25, .val2 = 0};
	struct sensor_value odr_6_25hz = {.val1 = 6, .val2 = 250000};
	int lp_odr_rc = lp_ready ? sensor_attr_set(accel_lp, SENSOR_CHAN_ACCEL_XYZ,
		SENSOR_ATTR_SAMPLING_FREQUENCY, &odr_25hz) : -ENODEV;
	int hp_accel_odr_rc = hp_ready ? sensor_attr_set(accel_hp, SENSOR_CHAN_ACCEL_XYZ,
		SENSOR_ATTR_SAMPLING_FREQUENCY, &odr_25hz) : -ENODEV;
	int hp_gyro_odr_rc = hp_ready ? sensor_attr_set(accel_hp, SENSOR_CHAN_GYRO_XYZ,
		SENSOR_ATTR_SAMPLING_FREQUENCY, &odr_25hz) : -ENODEV;
	int mag_odr_rc = mag_ready ? sensor_attr_set(magnetometer, SENSOR_CHAN_MAGN_XYZ,
		SENSOR_ATTR_SAMPLING_FREQUENCY, &odr_6_25hz) : -ENODEV;
	printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"start\",\"monotonic_ms\":%lld,"
	       "\"window_ms\":%d,\"requested_poll_hz\":5,\"lp_requested_hz\":25,"
	       "\"bmi_requested_hz\":25,\"mag_requested_milli_hz\":6250,\"lp_odr_set_rc\":%d,"
	       "\"bmi_accel_odr_set_rc\":%d,\"bmi_gyro_odr_set_rc\":%d,"
	       "\"mag_odr_set_rc\":%d}\n",
	       (long long)start_ms, PROBE_WINDOW_MS, lp_odr_rc, hp_accel_odr_rc,
	       hp_gyro_odr_rc, mag_odr_rc);

	for (int i = 0; i < PROBE_MAX_SAMPLES; ++i) {
		const int64_t now_ms = k_uptime_get();
		if (now_ms - start_ms >= PROBE_WINDOW_MS) {
			break;
		}
		double xyz[3];
		int error = -ENODEV;
		bool valid = lp_ready && read_xyz(accel_lp, SENSOR_CHAN_ACCEL_XYZ, xyz, &error);
		int64_t sample_ms = k_uptime_get();
		if (valid) { lp.samples++; (void)gl_motion_add_xyz(&lp.stats, sample_ms, xyz); } else lp.errors++;
		emit_vector("accelerometer_lp", "m/s^2", sample_ms, valid, xyz, error);

		error = -ENODEV;
		valid = hp_ready && read_xyz(accel_hp, SENSOR_CHAN_ACCEL_XYZ, xyz, &error);
		sample_ms = k_uptime_get();
		if (valid) { hp_accel.samples++; (void)gl_motion_add_xyz(&hp_accel.stats, sample_ms, xyz); } else hp_accel.errors++;
		emit_vector("accelerometer_hp.accel", "m/s^2", sample_ms, valid, xyz, error);

		error = -ENODEV;
		valid = hp_ready && read_xyz(accel_hp, SENSOR_CHAN_GYRO_XYZ, xyz, &error);
		sample_ms = k_uptime_get();
		if (valid) { hp_gyro.samples++; (void)gl_motion_add_xyz(&hp_gyro.stats, sample_ms, xyz); } else hp_gyro.errors++;
		emit_vector("accelerometer_hp.gyro", "rad/s", sample_ms, valid, xyz, error);

		error = -ENODEV;
		valid = mag_ready && read_xyz(magnetometer, SENSOR_CHAN_MAGN_XYZ, xyz, &error);
		sample_ms = k_uptime_get();
		if (valid) {
			/* Zephyr's BMM350 driver returns Gauss; convert 1 G = 100 µT. */
			for (int axis = 0; axis < 3; ++axis) xyz[axis] *= 100.0;
			mag.samples++;
			(void)gl_motion_add_xyz(&mag.stats, sample_ms, xyz);
		} else {
			mag.errors++;
		}
		emit_vector("magnetometer", "uT", sample_ms, valid, xyz, error);
		k_sleep(K_MSEC(PROBE_PERIOD_MS));
	}

	const int64_t end_ms = k_uptime_get();
	gl_motion_summary lp_summary, hp_accel_summary, hp_gyro_summary, mag_summary;
	(void)gl_motion_finish(&lp.stats, &lp_summary);
	(void)gl_motion_finish(&hp_accel.stats, &hp_accel_summary);
	(void)gl_motion_finish(&hp_gyro.stats, &hp_gyro_summary);
	(void)gl_motion_finish(&mag.stats, &mag_summary);
	if (lp_ready) emit_stats("accelerometer_lp", "m/s^2", &lp_summary);
	if (hp_ready) {
		emit_stats("accelerometer_hp.accel", "m/s^2", &hp_accel_summary);
		emit_stats("accelerometer_hp.gyro", "rad/s", &hp_gyro_summary);
	}
	if (mag_ready) emit_stats("magnetometer", "uT", &mag_summary);
	printk("GEOLOGKIT_MOTION_PROBE {\"event\":\"summary\",\"start_ms\":%lld,"
	       "\"end_ms\":%lld,\"window_ms\":%lld,\"lp_samples\":%d,\"lp_errors\":%d,"
	       "\"bmi_accel_samples\":%d,\"bmi_accel_errors\":%d,\"bmi_gyro_samples\":%d,"
	       "\"bmi_gyro_errors\":%d,\"mag_samples\":%d,\"mag_errors\":%d,"
	       "\"dropped_samples\":%u,\"lp_capture_rate_milli_hz\":%lld,"
	       "\"bmi_accel_capture_rate_milli_hz\":%lld,\"bmi_gyro_capture_rate_milli_hz\":%lld,"
	       "\"mag_capture_rate_milli_hz\":%lld}\n",
	       (long long)start_ms, (long long)end_ms, (long long)(end_ms - start_ms),
	       lp.samples, lp.errors, hp_accel.samples, hp_accel.errors, hp_gyro.samples,
	       hp_gyro.errors, mag.samples, mag.errors,
	       lp_summary.drop_count + hp_accel_summary.drop_count + hp_gyro_summary.drop_count + mag_summary.drop_count,
	       (long long)(lp_summary.actual_odr_hz * 1000.0),
	       (long long)(hp_accel_summary.actual_odr_hz * 1000.0),
	       (long long)(hp_gyro_summary.actual_odr_hz * 1000.0),
	       (long long)(mag_summary.actual_odr_hz * 1000.0));
}

K_THREAD_DEFINE(geologkit_motion_probe_id, 3072, probe_thread, NULL, NULL, NULL,
		K_PRIO_PREEMPT(8), 0, 0);
