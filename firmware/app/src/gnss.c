#include "gnss.h"

#include <errno.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/atomic.h>
#include <modem/nrf_modem_lib.h>
#include <nrf_modem_gnss.h>

K_SEM_DEFINE(fix_sem, 0, 1);
static struct nrf_modem_gnss_pvt_data_frame latest_pvt;
static atomic_t capture_active;
static int callback_error;

static void gnss_event_handler(int event)
{
    if (event != NRF_MODEM_GNSS_EVT_PVT || !atomic_get(&capture_active)) return;
    struct nrf_modem_gnss_pvt_data_frame pvt;
    int err = nrf_modem_gnss_read(&pvt, sizeof(pvt), NRF_MODEM_GNSS_DATA_PVT);
    if (err == 0 && !(pvt.flags & NRF_MODEM_GNSS_PVT_FLAG_FIX_VALID)) return;
    if (!atomic_cas(&capture_active, 1, 0)) return;
    callback_error = err;
    if (err == 0) latest_pvt = pvt;
    k_sem_give(&fix_sem);
}

int gl_gnss_acquire(unsigned timeout_ms, struct gl_gnss_fix *fix)
{
    if (fix == NULL || timeout_ms == 0) {
        return -EINVAL;
    }
    *fix = (struct gl_gnss_fix){ .result = GL_GNSS_ERROR };
    callback_error = 0;
    atomic_set(&capture_active, 0);
    k_sem_reset(&fix_sem);

    int err = nrf_modem_gnss_event_handler_set(gnss_event_handler);
    if (err < 0) {
        return err;
    }
    err = nrf_modem_gnss_fix_retry_set(0);
    if (err < 0) {
        return err;
    }
    err = nrf_modem_gnss_fix_interval_set(0);
    if (err < 0) {
        return err;
    }
    atomic_set(&capture_active, 1);
    err = nrf_modem_gnss_start();
    if (err < 0) {
        atomic_set(&capture_active, 0);
        return err;
    }

    err = k_sem_take(&fix_sem, K_MSEC(timeout_ms));
    atomic_set(&capture_active, 0);
    (void)nrf_modem_gnss_stop();
    if (err < 0) {
        fix->result = GL_GNSS_TIMEOUT;
        return 0;
    }
    if (callback_error < 0) {
        fix->result = GL_GNSS_ERROR;
        return callback_error;
    }
    fix->latitude = latest_pvt.latitude;
    fix->longitude = latest_pvt.longitude;
    fix->accuracy_m = latest_pvt.accuracy;
    fix->year = latest_pvt.datetime.year;
    fix->month = latest_pvt.datetime.month;
    fix->day = latest_pvt.datetime.day;
    fix->hour = latest_pvt.datetime.hour;
    fix->minute = latest_pvt.datetime.minute;
    fix->second = latest_pvt.datetime.seconds;
    fix->millisecond = latest_pvt.datetime.ms;
    fix->valid = true;
    fix->result = GL_GNSS_FIX;
    return 0;
}
