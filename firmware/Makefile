CC ?= cc
CFLAGS ?= -std=c11 -Wall -Wextra -Werror -pedantic
CMAKE ?= cmake
MBEDTLS_DIR ?= ../west-workspace/ncs-v3.2.0/modules/crypto/mbedtls
PSA_TEST_BUILD ?= build/secure-fota-psa-host
.PHONY: test test-fota-psa clean
test: core_test motion_stats_test motion_capture_test motion_capture_store_test telemetry_ack_test telemetry_queue_test lte_http_parser_test power_policy_test uplink_catchup_test cloud_usage_budget_test status_led_priority_test secure_fota_manifest_test
	./core_test
	./motion_stats_test
	./motion_capture_test
	./motion_capture_store_test
	./telemetry_ack_test
	./telemetry_queue_test
	./lte_http_parser_test
	./power_policy_test
	./uplink_catchup_test
	./cloud_usage_budget_test
	./status_led_priority_test
	./secure_fota_manifest_test
core_test: src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c include/geologkit_core.h
	$(CC) $(CFLAGS) -Iinclude src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c -lm -o $@
motion_stats_test: src/motion_stats.c tests/motion_stats_test.c include/geologkit_motion.h
	$(CC) $(CFLAGS) -Iinclude src/motion_stats.c tests/motion_stats_test.c -lm -o $@
motion_capture_test: src/motion_capture.c tests/motion_capture_test.c include/geologkit_capture.h
	$(CC) $(CFLAGS) -Iinclude src/motion_capture.c tests/motion_capture_test.c -o $@
motion_capture_store_test: src/motion_capture.c src/motion_capture_store.c tests/motion_capture_store_test.c include/geologkit_capture.h include/geologkit_capture_store.h
	$(CC) $(CFLAGS) -Iinclude src/motion_capture.c src/motion_capture_store.c tests/motion_capture_store_test.c -o $@
telemetry_ack_test: app/src/telemetry_ack.c app/src/telemetry_ack.h app/tests/telemetry_ack_test.c
	$(CC) $(CFLAGS) -Iapp/src app/src/telemetry_ack.c app/tests/telemetry_ack_test.c -o $@
telemetry_queue_test: app/src/telemetry_queue.c app/src/telemetry_queue.h tests/telemetry_queue_test.c tests/queue_mock/queue_mock.h
	$(CC) $(CFLAGS) -D_POSIX_C_SOURCE=200809L -pthread -Iapp/src -Itests/queue_mock app/src/telemetry_queue.c tests/telemetry_queue_test.c -o $@
lte_http_parser_test: app/src/lte_http_parser.c app/src/lte_http_parser.h app/tests/lte_http_parser_test.c
	$(CC) $(CFLAGS) -Iapp/src app/src/lte_http_parser.c app/tests/lte_http_parser_test.c -o $@
power_policy_test: app/src/power_policy.c app/src/power_policy.h app/src/pmic_observation.c app/src/pmic_observation.h include/geologkit_core.h tests/power_policy_test.c
	$(CC) $(CFLAGS) -Iinclude -Iapp/src app/src/power_policy.c app/src/pmic_observation.c tests/power_policy_test.c -lm -o $@
uplink_catchup_test: app/src/uplink_catchup.h tests/uplink_catchup_test.c
	$(CC) $(CFLAGS) -Iapp/src tests/uplink_catchup_test.c -o $@
cloud_usage_budget_test: app/src/cloud_usage_budget.c app/src/cloud_usage_budget.h app/src/gnss_assistance_policy.h tests/cloud_usage_budget_test.c
	$(CC) $(CFLAGS) -Iapp/src app/src/cloud_usage_budget.c tests/cloud_usage_budget_test.c -o $@
status_led_priority_test: app/src/status_led.h app/tests/status_led_priority_test.c
	$(CC) $(CFLAGS) -Iapp/src app/tests/status_led_priority_test.c -o $@
secure_fota_manifest_test: app/src/secure_fota_manifest.c app/src/secure_fota_manifest.h tests/secure_fota_manifest_test.c
	$(CC) $(CFLAGS) -Iapp/src app/src/secure_fota_manifest.c tests/secure_fota_manifest_test.c -o $@
test-fota-psa:
	$(CMAKE) -S "$(MBEDTLS_DIR)" -B "$(PSA_TEST_BUILD)" -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS="-I$(abspath $(MBEDTLS_DIR))/include/library"
	$(CMAKE) --build "$(PSA_TEST_BUILD)" --target mbedcrypto --parallel 4
	$(CC) $(CFLAGS) -Iapp/src -I"$(MBEDTLS_DIR)/include" app/src/secure_fota_psa.c tests/secure_fota_psa_test.c "$(PSA_TEST_BUILD)/library/libmbedcrypto.a" -o "$(PSA_TEST_BUILD)/secure_fota_psa_test"
	"$(PSA_TEST_BUILD)/secure_fota_psa_test"
clean:
	rm -f core_test motion_stats_test motion_capture_test motion_capture_store_test telemetry_ack_test telemetry_queue_test lte_http_parser_test power_policy_test uplink_catchup_test cloud_usage_budget_test status_led_priority_test secure_fota_manifest_test
