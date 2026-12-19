#ifndef GEOLOGKIT_POWER_POLICY_H
#define GEOLOGKIT_POWER_POLICY_H

#include <stdbool.h>
#include <stdint.h>

typedef struct {
	bool automatic_enabled;
	const char *requested_mode;
	bool soc_known;
	double soc_pct;
} gl_power_policy_input;

typedef struct {
	uint8_t stage; /* 0 normal, 1 low, 2 critical */
	uint8_t low_count;
	uint8_t critical_count;
	uint8_t recovery_count;
	uint8_t warning_count;
	uint8_t warning_recovery_count;
	bool warning_active;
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
 * is opt-in; unknown SOC never creates a low-battery state. */
int gl_power_policy_update(gl_power_policy_state *state,
			   const gl_power_policy_input *input,
			   gl_power_policy_result *result);

#endif
