CC ?= cc
CFLAGS ?= -std=c11 -Wall -Wextra -Werror -pedantic
.PHONY: test clean
test: core_test motion_stats_test motion_capture_test telemetry_ack_test lte_http_parser_test
	./core_test
	./motion_stats_test
	./motion_capture_test
	./telemetry_ack_test
	./lte_http_parser_test
core_test: src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c include/geologkit_core.h
	$(CC) $(CFLAGS) -Iinclude src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c -o $@
motion_stats_test: src/motion_stats.c tests/motion_stats_test.c include/geologkit_motion.h
	$(CC) $(CFLAGS) -Iinclude src/motion_stats.c tests/motion_stats_test.c -lm -o $@
motion_capture_test: src/motion_capture.c tests/motion_capture_test.c include/geologkit_capture.h
	$(CC) $(CFLAGS) -Iinclude src/motion_capture.c tests/motion_capture_test.c -o $@
telemetry_ack_test: app/src/telemetry_ack.c app/src/telemetry_ack.h app/tests/telemetry_ack_test.c
	$(CC) $(CFLAGS) -Iapp/src app/src/telemetry_ack.c app/tests/telemetry_ack_test.c -o $@
lte_http_parser_test: app/src/lte_http_parser.c app/src/lte_http_parser.h app/tests/lte_http_parser_test.c
	$(CC) $(CFLAGS) -Iapp/src app/src/lte_http_parser.c app/tests/lte_http_parser_test.c -o $@
clean:
	rm -f core_test motion_stats_test motion_capture_test telemetry_ack_test lte_http_parser_test
