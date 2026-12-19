#include "telemetry_ack.h"

#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

typedef struct { const char *p; const char *end; } parser;

static void ws(parser *p) { while (p->p < p->end && (*p->p == ' ' || *p->p == '\n' || *p->p == '\r' || *p->p == '\t')) ++p->p; }
static bool take(parser *p, char c) { ws(p); if (p->p == p->end || *p->p != c) return false; ++p->p; return true; }

/* ACK identifiers are generated as plain ASCII tokens. Rejecting escapes keeps
 * comparison byte-exact and avoids accepting alternate spellings of IDs. */
static bool string(parser *p, char *out, size_t cap)
{
	ws(p);
	if (p->p == p->end || *p->p++ != '"') return false;
	size_t n = 0;
	while (p->p < p->end && *p->p != '"') {
		unsigned char c = (unsigned char)*p->p++;
		if (c < 0x21 || c > 0x7e || c == '\\' || n + 1 >= cap) return false;
		out[n++] = (char)c;
	}
	if (p->p == p->end) return false;
	++p->p;
	out[n] = '\0';
	return n != 0;
}

static bool number(parser *p, uint64_t *value)
{
	ws(p);
	if (p->p == p->end || *p->p < '0' || *p->p > '9') return false;
	uint64_t n = 0;
	if (*p->p == '0' && p->p + 1 < p->end && p->p[1] >= '0' && p->p[1] <= '9') return false;
	while (p->p < p->end && *p->p >= '0' && *p->p <= '9') {
		unsigned d = (unsigned)(*p->p++ - '0');
		if (n > (UINT64_MAX - d) / 10) return false;
		n = n * 10 + d;
	}
	*value = n;
	return true;
}

static int id_list(parser *p, const char *const *expected, size_t expected_count,
		   bool seen[GL_ACK_MAX_RECORDS], size_t *count)
{
	if (!take(p, '[')) return -EBADMSG;
	*count = 0;
	ws(p);
	if (take(p, ']')) return 0;
	for (;;) {
		char id[GL_ACK_ID_MAX + 1];
		if (*count == GL_ACK_MAX_RECORDS || !string(p, id, sizeof(id))) return -EBADMSG;
		size_t match = expected_count;
		for (size_t i = 0; i < expected_count; ++i) {
			if (strcmp(id, expected[i]) == 0) { match = i; break; }
		}
		if (match == expected_count || seen[match]) return -EBADMSG;
		seen[match] = true;
		++*count;
		ws(p);
		if (take(p, ']')) return 0;
		if (!take(p, ',')) return -EBADMSG;
	}
}

int gl_telemetry_ack_validate(const char *json, size_t json_len,
			      const char *batch_id,
			      const char *const *record_ids, size_t record_count,
			      uint64_t *server_time_ms)
{
	if (!json || !json_len || !batch_id || !*batch_id || !record_ids ||
	    !record_count || record_count > GL_ACK_MAX_RECORDS) return -EINVAL;
	for (size_t i = 0; i < record_count; ++i) {
		if (!record_ids[i] || !*record_ids[i] || strlen(record_ids[i]) > GL_ACK_ID_MAX) return -EINVAL;
		for (size_t j = 0; j < i; ++j) if (strcmp(record_ids[i], record_ids[j]) == 0) return -EINVAL;
	}
	parser p = { json, json + json_len };
	char echoed_batch[GL_ACK_ID_MAX + 1] = {0};
	bool seen[GL_ACK_MAX_RECORDS] = {0};
	size_t accepted_n = 0, duplicates_n = 0;
	bool have_version = false, have_batch = false, have_accepted = false, have_duplicates = false;
	bool have_server_time = false;
	uint64_t version = 0, parsed_server_time = 0;
	if (!take(&p, '{')) return -EBADMSG;
	ws(&p);
	if (take(&p, '}')) return -EBADMSG;
	for (;;) {
		char key[32];
		if (!string(&p, key, sizeof(key)) || !take(&p, ':')) return -EBADMSG;
		if (strcmp(key, "schema_version") == 0) {
			if (have_version || !number(&p, &version)) return -EBADMSG;
			have_version = true;
		} else if (strcmp(key, "batch_id") == 0) {
			if (have_batch || !string(&p, echoed_batch, sizeof(echoed_batch))) return -EBADMSG;
			have_batch = true;
		} else if (strcmp(key, "accepted") == 0) {
			if (have_accepted || id_list(&p, record_ids, record_count, seen, &accepted_n)) return -EBADMSG;
			have_accepted = true;
		} else if (strcmp(key, "duplicates") == 0) {
			if (have_duplicates || id_list(&p, record_ids, record_count, seen, &duplicates_n)) return -EBADMSG;
			have_duplicates = true;
		} else if (strcmp(key, "server_time_ms") == 0) {
			if (have_server_time || !number(&p, &parsed_server_time)) return -EBADMSG;
			have_server_time = true;
		} else {
			return -EBADMSG;
		}
		ws(&p);
		if (take(&p, '}')) break;
		if (!take(&p, ',')) return -EBADMSG;
	}
	ws(&p);
	if (p.p != p.end || !have_version || version != 1 || !have_batch ||
	    strcmp(echoed_batch, batch_id) != 0 || !have_accepted || !have_duplicates ||
	    accepted_n + duplicates_n != record_count) return -EBADMSG;
	if (server_time_ms) *server_time_ms = have_server_time ? parsed_server_time : 0;
	return 0;
}
