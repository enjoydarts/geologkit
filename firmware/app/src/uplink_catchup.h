#ifndef GEOLOGKIT_UPLINK_CATCHUP_H
#define GEOLOGKIT_UPLINK_CATCHUP_H

#include <stdbool.h>
#include <stdint.h>

#define GL_UPLINK_NORMAL_INTERVAL_SECONDS 300u

/* The caller permits catch-up only for a production queue with backlog. */
static inline unsigned gl_uplink_catchup_limit(unsigned normal_limit, bool usb, bool battery_allowed)
{
    if (usb) return 12u;
    if (battery_allowed) return 6u;
    return normal_limit;
}

static inline uint32_t gl_uplink_catchup_interval(uint32_t policy_seconds, bool usb, bool battery_allowed)
{
    if (usb && policy_seconds == GL_UPLINK_NORMAL_INTERVAL_SECONDS) return 60u;
    if (!usb && battery_allowed && policy_seconds > 120u) return 120u;
    return policy_seconds;
}

#endif
