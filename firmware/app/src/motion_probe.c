#include <zephyr/device.h>
#include <zephyr/devicetree.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/sensor.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/printk.h>
#include <zephyr/random/random.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include "geologkit_motion.h"
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
#include "motion_capture_store.h"
#endif

#define PROBE_WINDOW_MS 5000
#define PROBE_PERIOD_MS 200
#define PROBE_MAX_SAMPLES (PROBE_WINDOW_MS / PROBE_PERIOD_MS)

static const struct device *const accel_lp = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_lp));
static const struct device *const accel_hp = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(accelerometer_hp));
static const struct device *const magnetometer = DEVICE_DT_GET_OR_NULL(DT_NODELABEL(magnetometer));

#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
static bool capture_stage_active;
static int capture_stage_error;

static void capture_record_sample(gl_capture_sensor sensor, uint64_t timestamp_ms,
				  const double xyz[3])
{
	if (!capture_stage_active || capture_stage_error != 0) return;
	int32_t milli[3];
	for (unsigned axis = 0; axis < 3u; ++axis) {
		double value = xyz[axis] * 1000.0;
		if (!isfinite(value) || value > INT32_MAX || value < INT32_MIN) {
			capture_stage_error = -ERANGE;
			return;
		}
		milli[axis] = (int32_t)llround(value);
	}
	capture_stage_error = gl_motion_capture_add(sensor, timestamp_ms * 1000u, milli);
}

static void capture_drop_sample(gl_capture_sensor sensor)
{
	if (capture_stage_active && capture_stage_error == 0)
		capture_stage_error = gl_motion_capture_drop(sensor);
}
#endif

#if defined(CONFIG_GEOLOGKIT_MOTION_CALIBRATION_WORKFLOW) && DT_NODE_EXISTS(DT_ALIAS(sw0))
static const struct gpio_dt_spec workflow_button = GPIO_DT_SPEC_GET(DT_ALIAS(sw0), gpios);
static struct gpio_callback workflow_button_callback;
K_SEM_DEFINE(workflow_button_press, 0, 1);

static void workflow_button_irq(const struct device *port, struct gpio_callback *cb,
				gpio_port_pins_t pins)
{
	ARG_UNUSED(port);
	ARG_UNUSED(cb);
	ARG_UNUSED(pins);
	k_sem_give(&workflow_button_press);
}

static int workflow_button_init(void)
{
	if (!gpio_is_ready_dt(&workflow_button)) return -ENODEV;
	int rc = gpio_pin_configure_dt(&workflow_button, GPIO_INPUT);
	if (rc) return rc;
	gpio_init_callback(&workflow_button_callback, workflow_button_irq,
			   BIT(workflow_button.pin));
	rc = gpio_add_callback(workflow_button.port, &workflow_button_callback);
	if (rc) return rc;
	return gpio_pin_interrupt_configure_dt(&workflow_button, GPIO_INT_EDGE_TO_ACTIVE);
}
#endif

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

#if defined(CONFIG_GEOLOGKIT_MOTION_CALIBRATION_WORKFLOW)
static bool workflow_wait_for_start(const char *kind, unsigned int index,
				    const char *instruction)
{
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"step_ready\",\"kind\":\"%s\","
	       "\"index\":%u,\"instruction\":\"%s\"}\n", kind, index, instruction);
	/* Poll in the USB-only diagnostic profile as well as accepting the IRQ.
	 * This exposes skipped edge delivery without relying on a callback. */
	int64_t deadline = k_uptime_get() + 120000;
	int64_t next_notice = k_uptime_get() + 10000;
	while (k_sem_take(&workflow_button_press, K_NO_WAIT) != 0 &&
	       gpio_pin_get_dt(&workflow_button) != 1) {
		if (k_uptime_get() >= deadline) {
			printk("GEOLOGKIT_MOTION_CAL {\"event\":\"step_skipped\",\"kind\":\"%s\","
			       "\"index\":%u,\"reason\":\"button_timeout\"}\n", kind, index);
			return false;
		}
		if (k_uptime_get() >= next_notice) {
			printk("GEOLOGKIT_MOTION_CAL {\"event\":\"button_wait\",\"index\":%u}\n", index);
			next_notice += 10000;
		}
		k_msleep(20);
	}
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"button_received\",\"index\":%u}\n", index);
	/* Capture after a debounced release so a normal press does not skip the
	 * step or disturb the stationary acceleration measurement. */
	int64_t release_deadline = k_uptime_get() + 3000;
	while (k_uptime_get() < release_deadline) {
		if (gpio_pin_get_dt(&workflow_button) == 0) {
			k_msleep(30);
			if (gpio_pin_get_dt(&workflow_button) == 0) {
				k_sem_reset(&workflow_button_press);
				/* Give the user time to remove their finger. */
				k_msleep(300);
				return true;
			}
		}
		k_msleep(10);
	}
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"step_skipped\",\"kind\":\"%s\","
	       "\"index\":%u,\"reason\":\"button_release_timeout\"}\n", kind, index);
	return false;
}

static void workflow_capture(const char *kind, unsigned int index, uint32_t duration_ms,
			     bool integrate_gyro, bool lp_ready, bool hp_ready,
			     bool mag_ready, gl_motion_summary *lp_summary,
			     gl_motion_summary *hp_accel_summary,
			     gl_motion_summary *gyro_summary,
			     gl_motion_summary *mag_summary)
{
	uint32_t max_samples = (duration_ms + PROBE_PERIOD_MS - 1u) / PROBE_PERIOD_MS + 4u;
	gl_motion_stats lp = {0}, hp_accel = {0}, gyro = {0}, mag = {0};
	(void)gl_motion_init(&lp, max_samples, duration_ms, 5.0);
	(void)gl_motion_init(&hp_accel, max_samples, duration_ms, 5.0);
	(void)gl_motion_init(&gyro, max_samples, duration_ms, 5.0);
	(void)gl_motion_init(&mag, max_samples, duration_ms, 6.25);
	double integrated_rad[3] = {0.0, 0.0, 0.0};
	double previous_gyro[3] = {0.0, 0.0, 0.0};
	uint64_t previous_gyro_ms = 0u;
	unsigned int gyro_integrated_samples = 0u;
	uint32_t lp_errors = 0u, accel_errors = 0u, gyro_errors = 0u, mag_errors = 0u;
	uint64_t start_ms = (uint64_t)k_uptime_get();
	uint64_t deadline_ms = start_ms + duration_ms;
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
	uint64_t capture_id = ((uint64_t)sys_rand32_get() << 32) | sys_rand32_get();
	if (capture_id == 0u) capture_id = start_ms | 1u;
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"capture_prepare\",\"index\":%u}\n", index);
	int capture_rc = gl_motion_capture_begin(capture_id);
	capture_stage_active = capture_rc == 0;
	capture_stage_error = capture_rc;
#endif
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"capture_started\",\"kind\":\"%s\","
	       "\"index\":%u,\"start_monotonic_ms\":%llu,\"duration_ms\":%u"
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
	       ",\"capture_id\":\"%016llx\",\"store_rc\":%d"
#endif
	       "}\n",
	       kind, index, (unsigned long long)start_ms, duration_ms
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
	       , (unsigned long long)capture_id, capture_rc
#endif
	       );

	while ((uint64_t)k_uptime_get() < deadline_ms) {
		double xyz[3];
		int error = -ENODEV;
		bool valid = lp_ready && read_xyz(accel_lp, SENSOR_CHAN_ACCEL_XYZ, xyz, &error);
		uint64_t sample_ms = (uint64_t)k_uptime_get();
		if (valid) {
			(void)gl_motion_add_xyz(&lp, sample_ms, xyz);
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_record_sample(GL_CAPTURE_ACCELEROMETER, sample_ms, xyz);
#endif
		} else {
			lp_errors++;
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_drop_sample(GL_CAPTURE_ACCELEROMETER);
#endif
		}
		emit_vector("accelerometer_lp", "m/s^2", (int64_t)sample_ms, valid, xyz, error);

		error = -ENODEV;
		valid = hp_ready && read_xyz(accel_hp, SENSOR_CHAN_ACCEL_XYZ, xyz, &error);
		sample_ms = (uint64_t)k_uptime_get();
		if (valid) {
			(void)gl_motion_add_xyz(&hp_accel, sample_ms, xyz);
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_record_sample(GL_CAPTURE_BMI270_ACCELEROMETER, sample_ms, xyz);
#endif
		} else {
			accel_errors++;
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_drop_sample(GL_CAPTURE_BMI270_ACCELEROMETER);
#endif
		}
		emit_vector("accelerometer_hp.accel", "m/s^2", (int64_t)sample_ms, valid, xyz, error);

		error = -ENODEV;
		valid = hp_ready && read_xyz(accel_hp, SENSOR_CHAN_GYRO_XYZ, xyz, &error);
		sample_ms = (uint64_t)k_uptime_get();
		if (valid) {
			(void)gl_motion_add_xyz(&gyro, sample_ms, xyz);
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_record_sample(GL_CAPTURE_GYROSCOPE, sample_ms, xyz);
#endif
			if (integrate_gyro && previous_gyro_ms && sample_ms > previous_gyro_ms) {
				double dt_s = (double)(sample_ms - previous_gyro_ms) / 1000.0;
				for (size_t axis = 0; axis < 3u; ++axis)
					integrated_rad[axis] += (previous_gyro[axis] + xyz[axis]) * 0.5 * dt_s;
				gyro_integrated_samples++;
			}
			memcpy(previous_gyro, xyz, sizeof(previous_gyro));
			previous_gyro_ms = sample_ms;
		} else {
			gyro_errors++;
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_drop_sample(GL_CAPTURE_GYROSCOPE);
#endif
		}
		emit_vector("accelerometer_hp.gyro", "rad/s", (int64_t)sample_ms, valid, xyz, error);

		error = -ENODEV;
		valid = mag_ready && read_xyz(magnetometer, SENSOR_CHAN_MAGN_XYZ, xyz, &error);
		sample_ms = (uint64_t)k_uptime_get();
		if (valid) {
			for (size_t axis = 0; axis < 3u; ++axis) xyz[axis] *= 100.0;
			(void)gl_motion_add_xyz(&mag, sample_ms, xyz);
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_record_sample(GL_CAPTURE_MAGNETOMETER, sample_ms, xyz);
#endif
		} else {
			mag_errors++;
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
			capture_drop_sample(GL_CAPTURE_MAGNETOMETER);
#endif
		}
		emit_vector("magnetometer", "uT", (int64_t)sample_ms, valid, xyz, error);
		k_sleep(K_MSEC(PROBE_PERIOD_MS));
	}

	uint64_t end_ms = (uint64_t)k_uptime_get();
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
	gl_capture_store_manifest capture_manifest = {0};
	if (capture_stage_active && capture_stage_error == 0)
		capture_stage_error = gl_motion_capture_finish(&capture_manifest);
	if (capture_stage_error != 0) gl_motion_capture_abort();
	capture_stage_active = false;
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"capture_stored\",\"capture_id\":\"%016llx\","
	       "\"result\":%d,\"state\":\"%s\",\"bytes\":%u,\"frames\":%u}\n",
	       (unsigned long long)capture_id, capture_stage_error,
	       capture_stage_error == 0 ? "complete" : "incomplete",
	       capture_manifest.data_size, capture_manifest.frame_count);
#endif
	(void)gl_motion_finish(&lp, lp_summary);
	(void)gl_motion_finish(&hp_accel, hp_accel_summary);
	(void)gl_motion_finish(&gyro, gyro_summary);
	(void)gl_motion_finish(&mag, mag_summary);
	emit_stats("accelerometer_lp", "m/s^2", lp_summary);
	emit_stats("accelerometer_hp.accel", "m/s^2", hp_accel_summary);
	emit_stats("accelerometer_hp.gyro", "rad/s", gyro_summary);
	emit_stats("magnetometer", "uT", mag_summary);
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"capture_finished\",\"kind\":\"%s\","
	       "\"index\":%u,\"start_monotonic_ms\":%llu,\"end_monotonic_ms\":%llu,"
	       "\"lp_errors\":%u,\"accel_errors\":%u,\"gyro_errors\":%u,\"mag_errors\":%u,"
	       "\"gyro_integrated_samples\":%u,\"gyro_angle_uncalibrated_deg\":",
	       kind, index, (unsigned long long)start_ms, (unsigned long long)end_ms,
	       lp_errors, accel_errors, gyro_errors, mag_errors, gyro_integrated_samples);
	if (integrate_gyro) {
		printk("[%.3f,%.3f,%.3f]}\n", integrated_rad[0] * 57.295779513,
		       integrated_rad[1] * 57.295779513, integrated_rad[2] * 57.295779513);
	} else {
		printk("null}\n");
	}
	k_sem_reset(&workflow_button_press);
}

static void run_calibration_workflow(bool lp_ready, bool hp_ready, bool mag_ready)
{
	static const char *const rotation_axis[] = {"x", "y", "z"};
	gl_motion_summary six_faces[6] = {0};
	gl_motion_summary unused_accel, unused_gyro, unused_mag;
	bool face_complete = true;
	int button_rc = workflow_button_init();
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"workflow_ready\",\"button_rc\":%d,"
	       "\"sensors\":{\"accel\":%s,\"gyro\":%s,\"mag\":%s},"
	       "\"heading\":null,\"calibration_persisted\":false}\n",
	       button_rc, lp_ready ? "true" : "false", hp_ready ? "true" : "false",
	       mag_ready ? "true" : "false");
	if (button_rc) return;
	for (unsigned int face = 0u; face < 6u; ++face) {
		if (!workflow_wait_for_start("six_face", face,
			"Place the unit still on a new face, then press Button 1.")) {
			face_complete = false;
			continue;
		}
		workflow_capture("six_face", face, PROBE_WINDOW_MS, false, lp_ready, hp_ready,
				 mag_ready, &six_faces[face], &unused_accel, &unused_gyro,
				 &unused_mag);
	}
	if (face_complete) {
		gl_motion_six_face_calibration candidate;
		int rc = gl_motion_calibrate_six_face(six_faces, &candidate);
		if (rc == 0) {
			printk("GEOLOGKIT_MOTION_CAL {\"event\":\"six_face_candidate\","
			       "\"status\":\"valid_unapplied\",\"frame_id\":\"sensor_frame\","
			       "\"bias_mps2\":[%.5f,%.5f,%.5f],\"scale\":[%.6f,%.6f,%.6f]}\n",
			       candidate.bias_mps2[0], candidate.bias_mps2[1], candidate.bias_mps2[2],
			       candidate.scale[0], candidate.scale[1], candidate.scale[2]);
		} else {
			printk("GEOLOGKIT_MOTION_CAL {\"event\":\"six_face_candidate\","
			       "\"status\":\"rejected\",\"reason\":\"unstable_or_incomplete_faces\"}\n");
		}
	} else {
		printk("GEOLOGKIT_MOTION_CAL {\"event\":\"six_face_candidate\","
		       "\"status\":\"unavailable\",\"reason\":\"one_or_more_faces_skipped\"}\n");
	}
	for (unsigned int axis = 0u; axis < ARRAY_SIZE(rotation_axis); ++axis) {
		char instruction[96];
		(void)snprintf(instruction, sizeof(instruction),
			       "Press Button 1, then make one slow full turn about sensor %s.",
			       rotation_axis[axis]);
		if (!workflow_wait_for_start("rotation", axis, instruction)) continue;
		char kind[16];
		(void)snprintf(kind, sizeof(kind), "rotation_%s", rotation_axis[axis]);
		workflow_capture(kind, axis, 10000u, true, lp_ready, hp_ready,
				mag_ready, &unused_accel, &unused_accel, &unused_gyro, &unused_mag);
	}
	if (workflow_wait_for_start("magnetic_sweep", 0u,
		"Rotate the unit smoothly through all orientations for 60 seconds.")) {
		workflow_capture("magnetic_sweep", 0u, 60000u, false, lp_ready, hp_ready,
				mag_ready, &unused_accel, &unused_accel, &unused_gyro, &unused_mag);
	}
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"workflow_finished\","
	       "\"heading\":null,\"magnetic_calibration\":\"not_computed\"}\n");
}
#endif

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
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
	int capture_store_rc = gl_motion_capture_store_init();
	printk("GEOLOGKIT_MOTION_CAL {\"event\":\"capture_store_ready\",\"result\":%d}\n",
	       capture_store_rc);
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE_RECOVERY_ONLY)
	gl_motion_capture_usb_service();
	return;
#endif
#endif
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

#if defined(CONFIG_GEOLOGKIT_MOTION_CALIBRATION_WORKFLOW)
	run_calibration_workflow(lp_ready, hp_ready, mag_ready);
#if defined(CONFIG_GEOLOGKIT_MOTION_CAPTURE)
	gl_motion_capture_usb_service();
#endif
	return;
#endif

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

#if defined(CONFIG_GEOLOGKIT_MOTION_CALIBRATION_WORKFLOW)
K_THREAD_DEFINE(geologkit_motion_probe_id, 12288, probe_thread, NULL, NULL, NULL,
		K_PRIO_PREEMPT(8), 0, 0);
#else
K_THREAD_DEFINE(geologkit_motion_probe_id, 3072, probe_thread, NULL, NULL, NULL,
		K_PRIO_PREEMPT(8), 0, 0);
#endif
