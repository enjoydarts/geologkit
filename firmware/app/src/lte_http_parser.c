#include "lte_http_parser.h"

#include <errno.h>
#include <stdbool.h>
#include <string.h>
#include <strings.h>

#define HTTP_HEADER_MAX 4096U
#define HTTP_BODY_MAX 16384U

struct header_info {
	int status;
	size_t body_offset;
	size_t content_length;
	bool has_content_length;
	bool chunked;
	uint32_t retry_after_s;
};

static bool tchar(unsigned char c)
{
	return c != 0 && ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') ||
	       (c >= 'a' && c <= 'z') || strchr("!#$%&'*+-.^_`|~", c) != NULL);
}

static int find_crlf(const char *buf, size_t start, size_t end, size_t *line_end)
{
	for (size_t i = start; i + 1U < end; ++i) {
		if (buf[i] == '\r' && buf[i + 1U] == '\n') {
			*line_end = i;
			return 0;
		}
		if (buf[i] == '\n' || buf[i] == '\r') return -EBADMSG;
	}
	return -EAGAIN;
}

static int parse_decimal(const char *buf, size_t begin, size_t end, size_t max, size_t *out)
{
	if (begin == end) return -EBADMSG;
	size_t value = 0;
	for (size_t i = begin; i < end; ++i) {
		if (buf[i] < '0' || buf[i] > '9') return -EBADMSG;
		unsigned d = (unsigned)(buf[i] - '0');
		if (value > (max - d) / 10U) return -EMSGSIZE;
		value = value * 10U + d;
	}
	*out = value;
	return 0;
}

static int parse_header_block(const char *buf, size_t header_end, struct header_info *out)
{
	if (header_end > HTTP_HEADER_MAX) return -EMSGSIZE;
	size_t status_end;
	int rc = find_crlf(buf, 0, header_end + 2U, &status_end);
	if (rc) return rc == -EAGAIN ? -EBADMSG : rc;
	if (status_end < 12U || memcmp(buf, "HTTP/1.", 7) != 0 ||
	    (buf[7] != '0' && buf[7] != '1') || buf[8] != ' ' ||
	    buf[9] < '1' || buf[9] > '5' || buf[10] < '0' || buf[10] > '9' ||
	    buf[11] < '0' || buf[11] > '9' ||
	    (status_end > 12U && buf[12] != ' ')) return -EBADMSG;
	out->status = (buf[9] - '0') * 100 + (buf[10] - '0') * 10 + (buf[11] - '0');
	out->body_offset = header_end + 4U;
	out->has_content_length = false;
	out->chunked = false;
	out->retry_after_s = 0;
	bool has_retry_after = false;
	size_t pos = status_end + 2U;
	while (pos < header_end) {
		size_t line_end;
		rc = find_crlf(buf, pos, header_end + 2U, &line_end);
		if (rc) return rc == -EAGAIN ? -EBADMSG : rc;
		if (line_end == pos || buf[pos] == ' ' || buf[pos] == '\t') return -EBADMSG;
		size_t colon = pos;
		while (colon < line_end && buf[colon] != ':') {
			if (!tchar((unsigned char)buf[colon])) return -EBADMSG;
			++colon;
		}
		if (colon == pos || colon == line_end) return -EBADMSG;
		size_t value = colon + 1U;
		while (value < line_end && (buf[value] == ' ' || buf[value] == '\t')) ++value;
		size_t value_end = line_end;
		while (value_end > value && (buf[value_end - 1U] == ' ' || buf[value_end - 1U] == '\t')) --value_end;
		for (size_t i = value; i < value_end; ++i) {
			unsigned char c = (unsigned char)buf[i];
			if ((c < 0x20 && c != '\t') || c == 0x7f) return -EBADMSG;
		}
		size_t name_len = colon - pos;
		if (name_len == 14U && strncasecmp(buf + pos, "Content-Length", 14U) == 0) {
			if (out->has_content_length) return -EBADMSG;
			rc = parse_decimal(buf, value, value_end, HTTP_BODY_MAX, &out->content_length);
			if (rc) return rc;
			out->has_content_length = true;
		} else if (name_len == 17U && strncasecmp(buf + pos, "Transfer-Encoding", 17U) == 0) {
			if (out->chunked || value_end - value != 7U ||
			    strncasecmp(buf + value, "chunked", 7U) != 0) return -EBADMSG;
			out->chunked = true;
		} else if (name_len == 11U && strncasecmp(buf + pos, "Retry-After", 11U) == 0) {
			if (has_retry_after) return -EBADMSG;
			size_t retry = 0;
			rc = parse_decimal(buf, value, value_end, SIZE_MAX, &retry);
			if (rc) return rc;
			out->retry_after_s = retry > 1800U ? 1800U : (uint32_t)retry;
			has_retry_after = true;
		}
		pos = line_end + 2U;
	}
	if (out->has_content_length == out->chunked) return -EBADMSG;
	return 0;
}

static int parse_chunk_size(const char *buf, size_t start, size_t end,
			    size_t *line_end, size_t *chunk_size)
{
	int rc = find_crlf(buf, start, end, line_end);
	if (rc) return rc;
	size_t i = start;
	size_t size = 0;
	bool digit = false;
	for (; i < *line_end && buf[i] != ';'; ++i) {
		unsigned char c = (unsigned char)buf[i];
		unsigned d = c >= '0' && c <= '9' ? (unsigned)(c - (unsigned char)'0') :
			c >= 'a' && c <= 'f' ? (unsigned)(c - (unsigned char)'a') + 10U :
			c >= 'A' && c <= 'F' ? (unsigned)(c - (unsigned char)'A') + 10U : 16U;
		if (d > 15U || size > (HTTP_BODY_MAX - d) / 16U) return -EMSGSIZE;
		size = size * 16U + d;
		digit = true;
	}
	if (!digit) return -EBADMSG;
	if (i < *line_end) {
		if (i + 1U == *line_end) return -EBADMSG;
		for (++i; i < *line_end; ++i) {
			unsigned char c = (unsigned char)buf[i];
			if (c < 0x20 || c > 0x7e) return -EBADMSG;
		}
	}
	*chunk_size = size;
	return 0;
}

static int parse_trailers(const char *buf, size_t *src, size_t raw_len)
{
	for (;;) {
		size_t line_end;
		int rc = find_crlf(buf, *src, raw_len, &line_end);
		if (rc) return rc;
		if (line_end == *src) {
			*src += 2U;
			return *src == raw_len ? 0 : -EBADMSG;
		}
		size_t colon = *src;
		while (colon < line_end && buf[colon] != ':') {
			if (!tchar((unsigned char)buf[colon])) return -EBADMSG;
			++colon;
		}
		if (colon == *src || colon == line_end) return -EBADMSG;
		for (size_t i = colon + 1U; i < line_end; ++i) {
			unsigned char c = (unsigned char)buf[i];
			if ((c < 0x20 && c != '\t') || c == 0x7f) return -EBADMSG;
		}
		*src = line_end + 2U;
	}
}

static int scan_chunked(const char *buf, size_t raw_len, size_t body_offset, size_t capacity,
			 size_t *body_len)
{
	size_t src = body_offset, total = 0;
	for (;;) {
		size_t line_end, size;
		int rc = parse_chunk_size(buf, src, raw_len, &line_end, &size);
		if (rc) return rc;
		src = line_end + 2U;
		if (!size) {
			rc = parse_trailers(buf, &src, raw_len);
			if (rc) return rc;
			*body_len = total;
			return 0;
		}
		if (size > capacity - 1U - total) return -EMSGSIZE;
		if (src > raw_len || size > raw_len - src || raw_len - src - size < 2U) return -EAGAIN;
		if (buf[src + size] != '\r' || buf[src + size + 1U] != '\n') return -EBADMSG;
		total += size;
		src += size + 2U;
	}
}

static void decode_chunked(char *buf, size_t raw_len, size_t body_offset)
{
	size_t src = body_offset, dst = 0;
	for (;;) {
		size_t line_end, size;
		(void)parse_chunk_size(buf, src, raw_len, &line_end, &size);
		src = line_end + 2U;
		if (!size) return;
		memmove(buf + dst, buf + src, size);
		dst += size;
		src += size + 2U;
	}
}

int gl_lte_http_parse(char *buffer, size_t raw_len, size_t capacity,
		      struct gl_lte_http_metadata *metadata)
{
	if (!buffer || !metadata || capacity < 2U || raw_len >= capacity) return -EINVAL;
	if (raw_len > HTTP_HEADER_MAX + HTTP_BODY_MAX) return -EMSGSIZE;
	size_t header_end = SIZE_MAX;
	for (size_t i = 0; i + 3U < raw_len; ++i) {
		if (memcmp(buffer + i, "\r\n\r\n", 4U) == 0) {
			header_end = i;
			break;
		}
	}
	if (header_end == SIZE_MAX) return raw_len >= HTTP_HEADER_MAX ? -EMSGSIZE : -EAGAIN;
	struct header_info parsed;
	int rc = parse_header_block(buffer, header_end, &parsed);
	if (rc) return rc;
	if (parsed.body_offset > capacity - 1U) return -EMSGSIZE;
	size_t body_len;
	if (parsed.has_content_length) {
		if (parsed.content_length > capacity - 1U - parsed.body_offset ||
		    parsed.content_length > HTTP_BODY_MAX) return -EMSGSIZE;
		size_t total = parsed.body_offset + parsed.content_length;
		if (raw_len < total) return -EAGAIN;
		if (raw_len != total) return -EBADMSG;
		body_len = parsed.content_length;
		memmove(buffer, buffer + parsed.body_offset, body_len);
	} else {
		rc = scan_chunked(buffer, raw_len, parsed.body_offset, capacity, &body_len);
		if (rc) return rc;
		decode_chunked(buffer, raw_len, parsed.body_offset);
	}
	buffer[body_len] = '\0';
	metadata->status = parsed.status;
	metadata->retry_after_s = parsed.retry_after_s;
	metadata->body_len = body_len;
	return 0;
}
