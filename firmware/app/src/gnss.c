#include "gnss.h"
#include "geologkit_motion.h"

#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/printk.h>
#include <zephyr/spinlock.h>
#include <modem/nrf_modem_lib.h>
#include <nrf_modem_gnss.h>
#include <nrf_errno.h>
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
#include "nrf_cloud_assistance.h"
#endif

enum { CAPTURE_IDLE, CAPTURE_RUNNING, CAPTURE_COMPLETING, CAPTURE_COMPLETE,
	TRACKING_RUNNING, TRACKING_PAUSED, TRACKING_STARTING };
static atomic_t capture_state;
static struct nrf_modem_gnss_pvt_data_frame completed_pvt;
static int completed_error;
static int64_t capture_deadline_ms;
static struct nrf_modem_gnss_pvt_data_frame tracking_pvt;
static uint64_t tracking_pvt_monotonic_ms;
static uint64_t tracking_start_ms;
static uint64_t tracking_first_fix_ms;
static bool tracking_ttff_reported;
static atomic_t tracking_sequence;
static atomic_t tracking_consumed;
static atomic_t tracking_blocked;
static atomic_t tracking_power_saving_desired;
static atomic_t tracking_power_saving_active;
/* Last successfully selected modem mode persists across engine stops. */
static atomic_t tracking_power_saving_applied;
static struct k_spinlock tracking_lock;

static void gnss_event_handler(int event)
{
	if (event == NRF_MODEM_GNSS_EVT_AGNSS_REQ) {
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_AGNSS)
		struct nrf_modem_gnss_agnss_data_frame request = {0};
		int rc = nrf_modem_gnss_read(&request, sizeof(request), NRF_MODEM_GNSS_DATA_AGNSS_REQ);
		gl_nrf_cloud_agnss_observe_event(rc, rc == 0 ? &request : NULL);
		if (rc == 0) (void)gl_nrf_cloud_agnss_queue(&request);
#endif
		return;
	}
	if (event == NRF_MODEM_GNSS_EVT_BLOCKED) {
		atomic_set(&tracking_blocked, 1);
		return;
	}
	if (event == NRF_MODEM_GNSS_EVT_UNBLOCKED) {
		atomic_set(&tracking_blocked, 0);
		return;
	}
	if (event != NRF_MODEM_GNSS_EVT_PVT) return;
	atomic_val_t state = atomic_get(&capture_state);
	if (state != CAPTURE_RUNNING && state != TRACKING_RUNNING) return;
	struct nrf_modem_gnss_pvt_data_frame pvt;
	int err = nrf_modem_gnss_read(&pvt, sizeof(pvt), NRF_MODEM_GNSS_DATA_PVT);
	if (state == TRACKING_RUNNING) {
		if (err != 0) return;
		k_spinlock_key_t key = k_spin_lock(&tracking_lock);
		if (atomic_get(&capture_state) == TRACKING_RUNNING) {
			tracking_pvt = pvt;
			tracking_pvt_monotonic_ms = (uint64_t)k_uptime_get();
            if ((pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_FIX_VALID) && !tracking_first_fix_ms &&
                tracking_pvt_monotonic_ms >= tracking_start_ms) {
                tracking_first_fix_ms = tracking_pvt_monotonic_ms;
            }
			atomic_inc(&tracking_sequence);
		}
		k_spin_unlock(&tracking_lock, key);
		return;
	}
	if (err == 0 && !(pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_FIX_VALID)) return;
	if (!atomic_cas(&capture_state, CAPTURE_RUNNING, CAPTURE_COMPLETING)) return;
	completed_error = err;
	if (err == 0) completed_pvt = pvt;
	(void)atomic_cas(&capture_state, CAPTURE_COMPLETING, CAPTURE_COMPLETE);
}

static void copy_fix(const struct nrf_modem_gnss_pvt_data_frame *pvt, struct gl_gnss_fix *fix)
{
	fix->latitude = pvt->latitude;
	fix->longitude = pvt->longitude;
	fix->accuracy_m = pvt->accuracy;
	fix->altitude_m = pvt->altitude;
	fix->altitude_accuracy_m = pvt->altitude_accuracy;
	fix->speed_mps = pvt->speed;
	fix->year = pvt->datetime.year;
	fix->month = pvt->datetime.month;
	fix->day = pvt->datetime.day;
	fix->hour = pvt->datetime.hour;
	fix->minute = pvt->datetime.minute;
	fix->second = pvt->datetime.seconds;
	fix->millisecond = pvt->datetime.ms;
	fix->valid = true;
	fix->blocked = atomic_get(&tracking_blocked) != 0;
	fix->window_time_limited =
		(pvt->flags & NRF_MODEM_GNSS_PVT_FLAG_NOT_ENOUGH_WINDOW_TIME) != 0;
	for (size_t i = 0; i < NRF_MODEM_GNSS_MAX_SATELLITES; ++i) {
		if (pvt->sv[i].sv == 0) continue;
		++fix->satellites_visible;
		if (pvt->sv[i].flags & NRF_MODEM_GNSS_SV_FLAG_USED_IN_FIX)
			++fix->satellites_used;
	}
	fix->result = GL_GNSS_FIX;
}

int gl_gnss_start(unsigned timeout_ms)
{
	if (!timeout_ms) return -EINVAL;
	if (!atomic_cas(&capture_state, CAPTURE_IDLE, CAPTURE_RUNNING)) return -EBUSY;
	completed_error = 0;
	capture_deadline_ms = k_uptime_get() + timeout_ms;

	/* The modem GNSS library invokes this callback in ISR context. Keep it to
	 * reading one PVT frame and publishing the result; consumers poll separately.
	 */
	int err = nrf_modem_gnss_event_handler_set(gnss_event_handler);
	if (err < 0) goto fail;
	err = nrf_modem_gnss_fix_interval_set(0);
	if (err < 0) goto fail;
	uint64_t retry_s = ((uint64_t)timeout_ms + 999U) / 1000U;
	/* Zero means unlimited in the modem API; the application deadline still
	 * stops this capture if a caller requests more than UINT16_MAX seconds.
	 */
	err = nrf_modem_gnss_fix_retry_set(retry_s > UINT16_MAX ? 0 : (uint16_t)retry_s);
	if (err < 0) goto fail;
	/* The modem power-mode API applies only to continuous navigation. This
	 * single-fix path stays at the modem default full-accuracy behavior.
	 */
	err = nrf_modem_gnss_start();
	if (err < 0) goto fail;
	return 0;

fail:
	atomic_set(&capture_state, CAPTURE_IDLE);
	return err;
}

int gl_gnss_poll(struct gl_gnss_fix *fix)
{
	if (!fix) return -EINVAL;
	*fix = (struct gl_gnss_fix){ .result = GL_GNSS_ERROR };
	atomic_val_t state = atomic_get(&capture_state);
	if (state == CAPTURE_IDLE) return -EINVAL;
	if ((state == CAPTURE_RUNNING || state == CAPTURE_COMPLETING) &&
	    k_uptime_get() < capture_deadline_ms) return 0;
	if (state == CAPTURE_RUNNING || state == CAPTURE_COMPLETING) {
		fix->result = GL_GNSS_TIMEOUT;
		(void)gl_gnss_stop();
		return 1;
	}

	/* A one-shot fix may stop itself at acquisition. The API still requires an
	 * explicit stop before it can be started again.
	 */
	int stop_err = nrf_modem_gnss_stop();
	atomic_set(&capture_state, CAPTURE_IDLE);
	if (completed_error < 0 || stop_err < 0) {
		fix->result = GL_GNSS_ERROR;
		return completed_error < 0 ? completed_error : stop_err;
	}
	copy_fix(&completed_pvt, fix);
	return 1;
}

int gl_gnss_stop(void)
{
	atomic_val_t state = atomic_get(&capture_state);
	if (state == CAPTURE_IDLE) return 0;
	atomic_set(&capture_state, CAPTURE_IDLE);
	return nrf_modem_gnss_stop();
}

int gl_gnss_acquire(unsigned timeout_ms, struct gl_gnss_fix *fix)
{
	if (!fix || !timeout_ms) return -EINVAL;
	int err = gl_gnss_start(timeout_ms);
	if (err < 0) return err;
	for (;;) {
		err = gl_gnss_poll(fix);
		if (err != 0) return err < 0 ? err : (fix->result == GL_GNSS_ERROR ? -EIO : 0);
		k_sleep(K_MSEC(50));
	}
}

static int tracking_engine_start(void)
{
	atomic_set(&tracking_power_saving_active, 0);
	int err = nrf_modem_gnss_event_handler_set(gnss_event_handler);
	if (err < 0) return err;
	/* NCS 3.2 / nRF Modem GNSS: interval 1 is continuous 1 Hz navigation;
	 * retry has no effect in this mode. */
	err = nrf_modem_gnss_fix_interval_set(1);
	if (err < 0) return err;
	bool power_saving = atomic_get(&tracking_power_saving_desired) != 0;
	int power_mode_err = nrf_modem_gnss_power_mode_set(power_saving
		? NRF_MODEM_GNSS_PSM_DUTY_CYCLING_PERFORMANCE
		: NRF_MODEM_GNSS_PSM_DISABLED);
	if (power_mode_err < 0) {
		printk("GEOLOGKIT_GNSS_POWER request=%s rc=%d\n",
			power_saving ? "performance" : "full", power_mode_err);
		if (power_saving) {
			/* With no earlier successful enable, the modem's documented default
			 * is full power. If performance was previously applied, explicitly
			 * restore full mode before continuing or fail this start.
			 */
			if (atomic_get(&tracking_power_saving_applied)) {
				int fallback_err = nrf_modem_gnss_power_mode_set(NRF_MODEM_GNSS_PSM_DISABLED);
				if (fallback_err < 0) {
					printk("GEOLOGKIT_GNSS_POWER fallback=full rc=%d\n", fallback_err);
					return fallback_err;
				}
				atomic_set(&tracking_power_saving_applied, 0);
			}
			power_saving = false;
		} else {
			/* Do not claim high-accuracy tracking if normal mode could not be
			 * explicitly selected after a previous performance-mode session.
			 * Without a known prior enable, the documented default is full power.
			 */
			if (atomic_get(&tracking_power_saving_applied)) return power_mode_err;
		}
	} else {
		atomic_set(&tracking_power_saving_applied, power_saving ? 1 : 0);
	}
	err = nrf_modem_gnss_fix_retry_set(0);
	if (err < 0) return err;
	k_spinlock_key_t key = k_spin_lock(&tracking_lock);
	tracking_start_ms = (uint64_t)k_uptime_get();
	tracking_first_fix_ms = 0u;
	tracking_ttff_reported = false;
	k_spin_unlock(&tracking_lock, key);
	err = nrf_modem_gnss_start();
	if (err < 0) return err;
	atomic_set(&tracking_power_saving_active, power_saving ? 1 : 0);
	return 0;
}

void gl_gnss_tracking_set_power_saving(bool enabled)
{
	atomic_set(&tracking_power_saving_desired, enabled ? 1 : 0);
}

bool gl_gnss_tracking_power_saving_active(void)
{
	return atomic_get(&tracking_power_saving_active) != 0 &&
		atomic_get(&capture_state) == TRACKING_RUNNING;
}

int gl_gnss_tracking_start(void)
{
	if (atomic_get(&capture_state) == TRACKING_RUNNING) return 0;
	if (!atomic_cas(&capture_state, CAPTURE_IDLE, TRACKING_STARTING)) return -EBUSY;
	atomic_set(&tracking_sequence, 0);
	atomic_set(&tracking_consumed, 0);
	atomic_set(&tracking_blocked, 0);
	{
		k_spinlock_key_t key = k_spin_lock(&tracking_lock);
		tracking_pvt = (struct nrf_modem_gnss_pvt_data_frame){0};
		tracking_pvt_monotonic_ms = 0;
		k_spin_unlock(&tracking_lock, key);
	}
	int err = tracking_engine_start();
	if (err < 0) {
		atomic_set(&capture_state, CAPTURE_IDLE);
		return err;
	}
	atomic_set(&capture_state, TRACKING_RUNNING);
	return 0;
}

int gl_gnss_tracking_poll(struct gl_gnss_fix *fix)
{
	if (!fix) return -EINVAL;
	*fix = (struct gl_gnss_fix){ .result = GL_GNSS_NO_FIX, .valid = false };
	if (atomic_get(&capture_state) != TRACKING_RUNNING) return -EINVAL;
	fix->blocked = atomic_get(&tracking_blocked) != 0;
	k_spinlock_key_t key = k_spin_lock(&tracking_lock);
	atomic_val_t seq = atomic_get(&tracking_sequence);
	if (seq == atomic_get(&tracking_consumed)) {
		k_spin_unlock(&tracking_lock, key);
		return 0;
	}
	struct nrf_modem_gnss_pvt_data_frame pvt = tracking_pvt;
	uint64_t captured_ms = tracking_pvt_monotonic_ms;
	bool has_ttff = (pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_FIX_VALID) &&
		!tracking_ttff_reported && tracking_first_fix_ms && tracking_first_fix_ms >= tracking_start_ms;
	uint64_t ttff_ms = has_ttff ? tracking_first_fix_ms - tracking_start_ms : 0u;
	if (has_ttff) tracking_ttff_reported = true;
	atomic_set(&tracking_consumed, seq);
	k_spin_unlock(&tracking_lock, key);
	if (pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_FIX_VALID) copy_fix(&pvt, fix);
	else {
		fix->blocked = atomic_get(&tracking_blocked) != 0;
		fix->window_time_limited =
			(pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_NOT_ENOUGH_WINDOW_TIME) != 0;
		for (size_t i = 0; i < NRF_MODEM_GNSS_MAX_SATELLITES; ++i) {
			if (pvt.sv[i].sv == 0) continue;
			++fix->satellites_visible;
			if (pvt.sv[i].flags & NRF_MODEM_GNSS_SV_FLAG_USED_IN_FIX)
				++fix->satellites_used;
		}
	}
	fix->pvt_monotonic_ms = captured_ms;
	fix->has_ttff = has_ttff;
	fix->ttff_ms = ttff_ms;
	return 1;
}

int gl_gnss_tracking_speed_snapshot(double *speed_mps, uint64_t *pvt_monotonic_ms)
{
	if (!speed_mps || !pvt_monotonic_ms || atomic_get(&capture_state) != TRACKING_RUNNING) return 0;
	k_spinlock_key_t key = k_spin_lock(&tracking_lock);
	struct nrf_modem_gnss_pvt_data_frame pvt = tracking_pvt;
	uint64_t captured_ms = tracking_pvt_monotonic_ms;
	bool running = atomic_get(&capture_state) == TRACKING_RUNNING;
	uint64_t now_ms = (uint64_t)k_uptime_get();
	k_spin_unlock(&tracking_lock, key);
	if (!running || !(pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_FIX_VALID) || !captured_ms ||
	    now_ms < captured_ms || now_ms - captured_ms > GL_MOTION_GNSS_MAX_AGE_MS ||
	    !isfinite(pvt.accuracy) || pvt.accuracy < 0.0f || pvt.accuracy > 50.0f ||
	    !isfinite(pvt.speed) || pvt.speed < 0.0f || pvt.speed > 100.0f ||
	    !isfinite(pvt.speed_accuracy) || pvt.speed_accuracy < 0.0f || pvt.speed_accuracy > 0.5f) return 0;
	*speed_mps = pvt.speed;
	*pvt_monotonic_ms = captured_ms;
	return 1;
}

int gl_gnss_tracking_resume(void)
{
	if (!atomic_cas(&capture_state, TRACKING_PAUSED, TRACKING_STARTING)) return -EINVAL;
	{
		k_spinlock_key_t key = k_spin_lock(&tracking_lock);
		tracking_pvt = (struct nrf_modem_gnss_pvt_data_frame){0};
		tracking_pvt_monotonic_ms = 0;
		atomic_set(&tracking_consumed, atomic_get(&tracking_sequence));
		k_spin_unlock(&tracking_lock, key);
	}
	int err = tracking_engine_start();
	if (err < 0) {
		atomic_set(&capture_state, TRACKING_PAUSED);
		return err;
	}
	atomic_set(&capture_state, TRACKING_RUNNING);
	return 0;
}

int gl_gnss_tracking_pause(void)
{
	if (!atomic_cas(&capture_state, TRACKING_RUNNING, TRACKING_PAUSED)) return -EINVAL;
	atomic_set(&tracking_power_saving_active, 0);
	k_spinlock_key_t key = k_spin_lock(&tracking_lock);
	atomic_set(&tracking_consumed, atomic_get(&tracking_sequence));
	k_spin_unlock(&tracking_lock, key);
	int err = nrf_modem_gnss_stop();
	/* The caller may be pausing because the modem functional mode was already
	 * reset. Keep the paused state so resume can configure and start it again. */
	if (err == -NRF_EALREADY) return 0;
	return err;
}

int gl_gnss_tracking_stop(void)
{
	atomic_val_t state = atomic_get(&capture_state);
	if (state != TRACKING_RUNNING && state != TRACKING_PAUSED) return -EINVAL;
	atomic_set(&capture_state, CAPTURE_IDLE);
	atomic_set(&tracking_power_saving_active, 0);
	if (state == TRACKING_PAUSED) return 0;
	return nrf_modem_gnss_stop();
}
