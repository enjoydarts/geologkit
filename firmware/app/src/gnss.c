#include "gnss.h"

#include <errno.h>
#include <stdint.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/atomic.h>
#include <modem/nrf_modem_lib.h>
#include <nrf_modem_gnss.h>

enum { CAPTURE_IDLE, CAPTURE_RUNNING, CAPTURE_COMPLETING, CAPTURE_COMPLETE };
static atomic_t capture_state;
static struct nrf_modem_gnss_pvt_data_frame completed_pvt;
static int completed_error;
static int64_t capture_deadline_ms;

static void gnss_event_handler(int event)
{
	if (event != NRF_MODEM_GNSS_EVT_PVT || atomic_get(&capture_state) != CAPTURE_RUNNING) return;
	struct nrf_modem_gnss_pvt_data_frame pvt;
	int err = nrf_modem_gnss_read(&pvt, sizeof(pvt), NRF_MODEM_GNSS_DATA_PVT);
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
	fix->year = pvt->datetime.year;
	fix->month = pvt->datetime.month;
	fix->day = pvt->datetime.day;
	fix->hour = pvt->datetime.hour;
	fix->minute = pvt->datetime.minute;
	fix->second = pvt->datetime.seconds;
	fix->millisecond = pvt->datetime.ms;
	fix->valid = true;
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
