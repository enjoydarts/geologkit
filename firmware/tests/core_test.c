#include "geologkit_core.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
static void test_telemetry(bool fixture_only) {
 gl_batch_encoder encoder = { .boot_nonce = UINT64_C(0xdecade1234567890), .sequence = 7, .firmware_version = "0.1.0" };
 gl_observation_time time = { .monotonic_ms = 10, .timestamp_known = false, .time_quality = "unknown" };
 gl_location location = { .latitude = -32.1234567, .longitude = 0, .accuracy_m = 8, .has_accuracy = true, .method = "gnss", .status = "ok" };
 gl_environment environment = { .temperature_c = 0, .humidity_pct = 0, .pressure_hpa = 1013.25, .has_temperature = true, .has_pressure = true, .status = "partial" };
 gl_health health = { .battery_pct = 0, .has_battery_pct = true };
 char json[1024]; size_t length;
 assert(gl_encode_batch(&encoder, &time, &location, &environment, &health, json, 10, &length) != 0);
 assert(length == 0 && encoder.sequence == 7 && json[0] == '\0');
 assert(gl_encode_batch(&encoder, &time, &location, &environment, &health, json, sizeof json, &length) == 0);
 assert(length == strlen(json) && encoder.sequence == 10);
 assert(strstr(json, "decade1234567890-7") && strstr(json, "decade1234567890-8") && strstr(json, "decade1234567890-9"));
 assert(strstr(json, "\"observed_at_ms\":null") && strstr(json, "\"temperature_c\":0.000"));
 assert(strstr(json, "\"lat\":-32.1234567") && strstr(json, "\"humidity_pct\":null"));
 if (fixture_only) { puts(json); return; }
 location.latitude = 100;
 assert(gl_encode_batch(&encoder, &time, &location, NULL, NULL, json, sizeof json, &length) != 0);
 assert(encoder.sequence == 10);
 location.status = "timeout";
 assert(gl_encode_batch(&encoder, &time, &location, NULL, NULL, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"lat\":null") && strstr(json, "\"lon\":null"));
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(!strstr(json, "\"charging\":"));
 health.has_charging = true;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"charging\":false"));
 health.charging = true;
 health.has_queue_pending = true;
 health.queue_pending = 4;
 health.has_queue_dropped_total = true;
 health.queue_dropped_total = 2;
 time.test_run_id = "trial-123";
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"charging\":true"));
 assert(strstr(json, "\"test_run_id\":\"trial-123\""));
 assert(strstr(json, "\"queue_pending\":4") && strstr(json, "\"queue_dropped_total\":2"));
}
int main(int argc, char **argv) {
 if (argc == 2 && strcmp(argv[1], "--fixture") == 0) { test_telemetry(true); return 0; }
 test_telemetry(false);
 gl_test_budget b; assert(!gl_budget_start(&b, 0, 1000000, false));
 assert(gl_budget_start(&b, 100, 1000, true)); assert(gl_budget_charge(&b, 200, 300));
 assert(b.used_bytes == 600); assert(!gl_budget_charge(&b, 500, 0)); assert(!b.active);
 assert(gl_profile_may_attach(GL_PROFILE_SORACOM, GL_PROFILE_SORACOM, true, false));
 assert(!gl_profile_may_attach(GL_PROFILE_ONOMONDO, GL_PROFILE_ONOMONDO, true, false));
 assert(gl_profile_may_attach(GL_PROFILE_ONOMONDO, GL_PROFILE_ONOMONDO, true, true));
 assert(gl_profile_may_attach(GL_PROFILE_ONOMONDO_PRODUCTION, GL_PROFILE_ONOMONDO_PRODUCTION, true, false));
 assert(!gl_profile_may_attach(GL_PROFILE_ONOMONDO_PRODUCTION, GL_PROFILE_ONOMONDO, true, true));
 assert(!gl_profile_may_attach(GL_PROFILE_SORACOM, GL_PROFILE_ONOMONDO, true, true));
 const char *ids[] = { "a", "b" }; assert(gl_record_acknowledged("b", ids, 2)); assert(!gl_record_acknowledged("c", ids, 2));
 const char *queue = "/tmp/geologkit-queue-test.log";
 remove(queue);
 assert(gl_queue_append(queue, "record-1", "payload") == 0);
 FILE *f = fopen(queue, "a"); assert(f); fputs("P\ttorn", f); fclose(f);
 assert(gl_queue_recover(queue) == 0);
 char pending[256]; size_t pending_len = gl_queue_pending(queue, pending, sizeof pending);
 assert(pending_len == strlen("record-1\n")); assert(strcmp(pending, "record-1\n") == 0);
 assert(gl_queue_append(queue, "record-2", "payload") == 0);
 assert(gl_queue_ack(queue, "record-1") == 0);
 pending_len = gl_queue_pending(queue, pending, sizeof pending);
 assert(pending_len == strlen("record-2\n")); assert(strcmp(pending, "record-2\n") == 0);
 remove(queue);
 assert(gl_queue_append(queue, "crc-record", "payload") == 0);
 f = fopen(queue, "r+"); assert(f); assert(fseek(f, 10, SEEK_SET) == 0); fputc('X', f); fclose(f);
 assert(gl_queue_recover(queue) != 0);
 assert(gl_queue_pending(queue, pending, sizeof pending) == 0);
 remove(queue);
 return 0;
}
