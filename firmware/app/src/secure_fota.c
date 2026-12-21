#include "secure_fota.h"

#include "secure_fota_image.h"
#include "secure_fota_psa.h"
#include "secure_fota_store.h"
#include "lte_transport.h"

#include <errno.h>
#include <string.h>
#include <dfu/dfu_target.h>
#include <net/fota_download.h>
#include <zephyr/dfu/mcuboot.h>
#include <zephyr/logging/log.h>

LOG_MODULE_REGISTER(secure_fota, CONFIG_LOG_DEFAULT_LEVEL);

#if defined(CONFIG_FOTA_CLIENT_AUTOSCHEDULE_UPDATE) && CONFIG_FOTA_CLIENT_AUTOSCHEDULE_UPDATE
#error "Secure FOTA requires CONFIG_FOTA_CLIENT_AUTOSCHEDULE_UPDATE=n to hash before scheduling"
#endif

#ifndef CONFIG_GEOLOGKIT_FOTA_API_HOST
#define CONFIG_GEOLOGKIT_FOTA_API_HOST ""
#endif
#ifndef CONFIG_MCUBOOT_SIGNATURE_KEY_FILE
#define CONFIG_MCUBOOT_SIGNATURE_KEY_FILE ""
#endif
#ifndef CONFIG_GEOLOGKIT_FOTA_RELEASE_KEY_XY
#define CONFIG_GEOLOGKIT_FOTA_RELEASE_KEY_XY ""
#endif
#ifndef CONFIG_GEOLOGKIT_FOTA_PERSISTENT_BINDING
#define CONFIG_GEOLOGKIT_FOTA_PERSISTENT_BINDING 0
#endif

static gl_secure_fota_config fota_config;
static uint8_t release_public_xy[64];
static gl_fota_manifest active_manifest;
static uint8_t active_wire[GL_FOTA_MANIFEST_WIRE_SIZE];
static char artifact_path[79];
static gl_fota_state fota_state;
static bool initialized;

static void report_state(gl_fota_state state, int detail)
{
	fota_state = state;
	if (fota_config.status_callback != NULL) {
		fota_config.status_callback(state, detail, fota_config.status_context);
	}
}

static bool release_signature_verify(const uint8_t *message, size_t message_len,
				     const uint8_t signature[64], void *context)
{
	const uint8_t *public_xy = context;
	return gl_fota_psa_verify_p256(public_xy, message, message_len, signature, NULL);
}

static void download_callback(const struct fota_download_evt *event)
{
	if (event == NULL) {
		return;
	}
	switch (event->id) {
	case FOTA_DOWNLOAD_EVT_PROGRESS:
		break;
	case FOTA_DOWNLOAD_EVT_FINISHED: {
		uint8_t actual_digest[32];
		size_t downloaded_size = 0u;
		int rc = dfu_target_offset_get(&downloaded_size);
		if (rc == 0 && downloaded_size != active_manifest.image_size) {
			rc = -EMSGSIZE;
		}
		if (rc == 0) {
			rc = gl_fota_secondary_image_sha256(active_manifest.image_size, actual_digest);
		}
		if (rc != 0 || !gl_fota_digest_matches(active_manifest.image_sha256, actual_digest)) {
			(void)dfu_target_reset();
			(void)gl_fota_store_clear();
			report_state(GL_FOTA_IDLE, rc != 0 ? rc : -EBADMSG);
			return;
		}
		report_state(GL_FOTA_IMAGE_VERIFIED, 0);
		rc = gl_fota_store_save(active_wire, GL_FOTA_STORED_REBOOT_PENDING);
		if (rc != 0) {
			report_state(GL_FOTA_IDLE, rc);
			return;
		}
		rc = dfu_target_schedule_update(0);
		if (rc != 0) {
			(void)gl_fota_store_save(active_wire, GL_FOTA_STORED_DOWNLOADING);
			report_state(GL_FOTA_IDLE, rc);
			return;
		}
		report_state(GL_FOTA_REBOOT_PENDING, 0);
		break;
	}
	case FOTA_DOWNLOAD_EVT_ERROR:
	case FOTA_DOWNLOAD_EVT_CANCELLED:
		report_state(GL_FOTA_IDLE, event->id == FOTA_DOWNLOAD_EVT_ERROR ?
			     -(int)event->cause : -ECANCELED);
		break;
	default:
		break;
	}
}

int gl_secure_fota_init(const gl_secure_fota_config *config)
{
	if (!CONFIG_GEOLOGKIT_FOTA_PERSISTENT_BINDING) {
		return -ENOTSUP;
	}
	if (config == NULL || config->api_host == NULL) {
		return -EINVAL;
	}
	if (CONFIG_MCUBOOT_SIGNATURE_KEY_FILE[0] == '\0' ||
	    strstr(CONFIG_MCUBOOT_SIGNATURE_KEY_FILE, "root-ec-p256.pem") != NULL) {
		return -EACCES;
	}
	if (strcmp(CONFIG_GEOLOGKIT_FOTA_API_HOST, GL_LTE_API_HOST) != 0 ||
	    strcmp(config->api_host, CONFIG_GEOLOGKIT_FOTA_API_HOST) != 0 ||
	    !config->policy.boot_chain_trusted ||
	    !gl_fota_decode_public_key_hex(CONFIG_GEOLOGKIT_FOTA_RELEASE_KEY_XY,
				   release_public_xy)) {
		return -EACCES;
	}
	size_t slot_size = 0u;
	int rc = gl_fota_secondary_slot_size_get(&slot_size);
	if (rc != 0) {
		return rc;
	}
	memset(&fota_config, 0, sizeof(fota_config));
	fota_config = *config;
	fota_config.policy.expected_target = GL_FOTA_MANIFEST_TARGET_THINGY91X_NRF9151;
	fota_config.policy.max_image_size = slot_size > UINT32_MAX ? UINT32_MAX : (uint32_t)slot_size;
	fota_config.policy.independent_release_key_present = true;
	rc = fota_download_init(download_callback);
	if (rc == 0) {
		initialized = true;
		fota_state = GL_FOTA_IDLE;
	}
	return rc;
}

int gl_secure_fota_running_version_get(uint32_t *version)
{
	if (version == NULL) {
		return -EINVAL;
	}
	struct mcuboot_img_header header;
	int rc = boot_read_bank_header(boot_fetch_active_slot(), &header, sizeof(header));
	if (rc != 0) {
		return rc;
	}
	if (header.mcuboot_version != 1u) {
		return -ENOTSUP;
	}
	*version = ((uint32_t)header.h.v1.sem_ver.major << 24) |
		   ((uint32_t)header.h.v1.sem_ver.minor << 16) |
		   header.h.v1.sem_ver.revision;
	return 0;
}

int gl_secure_fota_start(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE],
			 uint64_t now_unix_s, uint32_t running_version,
			 bool usb_powered)
{
	if (!boot_is_img_confirmed()) {
		return -EACCES;
	}
	if (!initialized || wire == NULL || fota_state != GL_FOTA_IDLE) {
		return -EACCES;
	}
	uint8_t previous_wire[GL_FOTA_MANIFEST_WIRE_SIZE];
	uint8_t previous_state = 0u;
	int store_rc = gl_fota_store_load(previous_wire, &previous_state);
	gl_fota_binding_state binding = GL_FOTA_BINDING_CORRUPT;
	if (store_rc == 0 && previous_state == GL_FOTA_STORED_REBOOT_PENDING) {
		return -EBUSY;
	}
	if (store_rc == 0) {
		binding = GL_FOTA_BINDING_DIFFERENT;
	} else if (store_rc == -ENOENT) {
		binding = GL_FOTA_BINDING_MISSING;
	} else if (store_rc != -EBADMSG) {
		return store_rc;
	}
	gl_fota_manifest_policy policy = fota_config.policy;
	policy.now_unix_s = now_unix_s;
	policy.running_version = running_version;
	policy.usb_powered = usb_powered;
	gl_fota_manifest manifest;
	gl_fota_manifest_result result = gl_fota_manifest_validate(
		wire, &policy, release_signature_verify,
		release_public_xy, &manifest);
	if (result != GL_FOTA_MANIFEST_OK) {
		return -EACCES;
	}
	if (binding == GL_FOTA_BINDING_DIFFERENT &&
	    gl_fota_same_offer(previous_wire, wire)) {
		binding = GL_FOTA_BINDING_EXACT;
	}
	bool rejected_offer = false;
	store_rc = gl_fota_store_rejected_match(wire, &rejected_offer);
	if (store_rc != 0) {
		return store_rc;
	}
	if (rejected_offer) {
		return -ECANCELED;
	}
	uint32_t rejected_version_floor = 0u;
	store_rc = gl_fota_store_rejected_floor(&rejected_version_floor);
	if (store_rc != 0) {
		return store_rc;
	}
	if (manifest.version <= rejected_version_floor) {
		return -EPERM;
	}
	if (!gl_fota_artifact_path(manifest.image_sha256, artifact_path, sizeof(artifact_path))) {
		return -EINVAL;
	}
	int rc = dfu_target_init(DFU_TARGET_IMAGE_TYPE_MCUBOOT, 0, manifest.image_size, NULL);
	if (rc != 0) {
		return rc;
	}
	size_t persisted_offset = 0u;
	rc = dfu_target_offset_get(&persisted_offset);
	if (rc != 0) {
		(void)dfu_target_reset();
		return rc;
	}
	gl_fota_stream_action stream_action = gl_fota_stream_decide(
		binding, persisted_offset, manifest.image_size);
	if (stream_action == GL_FOTA_STREAM_RESET_AND_START) {
		rc = dfu_target_reset();
		if (rc != 0) {
			return rc;
		}
	}
	rc = gl_fota_store_save(wire, GL_FOTA_STORED_DOWNLOADING);
	if (rc != 0) {
		(void)dfu_target_reset();
		return rc;
	}
	active_manifest = manifest;
	memcpy(active_wire, wire, sizeof(active_wire));
	report_state(GL_FOTA_OFFER_VERIFIED, 0);
	report_state(GL_FOTA_DOWNLOADING, 0);
	rc = fota_download_start_with_image_type(
		fota_config.api_host, artifact_path, fota_config.tls_security_tag, 0u, 0u,
		DFU_TARGET_IMAGE_TYPE_MCUBOOT);
	if (rc != 0) {
		report_state(GL_FOTA_IDLE, rc);
	}
	return rc;
}

gl_fota_state gl_secure_fota_state_get(void)
{
	return fota_state;
}

int gl_secure_fota_confirm_boot(uint32_t running_version, bool self_test_passed)
{
	uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE];
	uint8_t stored_state = 0u;
	int rc = gl_fota_store_load(wire, &stored_state);
	if (rc != 0) {
		return rc;
	}
	if (stored_state != GL_FOTA_STORED_REBOOT_PENDING) {
		return -ENOENT;
	}
	uint32_t offered_version = ((uint32_t)wire[8] << 24) | ((uint32_t)wire[9] << 16) |
				   ((uint32_t)wire[10] << 8) | wire[11];
	if (boot_is_img_confirmed()) {
		if (running_version != offered_version) {
			rc = gl_fota_store_rejected_save(wire);
			if (rc != 0) {
				return rc;
			}
		} else {
			(void)gl_fota_store_rejected_clear();
		}
		return gl_fota_store_clear();
	}
	if (!self_test_passed) {
		rc = gl_fota_store_rejected_save(wire);
		return rc == 0 ? -ECANCELED : rc;
	}
	if (running_version != offered_version) {
		rc = gl_fota_store_rejected_save(wire);
		return rc == 0 ? -EPERM : rc;
	}
	rc = boot_write_img_confirmed();
	if (rc != 0) {
		int store_rc = gl_fota_store_rejected_save(wire);
		return store_rc == 0 ? -ECANCELED : store_rc;
	}
	rc = gl_fota_store_clear();
	if (rc == 0) rc = gl_fota_store_rejected_clear();
	return rc;
}
