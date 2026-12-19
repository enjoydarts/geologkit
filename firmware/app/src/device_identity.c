#include "device_identity.h"

#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#include <modem/modem_jwt.h>
#include <nrf_modem_at.h>

#define KEYGEN_RESPONSE_MAX 3072U
#define JWT_LIFETIME_MAX_S (5U * 60U)

static int base64url_value(char c)
{
	if (c >= 'A' && c <= 'Z') return c - 'A';
	if (c >= 'a' && c <= 'z') return c - 'a' + 26;
	if (c >= '0' && c <= '9') return c - '0' + 52;
	if (c == '-') return 62;
	if (c == '_') return 63;
	return -1;
}

static int decode_base64url(const char *input, size_t input_len,
			    uint8_t *output, size_t output_capacity,
			    size_t *output_len)
{
	uint32_t accumulator = 0U;
	unsigned int bits = 0U;
	size_t written = 0U;
	bool padding_seen = false;

	for (size_t i = 0U; i < input_len; ++i) {
		int value;
		if (input[i] == '=') {
			padding_seen = true;
			continue;
		}
		if (padding_seen || (value = base64url_value(input[i])) < 0) {
			return -EBADMSG;
		}
		accumulator = (accumulator << 6) | (uint32_t)value;
		bits += 6U;
		if (bits >= 8U) {
			bits -= 8U;
			if (written >= output_capacity) return -EMSGSIZE;
			output[written++] = (uint8_t)(accumulator >> bits);
		}
	}
	if ((bits != 0U && (accumulator & ((1U << bits) - 1U)) != 0U) ||
	    (input_len % 4U) == 1U) {
		return -EBADMSG;
	}
	*output_len = written;
	return 0;
}

static bool der_sequence_well_formed(const uint8_t *der, size_t len)
{
	size_t header = 2U;
	size_t content_len;
	if (len < 2U || der[0] != 0x30U) return false;
	if ((der[1] & 0x80U) == 0U) {
		content_len = der[1];
	} else {
		unsigned int octets = der[1] & 0x7fU;
		if (octets == 0U || octets > sizeof(size_t) || len < 2U + octets ||
		    der[2] == 0U) return false;
		header += octets;
		content_len = 0U;
		for (unsigned int i = 0U; i < octets; ++i) {
			if (content_len > (SIZE_MAX >> 8)) return false;
			content_len = (content_len << 8) | der[2U + i];
		}
		if (content_len < 128U) return false;
	}
	return header + content_len == len;
}

static bool cclk_is_valid(const char *response)
{
	const char *p = strstr(response, "+CCLK:");
	int year, month, day, hour, minute, second;

	if (p == NULL || (p = strchr(p, '"')) == NULL) {
		return false;
	}
	++p;
	if (sscanf(p, "%2d/%2d/%2d,%2d:%2d:%2d",
		   &year, &month, &day, &hour, &minute, &second) != 6) {
		return false;
	}
	/* Reject the modem's unset 00/01/01 clock without assuming current year. */
	return year >= 24 && month >= 1 && month <= 12 && day >= 1 && day <= 31 &&
	       hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 &&
	       second >= 0 && second <= 60;
}

static bool bounded_text_valid(const char *text, size_t max_len)
{
	size_t len;

	if (text == NULL) {
		return false;
	}
	len = strnlen(text, max_len + 1U);
	if (len == 0U || len > max_len) {
		return false;
	}
	for (size_t i = 0; i < len; ++i) {
		unsigned char c = (unsigned char)text[i];
		/* AT string parameters must not contain control chars or quotes. */
		if (c < 0x20U || c == 0x7fU || c == '"' || c == '\\') {
			return false;
		}
	}
	return true;
}

int gl_device_identity_keygen_public_der(uint8_t *public_der,
					 size_t public_der_capacity,
					 size_t *public_der_length)
{
	char response[KEYGEN_RESPONSE_MAX];
	char command[64];
	char *start;
	char *end;
	char *separator;
	size_t encoded_len;
	size_t decoded_len = 0U;
	int rc;

	if (public_der == NULL || public_der_length == NULL ||
	    public_der_capacity == 0U || public_der_capacity > GL_DEVICE_IDENTITY_PUBLIC_DER_MAX) {
		return -EINVAL;
	}
	*public_der_length = 0U;
	memset(public_der, 0, public_der_capacity);

	/* response_content=1 returns Base64URL(DER SPKI).Base64URL(COSE). */
	rc = snprintf(command, sizeof(command), "AT%%KEYGEN=%u,2,1",
		      (unsigned int)GL_DEVICE_IDENTITY_SEC_TAG);
	if (rc < 0 || (size_t)rc >= sizeof(command)) {
		return -EOVERFLOW;
	}
	rc = nrf_modem_at_cmd(response, sizeof(response), "%s", command);
	if (rc != 0) {
		memset(response, 0, sizeof(response));
		return rc;
	}

	/* Extract the single quoted %KEYGEN value; never expose other AT output. */
	start = strstr(response, "%KEYGEN:");
	if (start == NULL) {
		rc = -EBADMSG;
		goto out;
	}
	start += sizeof("%KEYGEN:") - 1U;
	while (*start == ' ' || *start == '\t') {
		++start;
	}
	if (*start != '"') {
		rc = -EBADMSG;
		goto out;
	}
	++start;
	end = strchr(start, '"');
	if (end == NULL || end == start) {
		rc = -EBADMSG;
		goto out;
	}
	encoded_len = (size_t)(end - start);
	if (encoded_len > GL_DEVICE_IDENTITY_ARTIFACT_MAX) {
		rc = -EMSGSIZE;
		goto out;
	}
	separator = memchr(start, '.', encoded_len);
	if (separator == NULL || separator == start || separator == end - 1) {
		rc = -EBADMSG;
		goto out;
	}
	for (char *p = separator + 1; p < end; ++p) {
		if (!((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
		      (*p >= '0' && *p <= '9') || *p == '-' || *p == '_' || *p == '=')) {
			rc = -EBADMSG;
			goto out;
		}
	}
	rc = decode_base64url(start, (size_t)(separator - start), public_der,
			      public_der_capacity, &decoded_len);
	if (rc != 0) goto out;
	if (!der_sequence_well_formed(public_der, decoded_len)) {
		rc = -EBADMSG;
		goto out;
	}
	*public_der_length = decoded_len;
	rc = 0;

out:
	memset(response, 0, sizeof(response));
	memset(command, 0, sizeof(command));
	if (rc != 0) {
		memset(public_der, 0, public_der_capacity);
		*public_der_length = 0U;
	}
	return rc;
}

int gl_device_identity_jwt_generate(const char *subject, const char *audience,
				    uint32_t lifetime_seconds, char *jwt,
				    size_t jwt_capacity)
{
	struct jwt_data data;
	char time_response[96];
	int rc;

	if (!bounded_text_valid(subject, GL_DEVICE_IDENTITY_UUID_MAX) ||
	    !bounded_text_valid(audience, GL_DEVICE_IDENTITY_AUD_MAX) ||
	    jwt == NULL || jwt_capacity == 0U || lifetime_seconds == 0U ||
	    lifetime_seconds > JWT_LIFETIME_MAX_S) {
		return -EINVAL;
	}
	jwt[0] = '\0';

	/* %JWT omits exp/iat when modem time is invalid. Fail closed explicitly. */
	rc = nrf_modem_at_cmd(time_response, sizeof(time_response), "AT%%CCLK?");
	if (rc != 0 || !cclk_is_valid(time_response)) {
		memset(time_response, 0, sizeof(time_response));
		return -ETIME;
	}
	memset(time_response, 0, sizeof(time_response));

	memset(&data, 0, sizeof(data));
	data.subject = (char *)subject;
	data.audience = (char *)audience;
	data.exp_delta_s = lifetime_seconds;
	data.sec_tag = GL_DEVICE_IDENTITY_SEC_TAG;
	data.key = JWT_KEY_TYPE_CLIENT_PRIV;
	data.alg = JWT_ALG_TYPE_ES256;
	data.jwt_buf = jwt;
	data.jwt_sz = jwt_capacity;

	rc = modem_jwt_generate(&data);
	if (rc != 0) {
		memset(jwt, 0, jwt_capacity);
	}
	return rc;
}
