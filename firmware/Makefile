CC ?= cc
CFLAGS ?= -std=c11 -Wall -Wextra -Werror -pedantic
.PHONY: test clean
test: core_test motion_stats_test motion_capture_test
	./core_test
	./motion_stats_test
	./motion_capture_test
core_test: src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c include/geologkit_core.h
	$(CC) $(CFLAGS) -Iinclude src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c -o $@
motion_stats_test: src/motion_stats.c tests/motion_stats_test.c include/geologkit_motion.h
	$(CC) $(CFLAGS) -Iinclude src/motion_stats.c tests/motion_stats_test.c -lm -o $@
motion_capture_test: src/motion_capture.c tests/motion_capture_test.c include/geologkit_capture.h
	$(CC) $(CFLAGS) -Iinclude src/motion_capture.c tests/motion_capture_test.c -o $@
clean:
	rm -f core_test motion_stats_test motion_capture_test
