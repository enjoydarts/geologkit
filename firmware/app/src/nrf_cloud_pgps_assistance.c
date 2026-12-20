#include "nrf_cloud_pgps_assistance.h"

#include <errno.h>
#include <string.h>

#include <modem/modem_jwt.h>
#include <net/nrf_cloud_pgps.h>
#include <net/nrf_cloud_rest.h>
#include <pm_config.h>
#include <zephyr/kernel.h>

#define PGPS_REST_TIMEOUT_MS 20000
#define PGPS_RX_MIN_SIZE 1024U
#define PGPS_JWT_MIN_SIZE 600U
#define PGPS_FILL_TIMEOUT_MS 120000

K_SEM_DEFINE(pgps_ready_sem, 0, 1);
K_SEM_DEFINE(pgps_inject_sem, 0, 1);
static bool pgps_initialized;
static bool pgps_needs_fill;
static bool pgps_has_valid_data;
static bool pgps_attempted_this_boot;
static int pgps_result;
static int pgps_inject_result;
static bool injection_pending;
static struct nrf_modem_gnss_agnss_data_frame injection_request;
static struct nrf_cloud_pgps_prediction *injection_prediction;
static struct k_spinlock request_lock;
static struct gps_pgps_request pending_request;
static bool request_pending;
static struct k_spinlock stats_lock;
static struct gl_nrf_cloud_pgps_stats pgps_stats = { .stage = GL_PGPS_IDLE };

static void stats_stage(enum gl_pgps_stage stage, int code)
{
	k_spinlock_key_t key = k_spin_lock(&stats_lock);
	pgps_stats.stage = stage;
	pgps_stats.code = code;
	k_spin_unlock(&stats_lock, key);
}

void gl_nrf_cloud_pgps_note_stage(enum gl_pgps_stage stage, int code)
{
	if ((unsigned int)stage > GL_PGPS_LEDGER_ACK) return;
	stats_stage(stage, code);
}

void gl_nrf_cloud_pgps_note_ledger_http(int status)
{
	k_spinlock_key_t key = k_spin_lock(&stats_lock);
	pgps_stats.ledger_http_status = status;
	pgps_stats.has_ledger_http_status = status > 0 && status <= 599;
	k_spin_unlock(&stats_lock, key);
}

void gl_nrf_cloud_pgps_stats_get(struct gl_nrf_cloud_pgps_stats *stats)
{
	if (!stats) return;
	k_spinlock_key_t key = k_spin_lock(&stats_lock);
	*stats = pgps_stats;
	k_spin_unlock(&stats_lock, key);
}

static void injection_work_handler(struct k_work *work)
{
	ARG_UNUSED(work);
	pgps_inject_result = nrf_cloud_pgps_inject(injection_prediction, &injection_request);
	k_spinlock_key_t key = k_spin_lock(&stats_lock);
	if (pgps_inject_result == 0) pgps_stats.inject_applied++;
	else pgps_stats.inject_failed++;
	pgps_stats.stage = GL_PGPS_INJECT;
	pgps_stats.code = pgps_inject_result;
	k_spin_unlock(&stats_lock, key);
	injection_pending = false;
	k_sem_give(&pgps_inject_sem);
}

K_WORK_DEFINE(pgps_injection_work, injection_work_handler);

static void pgps_event_handler(struct nrf_cloud_pgps_event *event)
{
	switch (event->type) {
	case PGPS_EVT_AVAILABLE:
		pgps_has_valid_data = true;
		k_spinlock_key_t key_available = k_spin_lock(&stats_lock);
		pgps_stats.cache_ready = true;
		k_spin_unlock(&stats_lock, key_available);
		pgps_needs_fill = false;
		if (injection_pending && event->prediction) {
			injection_prediction = event->prediction;
			(void)k_work_submit(&pgps_injection_work);
		}
		break;
	case PGPS_EVT_READY:
		pgps_has_valid_data = true;
		k_spinlock_key_t key_ready = k_spin_lock(&stats_lock);
		pgps_stats.cache_ready = true;
		k_spin_unlock(&stats_lock, key_ready);
		pgps_needs_fill = false;
		pgps_result = 0;
		k_sem_give(&pgps_ready_sem);
		break;
	case PGPS_EVT_UNAVAILABLE:
		pgps_needs_fill = true;
		k_spinlock_key_t unavailable_key = k_spin_lock(&stats_lock);
		pgps_stats.cache_ready = false;
		k_spin_unlock(&stats_lock, unavailable_key);
		break;
	case PGPS_EVT_REQUEST:
		if (event->request) {
			k_spinlock_key_t key = k_spin_lock(&request_lock);
			pending_request = *event->request;
			request_pending = true;
			k_spin_unlock(&request_lock, key);
			pgps_needs_fill = true;
		}
		break;
	default:
		break;
	}
}

int gl_nrf_cloud_pgps_init(void)
{
	if (pgps_initialized) return 0;
	struct nrf_cloud_pgps_init_param param = {
		.event_handler = pgps_event_handler,
	};
	int rc = nrf_cloud_pgps_init(&param);
	stats_stage(GL_PGPS_INIT, rc);
	if (!rc) {
		k_spinlock_key_t key = k_spin_lock(&stats_lock);
		pgps_stats.cache_ready = pgps_has_valid_data;
		k_spin_unlock(&stats_lock, key);
	}
	if (!rc) {
		pgps_initialized = true;
		/* Empty/incomplete storage emits UNAVAILABLE with request-on-init off. */
		pgps_needs_fill = !pgps_has_valid_data;
	}
	return rc;
}

bool gl_nrf_cloud_pgps_needs_fill(void)
{
	return pgps_initialized && pgps_needs_fill && !pgps_attempted_this_boot;
}

int gl_nrf_cloud_pgps_prepare_request(void)
{
	if (!gl_nrf_cloud_pgps_needs_fill()) return -EALREADY;
	stats_stage(GL_PGPS_REQUEST, 0);
	k_spinlock_key_t key = k_spin_lock(&request_lock);
	bool pending = request_pending;
	k_spin_unlock(&request_lock, key);
	if (pending) return 0;
	/* With TRANSPORT_NONE, a missing prediction emits PGPS_EVT_REQUEST
	 * synchronously and arms the SDK to accept the subsequent response. */
	int rc = nrf_cloud_pgps_notify_prediction();
	if (rc) { stats_stage(GL_PGPS_REQUEST, rc); return rc; }
	key = k_spin_lock(&request_lock);
	pending = request_pending;
	k_spin_unlock(&request_lock, key);
	if (!pending) stats_stage(GL_PGPS_REQUEST, -ENODATA);
	return pending ? 0 : -ENODATA;
}

int gl_nrf_cloud_pgps_apply_request(const struct nrf_modem_gnss_agnss_data_frame *request)
{
	if (!pgps_initialized || !request ||
	    request->system_count > NRF_MODEM_GNSS_MAX_SYSTEMS || pgps_needs_fill) return -ENODATA;
	bool has_need = request->data_flags != 0;
	for (size_t i = 0; i < request->system_count; ++i)
		has_need = has_need || request->system[i].sv_mask_ephe || request->system[i].sv_mask_alm;
	if (!has_need) return -ENODATA;
	if (injection_pending) return -EBUSY;
	(void)k_sem_take(&pgps_inject_sem, K_NO_WAIT);
	injection_request = *request;
	injection_prediction = NULL;
	injection_pending = true;
	int rc = nrf_cloud_pgps_notify_prediction();
	if (rc) {
		injection_pending = false;
		return rc;
	}
	rc = k_sem_take(&pgps_inject_sem, K_MSEC(1500));
	if (rc) {
		/* The SDK event may still arrive and submit work after this wait. Keep
		 * the request immutable until that work handler clears pending. */
		return -ETIMEDOUT;
	}
	return pgps_inject_result;
}

int gl_nrf_cloud_pgps_fill(const struct gl_nrf_cloud_pgps_scratch *scratch)
{
	if (!gl_nrf_cloud_pgps_needs_fill()) return -EALREADY;
	k_spinlock_key_t stat_key = k_spin_lock(&stats_lock);
	pgps_stats.fill_started++;
	pgps_stats.has_http_status = false;
	pgps_stats.has_response_bytes = false;
	k_spin_unlock(&stats_lock, stat_key);
	if (!scratch || !scratch->response || scratch->response_size < PGPS_RX_MIN_SIZE ||
	    !scratch->jwt || scratch->jwt_size < PGPS_JWT_MIN_SIZE) {
		stat_key = k_spin_lock(&stats_lock);
		pgps_stats.stage = GL_PGPS_REQUEST;
		pgps_stats.code = -EINVAL;
		pgps_stats.fill_failed++;
		k_spin_unlock(&stats_lock, stat_key);
		return -EINVAL;
	}
	k_spinlock_key_t key = k_spin_lock(&request_lock);
	bool pending = request_pending;
	struct gps_pgps_request prediction_request = pending_request;
	request_pending = false;
	k_spin_unlock(&request_lock, key);
	if (!pending) {
		stat_key = k_spin_lock(&stats_lock);
		pgps_stats.stage = GL_PGPS_REQUEST;
		pgps_stats.code = -ENODATA;
		pgps_stats.fill_failed++;
		k_spin_unlock(&stats_lock, stat_key);
		return -ENODATA;
	}
	pgps_attempted_this_boot = true;
	stats_stage(GL_PGPS_JWT, 0);
	(void)k_sem_take(&pgps_ready_sem, K_NO_WAIT);
	pgps_result = -ETIMEDOUT;
	memset(scratch->response, 0, scratch->response_size);
	memset(scratch->jwt, 0, scratch->jwt_size);
	const char *stage = "jwt";
	enum gl_pgps_stage result_stage = GL_PGPS_JWT;
	int rc = nrf_cloud_jwt_generate(0, scratch->jwt, scratch->jwt_size);
	if (rc) goto done;

	struct nrf_cloud_rest_context context = {
		.connect_socket = -1,
		.keep_alive = false,
		.timeout_ms = PGPS_REST_TIMEOUT_MS,
		.auth = scratch->jwt,
		.rx_buf = scratch->response,
		.rx_buf_len = scratch->response_size,
		.fragment_size = 0,
	};
	const struct nrf_cloud_rest_pgps_request request = {
		.pgps_req = &prediction_request,
	};
	stage = "rest";
	result_stage = GL_PGPS_REST;
	stats_stage(result_stage, 0);
	rc = nrf_cloud_rest_pgps_data_get(&context, &request);
	if ((context.status > 0 && context.status <= 599) || context.response_len > 0) {
		k_spinlock_key_t sk = k_spin_lock(&stats_lock);
		if (context.status > 0 && context.status <= 599) {
			pgps_stats.http_status = context.status;
			pgps_stats.has_http_status = true;
		}
		pgps_stats.response_bytes = (uint32_t)context.response_len;
		pgps_stats.has_response_bytes = true;
		k_spin_unlock(&stats_lock, sk);
	}
	if (rc) goto done;
	if (!context.response || !context.response_len) {
		rc = -EBADMSG;
		goto done;
	}
	stage = "process";
	result_stage = GL_PGPS_PROCESS;
	stats_stage(result_stage, 0);
	rc = nrf_cloud_pgps_process(context.response, context.response_len);
	if (rc) goto done;
	stage = "ready";
	result_stage = GL_PGPS_READY;
	stats_stage(result_stage, 0);
	rc = k_sem_take(&pgps_ready_sem, K_MSEC(PGPS_FILL_TIMEOUT_MS));
	if (rc) {
		rc = -ETIMEDOUT;
		goto done;
	}
	rc = pgps_result;

done:
	if (rc) {
		k_spinlock_key_t sk = k_spin_lock(&stats_lock);
		pgps_stats.stage = result_stage;
		pgps_stats.code = rc;
		pgps_stats.fill_failed++;
		k_spin_unlock(&stats_lock, sk);
		printk("GEOLOGKIT_PGPS {\"status\":\"%s_error\",\"code\":%d}\n", stage, rc);
		nrf_cloud_pgps_request_reset();
	} else {
		k_spinlock_key_t sk = k_spin_lock(&stats_lock);
		pgps_stats.fill_stored++;
		pgps_stats.stage = GL_PGPS_STORED;
		pgps_stats.code = 0;
		k_spin_unlock(&stats_lock, sk);
	}
	memset(scratch->response, 0, scratch->response_size);
	memset(scratch->jwt, 0, scratch->jwt_size);
	return rc;
}
