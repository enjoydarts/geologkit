#ifndef GEOLOGKIT_DEVICE_IDENTITY_H
#define GEOLOGKIT_DEVICE_IDENTITY_H

#include <stddef.h>
#include <stdint.h>

/* Dedicated GeoLogKit client-key tag. Keep separate from CA and Nordic tags. */
#define GL_DEVICE_IDENTITY_SEC_TAG 0x474C4B02U
#define GL_DEVICE_IDENTITY_ARTIFACT_MAX 2048U
#define GL_DEVICE_IDENTITY_PUBLIC_DER_MAX 128U
#define GL_DEVICE_IDENTITY_UUID_MAX 64U
#define GL_DEVICE_IDENTITY_AUD_MAX 192U
#define GL_DEVICE_IDENTITY_JWT_MAX 1024U

/*
 * Create a modem-resident ES256 client key when its dedicated tag is empty
 * and return the DER SubjectPublicKeyInfo bytes. Uses %KEYGEN response type 1;
 * the modem private key never leaves the modem. Caller must persist/register
 * the returned public key before treating enrollment as complete. Requires
 * LTE/GNSS inactive. A pre-existing key with missing public metadata requires
 * explicit recovery; this function must not be called again on that tag.
 */
int gl_device_identity_keygen_public_der(uint8_t *public_der,
					 size_t public_der_capacity,
					 size_t *public_der_length);

/*
 * Sign a short-lived ES256 JWT with the modem-resident GeoLogKit key.
 * Modem time must be valid. sub is the GeoLogKit device UUID; aud is the
 * server-defined single audience string. The modem supplies its own iss/jti.
 * JWT content must never be logged or persisted.
 */
int gl_device_identity_jwt_generate(const char *subject, const char *audience,
				    uint32_t lifetime_seconds, char *jwt,
				    size_t jwt_capacity);

#endif
