#ifndef GEOLOGKIT_SECURE_FOTA_PSA_H
#define GEOLOGKIT_SECURE_FOTA_PSA_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* `public_xy` is the independently provisioned uncompressed P-256 X||Y
 * coordinate pair (64 bytes); all-zero input is rejected. */
bool gl_fota_psa_verify_p256(const uint8_t public_xy[64],
			     const uint8_t *message, size_t message_len,
			     const uint8_t signature_rs[64], void *context);

#endif
