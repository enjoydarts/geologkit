#ifndef GEOLOGKIT_LTE_TRANSPORT_H
#define GEOLOGKIT_LTE_TRANSPORT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GL_LTE_MAX_BATCH_BYTES 65536U
#define GL_LTE_MAX_RESPONSE_BYTES 16384U
#define GL_LTE_UUID_MAX 36U
#define GL_LTE_TOKEN_MAX 512U

enum gl_lte_profile {
	GL_LTE_PROFILE_LTEM,
	GL_LTE_PROFILE_NBIOT,
};

struct gl_lte_request {
	const char *device_uuid;       /* explicitly provisioned UUID */
	const char *bearer_token;      /* explicitly provisioned; never logged */
	int ca_sec_tag;                /* CA chain provisioned out of band */
	const char *batch_json;
	size_t batch_len;
	enum gl_lte_profile profile;
	uint32_t operation_budget_ms;  /* attach + DNS + TLS + HTTP total */
	bool allow_network_attach;     /* caller must explicitly opt in */
};

struct gl_lte_response {
	int http_status;
	size_t body_len;
	char body[GL_LTE_MAX_RESPONSE_BYTES + 1U];
};

/*
 * Sends one caller-owned Telemetry v1 batch to the fixed production endpoint.
 * A successful return means a bounded HTTP response was received; the caller
 * must validate the service ACK against the exact batch/record IDs before
 * removing anything from its durable queue. This function never changes a queue.
 * Allocate the response buffer in static storage or managed heap storage.
 *
 * Call only from an application worker after provisioning UUID, token, CA and
 * data-service access. A request with allow_network_attach=false will fail if
 * LTE is not already online. No credentials are embedded in this module.
 */
int gl_lte_transport_post(const struct gl_lte_request *request,
			  struct gl_lte_response *response);

#endif
