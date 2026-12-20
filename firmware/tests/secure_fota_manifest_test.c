#include "secure_fota_manifest.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static void put16(uint8_t *p, uint16_t v)
{
	p[0] = (uint8_t)(v >> 8);
	p[1] = (uint8_t)v;
}

static void put32(uint8_t *p, uint32_t v)
{
	p[0] = (uint8_t)(v >> 24);
	p[1] = (uint8_t)(v >> 16);
	p[2] = (uint8_t)(v >> 8);
	p[3] = (uint8_t)v;
}

static void put64(uint8_t *p, uint64_t v)
{
	put32(p, (uint32_t)(v >> 32));
	put32(p + 4, (uint32_t)v);
}

static bool accept_signature(const uint8_t *message, size_t len,
			     const uint8_t signature[64], void *context)
{
	(void)signature;
	(void)context;
	return message != NULL && len == GL_FOTA_MANIFEST_SIGNED_SIZE;
}

static bool reject_signature(const uint8_t *message, size_t len,
			     const uint8_t signature[64], void *context)
{
	(void)message;
	(void)len;
	(void)signature;
	(void)context;
	return false;
}

static void make_offer(uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE])
{
	memset(wire, 0, GL_FOTA_MANIFEST_WIRE_SIZE);
	memcpy(wire, "GLFM", 4u);
	put16(wire + 4, 1u);
	put16(wire + 6, GL_FOTA_MANIFEST_TARGET_THINGY91X_NRF9151);
	put32(wire + 8, 8u);
	put32(wire + 12, 1u);
	put32(wire + 16, 4096u);
	put64(wire + 20, 2000000000u);
	memset(wire + 28, 0xa5, 16u);
	memset(wire + 44, 0x3c, 32u);
	put16(wire + 76, GL_FOTA_MANIFEST_FLAG_USB_REQUIRED);
	memset(wire + GL_FOTA_MANIFEST_SIGNATURE_OFFSET, 0x5a, 64u);
}

int main(void)
{
	uint8_t public_xy[64];
	char key_hex[129];
	memset(key_hex, '1', 128u);
	key_hex[128] = '\0';
	assert(gl_fota_decode_public_key_hex(key_hex, public_xy));
	assert(public_xy[0] == 0x11u && public_xy[63] == 0x11u);
	assert(!gl_fota_decode_public_key_hex("", public_xy));
	key_hex[37] = 'z';
	assert(!gl_fota_decode_public_key_hex(key_hex, public_xy));
	uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE];
	make_offer(wire);
	assert(gl_fota_same_offer(wire, wire));
	uint8_t other_offer[GL_FOTA_MANIFEST_WIRE_SIZE];
	memcpy(other_offer, wire, sizeof(other_offer));
	other_offer[28] ^= 1u;
	assert(!gl_fota_same_offer(wire, other_offer));
	gl_fota_manifest_policy policy = {
		.expected_target = GL_FOTA_MANIFEST_TARGET_THINGY91X_NRF9151,
		.running_version = 7u,
		.max_image_size = 1024u * 1024u,
		.now_unix_s = 1900000000u,
		.boot_chain_trusted = true,
		.independent_release_key_present = true,
		.usb_powered = true,
	};
	gl_fota_manifest parsed;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_OK);
	assert(parsed.version == 8u && parsed.image_size == 4096u && parsed.flags == 1u);
	assert(parsed.offer_id[0] == 0xa5u && parsed.image_sha256[31] == 0x3cu);

	policy.boot_chain_trusted = false;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_UNTRUSTED_BOOT);
	policy.boot_chain_trusted = true;
	policy.independent_release_key_present = false;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_NO_RELEASE_KEY);
	policy.independent_release_key_present = true;
	assert(gl_fota_manifest_validate(wire, &policy, reject_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_BAD_SIGNATURE);
	assert(gl_fota_manifest_validate(wire, &policy, NULL, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_NO_RELEASE_KEY);

	policy.usb_powered = false;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_USB_REQUIRED);
	policy.usb_powered = true;
	policy.expected_target = 0x9999u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_WRONG_TARGET);
	policy.expected_target = GL_FOTA_MANIFEST_TARGET_THINGY91X_NRF9151;
	policy.now_unix_s = 2000000000u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_EXPIRED);
	policy.now_unix_s = 1900000000u;
	policy.running_version = 8u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_VERSION_REJECTED);
	policy.running_version = 7u;
	policy.max_image_size = 4095u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_SIZE_REJECTED);
	policy.max_image_size = 4096u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_OK);
	put32(wire + 16, 0u);
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_SIZE_REJECTED);
	put32(wire + 16, 4096u);
	wire[77] = 2u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_BAD_FLAGS);
	wire[77] = 1u;
	wire[78] = 1u;
	assert(gl_fota_manifest_validate(wire, &policy, accept_signature, NULL, &parsed) ==
	       GL_FOTA_MANIFEST_BAD_FORMAT);

	uint8_t digest[32] = {0};
	char path[79];
	assert(gl_fota_artifact_path(digest, path, sizeof(path)));
	assert(strcmp(path, "/firmware/0000000000000000000000000000000000000000000000000000000000000000.bin") == 0);
	assert(!gl_fota_artifact_path(digest, path, sizeof(path) - 1u));
	assert(gl_fota_digest_matches(digest, digest));
	digest[31] = 1u;
	assert(!gl_fota_digest_matches((const uint8_t[32]){0}, digest));

	assert(gl_fota_stream_decide(GL_FOTA_BINDING_MISSING, 0u, 4096u) ==
	       GL_FOTA_STREAM_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_EXACT, 0u, 4096u) ==
	       GL_FOTA_STREAM_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_EXACT, 1u, 4096u) ==
	       GL_FOTA_STREAM_RESUME);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_EXACT, 4095u, 4096u) ==
	       GL_FOTA_STREAM_RESUME);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_EXACT, 4096u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_EXACT, 4097u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_MISSING, 1u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_DIFFERENT, 0u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_DIFFERENT, 1u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_CORRUPT, 0u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide((gl_fota_binding_state)99, 0u, 4096u) ==
	       GL_FOTA_STREAM_RESET_AND_START);
	assert(gl_fota_stream_decide(GL_FOTA_BINDING_EXACT, 0u, 0u) ==
	       GL_FOTA_STREAM_RESET_AND_START);

	assert(gl_fota_transition_allowed(GL_FOTA_IDLE, GL_FOTA_OFFER_VERIFIED));
	assert(gl_fota_transition_allowed(GL_FOTA_DOWNLOADING, GL_FOTA_DOWNLOADING));
	assert(gl_fota_transition_allowed(GL_FOTA_SELF_TEST, GL_FOTA_ROLLBACK));
	assert(!gl_fota_transition_allowed(GL_FOTA_IDLE, GL_FOTA_REBOOT_PENDING));
	assert(!gl_fota_transition_allowed(GL_FOTA_CONFIRMED, GL_FOTA_DOWNLOADING));
	puts("secure_fota_manifest_test: OK");
	return 0;
}
