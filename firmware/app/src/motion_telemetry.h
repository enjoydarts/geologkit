#ifndef GEOLOGKIT_MOTION_TELEMETRY_H
#define GEOLOGKIT_MOTION_TELEMETRY_H

#include <stdbool.h>
#include <stdint.h>
#include "geologkit_motion.h"
#include "geologkit_core.h"

typedef struct {
    gl_motion_state state;
    uint64_t observed_monotonic_ms;
    bool gnss_speed_fresh;
    bool quiet_motion;
    bool activity_irq_available;
} gl_motion_state_snapshot_data;

void gl_motion_telemetry_start(const gl_batch_encoder *encoder);
/* Returns false and reports UNKNOWN for absent or >70s old observations. */
bool gl_motion_state_snapshot(gl_motion_state_snapshot_data *snapshot);

#endif
