#ifndef GEOLOGKIT_NRF_CLOUD_PGPS_ASSISTANCE_H
#define GEOLOGKIT_NRF_CLOUD_PGPS_ASSISTANCE_H

#include <stdbool.h>
#include <stddef.h>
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

/* One bounded cold-cache fill. Returns only after the SDK reports that the
 * prediction set is fully stored, or a bounded timeout/error occurs. */
int gl_nrf_cloud_pgps_fill(const struct gl_nrf_cloud_pgps_scratch *scratch);

#endif
