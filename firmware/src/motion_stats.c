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
