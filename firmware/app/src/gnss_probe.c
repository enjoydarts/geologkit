#include <zephyr/kernel.h>
#include <zephyr/sys/printk.h>
#include <modem/lte_lc.h>
#include <modem/nrf_modem_lib.h>

#include "gnss.h"

#define GNSS_PROBE_TIMEOUT_MS (180U * 1000U)

static void gnss_probe_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);

	int err = nrf_modem_lib_init();
	if (err != 0) {
		printk("GEOLOGKIT_GNSS {\"status\":\"modem_init_error\",\"error\":%d}\n", err);
		return;
	}

	/* Activate the GNSS-only functional mode. Deliberately do not call an LTE
	 * connect/attach API: this probe has no network or cloud path.
	 */
	err = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_ACTIVATE_GNSS);
	if (err != 0) {
		printk("GEOLOGKIT_GNSS {\"status\":\"gnss_mode_error\",\"error\":%d}\n", err);
		return;
	}

	struct gl_gnss_fix fix;
	err = gl_gnss_acquire(GNSS_PROBE_TIMEOUT_MS, &fix);
	if (err != 0 || fix.result == GL_GNSS_ERROR) {
		printk("GEOLOGKIT_GNSS {\"status\":\"error\",\"error\":%d}\n", err != 0 ? err : -1);
		return;
	}
	if (!fix.valid) {
		printk("GEOLOGKIT_GNSS {\"status\":\"timeout\",\"latitude\":null,\"longitude\":null,\"accuracy_m\":null,\"utc\":null}\n");
		return;
	}

	printk("GEOLOGKIT_GNSS {\"status\":\"fix\",\"latitude\":%.7f,\"longitude\":%.7f,\"accuracy_m\":%.1f,\"utc\":\"%04u-%02u-%02uT%02u:%02u:%02u.%03uZ\"}\n",
	       fix.latitude, fix.longitude, fix.accuracy_m, fix.year, fix.month,
	       fix.day, fix.hour, fix.minute, fix.second, fix.millisecond);
}

K_THREAD_DEFINE(gnss_probe_tid, 4096, gnss_probe_thread, NULL, NULL, NULL,
		7, 0, 0);
