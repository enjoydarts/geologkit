#include "geologkit_motion.h"

#include <math.h>
#include <stddef.h>
#include <string.h>

int gl_motion_init(gl_motion_stats *stats, uint32_t max_samples,
                   uint64_t window_duration_ms, double nominal_odr_hz)
{
    if (stats == NULL || !isfinite(nominal_odr_hz) || nominal_odr_hz < 0.0) {
        return -1;
    }
    memset(stats, 0, sizeof(*stats));
    if (max_samples == 0u) {
        return -1;
    }
    stats->max_samples = max_samples > GL_MOTION_MAX_SAMPLES
                             ? GL_MOTION_MAX_SAMPLES : max_samples;
    stats->window_duration_ms = window_duration_ms;
    stats->nominal_odr_hz = nominal_odr_hz;
    return 0;
}

int gl_motion_add_xyz(gl_motion_stats *stats, uint64_t monotonic_ms,
                      const double xyz[3])
{
    double norm;
    uint32_t next_count;
    size_t axis;

    if (stats == NULL || xyz == NULL || stats->max_samples == 0u) {
        return -1;
    }
    if (stats->count >= stats->max_samples) {
        if (stats->drop_count < UINT32_MAX) stats->drop_count++;
        return -1;
    }
    if (stats->started && monotonic_ms <= stats->last_timestamp_ms) {
        if (stats->drop_count < UINT32_MAX) stats->drop_count++;
        return -1;
    }
    for (axis = 0; axis < 3u; axis++) {
        if (!isfinite(xyz[axis])) {
            if (stats->drop_count < UINT32_MAX) stats->drop_count++;
            return -1;
        }
    }
    norm = hypot(hypot(xyz[0], xyz[1]), xyz[2]);
    if (!isfinite(norm)) {
        if (stats->drop_count < UINT32_MAX) stats->drop_count++;
        return -1;
    }

    next_count = stats->count + 1u;
    for (axis = 0; axis < 3u; axis++) {
        double delta = xyz[axis] - stats->mean[axis];
        stats->mean[axis] += delta / (double)next_count;
        stats->m2[axis] += delta * (xyz[axis] - stats->mean[axis]);
        if (next_count == 1u || xyz[axis] < stats->min[axis]) stats->min[axis] = xyz[axis];
        if (next_count == 1u || xyz[axis] > stats->max[axis]) stats->max[axis] = xyz[axis];
    }
    {
        double delta = norm - stats->norm_mean;
        stats->norm_mean += delta / (double)next_count;
        stats->norm_m2 += delta * (norm - stats->norm_mean);
    }
    if (next_count == 1u || norm > stats->norm_peak) stats->norm_peak = norm;
    if (!stats->started) {
        stats->first_timestamp_ms = monotonic_ms;
        stats->started = true;
    }
    stats->last_timestamp_ms = monotonic_ms;
    stats->count = next_count;
    return 0;
}

int gl_motion_finish(const gl_motion_stats *stats, gl_motion_summary *summary)
{
    size_t axis;
    if (stats == NULL || summary == NULL) return -1;
    memset(summary, 0, sizeof(*summary));
    summary->sample_count = stats->count;
    summary->drop_count = stats->drop_count;
    summary->has_samples = stats->count > 0u;
    if (!summary->has_samples) return 0;

    summary->first_timestamp_ms = stats->first_timestamp_ms;
    summary->last_timestamp_ms = stats->last_timestamp_ms;
    for (axis = 0; axis < 3u; axis++) {
        summary->mean[axis] = stats->mean[axis];
        summary->min[axis] = stats->min[axis];
        summary->max[axis] = stats->max[axis];
        summary->population_variance[axis] = stats->m2[axis] / (double)stats->count;
    }
    summary->norm_mean = stats->norm_mean;
    summary->norm_peak = stats->norm_peak;
    if (stats->count > 1u && stats->last_timestamp_ms > stats->first_timestamp_ms) {
        summary->actual_odr_hz = ((double)(stats->count - 1u) * 1000.0) /
                                 (double)(stats->last_timestamp_ms - stats->first_timestamp_ms);
    }
    if (stats->window_duration_ms > 0u && stats->nominal_odr_hz > 0.0) {
        double expected = stats->nominal_odr_hz * ((double)stats->window_duration_ms / 1000.0);
        double coverage = 100.0 * (double)stats->count / expected;
        summary->coverage_pct = coverage > 100.0 ? 100.0 : coverage;
    }
    return 0;
}

void gl_motion_classifier_init(gl_motion_classifier *classifier)
{
    if (classifier != NULL) memset(classifier, 0, sizeof(*classifier));
}

static bool summary_valid_for_state(const gl_motion_summary *s,
                                    const gl_motion_context *c,
                                    double *dynamic_rms)
{
    double variance_sum = 0.0;
    if (!s || !c || !s->has_samples || s->sample_count < 8u ||
        c->window_start_ms >= c->window_end_ms ||
        c->window_end_ms - c->window_start_ms > 10000u ||
        s->last_timestamp_ms < s->first_timestamp_ms ||
        s->last_timestamp_ms - s->first_timestamp_ms < 2000u ||
        s->first_timestamp_ms < c->window_start_ms ||
        s->last_timestamp_ms > c->window_end_ms || s->drop_count > s->sample_count / 2u) return false;
    for (size_t i = 0; i < 3u; ++i) {
        if (!isfinite(s->population_variance[i]) || s->population_variance[i] < 0.0) return false;
        variance_sum += s->population_variance[i];
    }
    *dynamic_rms = sqrt(variance_sum);
    return isfinite(*dynamic_rms) && *dynamic_rms <= 200.0;
}

int gl_motion_classify_window(gl_motion_classifier *classifier,
                              const gl_motion_summary *summary,
                              const gl_motion_context *context,
                              gl_motion_decision *decision)
{
    double rms = 0.0;
    bool valid;
    gl_motion_state prior_state;
    if (!classifier || !summary || !context || !decision ||
        context->window_start_ms >= context->window_end_ms ||
        (classifier->last_window_end_ms && context->window_start_ms < classifier->last_window_end_ms)) return -1;
    memset(decision, 0, sizeof(*decision));
    prior_state = classifier->state;
    valid = summary_valid_for_state(summary, context, &rms);
    const bool gnss_usable = context->gnss_fresh && context->gnss_observed_ms > 0u &&
        context->gnss_observed_ms <= context->window_end_ms &&
        context->window_end_ms - context->gnss_observed_ms <= GL_MOTION_GNSS_MAX_AGE_MS &&
        isfinite(context->gnss_speed_mps) && context->gnss_speed_mps >= 0.0 &&
        context->gnss_speed_mps <= 100.0;
    decision->dynamic_rms_mps2 = valid ? rms : 0.0;
    /* Track sensor-only continuity separately from the public classifier
     * state, which intentionally still requires fresh GNSS evidence. */
    bool sensor_quiet = valid && rms <= 0.15 && !context->activity_triggered &&
        (!gnss_usable || context->gnss_speed_mps <= 0.30);
    if (!sensor_quiet || (classifier->last_window_end_ms != 0u &&
        context->window_start_ms > classifier->last_window_end_ms + 70000u)) {
        classifier->sensor_quiet_windows = 0u;
        classifier->sensor_quiet_since_ms = 0u;
        classifier->stationary_quiet_confirmed = false;
    }
    if (sensor_quiet) {
        if (classifier->sensor_quiet_windows == 0u) {
            classifier->sensor_quiet_since_ms = context->window_start_ms;
            classifier->sensor_quiet_windows = 1u;
        } else if (classifier->sensor_quiet_windows < UINT32_MAX) {
            classifier->sensor_quiet_windows++;
        }
        classifier->stationary_quiet_confirmed = classifier->sensor_quiet_windows >= 2u &&
            context->window_end_ms - classifier->sensor_quiet_since_ms >= 60000u;
    }
    if (valid && gnss_usable && context->gnss_speed_mps >= 1.0) {
        decision->emit_motion_started = classifier->state != GL_MOTION_MOVING;
        classifier->state = GL_MOTION_MOVING;
        classifier->quiet_windows = 0u;
        classifier->quiet_since_ms = 0u;
    } else if (valid && rms >= 0.70) {
        decision->emit_motion_started = classifier->state != GL_MOTION_MOVING;
        classifier->state = GL_MOTION_MOVING;
        classifier->quiet_windows = 0u;
        classifier->quiet_since_ms = 0u;
    } else if (valid && context->activity_triggered) {
        decision->emit_motion_started = classifier->state != GL_MOTION_MOVING;
        decision->activity_based = decision->emit_motion_started;
        classifier->state = GL_MOTION_MOVING;
        classifier->quiet_windows = 0u;
        classifier->quiet_since_ms = 0u;
    } else if (valid && gnss_usable && context->gnss_speed_mps <= 0.30 && rms <= 0.15 &&
               context->gnss_observed_ms > classifier->last_quiet_gnss_ms) {
        classifier->last_quiet_gnss_ms = context->gnss_observed_ms;
        if (classifier->quiet_windows == 0u ||
            context->window_start_ms > classifier->last_window_end_ms + 120000u) {
            classifier->quiet_since_ms = context->window_start_ms;
            classifier->quiet_windows = 1u;
        } else if (classifier->quiet_windows < UINT32_MAX) {
            classifier->quiet_windows++;
        }
        if (classifier->quiet_windows >= 2u &&
            context->window_end_ms - classifier->quiet_since_ms >= 60000u) {
            decision->emit_stationary_candidate = classifier->state != GL_MOTION_STATIONARY;
            classifier->state = GL_MOTION_STATIONARY;
        } else {
            classifier->state = GL_MOTION_UNKNOWN;
        }
    } else {
        classifier->quiet_windows = 0u;
        classifier->quiet_since_ms = 0u;
        classifier->state = GL_MOTION_UNKNOWN;
    }
    decision->quiet_motion = valid && rms <= 0.15 && !context->activity_triggered &&
        (!gnss_usable || context->gnss_speed_mps <= 0.30);
    decision->stationary_quiet_confirmed = classifier->stationary_quiet_confirmed;
    if (classifier->stationary_quiet_confirmed) {
        uint64_t duration_ms = context->window_end_ms - classifier->sensor_quiet_since_ms;
        decision->stationary_quiet_duration_s = duration_ms / 1000u > UINT32_MAX
            ? UINT32_MAX : (uint32_t)(duration_ms / 1000u);
    }
    if (valid && summary->norm_peak >= 19.6133 &&
        (!classifier->has_shock || context->window_end_ms >= classifier->last_shock_ms + 10000u)) {
        decision->emit_high_accel = true;
        classifier->last_shock_ms = context->window_end_ms;
        classifier->has_shock = true;
    }
    decision->state_changed = classifier->state != prior_state;
    decision->state = classifier->state;
    classifier->last_window_end_ms = context->window_end_ms;
    return 0;
}

int gl_motion_calibrate_six_face(const gl_motion_summary faces[6],
                                 gl_motion_six_face_calibration *candidate)
{
    const double gravity = 9.80665;
    double positive[3] = {0.0, 0.0, 0.0};
    double negative[3] = {0.0, 0.0, 0.0};
    bool have_positive[3] = {false, false, false};
    bool have_negative[3] = {false, false, false};
    gl_motion_six_face_calibration result = {0};

    if (faces == NULL || candidate == NULL) return -1;
    for (size_t face = 0; face < 6u; ++face) {
        const gl_motion_summary *s = &faces[face];
        if (!s->has_samples || s->sample_count < 10u ||
            s->drop_count > s->sample_count / 4u ||
            s->last_timestamp_ms < s->first_timestamp_ms ||
            s->last_timestamp_ms - s->first_timestamp_ms < 2000u) return -1;

        double norm = hypot(hypot(s->mean[0], s->mean[1]), s->mean[2]);
        size_t dominant_axis = 0u;
        double dominant = fabs(s->mean[0]);
        for (size_t axis = 0; axis < 3u; ++axis) {
            if (!isfinite(s->mean[axis]) || !isfinite(s->population_variance[axis]) ||
                s->population_variance[axis] < 0.0 ||
                s->population_variance[axis] > 0.50) return -1;
            if (fabs(s->mean[axis]) > dominant) {
                dominant = fabs(s->mean[axis]);
                dominant_axis = axis;
            }
        }
        if (!isfinite(norm) || norm < gravity * 0.75 || norm > gravity * 1.25 ||
            dominant < gravity * 0.75 || dominant / norm < 0.80) return -1;

        bool is_positive = s->mean[dominant_axis] > 0.0;
        bool *seen = is_positive ? &have_positive[dominant_axis] : &have_negative[dominant_axis];
        double *value = is_positive ? &positive[dominant_axis] : &negative[dominant_axis];
        if (*seen) return -1;
        *seen = true;
        *value = s->mean[dominant_axis];
        result.samples_per_face[face] = s->sample_count;
    }

    for (size_t axis = 0; axis < 3u; ++axis) {
        double span = positive[axis] - negative[axis];
        if (!have_positive[axis] || !have_negative[axis] ||
            !isfinite(span) || span < 2.0 * gravity * 0.75 || span > 2.0 * gravity * 1.25) {
            return -1;
        }
        result.bias_mps2[axis] = (positive[axis] + negative[axis]) * 0.5;
        result.scale[axis] = (2.0 * gravity) / span;
        if (!isfinite(result.bias_mps2[axis]) || !isfinite(result.scale[axis])) return -1;
    }
    *candidate = result;
    return 0;
}
