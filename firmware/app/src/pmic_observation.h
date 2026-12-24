#ifndef GEOLOGKIT_PMIC_OBSERVATION_H
#define GEOLOGKIT_PMIC_OBSERVATION_H

#include "geologkit_core.h"
#include "power_policy.h"

#define GL_PMIC_SAMPLE_FAST_MS 1000U
#define GL_PMIC_SAMPLE_IDLE_MS 5000U

typedef struct {
    int64_t window_start_ms;
    int64_t last_ms;
    double last_current_ma;
    double weighted_current_ma_ms;
    uint32_t covered_ms;
    uint32_t sample_count;
    uint32_t slow_sample_count;
    bool last_valid;
} gl_pmic_observation;

uint32_t gl_pmic_sample_period_ms(bool stable_and_safe);
bool gl_pmic_motion_allows_slow_sampling(gl_power_motion_state motion_state,
    bool stationary_quiet_confirmed, bool activity_irq_available,
    bool speed_available, double speed_mps);
bool gl_pmic_sample_due(int64_t now_ms, int64_t last_ms, uint32_t period_ms);
void gl_pmic_observation_reset(gl_pmic_observation *window, int64_t now_ms);
void gl_pmic_observation_break(gl_pmic_observation *window);
void gl_pmic_observation_record(gl_pmic_observation *window, int64_t now_ms,
    uint32_t interval_ms, bool battery_current_valid, double current_ma);
void gl_pmic_observation_finish(gl_pmic_observation *window, int64_t now_ms, gl_power_data *power);

#endif
