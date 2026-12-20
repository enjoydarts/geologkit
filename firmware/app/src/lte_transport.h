#ifndef GEOLOGKIT_LTE_TRANSPORT_H
#define GEOLOGKIT_LTE_TRANSPORT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GL_LTE_MAX_BATCH_BYTES 65536U
#define GL_LTE_API_HOST "api.geologkit.com"
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK) && defined(CONFIG_GEOLOGKIT_MOTION_TELEMETRY)
/* This build sends at most 30 record IDs per envelope. Allow the complete
 * bounded acknowledgement and headers without reserving the standard 16 KiB. */
#define GL_LTE_MAX_RESPONSE_BYTES 8192U
#else
#define GL_LTE_MAX_RESPONSE_BYTES 16384U
#endif
#define GL_LTE_UUID_MAX 36U
#define GL_LTE_TOKEN_MAX 512U

enum gl_lte_profile {
	GL_LTE_PROFILE_LTEM,
	GL_LTE_PROFILE_NBIOT,
};

enum gl_lte_api_path {
	GL_LTE_API_TELEMETRY = 0,
	GL_LTE_API_CLOUD_BUDGET,
	GL_LTE_API_CLOUD_ATTEMPT,
	GL_LTE_API_LED_CONFIG,
	GL_LTE_API_LED_ACK,
	GL_LTE_API_IDENTITY,
	GL_LTE_API_DEVICE_CONFIG,
	GL_LTE_API_DEVICE_CONFIG_ACK,
	GL_LTE_API_FOTA_OFFER,
};

enum gl_lte_stage {
	GL_LTE_STAGE_NONE,
	GL_LTE_STAGE_SYSTEM_MODE,
	GL_LTE_STAGE_ATTACH,
	GL_LTE_STAGE_DNS,
	GL_LTE_STAGE_SOCKET,
	GL_LTE_STAGE_TLS_SETUP,
	GL_LTE_STAGE_TLS_CONNECT,
	GL_LTE_STAGE_HTTP_SEND,
	GL_LTE_STAGE_HTTP_RESPONSE,
	GL_LTE_STAGE_COMPLETE,
};

enum gl_lte_registration {
	GL_LTE_REGISTRATION_UNKNOWN,
	GL_LTE_REGISTRATION_HOME,
	GL_LTE_REGISTRATION_ROAMING,
	GL_LTE_REGISTRATION_DENIED,
};

enum gl_lte_rat {
	GL_LTE_RAT_UNKNOWN,
	GL_LTE_RAT_LTEM,
	GL_LTE_RAT_NBIOT,
};

struct gl_lte_request {
	const char *device_uuid;       /* explicitly provisioned UUID */
	const char *bearer_token;      /* explicitly provisioned; never logged */
	int ca_sec_tag;                /* CA chain provisioned out of band */
	const char *batch_json;
	size_t batch_len;
	enum gl_lte_profile profile;
	bool keep_gnss_active;         /* require combined LTE + GNSS system mode */
	uint32_t operation_budget_ms;  /* attach + DNS + TLS + HTTP total */
	bool allow_network_attach;     /* caller must explicitly opt in */
	enum gl_lte_api_path api_path; /* fixed GeoLogKit API route */
	bool identity_auth; /* generate a one-use modem JWT instead of a legacy bearer */
};

struct gl_lte_response {
	enum gl_lte_stage stage;     /* final operation stage, including on failure */
	int stage_error;             /* negative errno; no identifiers or credentials */
	int http_status;
	uint32_t retry_after_s;       /* integer Retry-After, capped at 1800 seconds */
	enum gl_lte_registration registration;
	enum gl_lte_rat serving_rat;
	uint32_t attach_duration_ms;
	bool serving_plmn_valid;
	int serving_mcc;              /* populated only when CONEVAL API is enabled */
	int serving_mnc;              /* numeric nRF Modem API field, MNC width is not retained */
	char serving_plmn[7];        /* exact MCC + MNC from the modem */
	int rsrp_dbm, snr_db;
	float rsrq_db;
	bool has_rsrp, has_rsrq, has_snr;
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
