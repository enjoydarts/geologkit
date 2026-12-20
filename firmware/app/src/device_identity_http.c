#include "device_identity_http.h"

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <ocrypto_sha256.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/base64.h>

int gl_device_identity_base64url(const uint8_t *bytes, size_t length, char *out, size_t capacity)
{
	size_t n = 0;
	int rc = base64_encode((uint8_t *)out, capacity, &n, bytes, length);
	if (rc) return rc;
	for (size_t i = 0; i < n; ++i) {
		if (out[i] == '+') out[i] = '-';
		else if (out[i] == '/') out[i] = '_';
	}
	while (n && out[n - 1] == '=') --n;
	if (n >= capacity) return -EMSGSIZE;
	out[n] = '\0';
	return 0;
}

int gl_device_identity_nonce(char out[33])
{
	static const char hex[] = "0123456789abcdef";
	uint8_t bytes[16];
	int rc = sys_csrand_get(bytes, sizeof(bytes));
	if (rc) return rc;
	for (size_t i = 0; i < sizeof(bytes); ++i) {
		out[i * 2] = hex[bytes[i] >> 4];
		out[i * 2 + 1] = hex[bytes[i] & 0x0f];
	}
	out[32] = '\0';
	return 0;
}

int gl_device_identity_http_token(const char *device_uuid, const char *api_suffix,
				  const char *method, const char *body, size_t body_len,
				  char token[GL_DEVICE_IDENTITY_JWT_MAX + 1])
{
	uint8_t digest[32];
	char hash[48], nonce[33], audience[GL_DEVICE_IDENTITY_AUD_MAX + 1];
	ocrypto_sha256(digest, (const uint8_t *)body, body_len);
	int rc = gl_device_identity_base64url(digest, sizeof(digest), hash, sizeof(hash));
	if (rc) return rc;
	rc = gl_device_identity_nonce(nonce);
	if (rc) return rc;
	if (!method || (strcmp(method, "POST") && strcmp(method, "GET"))) return -EINVAL;
	int len = snprintf(audience, sizeof(audience), "geologkit:%s:/%s:%s:%s", method, api_suffix, hash, nonce);
	if (len < 0 || (size_t)len >= sizeof(audience)) return -EMSGSIZE;
	return gl_device_identity_jwt_generate(device_uuid, audience, 120, token, GL_DEVICE_IDENTITY_JWT_MAX + 1);
}
