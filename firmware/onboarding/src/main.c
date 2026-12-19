#include <errno.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/net/socket.h>
#include <zephyr/shell/shell.h>

#include <modem/lte_lc.h>
#include <modem/nrf_modem_lib.h>
#include <nrf_modem.h>
#include <nrf_modem_at.h>
#include <net/nrf_provisioning.h>

LOG_MODULE_REGISTER(gl_manual_onboarding, LOG_LEVEL_INF);

static atomic_t command_used;
static atomic_t finished;
static K_SEM_DEFINE(onboarding_start_sem, 0, 1);
static K_THREAD_STACK_DEFINE(onboarding_stack, 4096);
static struct k_thread onboarding_thread;

static int reconnect_provisioning_network(void)
{
	/* Wait for actual registration rather than just accepting AT+CFUN=1. */
	int err = lte_lc_connect();
	if (err != 0) return err;
	struct zsock_addrinfo hints = {
		.ai_family = AF_INET,
		.ai_socktype = SOCK_STREAM,
	};
	for (int attempt = 0; attempt < 5; ++attempt) {
		struct zsock_addrinfo *addresses = NULL;
		k_sleep(K_SECONDS(2));
		err = zsock_getaddrinfo(CONFIG_NRF_PROVISIONING_HTTP_HOSTNAME,
				       STRINGIFY(CONFIG_NRF_PROVISIONING_HTTP_PORT), &hints, &addresses);
		if (addresses != NULL) zsock_freeaddrinfo(addresses);
		if (err == 0) return 0;
	}
	return -EHOSTUNREACH;
}

static void provisioning_event(const struct nrf_provisioning_callback_data *event)
{
	int err;

	switch (event->type) {
	case NRF_PROVISIONING_EVENT_START:
		LOG_INF("Provisioning request started");
		break;
	case NRF_PROVISIONING_EVENT_NEED_LTE_DEACTIVATED:
		/* No GNSS is enabled in this helper; disable LTE for modem NV writes. */
		err = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_OFFLINE);
		LOG_INF("Provisioning needs modem offline (result %d)", err);
		/* The modem may briefly reject AT+CFUN? while switching modes. Nordic's
		 * provisioning client reads the mode immediately after this callback, so
		 * wait here until OFFLINE is observable before allowing credential writes.
		 */
		if (err == 0) {
			bool offline = false;
			for (int attempt = 0; attempt < 20; ++attempt) {
				enum lte_lc_func_mode mode;
				k_sleep(K_MSEC(250));
				err = lte_lc_func_mode_get(&mode);
				if (err == 0 && mode == LTE_LC_FUNC_MODE_OFFLINE) {
					offline = true;
					break;
				}
			}
			if (!offline && err == 0) err = -ETIMEDOUT;
			LOG_INF("Provisioning modem offline settled (result %d)", err);
		}
		if (err != 0) atomic_set(&finished, 1);
		break;
	case NRF_PROVISIONING_EVENT_NEED_LTE_ACTIVATED:
		err = reconnect_provisioning_network();
		LOG_INF("Provisioning modem restore request result %d", err);
		if (err != 0) atomic_set(&finished, 1);
		break;
	case NRF_PROVISIONING_EVENT_NO_COMMANDS:
		LOG_INF("No provisioning commands returned");
		break;
	case NRF_PROVISIONING_EVENT_DONE:
		atomic_set(&finished, 1);
		LOG_INF("Provisioning completed; manually reset before normal firmware use");
		break;
	case NRF_PROVISIONING_EVENT_FAILED_DEVICE_NOT_CLAIMED:
		atomic_set(&finished, 1);
		LOG_ERR("Device is not claimed; no token is printed. Claim it in nRF Cloud, then use a fresh one-shot run");
		break;
	case NRF_PROVISIONING_EVENT_FAILED_NO_VALID_DATETIME:
		atomic_set(&finished, 1);
		LOG_ERR("Provisioning stopped: modem has no valid date/time");
		break;
	case NRF_PROVISIONING_EVENT_FAILED_WRONG_ROOT_CA:
		atomic_set(&finished, 1);
		LOG_ERR("Provisioning stopped: service root CA rejected");
		break;
	case NRF_PROVISIONING_EVENT_FAILED_TOO_MANY_COMMANDS:
		atomic_set(&finished, 1);
		LOG_ERR("Provisioning stopped: command response exceeded configured limit");
		break;
	case NRF_PROVISIONING_EVENT_FATAL_ERROR:
	case NRF_PROVISIONING_EVENT_FAILED:
		atomic_set(&finished, 1);
		LOG_ERR("Provisioning stopped with event %d", event->type);
		break;
	case NRF_PROVISIONING_EVENT_STOP:
		LOG_INF("Provisioning operation stopped");
		break;
	default:
		LOG_WRN("Provisioning event %d", event->type);
		break;
	}
}

static void onboarding_run(void)
{
	const char *stage = "modem_init";
	if (!nrf_modem_is_initialized()) {
		LOG_INF("Initializing cellular modem");
		int init_err = nrf_modem_lib_init();
		if (init_err != 0 && !nrf_modem_is_initialized()) {
			LOG_ERR("Onboarding stopped at %s stage: %d", stage, init_err);
			atomic_set(&finished, 1);
			return;
		}
	}
	stage = "system_mode_get";
	enum lte_lc_system_mode current_mode;
	enum lte_lc_system_mode_preference current_preference;
	enum lte_lc_func_mode function_mode;
	int err = lte_lc_system_mode_get(&current_mode, &current_preference);
	if (err != 0) goto fail;
	bool mode_mismatch = current_mode != LTE_LC_SYSTEM_MODE_LTEM ||
			     current_preference != LTE_LC_SYSTEM_MODE_PREFER_AUTO;
	stage = "function_mode_get";
	err = lte_lc_func_mode_get(&function_mode);
	if (err != 0) goto fail;
	if (mode_mismatch && function_mode != LTE_LC_FUNC_MODE_OFFLINE &&
	    function_mode != LTE_LC_FUNC_MODE_POWER_OFF) {
		enum lte_lc_nw_reg_status status;
		stage = "registration_check";
		err = lte_lc_nw_reg_status_get(&status);
		if (err != 0) goto fail;
		if (status != LTE_LC_NW_REG_NOT_REGISTERED) {
			err = -EBUSY;
			goto fail;
		}
	}
	stage = "offline_set";
	if (function_mode != LTE_LC_FUNC_MODE_OFFLINE) {
		err = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_OFFLINE);
		if (err != 0) goto fail;
	}
	if (mode_mismatch) {
		stage = "system_mode_set";
		err = lte_lc_system_mode_set(LTE_LC_SYSTEM_MODE_LTEM,
					     LTE_LC_SYSTEM_MODE_PREFER_AUTO);
		if (err != 0) goto fail;
	}
	stage = "apn_configure";
	err = lte_lc_pdn_ctx_configure(0, "onomondo", LTE_LC_PDN_FAM_IPV4, NULL);
	if (err != 0) goto fail;
	stage = "auth_clear";
	err = nrf_modem_at_printf("AT+CGAUTH=0,0");
	if (err > 0) err = -EIO;
	if (err != 0) goto fail;
	stage = "lte_connect";
	LOG_INF("LTE-M attach started (timeout %u s)", (unsigned int)CONFIG_LTE_NETWORK_TIMEOUT);
	err = lte_lc_connect();
	if (err != 0) goto fail;
	stage = "provisioning_init";
	LOG_INF("LTE-M connected; initializing one-shot provisioning client");
	err = nrf_provisioning_init(provisioning_event);
	if (err != 0) goto fail;
	/* init work is queued asynchronously by the SDK; let it install its callback first. */
	k_sleep(K_SECONDS(1));
	stage = "manual_trigger";
	err = nrf_provisioning_trigger_manually();
	if (err != 0) goto fail;
	return;
fail:
	atomic_set(&finished, 1);
	LOG_ERR("Onboarding stopped at %s stage: %d", stage, err);
}

static void onboarding_thread_fn(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);
	k_sem_take(&onboarding_start_sem, K_FOREVER);
	onboarding_run();
}

static int cmd_onboard_start(const struct shell *sh, size_t argc, char **argv)
{
	ARG_UNUSED(argc);
	ARG_UNUSED(argv);
	if (!atomic_cas(&command_used, 0, 1)) {
		shell_error(sh, "One attempt per boot; reset before another run");
		return -EALREADY;
	}
	atomic_clear(&finished);
	k_sem_give(&onboarding_start_sem);
	shell_print(sh, "Starting one LTE-M provisioning attempt; credentials are never printed");
	return 0;
}

SHELL_STATIC_SUBCMD_SET_CREATE(onboard_subcmds,
	SHELL_CMD(start, NULL, "Connect once and run Nordic device provisioning once", cmd_onboard_start),
	SHELL_SUBCMD_SET_END
);
SHELL_CMD_REGISTER(onboard, &onboard_subcmds, "Manual nRF Cloud onboarding", NULL);

int main(void)
{
	k_thread_create(&onboarding_thread, onboarding_stack,
			K_THREAD_STACK_SIZEOF(onboarding_stack), onboarding_thread_fn,
			NULL, NULL, NULL, K_PRIO_PREEMPT(5), 0, K_NO_WAIT);
	k_thread_name_set(&onboarding_thread, "manual_onboard");
	LOG_INF("Ready. LTE and provisioning are idle; run `onboard start` explicitly");
	return 0;
}
