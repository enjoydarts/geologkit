#include "led_remote_sync.h"

#include "status_led_settings.h"

#include <errno.h>
#include <stdio.h>
#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/data/json.h>

#define LED_CONFIG_BUDGET_MS 20000U
#define LED_MODE_WIRE_MAX 16U

struct led_config_wire {
	uint32_t version;
	char mode[LED_MODE_WIRE_MAX];
};

struct led_ack_wire {
	uint32_t version;
	char mode[LED_MODE_WIRE_MAX];
	char status[12];
};

static const struct json_obj_descr config_descr[] = {
	JSON_OBJ_DESCR_PRIM(struct led_config_wire, version, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct led_config_wire, mode, JSON_TOK_STRING_BUF),
};

static const struct json_obj_descr ack_descr[] = {
	JSON_OBJ_DESCR_PRIM(struct led_ack_wire, version, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct led_ack_wire, mode, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct led_ack_wire, status, JSON_TOK_STRING_BUF),
};

enum ack_result {
	ACK_RESULT_APPLIED,
	ACK_RESULT_FAILED,
};

static struct {
	bool valid;
	uint32_t version;
	enum gl_status_led_mode mode;
	enum ack_result status;
	char reason[24];
} ack_cache;
K_MUTEX_DEFINE(remote_sync_lock);

static int parse_mode(const char *value, enum gl_status_led_mode *mode)
{
	if (!strcmp(value, "standard")) {
		*mode = GL_STATUS_LED_STANDARD;
	} else if (!strcmp(value, "eco")) {
		*mode = GL_STATUS_LED_ECO;
	} else if (!strcmp(value, "silent")) {
		*mode = GL_STATUS_LED_SILENT;
	} else if (!strcmp(value, "debug")) {
		*mode = GL_STATUS_LED_DEBUG;
	} else {
		return -EINVAL;
	}
	return 0;
}

static bool production_profile(const struct gl_provision_snapshot *provision)
{
	return provision->profile == GL_PROVISION_PROFILE_SORACOM ||
	       provision->profile == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION;
}

static int post_json(const struct gl_provision_snapshot *provision,
		     enum gl_lte_api_path api_path, const char *body,
		     struct gl_lte_response *response)
{
	const struct gl_lte_request request = {
		.device_uuid = provision->device_uuid,
		.bearer_token = provision->bearer_token,
		.ca_sec_tag = (int)provision->ca_sec_tag,
		.batch_json = body,
		.batch_len = strlen(body),
		.profile = GL_LTE_PROFILE_LTEM,
		.keep_gnss_active = true,
		.operation_budget_ms = LED_CONFIG_BUDGET_MS,
		.allow_network_attach = false,
		.identity_auth = provision->identity_auth,
		.api_path = api_path,
	};
	int rc = gl_lte_transport_post(&request, response);
	if (rc) {
		return rc;
	}
	return response->http_status == 200 ? 0 : -EACCES;
}

static int post_ack(const struct gl_provision_snapshot *provision,
		    struct gl_lte_response *response, uint32_t version,
		    const char *mode, enum ack_result status, const char *reason)
{
	char body[192];
	int len;
	if (reason) {
		len = snprintf(body, sizeof(body),
			       "{\"version\":%u,\"mode\":\"%s\",\"status\":\"%s\",\"reason\":\"%s\"}",
			       version, mode,
			       status == ACK_RESULT_APPLIED ? "applied" : "failed", reason);
	} else {
		len = snprintf(body, sizeof(body),
			       "{\"version\":%u,\"mode\":\"%s\",\"status\":\"%s\"}",
			       version, mode,
			       status == ACK_RESULT_APPLIED ? "applied" : "failed");
	}
	if (len < 0 || (size_t)len >= sizeof(body)) {
		return -EMSGSIZE;
	}
	int rc = post_json(provision, GL_LTE_API_LED_ACK, body, response);
	if (rc) {
		return rc;
	}
	struct led_ack_wire ack = {0};
	int64_t fields = json_obj_parse(response->body, response->body_len,
					ack_descr, ARRAY_SIZE(ack_descr), &ack);
	if (fields != ((INT64_C(1) << ARRAY_SIZE(ack_descr)) - 1) ||
	    ack.version != version || strcmp(ack.mode, mode) ||
	    strcmp(ack.status, status == ACK_RESULT_APPLIED ? "applied" : "failed")) {
		return -EBADMSG;
	}
	return 0;
}

static bool ack_was_sent(uint32_t version, enum gl_status_led_mode mode,
			 enum ack_result status, const char *reason)
{
	return ack_cache.valid && ack_cache.version == version &&
	       ack_cache.mode == mode && ack_cache.status == status &&
	       ((!reason && !ack_cache.reason[0]) ||
		(reason && strcmp(ack_cache.reason, reason) == 0));
}

static void cache_ack(uint32_t version, enum gl_status_led_mode mode,
		     enum ack_result status, const char *reason)
{
	ack_cache.valid = true;
	ack_cache.version = version;
	ack_cache.mode = mode;
	ack_cache.status = status;
	if (reason) {
		(void)snprintf(ack_cache.reason, sizeof(ack_cache.reason), "%s", reason);
	} else {
		ack_cache.reason[0] = '\0';
	}
}

int gl_led_remote_sync(const struct gl_provision_snapshot *provision,
		      struct gl_lte_response *response)
{
	if (!provision || !response || !provision->send_enabled ||
	    !provision->sim_binding_valid || provision->trial_only ||
	    !production_profile(provision) || !provision->ca_sec_tag ||
	    strcmp(provision->rat, "lte-m")) {
		return -EPERM;
	}
	if (k_mutex_lock(&remote_sync_lock, K_NO_WAIT)) {
		return -EBUSY;
	}

	int rc = post_json(provision, GL_LTE_API_LED_CONFIG, "{}", response);
	if (rc) {
		goto done;
	}
	struct led_config_wire config = {0};
	int64_t fields = json_obj_parse(response->body, response->body_len,
					config_descr, ARRAY_SIZE(config_descr), &config);
	if (fields != ((INT64_C(1) << ARRAY_SIZE(config_descr)) - 1) ||
	    !config.version || config.version > INT32_MAX) {
		rc = -EBADMSG;
		goto done;
	}
	if (strnlen(config.mode, sizeof(config.mode)) >= sizeof(config.mode)) {
		rc = -EINVAL;
		goto done;
	}
	enum gl_status_led_mode mode;
	rc = parse_mode(config.mode, &mode);
	if (rc) {
		/* The service currently emits only known enum values; fail closed. */
		goto done;
	}
	if (ack_cache.valid && ack_cache.version == config.version &&
	    ack_cache.mode == mode) {
		rc = 0;
		goto done;
	}

	enum ack_result status = ACK_RESULT_APPLIED;
	const char *reason = NULL;
	if (!gl_status_led_available()) {
		status = ACK_RESULT_FAILED;
		reason = "hardware_unavailable";
	} else {
		rc = gl_led_settings_apply(config.version, mode);
		if (rc) {
			status = ACK_RESULT_FAILED;
			reason = rc == -EINVAL ? "invalid_mode" :
				 rc == -ENODEV ? "hardware_unavailable" : "storage_error";
			rc = 0;
		}
	}

	if (ack_was_sent(config.version, mode, status, reason)) {
		rc = 0;
		goto done;
	}
	rc = post_ack(provision, response, config.version, config.mode, status, reason);
	if (!rc) {
		cache_ack(config.version, mode, status, reason);
	}

done:
	k_mutex_unlock(&remote_sync_lock);
	return rc;
}
