#ifndef GEOLOGKIT_LOCATION_FALLBACK_H
#define GEOLOGKIT_LOCATION_FALLBACK_H

#include <stdint.h>
#include <errno.h>
#include <zephyr/autoconf.h>

#include "geologkit_core.h"

/* Call once during startup, before LTE is put into normal mode. The ID must
 * identify a dedicated NVS flash area reserved for fallback budget metadata. */
#if defined(CONFIG_GEOLOGKIT_LOCATION_FALLBACK) && CONFIG_GEOLOGKIT_LOCATION_FALLBACK
int gl_location_fallback_init(uint8_t partition_id);

/* Perform at most one Wi-Fi + cellular nRF Cloud ground-fix request. Call only
 * after GNSS reports no-fix and while LTE is connected. The request is charged
 * durably before the SDK is invoked; uncertain failures consume the reservation. */
int gl_location_fallback_request(gl_location *location, const char *budget_attempt_id);
#else
static inline int gl_location_fallback_init(uint8_t partition_id)
{
	(void)partition_id;
	return -ENOTSUP;
}

static inline int gl_location_fallback_request(gl_location *location, const char *budget_attempt_id)
{
	if (location) *location = (gl_location){ .method = "groundfix", .status = "error" };
	(void)budget_attempt_id;
	return -ENOTSUP;
}
#endif

#endif
