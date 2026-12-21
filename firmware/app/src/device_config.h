#ifndef GEOLOGKIT_DEVICE_CONFIG_H
#define GEOLOGKIT_DEVICE_CONFIG_H

#include <stdbool.h>
#include <stdint.h>

#include "lte_transport.h"
#include "provision.h"

struct gl_device_config {
	uint32_t version;
	bool automatic_enabled;
	char mode[20];
	uint32_t gps_interval_s;
	uint32_t env_interval_s;
	uint32_t upload_interval_s;
	uint32_t fallback_cooldown_s;
	uint32_t daily_fallback_budget;
	uint32_t monthly_fallback_budget;
	uint32_t adaptive_stationary_gps_interval_s;
	uint32_t adaptive_walking_gps_interval_s;
	uint32_t adaptive_cycling_gps_interval_s;
	uint32_t adaptive_vehicle_gps_interval_s;
	uint32_t adaptive_long_stationary_after_s;
	uint64_t high_accuracy_until_ms;
	uint32_t desired_version;
	uint32_t applied_version;
};

int gl_device_config_init(void);
void gl_device_config_get(struct gl_device_config *config);
int gl_device_config_remote_sync(const struct gl_provision_snapshot *provision,
				 struct gl_lte_response *response, uint64_t boot_id);

#endif
