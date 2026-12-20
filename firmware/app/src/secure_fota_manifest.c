#include "secure_fota_manifest.h"

#include <string.h>

#define SIGNED_RESERVED_OFFSET 78u
#define SIGNED_RESERVED_SIZE 94u
#define ARTIFACT_PATH_SIZE 79u

static uint16_t read_be16(const uint8_t *p)
{
	return (uint16_t)(((uint16_t)p[0] << 8) | p[1]);
}

static uint32_t read_be32(const uint8_t *p)
{
	return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
	       ((uint32_t)p[2] << 8) | p[3];
}

static uint64_t read_be64(const uint8_t *p)
{
	return ((uint64_t)read_be32(p) << 32) | read_be32(p + 4);
}

static int hex_value(char value)
{
	if (value >= '0' && value <= '9') {
		return value - '0';
	}
	if (value >= 'a' && value <= 'f') {
		return value - 'a' + 10;
	}
	if (value >= 'A' && value <= 'F') {
		return value - 'A' + 10;
	}
	return -1;
}

bool gl_fota_decode_public_key_hex(const char *hex, uint8_t public_xy[64])
{
	if (hex == NULL || public_xy == NULL || strlen(hex) != 128u) {
		return false;
	}
	uint8_t nonzero = 0u;
	for (size_t i = 0; i < 64u; ++i) {
		int high = hex_value(hex[i * 2u]);
		int low = hex_value(hex[i * 2u + 1u]);
		if (high < 0 || low < 0) {
			memset(public_xy, 0, 64u);
			return false;
		}
		public_xy[i] = (uint8_t)((high << 4) | low);
		nonzero |= public_xy[i];
	}
	return nonzero != 0u;
}

gl_fota_manifest_result gl_fota_manifest_validate(
	const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE],
	const gl_fota_manifest_policy *policy,
	gl_fota_signature_verify_fn verify_signature, void *verify_context,
	gl_fota_manifest *out_manifest)
{
	if (wire == NULL || policy == NULL || out_manifest == NULL) {
		return GL_FOTA_MANIFEST_BAD_FORMAT;
	}
	if (memcmp(wire, "GLFM", 4) != 0 || read_be16(wire + 4) != 1u) {
		return GL_FOTA_MANIFEST_BAD_FORMAT;
	}
	for (size_t i = SIGNED_RESERVED_OFFSET;
	     i < SIGNED_RESERVED_OFFSET + SIGNED_RESERVED_SIZE; ++i) {
		if (wire[i] != 0u) {
			return GL_FOTA_MANIFEST_BAD_FORMAT;
		}
	}
	if ((read_be16(wire + 76) & (uint16_t)~GL_FOTA_MANIFEST_FLAG_USB_REQUIRED) != 0u) {
		return GL_FOTA_MANIFEST_BAD_FLAGS;
	}
	if (!policy->boot_chain_trusted) {
		return GL_FOTA_MANIFEST_UNTRUSTED_BOOT;
	}
	if (!policy->independent_release_key_present || verify_signature == NULL) {
		return GL_FOTA_MANIFEST_NO_RELEASE_KEY;
	}
	if (!verify_signature(wire, GL_FOTA_MANIFEST_SIGNED_SIZE,
			      wire + GL_FOTA_MANIFEST_SIGNATURE_OFFSET, verify_context)) {
		return GL_FOTA_MANIFEST_BAD_SIGNATURE;
	}
	const uint16_t target = read_be16(wire + 6);
	const uint32_t version = read_be32(wire + 8);
	const uint32_t min_version = read_be32(wire + 12);
	const uint32_t image_size = read_be32(wire + 16);
	const uint64_t expires = read_be64(wire + 20);
	const uint16_t flags = read_be16(wire + 76);
	if (target != policy->expected_target) {
		return GL_FOTA_MANIFEST_WRONG_TARGET;
	}
	if (policy->now_unix_s == 0u || expires <= policy->now_unix_s) {
		return GL_FOTA_MANIFEST_EXPIRED;
	}
	if (version <= policy->running_version || min_version > policy->running_version ||
	    min_version > version) {
		return GL_FOTA_MANIFEST_VERSION_REJECTED;
	}
	if (image_size == 0u || image_size > policy->max_image_size) {
		return GL_FOTA_MANIFEST_SIZE_REJECTED;
	}
	if ((flags & GL_FOTA_MANIFEST_FLAG_USB_REQUIRED) != 0u && !policy->usb_powered) {
		return GL_FOTA_MANIFEST_USB_REQUIRED;
	}
	out_manifest->target = target;
	out_manifest->version = version;
	out_manifest->min_eligible_version = min_version;
	out_manifest->image_size = image_size;
	out_manifest->expires_unix_s = expires;
	memcpy(out_manifest->offer_id, wire + 28, sizeof(out_manifest->offer_id));
	memcpy(out_manifest->image_sha256, wire + 44, sizeof(out_manifest->image_sha256));
	out_manifest->flags = flags;
	return GL_FOTA_MANIFEST_OK;
}

bool gl_fota_digest_matches(const uint8_t expected[32], const uint8_t actual[32])
{
	if (expected == NULL || actual == NULL) {
		return false;
	}
	uint8_t difference = 0u;
	for (size_t i = 0; i < 32u; ++i) {
		difference |= expected[i] ^ actual[i];
	}
	return difference == 0u;
}

bool gl_fota_same_offer(const uint8_t a[GL_FOTA_MANIFEST_WIRE_SIZE],
			const uint8_t b[GL_FOTA_MANIFEST_WIRE_SIZE])
{
	return a != NULL && b != NULL && memcmp(a, b, GL_FOTA_MANIFEST_WIRE_SIZE) == 0;
}

gl_fota_stream_action gl_fota_stream_decide(gl_fota_binding_state binding,
						    size_t offset, size_t image_size)
{
	/* Never treat a complete or overrun offset as resumable. Restarting also
	 * avoids relying on NCS behavior for a Range request at EOF (offset == size). */
	if (image_size == 0u || offset >= image_size ||
	    (binding != GL_FOTA_BINDING_MISSING && binding != GL_FOTA_BINDING_EXACT)) {
		return GL_FOTA_STREAM_RESET_AND_START;
	}
	if (binding == GL_FOTA_BINDING_EXACT && offset > 0u) {
		return GL_FOTA_STREAM_RESUME;
	}
	if (offset > 0u) {
		return GL_FOTA_STREAM_RESET_AND_START;
	}
	return GL_FOTA_STREAM_START;
}

bool gl_fota_artifact_path(const uint8_t digest[32], char *out, size_t out_size)
{
	static const char hex[] = "0123456789abcdef";
	if (digest == NULL || out == NULL || out_size < ARTIFACT_PATH_SIZE) {
		return false;
	}
	memcpy(out, "/firmware/", 10u);
	for (size_t i = 0; i < 32u; ++i) {
		out[10u + i * 2u] = hex[digest[i] >> 4];
		out[11u + i * 2u] = hex[digest[i] & 0x0fu];
	}
	memcpy(out + 74u, ".bin", 5u);
	return true;
}

bool gl_fota_transition_allowed(gl_fota_state from, gl_fota_state to)
{
	switch (from) {
	case GL_FOTA_IDLE:
		return to == GL_FOTA_OFFER_VERIFIED;
	case GL_FOTA_OFFER_VERIFIED:
		return to == GL_FOTA_DOWNLOADING || to == GL_FOTA_IDLE;
	case GL_FOTA_DOWNLOADING:
		return to == GL_FOTA_DOWNLOADING || to == GL_FOTA_IMAGE_VERIFIED ||
		       to == GL_FOTA_IDLE;
	case GL_FOTA_IMAGE_VERIFIED:
		return to == GL_FOTA_REBOOT_PENDING || to == GL_FOTA_IDLE;
	case GL_FOTA_REBOOT_PENDING:
		return to == GL_FOTA_SELF_TEST || to == GL_FOTA_ROLLBACK;
	case GL_FOTA_SELF_TEST:
		return to == GL_FOTA_CONFIRMED || to == GL_FOTA_ROLLBACK;
	case GL_FOTA_CONFIRMED:
	case GL_FOTA_ROLLBACK:
		return to == GL_FOTA_IDLE;
	default:
		return false;
	}
}
