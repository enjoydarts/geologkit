#ifndef GEOLOGKIT_NRF_CLOUD_ASSISTANCE_H
#define GEOLOGKIT_NRF_CLOUD_ASSISTANCE_H

#include <stdbool.h>
#include <stddef.h>
#include <nrf_modem_gnss.h>

/* Called from the modem GNSS event callback; one request may be queued. */
int gl_nrf_cloud_agnss_queue(const struct nrf_modem_gnss_agnss_data_frame *request);
bool gl_nrf_cloud_agnss_take(struct nrf_modem_gnss_agnss_data_frame *request);
/* Record a modem event outcome without logging from the modem callback. */
void gl_nrf_cloud_agnss_observe_event(int read_result,
				      const struct nrf_modem_gnss_agnss_data_frame *request);
/* If no event is queued, construct a request only from modem-reported expiry. */
int gl_nrf_cloud_agnss_expiry_request(struct nrf_modem_gnss_agnss_data_frame *request);
struct gl_nrf_cloud_agnss_stats {
	uint32_t events;
	uint32_t read_errors;
	uint32_t queued;
	uint32_t queue_drops;
	uint32_t expiry_checks;
	uint32_t expiry_errors;
	uint32_t expiry_requests;
};
void gl_nrf_cloud_agnss_stats_get(struct gl_nrf_cloud_agnss_stats *stats);

/* Preflight credentials and serving cell before spending a metered grant. */
struct gl_nrf_cloud_agnss_scratch {
	char *response;
	size_t response_size;
	char *data;
	size_t data_size;
	char *jwt;
	size_t jwt_size;
};

int gl_nrf_cloud_agnss_prepare(const struct nrf_modem_gnss_agnss_data_frame *request,
			       struct gl_nrf_cloud_agnss_scratch *scratch);
void gl_nrf_cloud_agnss_cancel(void);

/* Call only in the autonomous uplink's already-attached LTE session after the
 * device reservation and server-side `reserved` attempt have both succeeded. */
int gl_nrf_cloud_agnss_process(void);

#endif
