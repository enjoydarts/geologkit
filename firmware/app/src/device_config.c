#include "device_config.h"

#include "status_led_settings.h"

#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include <zephyr/data/json.h>
#include <zephyr/kernel.h>

#define CONFIG_BUDGET_MS 20000U
#define CONFIG_MODE_MAX 20U
#define CONFIG_RECORD_MAGIC 0x474C4346U
#define CONFIG_RECORD_LEGACY_SIZE 60U

struct config_record {
	uint32_t magic;
	uint32_t desired_version;
	uint32_t applied_version;
	uint32_t automatic_enabled;
	char mode[CONFIG_MODE_MAX];
	uint32_t gps_interval_s, env_interval_s, upload_interval_s;
	uint32_t fallback_cooldown_s, daily_fallback_budget, monthly_fallback_budget;
	uint32_t reserved;
	uint64_t high_accuracy_until_ms;
};
_Static_assert(sizeof(struct config_record) == 72U, "device config NVS record layout changed");

struct config_wire {
	uint32_t version;
	bool automatic_enabled;
	char mode[CONFIG_MODE_MAX];
	uint32_t gps_interval_s, env_interval_s, upload_interval_s;
	uint32_t fallback_cooldown_s, daily_fallback_budget, monthly_fallback_budget;
	uint64_t high_accuracy_until_ms;
};

struct ack_wire {
	bool ok;
};

static const struct json_obj_descr config_descr[] = {
	JSON_OBJ_DESCR_PRIM(struct config_wire, version, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, automatic_enabled, JSON_TOK_TRUE),
	JSON_OBJ_DESCR_PRIM(struct config_wire, mode, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct config_wire, gps_interval_s, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, env_interval_s, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, upload_interval_s, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, fallback_cooldown_s, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, daily_fallback_budget, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, monthly_fallback_budget, JSON_TOK_UINT),
	JSON_OBJ_DESCR_PRIM(struct config_wire, high_accuracy_until_ms, JSON_TOK_UINT64),
};

static const struct json_obj_descr ack_descr[] = {
	JSON_OBJ_DESCR_PRIM(struct ack_wire, ok, JSON_TOK_TRUE),
};

static bool valid_config(const struct config_wire *c);

static struct gl_device_config current = {
	.mode = "normal_moving", .gps_interval_s = 30, .env_interval_s = 60,
	.upload_interval_s = 300, .fallback_cooldown_s = 900,
	.daily_fallback_budget = 40, .monthly_fallback_budget = 1200,
};
static bool ack_cache_valid;
static uint32_t ack_cache_version;
static char ack_cache_status[12];
K_MUTEX_DEFINE(config_lock);

int gl_device_config_init(void)
{
	struct config_record record = {0};
	int record_len = gl_device_config_record_read(&record, sizeof(record));
	if (record_len == -ENOENT) return 0;
	if (record_len < 0) return record_len;
	if (record_len != (int)sizeof(record) &&
	    record_len != CONFIG_RECORD_LEGACY_SIZE) return -EILSEQ;
	if (record.magic != CONFIG_RECORD_MAGIC || record.reserved != 0 ||
	    record.applied_version > record.desired_version ||
	    !record.applied_version || record.automatic_enabled > 1U ||
	    !memchr(record.mode, '\0', sizeof(record.mode))) return -EILSEQ;
	struct config_wire saved = {
		.version = record.applied_version,
		.automatic_enabled = record.automatic_enabled != 0,
		.gps_interval_s = record.gps_interval_s,
		.env_interval_s = record.env_interval_s,
		.upload_interval_s = record.upload_interval_s,
		.fallback_cooldown_s = record.fallback_cooldown_s,
		.daily_fallback_budget = record.daily_fallback_budget,
		.monthly_fallback_budget = record.monthly_fallback_budget,
		.high_accuracy_until_ms = record.high_accuracy_until_ms,
	};
	strcpy(saved.mode, record.mode);
	if (!valid_config(&saved)) return -EILSEQ;
	struct gl_device_config loaded = {
		.version = record.applied_version,
		.automatic_enabled = record.automatic_enabled != 0,
		.gps_interval_s = record.gps_interval_s,
		.env_interval_s = record.env_interval_s,
		.upload_interval_s = record.upload_interval_s,
		.fallback_cooldown_s = record.fallback_cooldown_s,
		.daily_fallback_budget = record.daily_fallback_budget,
		.monthly_fallback_budget = record.monthly_fallback_budget,
		.high_accuracy_until_ms = record.high_accuracy_until_ms,
		.desired_version = record.desired_version,
		.applied_version = record.applied_version,
	};
	strcpy(loaded.mode, record.mode);
	k_mutex_lock(&config_lock, K_FOREVER);
	current = loaded;
	k_mutex_unlock(&config_lock);
	return 0;
}

void gl_device_config_get(struct gl_device_config *config)
{
	if (!config) return;
	k_mutex_lock(&config_lock, K_FOREVER);
	*config = current;
	k_mutex_unlock(&config_lock);
}

static bool production_profile(const struct gl_provision_snapshot *p)
{
	return p->profile == GL_PROVISION_PROFILE_SORACOM ||
	       p->profile == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION;
}

static int post_json(const struct gl_provision_snapshot *p, enum gl_lte_api_path path,
		     const char *body, struct gl_lte_response *response)
{
	const struct gl_lte_request request = {
		.device_uuid = p->device_uuid, .bearer_token = p->bearer_token,
		.ca_sec_tag = (int)p->ca_sec_tag, .batch_json = body, .batch_len = strlen(body),
		.profile = GL_LTE_PROFILE_LTEM, .keep_gnss_active = true,
		.operation_budget_ms = CONFIG_BUDGET_MS, .allow_network_attach = false,
		.identity_auth = p->identity_auth, .api_path = path,
	};
	int rc = gl_lte_transport_post(&request, response);
	if (rc) return rc;
	return response->http_status == 200 ? 0 : -EACCES;
}

static bool valid_config(const struct config_wire *c)
{
	bool mode_ok = !strcmp(c->mode, "normal_moving") || !strcmp(c->mode, "stationary") ||
		!strcmp(c->mode, "high_accuracy") || !strcmp(c->mode, "eco_moving") ||
		!strcmp(c->mode, "low_power") || !strcmp(c->mode, "usb_power");
	bool fast_mode = !strcmp(c->mode, "high_accuracy") || !strcmp(c->mode, "usb_power");
	return c->version > 0 && c->version <= INT32_MAX && mode_ok &&
		c->gps_interval_s >= (fast_mode ? 5U : 10U) && c->gps_interval_s <= 86400U &&
		c->env_interval_s >= 5U && c->env_interval_s <= 86400U &&
		c->upload_interval_s >= 60U && c->upload_interval_s <= 3600U &&
		c->fallback_cooldown_s >= 60U && c->fallback_cooldown_s <= 86400U &&
		c->daily_fallback_budget <= 40U && c->monthly_fallback_budget <= 1200U &&
		c->daily_fallback_budget <= c->monthly_fallback_budget &&
		c->high_accuracy_until_ms <= UINT64_C(4102444800000);
}

static int persist_config(const struct config_wire *wire)
{
	struct config_record record = {
		.magic = CONFIG_RECORD_MAGIC, .desired_version = wire->version,
		.applied_version = wire->version, .automatic_enabled = wire->automatic_enabled ? 1U : 0U,
		.gps_interval_s = wire->gps_interval_s, .env_interval_s = wire->env_interval_s,
		.upload_interval_s = wire->upload_interval_s,
		.fallback_cooldown_s = wire->fallback_cooldown_s,
		.daily_fallback_budget = wire->daily_fallback_budget,
		.monthly_fallback_budget = wire->monthly_fallback_budget,
		.high_accuracy_until_ms = wire->high_accuracy_until_ms,
	};
	strcpy(record.mode, wire->mode);
	return gl_device_config_record_write(&record, sizeof(record));
}

static int send_ack(const struct gl_provision_snapshot *p, struct gl_lte_response *response,
		    uint32_t version, uint64_t boot_id, const char *status, const char *reason)
{
	if (ack_cache_valid && ack_cache_version == version && !strcmp(ack_cache_status, status)) return 0;
	char body[192];
	int len = reason ? snprintf(body, sizeof(body),
		"{\"version\":%u,\"status\":\"%s\",\"reason\":\"%s\",\"boot_id\":\"%016" PRIx64 "\"}",
		version, status, reason, boot_id) : snprintf(body, sizeof(body),
		"{\"version\":%u,\"status\":\"%s\",\"boot_id\":\"%016" PRIx64 "\"}",
		version, status, boot_id);
	if (len < 0 || (size_t)len >= sizeof(body)) return -EMSGSIZE;
	int rc = post_json(p, GL_LTE_API_DEVICE_CONFIG_ACK, body, response);
	if (rc) return rc;
	struct ack_wire ack = {0};
	int64_t fields = json_obj_parse(response->body, response->body_len, ack_descr,
					ARRAY_SIZE(ack_descr), &ack);
	if (fields != ((INT64_C(1) << ARRAY_SIZE(ack_descr)) - 1) || !ack.ok) return -EBADMSG;
	ack_cache_valid = true;
	ack_cache_version = version;
	strcpy(ack_cache_status, status);
	return 0;
}

int gl_device_config_remote_sync(const struct gl_provision_snapshot *p,
				 struct gl_lte_response *response, uint64_t boot_id)
{
	if (!p || !response || !p->send_enabled || !p->sim_binding_valid || p->trial_only ||
	    !production_profile(p) || !p->ca_sec_tag || strcmp(p->rat, "lte-m")) return -EPERM;
	int rc = post_json(p, GL_LTE_API_DEVICE_CONFIG, "{}", response);
	if (rc) return rc;
	struct config_wire wire = {0};
	int64_t fields = json_obj_parse(response->body, response->body_len, config_descr,
					ARRAY_SIZE(config_descr), &wire);
	const int64_t full_fields = (INT64_C(1) << ARRAY_SIZE(config_descr)) - 1;
	const int64_t legacy_fields = full_fields & ~(INT64_C(1) << (ARRAY_SIZE(config_descr) - 1));
	if (fields != full_fields && fields != legacy_fields) return -EBADMSG;
	if (!memchr(wire.mode, '\0', sizeof(wire.mode))) return -EINVAL;
	if (!valid_config(&wire)) return send_ack(p, response, wire.version, boot_id, "failed", "invalid_config");
	struct gl_device_config previous;
	gl_device_config_get(&previous);
	if (wire.version < previous.applied_version) return -ESTALE;
	if (wire.version == previous.applied_version)
		return send_ack(p, response, wire.version, boot_id, "applied", NULL);
	rc = persist_config(&wire);
	if (rc) return send_ack(p, response, wire.version, boot_id, "failed", "storage_error");
	struct gl_device_config next = {
		.version = wire.version, .automatic_enabled = wire.automatic_enabled,
		.gps_interval_s = wire.gps_interval_s, .env_interval_s = wire.env_interval_s,
		.upload_interval_s = wire.upload_interval_s,
		.fallback_cooldown_s = wire.fallback_cooldown_s,
		.daily_fallback_budget = wire.daily_fallback_budget,
		.monthly_fallback_budget = wire.monthly_fallback_budget,
		.high_accuracy_until_ms = wire.high_accuracy_until_ms,
		.desired_version = wire.version, .applied_version = wire.version,
	};
	strcpy(next.mode, wire.mode);
	k_mutex_lock(&config_lock, K_FOREVER);
	current = next;
	k_mutex_unlock(&config_lock);
	return send_ack(p, response, wire.version, boot_id, "applied", NULL);
}
