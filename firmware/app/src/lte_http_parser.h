#ifndef GEOLOGKIT_LTE_HTTP_PARSER_H
#define GEOLOGKIT_LTE_HTTP_PARSER_H

#include <stddef.h>
#include <stdint.h>

struct gl_lte_http_metadata {
	int status;
	uint32_t retry_after_s;
	size_t body_len;
};

/* Parse and decode one bounded HTTP/1.x response in-place. Returns -EAGAIN
 * while more bytes are required; returns 0 only for a complete response.
 */
int gl_lte_http_parse(char *buffer, size_t raw_len, size_t capacity,
		      struct gl_lte_http_metadata *metadata);

#endif
