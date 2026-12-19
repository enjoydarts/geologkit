#include "../src/lte_http_parser.h"

#include <assert.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

#define TEST_CAPACITY 20000U

static int parse_text(const char *wire, struct gl_lte_http_metadata *metadata,
		      char *body, size_t body_cap)
{
	size_t len = strlen(wire);
	assert(len < body_cap);
	memcpy(body, wire, len);
	return gl_lte_http_parse(body, len, body_cap, metadata);
}

static void test_content_length(void)
{
	const char *wire = "HTTP/1.1 200 OK\r\nDate: Thu, 01 Jan 1970 00:00:00 GMT\r\n"
		"Content-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n"
		"{\"ok\":true}";
	char buf[TEST_CAPACITY];
	struct gl_lte_http_metadata meta;
	assert(parse_text(wire, &meta, buf, sizeof(buf)) == 0);
	assert(meta.status == 200 && meta.body_len == 11 && meta.retry_after_s == 0);
	assert(strcmp(buf, "{\"ok\":true}") == 0);
}

static void test_fragmented_content_length(void)
{
	const char *wire = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
	char buf[TEST_CAPACITY];
	struct gl_lte_http_metadata meta;
	for (size_t n = 1; n < strlen(wire); ++n) {
		memcpy(buf, wire, n);
		char before[TEST_CAPACITY];
		memcpy(before, buf, n);
		int rc = gl_lte_http_parse(buf, n, sizeof(buf), &meta);
		assert(rc == -EAGAIN);
		assert(memcmp(buf, before, n) == 0);
	}
	memcpy(buf, wire, strlen(wire));
	assert(gl_lte_http_parse(buf, strlen(wire), sizeof(buf), &meta) == 0);
	assert(strcmp(buf, "{\"ok\":true}") == 0);
}

static void test_chunked_cloudflare(void)
{
	const char *wire = "HTTP/1.1 200 OK\r\nDate: Thu, 01 Jan 1970 00:00:00 GMT\r\n"
		"Content-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n"
		"5\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
	char buf[TEST_CAPACITY];
	struct gl_lte_http_metadata meta;
	size_t len = strlen(wire);
	for (size_t n = 1; n < len; ++n) {
		memcpy(buf, wire, n);
		char before[TEST_CAPACITY];
		memcpy(before, buf, n);
		int rc = gl_lte_http_parse(buf, n, sizeof(buf), &meta);
		assert(rc == -EAGAIN);
		assert(memcmp(buf, before, n) == 0);
	}
	memcpy(buf, wire, len);
	assert(gl_lte_http_parse(buf, len, sizeof(buf), &meta) == 0);
	assert(meta.status == 200 && meta.body_len == 11);
	assert(strcmp(buf, "{\"ok\":true}") == 0);
}

static void test_retry_after_and_status(void)
{
	const char *wire = "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 999999\r\n"
		"Content-Length: 2\r\n\r\n{}";
	char buf[TEST_CAPACITY];
	struct gl_lte_http_metadata meta;
	assert(parse_text(wire, &meta, buf, sizeof(buf)) == 0);
	assert(meta.status == 503 && meta.retry_after_s == 1800 && meta.body_len == 2);
}

static void expect_error(const char *wire, int expected)
{
	char buf[TEST_CAPACITY];
	struct gl_lte_http_metadata meta;
	int rc = parse_text(wire, &meta, buf, sizeof(buf));
	assert(rc == expected);
}

static void test_invalid_and_truncated(void)
{
	expect_error("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n", -EBADMSG);
	expect_error("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n", -EBADMSG);
	expect_error("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", -EBADMSG);
	expect_error("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{", -EAGAIN);
	expect_error("HTTP/1.1 X00 OK\r\nContent-Length: 0\r\n\r\n", -EBADMSG);
	expect_error("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n0\r\n", -EAGAIN);
	expect_error("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\njunk", -EBADMSG);
}

int main(void)
{
	test_content_length();
	test_fragmented_content_length();
	test_chunked_cloudflare();
	test_retry_after_and_status();
	test_invalid_and_truncated();
	puts("lte_http_parser_test: ok");
	return 0;
}
