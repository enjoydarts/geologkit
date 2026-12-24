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
	bool soc_sample_reused;
	double soc_pct;
	bool usb_powered;
	uint64_t monotonic_ms;
	bool motion_fresh;
	bool quiet_motion;
	bool stationary_quiet_confirmed;
	uint32_t quiet_duration_s;
	bool activity_irq_available;
	bool controlled_stationary_sleep;
	bool gnss_fresh;
	gl_power_motion_state motion_state;
	uint32_t motion_age_s;
	uint32_t stationary_duration_s;
	bool speed_available;
	double speed_mps;
	uint64_t speed_observed_ms;
	bool high_accuracy_expired;
	uint32_t adaptive_stationary_gps_interval_s;
	uint32_t adaptive_walking_gps_interval_s;
	uint32_t adaptive_cycling_gps_interval_s;
	uint32_t adaptive_vehicle_gps_interval_s;
	uint32_t adaptive_long_stationary_after_s;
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
	const char *motion_candidate_mode;
	const char *motion_committed_mode;
	uint64_t motion_last_observed_ms;
	uint64_t vehicle_last_speed_ms;
	uint8_t motion_candidate_count;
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
 * uses confirmed accelerometer quiet windows and activity IRQ wake; GNSS speed
 * selects movement cadence when fresh and unambiguous. A confirmed vehicle
 * class tolerates a bounded speed gap while motion evidence is still fresh. */
int gl_power_policy_update(gl_power_policy_state *state,
			   const gl_power_policy_input *input,
			   gl_power_policy_result *result);

/* Select GNSS performance duty cycling for known battery-powered movement. */
bool gl_power_gnss_duty_cycling_enabled(const gl_power_policy_result *result,
					 bool battery_powered);

#endif
