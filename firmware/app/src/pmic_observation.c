#include "pmic_observation.h"

#include <math.h>

uint32_t gl_pmic_sample_period_ms(bool stable_and_safe)
{
    return stable_and_safe ? GL_PMIC_SAMPLE_IDLE_MS : GL_PMIC_SAMPLE_FAST_MS;
}

bool gl_pmic_motion_allows_slow_sampling(gl_power_motion_state motion_state,
    bool stationary_quiet_confirmed, bool activity_irq_available,
    bool speed_available, double speed_mps)
{
    if (!stationary_quiet_confirmed || !activity_irq_available ||
        motion_state == GL_POWER_MOTION_MOVING) return false;
    return !speed_available || (isfinite(speed_mps) && speed_mps >= 0.0 && speed_mps <= 0.30);
}

bool gl_pmic_sample_due(int64_t now_ms, int64_t last_ms, uint32_t period_ms)
{
    return last_ms < 0 || now_ms < last_ms || now_ms - last_ms >= period_ms;
}

void gl_pmic_observation_reset(gl_pmic_observation *window, int64_t now_ms)
{
    *window = (gl_pmic_observation){ .window_start_ms = now_ms, .last_ms = -1 };
}

void gl_pmic_observation_break(gl_pmic_observation *window)
{
    window->last_valid = false;
}

void gl_pmic_observation_record(gl_pmic_observation *window, int64_t now_ms,
    uint32_t interval_ms, bool battery_current_valid, double current_ma)
{
    if (now_ms < 0) return;
    if (now_ms < window->window_start_ms || (window->last_ms >= 0 && now_ms < window->last_ms)) {
        gl_pmic_observation_reset(window, now_ms);
    }
    if (now_ms == window->last_ms) {
        if (!battery_current_valid) gl_pmic_observation_break(window);
        return;
    }
    const bool valid = battery_current_valid && isfinite(current_ma) &&
        current_ma >= 0.0 && current_ma <= 10000.0;
    if (valid) {
        if (window->sample_count < 100000) ++window->sample_count;
        if (interval_ms == GL_PMIC_SAMPLE_IDLE_MS && window->slow_sample_count < window->sample_count) {
            ++window->slow_sample_count;
        }
        if (window->last_valid) {
            const uint64_t elapsed_ms = (uint64_t)(now_ms - window->last_ms);
            /* Reject missed observations; allow the same one-second slack
             * used by the fixed-cadence source observer. */
            if (elapsed_ms <= (uint64_t)interval_ms + GL_PMIC_SAMPLE_FAST_MS &&
                elapsed_ms <= UINT32_MAX - window->covered_ms) {
                window->covered_ms += (uint32_t)elapsed_ms;
                window->weighted_current_ma_ms += (window->last_current_ma + current_ma) *
                    0.5 * (double)elapsed_ms;
            }
        }
    }
    window->last_ms = now_ms;
    window->last_valid = valid;
    window->last_current_ma = current_ma;
}

void gl_pmic_observation_finish(gl_pmic_observation *window, int64_t now_ms, gl_power_data *power)
{
    power->pmic_sampling = (gl_pmic_sampling_data){0};
    const uint64_t elapsed_ms = now_ms > window->window_start_ms
        ? (uint64_t)(now_ms - window->window_start_ms) : 0;
    if (elapsed_ms <= UINT32_MAX && (window->last_ms < 0 || window->last_ms <= now_ms)) {
        power->pmic_sampling = (gl_pmic_sampling_data) {
            .window_ms = (uint32_t)elapsed_ms,
            .covered_ms = window->covered_ms,
            .sample_count = window->sample_count,
            .slow_sample_count = window->slow_sample_count,
            .estimated_current_ma = window->covered_ms
                ? window->weighted_current_ma_ms / window->covered_ms : 0.0,
            .enabled = true,
        };
    }
    power->has_battery_current_ma = false;
    power->has_current_sample_count = false;
    power->has_current_coverage_ratio = false;
    power->has_elapsed_battery_only_s = false;
    gl_pmic_observation_reset(window, now_ms);
}
