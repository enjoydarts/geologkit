#include "nrf_cloud_assistance.h"

#include <errno.h>
#include <stdlib.h>
#include <string.h>

#include <modem/modem_info.h>
#include <modem/modem_jwt.h>
#include <net/nrf_cloud_agnss.h>
#include <net/nrf_cloud_rest.h>
#include <modem/lte_lc.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/atomic.h>
#include <zephyr/sys/util.h>

#define AGNSS_REST_TIMEOUT_MS 20000
#define AGNSS_RX_MIN_SIZE 2048U
#define AGNSS_JWT_MIN_SIZE 600U

K_MSGQ_DEFINE(agnss_request_queue, sizeof(struct nrf_modem_gnss_agnss_data_frame), 1, 4);
static struct gl_nrf_cloud_agnss_scratch *active_scratch;
static struct nrf_modem_gnss_agnss_data_frame prepared_request;
static struct lte_lc_cells_info prepared_cell_info;
static bool prepared;
static atomic_t event_count;
static atomic_t read_error_count;
static atomic_t queued_count;
static atomic_t queue_drop_count;
static atomic_t expiry_check_count;
static atomic_t expiry_error_count;
static atomic_t expiry_request_count;

static bool request_has_need(const struct nrf_modem_gnss_agnss_data_frame *request)
{
	if (!request || request->system_count > NRF_MODEM_GNSS_MAX_SYSTEMS) return false;
	if (request->data_flags) return true;
	for (size_t i = 0; i < request->system_count; ++i)
		if (request->system[i].sv_mask_ephe || request->system[i].sv_mask_alm) return true;
	return false;
}

int gl_nrf_cloud_agnss_queue(const struct nrf_modem_gnss_agnss_data_frame *request)
{
	if (!request_has_need(request)) return -EINVAL;
	int rc = k_msgq_put(&agnss_request_queue, request, K_NO_WAIT);
	if (rc) atomic_inc(&queue_drop_count);
	else atomic_inc(&queued_count);
	return rc;
}

bool gl_nrf_cloud_agnss_take(struct nrf_modem_gnss_agnss_data_frame *request)
{
	return request && k_msgq_get(&agnss_request_queue, request, K_NO_WAIT) == 0;
}

void gl_nrf_cloud_agnss_observe_event(int read_result,
				      const struct nrf_modem_gnss_agnss_data_frame *request)
{
	atomic_inc(&event_count);
	if (read_result || !request) atomic_inc(&read_error_count);
}

static struct nrf_modem_gnss_agnss_system_data_need *expiry_system_get(
	struct nrf_modem_gnss_agnss_data_frame *request, uint8_t system_id)
{
	for (size_t i = 0; i < request->system_count; ++i)
		if (request->system[i].system_id == system_id) return &request->system[i];
	if (request->system_count >= NRF_MODEM_GNSS_MAX_SYSTEMS) return NULL;
	struct nrf_modem_gnss_agnss_system_data_need *system =
		&request->system[request->system_count++];
	*system = (struct nrf_modem_gnss_agnss_system_data_need){ .system_id = system_id };
	return system;
}

int gl_nrf_cloud_agnss_expiry_request(struct nrf_modem_gnss_agnss_data_frame *request)
{
	if (!request) return -EINVAL;
	atomic_inc(&expiry_check_count);
	struct nrf_modem_gnss_agnss_expiry expiry = {0};
	int rc = nrf_modem_gnss_agnss_expiry_get(&expiry);
	if (rc) {
		atomic_inc(&expiry_error_count);
		return rc;
	}
	struct nrf_modem_gnss_agnss_data_frame need = { .data_flags = expiry.data_flags };
	/* data_flags is authoritative when system time is unavailable because
	 * expiry times cannot then be calculated. With valid system time, a zero
	 * expiry is an explicit "needed now" report for that assistance type. */
	bool system_time_needed = (expiry.data_flags &
		NRF_MODEM_GNSS_AGNSS_GPS_SYS_TIME_AND_SV_TOW_REQUEST) != 0;
	if (!system_time_needed) {
		if (expiry.utc_expiry == 0) need.data_flags |= NRF_MODEM_GNSS_AGNSS_GPS_UTC_REQUEST;
		if (expiry.klob_expiry == 0) need.data_flags |= NRF_MODEM_GNSS_AGNSS_KLOBUCHAR_REQUEST;
		if (expiry.neq_expiry == 0) need.data_flags |= NRF_MODEM_GNSS_AGNSS_NEQUICK_REQUEST;
		if (expiry.integrity_expiry == 0) need.data_flags |= NRF_MODEM_GNSS_AGNSS_INTEGRITY_REQUEST;
		if (expiry.position_expiry == 0) need.data_flags |= NRF_MODEM_GNSS_AGNSS_POSITION_REQUEST;
	}
	/* The pinned nRF Cloud codec attaches integrity requests to a listed
	 * constellation, so provide GPS as the explicit system for that flag. */
	if (need.data_flags & NRF_MODEM_GNSS_AGNSS_INTEGRITY_REQUEST)
		(void)expiry_system_get(&need, NRF_MODEM_GNSS_SYSTEM_GPS);
	/* Without GNSS time, all satellite expiries can appear zero; do not turn
	 * that documented state into a fabricated per-satellite request. */
	if (!system_time_needed) {
		for (size_t i = 0; i < MIN((size_t)expiry.sv_count,
						 (size_t)NRF_MODEM_GNSS_MAX_SV_EXPIRY_TIMES); ++i) {
			const struct nrf_modem_gnss_agnss_sv_expiry *sv = &expiry.sv[i];
			uint8_t mask_id = sv->sv_id;
			if (sv->system_id != NRF_MODEM_GNSS_SYSTEM_GPS &&
			    sv->system_id != NRF_MODEM_GNSS_SYSTEM_QZSS) continue;
			if (sv->system_id == NRF_MODEM_GNSS_SYSTEM_GPS &&
			    (mask_id == 0 || mask_id > NRF_MODEM_GNSS_NUM_GPS_SATELLITES)) continue;
			if (sv->system_id == NRF_MODEM_GNSS_SYSTEM_QZSS) {
				/* QZSS PRNs are 193..202 while the QZSS system mask is 1..10. */
				if (mask_id < 193U || mask_id > 202U) continue;
				mask_id = (uint8_t)(mask_id - 192U);
			}
			if (mask_id == 0 || mask_id > 64U) continue;
			if (sv->ephe_expiry != 0 && sv->alm_expiry != 0) continue;
			struct nrf_modem_gnss_agnss_system_data_need *system =
				expiry_system_get(&need, sv->system_id);
			if (!system) continue;
			uint64_t bit = UINT64_C(1) << (mask_id - 1U);
			if (sv->ephe_expiry == 0) system->sv_mask_ephe |= bit;
			if (sv->alm_expiry == 0) system->sv_mask_alm |= bit;
		}
	}
	if (!request_has_need(&need)) return -ENODATA;
	*request = need;
	atomic_inc(&expiry_request_count);
	return 0;
}

void gl_nrf_cloud_agnss_stats_get(struct gl_nrf_cloud_agnss_stats *stats)
{
	if (!stats) return;
	*stats = (struct gl_nrf_cloud_agnss_stats){
		.events = (uint32_t)atomic_get(&event_count),
		.read_errors = (uint32_t)atomic_get(&read_error_count),
		.queued = (uint32_t)atomic_get(&queued_count),
		.queue_drops = (uint32_t)atomic_get(&queue_drop_count),
		.expiry_checks = (uint32_t)atomic_get(&expiry_check_count),
		.expiry_errors = (uint32_t)atomic_get(&expiry_error_count),
		.expiry_requests = (uint32_t)atomic_get(&expiry_request_count),
	};
}

static int serving_cell_info_get(struct lte_lc_cell *cell)
{
	char response[MODEM_INFO_MAX_RESPONSE_SIZE] = {0};
	int rc = modem_info_init();
	if (rc) return rc;
	rc = modem_info_string_get(MODEM_INFO_CELLID, response, sizeof(response));
	if (rc < 0) return rc;
	char *end = NULL;
	unsigned long cell_id = strtoul(response, &end, 16);
	if (end == response || *end != '\0' || cell_id > LTE_LC_CELL_EUTRAN_ID_MAX) return -EBADMSG;
	cell->id = (uint32_t)cell_id;
	rc = modem_info_string_get(MODEM_INFO_AREA_CODE, response, sizeof(response));
	if (rc < 0) return rc;
	unsigned long tac = strtoul(response, &end, 16);
	if (end == response || *end != '\0' || tac > UINT32_MAX) return -EBADMSG;
	cell->tac = (uint32_t)tac;
	rc = modem_info_string_get(MODEM_INFO_OPERATOR, response, sizeof(response));
	if (rc < 0) return rc;
	size_t operator_len = strlen(response);
	if (operator_len != 5U && operator_len != 6U) return -EBADMSG;
	for (size_t i = 0; i < operator_len; ++i)
		if (response[i] < '0' || response[i] > '9') return -EBADMSG;
	cell->mcc = (int)strtoul(response, &end, 10);
	if (end != response + 3 || cell->mcc < 100 || cell->mcc > 999) return -EBADMSG;
	cell->mnc = (int)strtoul(response + 3, &end, 10);
	if (*end != '\0' || cell->mnc < 0 || cell->mnc > 999) return -EBADMSG;
	return 0;
}

int gl_nrf_cloud_agnss_prepare(const struct nrf_modem_gnss_agnss_data_frame *request,
			       struct gl_nrf_cloud_agnss_scratch *scratch)
{
	if (!request_has_need(request) || !scratch || !scratch->response ||
	    scratch->response_size < AGNSS_RX_MIN_SIZE || !scratch->data ||
	    scratch->data_size < NRF_CLOUD_AGNSS_MAX_DATA_SIZE || !scratch->jwt ||
	    scratch->jwt_size < AGNSS_JWT_MIN_SIZE || active_scratch) return -EINVAL;
	active_scratch = scratch;
	memset(scratch->response, 0, scratch->response_size);
	memset(scratch->data, 0, scratch->data_size);
	memset(scratch->jwt, 0, scratch->jwt_size);
	int rc = nrf_cloud_jwt_generate(0, scratch->jwt, scratch->jwt_size);
	if (rc) {
		gl_nrf_cloud_agnss_cancel();
		return rc;
	}
	prepared_cell_info = (struct lte_lc_cells_info){0};
	rc = serving_cell_info_get(&prepared_cell_info.current_cell);
	if (rc) {
		gl_nrf_cloud_agnss_cancel();
		return rc;
	}
	prepared_request = *request;
	if (prepared_request.data_flags & NRF_MODEM_GNSS_AGNSS_INTEGRITY_REQUEST) {
		bool has_gps = false;
		for (size_t i = 0; i < prepared_request.system_count; ++i)
			has_gps = has_gps || prepared_request.system[i].system_id == NRF_MODEM_GNSS_SYSTEM_GPS;
		if (!has_gps && prepared_request.system_count < NRF_MODEM_GNSS_MAX_SYSTEMS) {
			prepared_request.system[prepared_request.system_count++] =
				(struct nrf_modem_gnss_agnss_system_data_need){
					.system_id = NRF_MODEM_GNSS_SYSTEM_GPS,
				};
		}
	}
	prepared = true;
	return 0;
}

void gl_nrf_cloud_agnss_cancel(void)
{
	prepared = false;
	memset(&prepared_request, 0, sizeof(prepared_request));
	memset(&prepared_cell_info, 0, sizeof(prepared_cell_info));
	if (active_scratch) {
		memset(active_scratch->response, 0, active_scratch->response_size);
		memset(active_scratch->data, 0, active_scratch->data_size);
		memset(active_scratch->jwt, 0, active_scratch->jwt_size);
		active_scratch = NULL;
	}
}

int gl_nrf_cloud_agnss_process(void)
{
	if (!prepared) return -EINVAL;
	struct gl_nrf_cloud_agnss_scratch *scratch = active_scratch;
	if (!scratch) return -EINVAL;
	int rc;
	struct nrf_cloud_rest_context context = {
		.connect_socket = -1,
		.keep_alive = false,
		.timeout_ms = AGNSS_REST_TIMEOUT_MS,
		.auth = scratch->jwt,
		.rx_buf = scratch->response,
		.rx_buf_len = scratch->response_size,
		.fragment_size = 0,
	};
	struct nrf_cloud_rest_agnss_request agnss_request = {
		.type = NRF_CLOUD_REST_AGNSS_REQ_CUSTOM,
		.agnss_req = &prepared_request,
		.net_info = &prepared_cell_info,
	};
	struct nrf_cloud_rest_agnss_result result = {
		.buf = scratch->data,
		.buf_sz = scratch->data_size,
	};
	rc = nrf_cloud_rest_agnss_data_get(&context, &agnss_request, &result);
	if (!rc && (result.agnss_sz == 0 || result.agnss_sz > scratch->data_size)) rc = -EBADMSG;
	if (!rc) rc = nrf_cloud_agnss_process(result.buf, result.agnss_sz);
	gl_nrf_cloud_agnss_cancel();
	return rc;
}
