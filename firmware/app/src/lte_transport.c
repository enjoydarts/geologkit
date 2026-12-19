#include "lte_transport.h"

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include <zephyr/kernel.h>
#include <zephyr/net/socket.h>
#include <zephyr/net/tls_credentials.h>
#include <modem/lte_lc.h>

#define API_HOST "api.geologkit.com"
#define API_PORT "443"
#define API_PATH_PREFIX "/v1/devices/"
#define MIN_BUDGET_MS 1000U
#define MAX_BUDGET_MS 300000U

K_SEM_DEFINE(registration_sem, 0, 1);
K_MUTEX_DEFINE(transport_mutex);
static int registration_result;

static void registration_event(const struct lte_lc_evt *evt)
{
	if (evt->type != LTE_LC_EVT_NW_REG_STATUS) return;
	switch (evt->nw_reg_status) {
	case LTE_LC_NW_REG_REGISTERED_HOME:
	case LTE_LC_NW_REG_REGISTERED_ROAMING:
		registration_result = 0;
		k_sem_give(&registration_sem);
		break;
	case LTE_LC_NW_REG_REGISTRATION_DENIED:
		registration_result = -EACCES;
		k_sem_give(&registration_sem);
		break;
	default:
		break;
	}
}

static bool valid_uuid(const char *s)
{
	if (!s || strlen(s) != GL_LTE_UUID_MAX) return false;
	for (size_t i = 0; i < GL_LTE_UUID_MAX; ++i) {
		if ((i == 8 || i == 13 || i == 18 || i == 23) ? s[i] != '-' :
		    !((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f') ||
		      (s[i] >= 'A' && s[i] <= 'F'))) return false;
	}
	char version = s[14], variant = s[19];
	return (version >= '1' && version <= '8') &&
	       (variant == '8' || variant == '9' || variant == 'a' || variant == 'A' ||
		variant == 'b' || variant == 'B');
}

static bool valid_token(const char *s)
{
	if (!s) return false;
	size_t n = strlen(s);
	if (n < 43 || n > GL_LTE_TOKEN_MAX) return false;
	for (size_t i = 0; i < n; ++i) {
		unsigned char c = (unsigned char)s[i];
		/* Bearer credentials must not inject HTTP headers. */
		if (c <= 0x20 || c >= 0x7f) return false;
	}
	return true;
}

static int send_all(int fd, const char *buf, size_t len, int64_t deadline)
{
	while (len) {
		int32_t remain = (int32_t)(deadline - k_uptime_get());
		if (remain <= 0) return -ETIMEDOUT;
		struct timeval timeout = { .tv_sec = remain / 1000, .tv_usec = (remain % 1000) * 1000 };
		if (zsock_setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) < 0) return -errno;
		ssize_t n = zsock_send(fd, buf, len, 0);
		if (n < 0) return -errno;
		if (!n) return -EPIPE;
		buf += n;
		len -= (size_t)n;
	}
	return 0;
}

static bool chunked_complete(const char *buf, size_t header_end, size_t used)
{
	size_t src = header_end + 4U;
	while (src < used) {
		size_t size = 0;
		bool digit = false;
		while (src < used && buf[src] != '\r') {
			char c = buf[src++];
			if (c == ';') { while (src < used && buf[src] != '\r') ++src; break; }
			unsigned d = c >= '0' && c <= '9' ? (unsigned)(c - '0') :
				c >= 'a' && c <= 'f' ? (unsigned)(c - 'a' + 10) :
				c >= 'A' && c <= 'F' ? (unsigned)(c - 'A' + 10) : 16U;
			if (d > 15 || size > GL_LTE_MAX_RESPONSE_BYTES / 16U) return false;
			size = size * 16U + d;
			digit = true;
		}
		if (!digit || src + 1U >= used || buf[src] != '\r' || buf[src + 1U] != '\n') return false;
		src += 2U;
		if (!size) {
			if (src + 2U <= used && buf[src] == '\r' && buf[src + 1U] == '\n') return true;
			for (size_t i = src; i + 3U < used; ++i) {
				if (memcmp(buf + i, "\r\n\r\n", 4) == 0) return true;
			}
			return false;
		}
		if (size > GL_LTE_MAX_RESPONSE_BYTES || src + size + 2U > used) return false;
		if (buf[src + size] != '\r' || buf[src + size + 1U] != '\n') return false;
		src += size + 2U;
	}
	return false;
}

static int receive_response(int fd, struct gl_lte_response *response, int64_t deadline)
{
	size_t used = 0;
	size_t header_end = 0;
	size_t expected_total = 0;
	bool has_content_length = false;
	bool is_chunked = false;
	while (used < GL_LTE_MAX_RESPONSE_BYTES) {
		int32_t remain = (int32_t)(deadline - k_uptime_get());
		if (remain <= 0) return -ETIMEDOUT;
		struct timeval timeout = { .tv_sec = remain / 1000, .tv_usec = (remain % 1000) * 1000 };
		(void)zsock_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
		ssize_t n = zsock_recv(fd, response->body + used, GL_LTE_MAX_RESPONSE_BYTES - used, 0);
		if (n == 0) break;
		if (n < 0) return -errno;
		used += (size_t)n;
		if (!header_end) {
			for (size_t i = 0; i + 3 < used; ++i) {
				if (memcmp(response->body + i, "\r\n\r\n", 4) == 0) {
					header_end = i;
					break;
				}
			}
			if (header_end) {
				for (size_t i = 0; i + 15 <= header_end; ++i) {
					if ((i == 0 || response->body[i - 1] == '\n') &&
					    strncasecmp(response->body + i, "Content-Length:", 15) == 0) {
						char *p = response->body + i + 15;
						while (*p == ' ' || *p == '\t') ++p;
						if (*p < '0' || *p > '9') return -EBADMSG;
						size_t length = 0;
						while (*p >= '0' && *p <= '9') {
							if (length > GL_LTE_MAX_RESPONSE_BYTES / 10U) return -EMSGSIZE;
							length = length * 10U + (size_t)(*p++ - '0');
							if (length > GL_LTE_MAX_RESPONSE_BYTES) return -EMSGSIZE;
						}
						if (*p != '\r') return -EBADMSG;
						expected_total = header_end + 4U + length;
						has_content_length = true;
						break;
					}
				}
				if (!has_content_length) {
					/* Chunked responses are read to EOF and decoded below. */
					bool chunked = false;
					for (size_t i = 0; i + 18 <= header_end; ++i) {
						if ((i == 0 || response->body[i - 1] == '\n') &&
						    strncasecmp(response->body + i, "Transfer-Encoding:", 18) == 0) {
							size_t end = i + 18;
							while (end < header_end && response->body[end] != '\r') ++end;
							for (size_t j = i + 18; j + 7 <= end; ++j) {
								if (strncasecmp(response->body + j, "chunked", 7) == 0) chunked = true;
							}
						}
						if (chunked) {
							break;
						}
					}
					if (!chunked) return -EBADMSG;
					is_chunked = true;
				}
			}
		}
		if (has_content_length && used >= expected_total) {
			if (used != expected_total) return -EBADMSG;
			break;
		}
		if (is_chunked && chunked_complete(response->body, header_end, used)) break;
	}
	if (!header_end || used < 12 || memcmp(response->body, "HTTP/1.", 7) != 0 ||
	    response->body[8] != ' ' || response->body[9] < '1' || response->body[9] > '5' ||
	    response->body[10] < '0' || response->body[10] > '9' ||
	    response->body[11] < '0' || response->body[11] > '9') return -EBADMSG;
	response->http_status = (response->body[9] - '0') * 100 +
		(response->body[10] - '0') * 10 + response->body[11] - '0';
	if (has_content_length) {
		response->body_len = expected_total - header_end - 4U;
		memmove(response->body, response->body + header_end + 4U, response->body_len);
	} else {
		/* Decode bounded HTTP chunk framing into the response buffer in place. */
		size_t src = header_end + 4U, dst = 0;
		while (src < used) {
			size_t size = 0;
			bool digit = false;
			while (src < used && response->body[src] != '\r') {
				char c = response->body[src++];
				if (c == ';') { while (src < used && response->body[src] != '\r') ++src; break; }
				unsigned d = c >= '0' && c <= '9' ? (unsigned)(c - '0') :
					c >= 'a' && c <= 'f' ? (unsigned)(c - 'a' + 10) :
					c >= 'A' && c <= 'F' ? (unsigned)(c - 'A' + 10) : 16U;
				if (d > 15 || size > GL_LTE_MAX_RESPONSE_BYTES / 16U) return -EBADMSG;
				size = size * 16U + d; digit = true;
			}
			if (!digit || src + 1U >= used || response->body[src] != '\r' || response->body[src + 1U] != '\n') return -EBADMSG;
			src += 2U;
			if (!size) {
				if (src + 2U <= used && response->body[src] == '\r' && response->body[src + 1U] == '\n') {
					src += 2U;
				} else {
					bool trailer_end = false;
					for (size_t i = src; i + 3U < used; ++i) {
						if (memcmp(response->body + i, "\r\n\r\n", 4) == 0) {
							trailer_end = true;
							break;
						}
					}
					if (!trailer_end) return -EBADMSG;
				}
				break;
			}
			if (size > GL_LTE_MAX_RESPONSE_BYTES - dst || src + size + 2U > used) return -EMSGSIZE;
			memmove(response->body + dst, response->body + src, size);
			dst += size; src += size;
			if (response->body[src] != '\r' || response->body[src + 1U] != '\n') return -EBADMSG;
			src += 2U;
		}
		response->body_len = dst;
	}
	response->body[response->body_len] = '\0';
	return 0;
}

int gl_lte_transport_post(const struct gl_lte_request *request,
			  struct gl_lte_response *response)
{
	if (!request || !response || !valid_uuid(request->device_uuid) ||
	    !valid_token(request->bearer_token) || request->ca_sec_tag < 0 ||
	    !request->batch_json || !request->batch_len ||
	    request->batch_len > GL_LTE_MAX_BATCH_BYTES ||
	    request->operation_budget_ms < MIN_BUDGET_MS ||
	    request->operation_budget_ms > MAX_BUDGET_MS ||
	    (request->profile != GL_LTE_PROFILE_LTEM && request->profile != GL_LTE_PROFILE_NBIOT)) return -EINVAL;
	memset(response, 0, sizeof(*response));
	int64_t deadline = k_uptime_get() + request->operation_budget_ms;
	int err = k_mutex_lock(&transport_mutex, K_NO_WAIT);
	if (err) return -EBUSY;
	/* Match the requested radio profile only when the caller authorized attach. */
	if (request->allow_network_attach) {
		enum lte_lc_system_mode mode = request->profile == GL_LTE_PROFILE_LTEM ?
			LTE_LC_SYSTEM_MODE_LTEM : LTE_LC_SYSTEM_MODE_NBIOT;
		err = lte_lc_system_mode_set(mode, LTE_LC_SYSTEM_MODE_PREFER_AUTO);
		if (err) goto unlock;
		registration_result = -ETIMEDOUT;
		k_sem_reset(&registration_sem);
		err = lte_lc_connect_async(registration_event);
		if (err) goto unlock;
		int32_t remain = (int32_t)(deadline - k_uptime_get());
		if (remain <= 0 || k_sem_take(&registration_sem, K_MSEC(remain)) != 0) {
			(void)lte_lc_deregister_handler(registration_event);
			(void)lte_lc_func_mode_set(LTE_LC_FUNC_MODE_DEACTIVATE_LTE);
			err = -ETIMEDOUT;
			goto unlock;
		}
		(void)lte_lc_deregister_handler(registration_event);
		if (registration_result) {
			(void)lte_lc_func_mode_set(LTE_LC_FUNC_MODE_DEACTIVATE_LTE);
			err = registration_result;
			goto unlock;
		}
	} else {
		enum lte_lc_nw_reg_status status;
		err = lte_lc_nw_reg_status_get(&status);
		if (err) goto unlock;
		if (status != LTE_LC_NW_REG_REGISTERED_HOME && status != LTE_LC_NW_REG_REGISTERED_ROAMING) {
			err = -ENETDOWN;
			goto unlock;
		}
	}
	int remain = (int)(deadline - k_uptime_get());
	if (remain <= 0) { err = -ETIMEDOUT; goto unlock; }
	struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM };
	struct addrinfo *result = NULL;
	err = zsock_getaddrinfo(API_HOST, API_PORT, &hints, &result);
	if (err || !result) { err = -EHOSTUNREACH; goto unlock; }
	remain = (int)(deadline - k_uptime_get());
	if (remain <= 0) { zsock_freeaddrinfo(result); err = -ETIMEDOUT; goto unlock; }
	int fd = zsock_socket(result->ai_family, result->ai_socktype, IPPROTO_TLS_1_2);
	if (fd < 0) { err = -errno; zsock_freeaddrinfo(result); goto unlock; }
	int verify = TLS_PEER_VERIFY_REQUIRED;
	sec_tag_t sec_tag = (sec_tag_t)request->ca_sec_tag;
	struct timeval timeout = { .tv_sec = remain / 1000, .tv_usec = (remain % 1000) * 1000 };
	if (zsock_setsockopt(fd, SOL_TLS, TLS_PEER_VERIFY, &verify, sizeof(verify)) < 0 ||
	    zsock_setsockopt(fd, SOL_TLS, TLS_SEC_TAG_LIST, &sec_tag, sizeof(sec_tag)) < 0 ||
	    zsock_setsockopt(fd, SOL_TLS, TLS_HOSTNAME, API_HOST, sizeof(API_HOST) - 1) < 0 ||
	    zsock_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) < 0 ||
	    zsock_setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) < 0) {
		err = -errno; goto done;
	}
	if (zsock_connect(fd, result->ai_addr, result->ai_addrlen) < 0) { err = -errno; goto done; }
	if (k_uptime_get() >= deadline) { err = -ETIMEDOUT; goto done; }
	char headers[1024];
	int hlen = snprintf(headers, sizeof(headers),
		"POST " API_PATH_PREFIX "%s/telemetry HTTP/1.1\r\n"
		"Host: " API_HOST "\r\nAuthorization: Bearer %s\r\n"
		"Content-Type: application/json\r\nAccept: application/json\r\n"
		"Content-Length: %u\r\nConnection: close\r\n\r\n",
		request->device_uuid, request->bearer_token, (unsigned int)request->batch_len);
	if (hlen < 0 || (size_t)hlen >= sizeof(headers)) { err = -E2BIG; goto done; }
	err = send_all(fd, headers, (size_t)hlen, deadline);
	if (!err) err = send_all(fd, request->batch_json, request->batch_len, deadline);
	if (!err) err = receive_response(fd, response, deadline);
done:
	zsock_close(fd);
	zsock_freeaddrinfo(result);
	if (k_uptime_get() >= deadline && !err) err = -ETIMEDOUT;
	unlock:
	k_mutex_unlock(&transport_mutex);
	return err;
}
