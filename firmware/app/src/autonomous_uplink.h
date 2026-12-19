#ifndef GEOLOGKIT_AUTONOMOUS_UPLINK_H
#define GEOLOGKIT_AUTONOMOUS_UPLINK_H

#include <stddef.h>
#include <stdint.h>
#include "geologkit_core.h"

#define GL_AUTONOMOUS_RUN_ID_SIZE 64

int gl_autonomous_init(void);
bool gl_autonomous_modem_ready(void);
int gl_autonomous_enqueue(uint64_t boot_nonce, uint32_t first_sequence,
                          size_t record_count, const char *payload, size_t payload_len,
                          const char *run_id);
void gl_autonomous_observation(gl_observation_time *time, char run_id[GL_AUTONOMOUS_RUN_ID_SIZE]);
void gl_autonomous_queue_health(gl_health *health);

#endif
