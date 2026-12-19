CC ?= cc
CFLAGS ?= -std=c11 -Wall -Wextra -Werror -pedantic
.PHONY: test clean
test: core_test
	./core_test
core_test: src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c include/geologkit_core.h
	$(CC) $(CFLAGS) -Iinclude src/geologkit_core.c src/host_queue.c src/telemetry.c tests/core_test.c -o $@
clean:
	rm -f core_test
