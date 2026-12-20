#ifndef GEOLOGKIT_DEVICE_IDENTITY_HTTP_H
#define GEOLOGKIT_DEVICE_IDENTITY_HTTP_H

#include <stddef.h>
#include <stdint.h>
#include "device_identity.h"

int gl_device_identity_base64url(const uint8_t *bytes, size_t length, char *out, size_t capacity);
int gl_device_identity_nonce(char out[33]);
int gl_device_identity_http_token(const char *device_uuid, const char *api_suffix,
				  const char *method, const char *body, size_t body_len,
				  char token[GL_DEVICE_IDENTITY_JWT_MAX + 1]);

#endif
