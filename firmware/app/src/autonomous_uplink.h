#ifndef GEOLOGKIT_AUTONOMOUS_UPLINK_H
#define GEOLOGKIT_AUTONOMOUS_UPLINK_H

#include <stddef.h>
#include <stdint.h>
#include "geologkit_core.h"

#define GL_AUTONOMOUS_RUN_ID_SIZE 64

int gl_autonomous_init(uint64_t boot_nonce);
bool gl_autonomous_modem_ready(void);
#if defined(CONFIG_GEOLOGKIT_PMIC_ADAPTIVE_SAMPLING)
/* True until modem state is known idle and while a radio/FOTA/assistance
 * operation may be using the modem. */
bool gl_autonomous_power_sensitive_work_active(void);
#endif
void gl_autonomous_note_health_ready(bool ready);
int gl_autonomous_enqueue(uint64_t boot_nonce, uint32_t first_sequence,
                          size_t record_count, const char *payload, size_t payload_len,
                          const char *run_id);
void gl_autonomous_observation(gl_observation_time *time, char run_id[GL_AUTONOMOUS_RUN_ID_SIZE]);
/* Correct the SDK UTC clock from an already validated GNSS UTC timestamp. */
int gl_autonomous_time_sync_gnss(uint64_t utc_ms);
void gl_autonomous_queue_health(gl_health *health);
/* The optional power policy can suspend new uplinks while preserving the queue. */
void gl_autonomous_set_power_policy(uint32_t upload_interval_seconds, bool upload_allowed,
                                    bool usb_powered, bool allow_battery_catchup,
                                    bool long_stationary);
/* Feed the latest GNSS observation into the optional ground-fix decision. */
void gl_autonomous_note_gnss_result(bool valid);
bool gl_autonomous_take_groundfix(gl_location *location);

#endif
