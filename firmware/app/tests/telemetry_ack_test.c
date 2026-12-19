#include "../src/telemetry_ack.h"

#include <assert.h>
#include <string.h>

static int check(const char *json, const char *batch, const char *const *ids, size_t count,
		 uint64_t *server_time_ms)
{
	return gl_telemetry_ack_validate(json, strlen(json), batch, ids, count, server_time_ms);
}

int main(void)
{
	const char *ids[] = { "a-1", "b-2", "c-3" };
	const char *valid = "{\"schema_version\":1,\"batch_id\":\"batch-1\","
		"\"accepted\":[\"a-1\",\"c-3\"],\"duplicates\":[\"b-2\"],"
		"\"server_time_ms\":42}";
	uint64_t time = 0;
	assert(check(valid, "batch-1", ids, 3, &time) == 0 && time == 42);
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"b-2\",\"c-3\"],\"duplicates\":[]}", "batch-1", ids, 3, &time) == 0 && time == 0);
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[],\"duplicates\":[\"a-1\",\"b-2\",\"c-3\"]}", "batch-1", ids, 3, NULL) == 0);
	assert(check("{\"schema_version\":1,\"batch_id\":\"other\",\"accepted\":[\"a-1\",\"c-3\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	assert(check("{\"schema_version\":2,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"c-3\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"x\",\"c-3\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"a-1\",\"c-3\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"b-2\",\"c-3\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	assert(check("{\"schema_version\":1,\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"c-3\"],\"duplicates\":[\"b-2\"]}", "batch-1", ids, 3, NULL) != 0);
	time = 99;
	assert(gl_telemetry_ack_validate(valid, strlen(valid) - 1, "batch-1", ids, 3, &time) != 0 && time == 99);
	const char *duplicate_ids[] = { "a-1", "a-1" };
	assert(check("{\"schema_version\":1,\"batch_id\":\"batch-1\",\"accepted\":[\"a-1\",\"a-1\"],\"duplicates\":[]}", "batch-1", duplicate_ids, 2, NULL) != 0);
	return 0;
}
