#ifndef GEOLOGKIT_NRF_CLOUD_PGPS_ASSISTANCE_H
#define GEOLOGKIT_NRF_CLOUD_PGPS_ASSISTANCE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <nrf_modem_gnss.h>

/* Initialize the SDK cache after modem initialization. Automatic requests on
 * init are disabled; initial fill is only started explicitly by the uplink. */
int gl_nrf_cloud_pgps_init(void);
bool gl_nrf_cloud_pgps_needs_fill(void);
/* Ask the SDK to prepare its request event locally. No cloud traffic is sent. */
int gl_nrf_cloud_pgps_prepare_request(void);

/* Inject a current, SDK-validated cached prediction for a real modem request.
 * Returns zero only when the modem accepted the prediction. */
int gl_nrf_cloud_pgps_apply_request(const struct nrf_modem_gnss_agnss_data_frame *request);

struct gl_nrf_cloud_pgps_scratch {
	char *response;
	size_t response_size;
	char *jwt;
	size_t jwt_size;
};

enum gl_pgps_stage { GL_PGPS_IDLE, GL_PGPS_INIT, GL_PGPS_REQUEST, GL_PGPS_JWT,
	GL_PGPS_REST, GL_PGPS_PROCESS, GL_PGPS_READY, GL_PGPS_STORED,
	GL_PGPS_INJECT, GL_PGPS_GRANT, GL_PGPS_LEDGER,
	GL_PGPS_LEDGER_RESERVE, GL_PGPS_LEDGER_REPORT, GL_PGPS_LEDGER_RECONCILE,
	GL_PGPS_LEDGER_ACK };
struct gl_nrf_cloud_pgps_stats {
	enum gl_pgps_stage stage;
	int32_t code;
	bool cache_ready;
	uint32_t fill_started, fill_stored, fill_failed, inject_applied, inject_failed;
	int http_status;
	int ledger_http_status;
	uint32_t response_bytes;
	bool has_http_status, has_response_bytes, has_ledger_http_status;
};
void gl_nrf_cloud_pgps_stats_get(struct gl_nrf_cloud_pgps_stats *stats);
void gl_nrf_cloud_pgps_note_stage(enum gl_pgps_stage stage, int code);
void gl_nrf_cloud_pgps_note_ledger_http(int status);

/* One bounded cold-cache fill. Returns only after the SDK reports that the
 * prediction set is fully stored, or a bounded timeout/error occurs. */
int gl_nrf_cloud_pgps_fill(const struct gl_nrf_cloud_pgps_scratch *scratch);

#endif
