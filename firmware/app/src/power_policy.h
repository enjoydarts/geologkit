#ifndef GEOLOGKIT_POWER_POLICY_H
#define GEOLOGKIT_POWER_POLICY_H

#include <stdbool.h>
#include <stdint.h>

typedef enum {
	GL_POWER_MOTION_UNKNOWN = 0,
	GL_POWER_MOTION_MOVING = 1,
	GL_POWER_MOTION_STATIONARY = 2,
} gl_power_motion_state;

typedef struct {
	bool automatic_enabled;
	const char *requested_mode;
	bool soc_known;
	double soc_pct;
	bool usb_powered;
	uint64_t monotonic_ms;
	bool motion_fresh;
	bool quiet_motion;
	bool activity_irq_available;
	bool controlled_stationary_sleep;
	bool gnss_fresh;
	gl_power_motion_state motion_state;
	uint32_t motion_age_s;
	uint32_t stationary_duration_s;
	bool high_accuracy_expired;
} gl_power_policy_input;

typedef struct {
	uint8_t stage; /* 0 normal, 1 low, 2 critical */
	uint8_t low_count;
	uint8_t critical_count;
	uint8_t recovery_count;
	uint8_t warning_count;
	uint8_t warning_recovery_count;
	bool warning_active;
	bool usb_seen;
	uint64_t usb_since_ms;
} gl_power_policy_state;

typedef struct {
	const char *requested_mode;
	const char *effective_mode;
	const char *mode_reason;
	uint32_t gnss_interval_s;
	uint32_t environment_interval_s;
	uint32_t upload_interval_s;
	bool warning_active;
	bool critical;
	bool upload_allowed;
	bool gnss_allowed;
	bool automatic_override;
} gl_power_policy_result;

/* Pure scheduler/protection decision. Three consecutive known SOC samples are
 * required at a threshold and at its +5pp recovery threshold. Automatic mode
 * is opt-in; unknown SOC never creates a low-battery state. Automatic stationary
 * requires confirmed motion and GNSS. An intentional GNSS stop can retain its
 * cadence only while valid quiet motion and activity IRQ wake remain available. */
int gl_power_policy_update(gl_power_policy_state *state,
			   const gl_power_policy_input *input,
			   gl_power_policy_result *result);

#endif
