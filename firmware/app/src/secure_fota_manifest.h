#ifndef GEOLOGKIT_SECURE_FOTA_MANIFEST_H
#define GEOLOGKIT_SECURE_FOTA_MANIFEST_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GL_FOTA_MANIFEST_WIRE_SIZE 236u
#define GL_FOTA_MANIFEST_SIGNED_SIZE 172u
#define GL_FOTA_MANIFEST_SIGNATURE_OFFSET 172u
#define GL_FOTA_MANIFEST_TARGET_THINGY91X_NRF9151 0x9151u
#define GL_FOTA_MANIFEST_FLAG_USB_REQUIRED 0x0001u

typedef enum {
	GL_FOTA_MANIFEST_OK = 0,
	GL_FOTA_MANIFEST_BAD_FORMAT,
	GL_FOTA_MANIFEST_BAD_SIGNATURE,
	GL_FOTA_MANIFEST_UNTRUSTED_BOOT,
	GL_FOTA_MANIFEST_NO_RELEASE_KEY,
	GL_FOTA_MANIFEST_WRONG_TARGET,
	GL_FOTA_MANIFEST_EXPIRED,
	GL_FOTA_MANIFEST_VERSION_REJECTED,
	GL_FOTA_MANIFEST_SIZE_REJECTED,
	GL_FOTA_MANIFEST_USB_REQUIRED,
	GL_FOTA_MANIFEST_BAD_FLAGS,
	GL_FOTA_MANIFEST_BAD_DIGEST
} gl_fota_manifest_result;

typedef struct {
	uint16_t target;
	uint32_t version;
	uint32_t min_eligible_version;
	uint32_t image_size;
	uint64_t expires_unix_s;
	uint8_t offer_id[16];
	uint8_t image_sha256[32];
	uint16_t flags;
} gl_fota_manifest;

typedef struct {
	uint16_t expected_target;
	uint32_t running_version;
	uint32_t max_image_size;
	uint64_t now_unix_s;
	bool boot_chain_trusted;
	bool independent_release_key_present;
	bool usb_powered;
} gl_fota_manifest_policy;

/* The callback must verify ECDSA P-256/SHA-256 over exactly `message_len`
 * bytes using the independently provisioned release public key. Signature is
 * raw fixed-width r||s, 32 bytes each. */
typedef bool (*gl_fota_signature_verify_fn)(const uint8_t *message,
						    size_t message_len,
						    const uint8_t signature[64],
						    void *context);

gl_fota_manifest_result gl_fota_manifest_validate(
	const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE],
	const gl_fota_manifest_policy *policy,
	gl_fota_signature_verify_fn verify_signature, void *verify_context,
	gl_fota_manifest *out_manifest);

bool gl_fota_digest_matches(const uint8_t expected[32], const uint8_t actual[32]);
bool gl_fota_decode_public_key_hex(const char *hex, uint8_t public_xy[64]);
bool gl_fota_same_offer(const uint8_t a[GL_FOTA_MANIFEST_WIRE_SIZE],
			const uint8_t b[GL_FOTA_MANIFEST_WIRE_SIZE]);

/* Decide how to handle persisted DFU bytes before invoking NCS fota_download.
 * A resume result only preserves an in-range partial offset; NCS still decides
 * whether its in-RAM URI identity permits resuming that stream. */
typedef enum {
	GL_FOTA_STREAM_START = 0,
	GL_FOTA_STREAM_RESUME,
	GL_FOTA_STREAM_RESET_AND_START
} gl_fota_stream_action;

typedef enum {
	GL_FOTA_BINDING_MISSING = 0,
	GL_FOTA_BINDING_EXACT,
	GL_FOTA_BINDING_DIFFERENT,
	GL_FOTA_BINDING_CORRUPT
} gl_fota_binding_state;

gl_fota_stream_action gl_fota_stream_decide(gl_fota_binding_state binding,
						    size_t offset, size_t image_size);
bool gl_fota_artifact_path(const uint8_t digest[32], char *out, size_t out_size);

typedef enum {
	GL_FOTA_IDLE = 0,
	GL_FOTA_OFFER_VERIFIED,
	GL_FOTA_DOWNLOADING,
	GL_FOTA_IMAGE_VERIFIED,
	GL_FOTA_REBOOT_PENDING,
	GL_FOTA_SELF_TEST,
	GL_FOTA_CONFIRMED,
	GL_FOTA_ROLLBACK
} gl_fota_state;

bool gl_fota_transition_allowed(gl_fota_state from, gl_fota_state to);

#endif
