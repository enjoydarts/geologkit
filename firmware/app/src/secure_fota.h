#ifndef GEOLOGKIT_SECURE_FOTA_H
#define GEOLOGKIT_SECURE_FOTA_H

#include "secure_fota_manifest.h"

#include <stdbool.h>
#include <stdint.h>

typedef void (*gl_secure_fota_status_fn)(gl_fota_state state, int detail,
					 void *context);

typedef struct {
	gl_fota_manifest_policy policy;
	const char *api_host; /* must exactly match build-pinned API host */
	int tls_security_tag;
	gl_secure_fota_status_fn status_callback;
	void *status_context;
} gl_secure_fota_config;

/* Initialize the async NCS downloader. Must be called after settings and TLS
 * credentials are ready. Returns -ENOTSUP when the compile-time gates are not
 * satisfied. */
int gl_secure_fota_init(const gl_secure_fota_config *config);

/* Version order is packed as major[31:24], minor[23:16], revision[15:0].
 * MCUboot build_num remains descriptive but is not part of release ordering. */
int gl_secure_fota_running_version_get(uint32_t *version);

/* Validate an exact 236-byte owner-authorized offer, then begin/resume an
 * authenticated TLS download of the derived immutable artifact path. */
int gl_secure_fota_start(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE],
			 uint64_t now_unix_s, uint32_t running_version,
			 bool usb_powered);

/* Called on the candidate image after bounded boot self-tests. False leaves
 * the MCUboot test image unconfirmed; caller must reboot to trigger rollback. */
int gl_secure_fota_confirm_boot(uint32_t running_version, bool self_test_passed);

gl_fota_state gl_secure_fota_state_get(void);

#endif
