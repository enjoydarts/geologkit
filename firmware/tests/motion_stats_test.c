#include "geologkit_motion.h"

#include <assert.h>
#include <math.h>
#include <stddef.h>
#include <stdio.h>

static void test_empty(void)
{
    gl_motion_stats stats;
    gl_motion_summary out;
    assert(gl_motion_init(&stats, 8u, 1000u, 10.0) == 0);
    assert(gl_motion_finish(&stats, &out) == 0);
    assert(!out.has_samples && out.sample_count == 0u && out.drop_count == 0u);
}

static void test_aggregation_and_odr(void)
{
    gl_motion_stats stats;
    gl_motion_summary out;
    const double a[] = {1.0, 0.0, 0.0};
    const double b[] = {3.0, 0.0, 0.0};
    const double c[] = {5.0, 0.0, 0.0};
    assert(gl_motion_init(&stats, 8u, 1000u, 4.0) == 0);
    assert(gl_motion_add_xyz(&stats, 100u, a) == 0);
    assert(gl_motion_add_xyz(&stats, 350u, b) == 0);
    assert(gl_motion_add_xyz(&stats, 600u, c) == 0);
    assert(gl_motion_finish(&stats, &out) == 0);
    assert(out.has_samples && out.sample_count == 3u);
    assert(fabs(out.mean[0] - 3.0) < 1e-12);
    assert(fabs(out.min[0] - 1.0) < 1e-12 && fabs(out.max[0] - 5.0) < 1e-12);
    assert(fabs(out.population_variance[0] - (8.0 / 3.0)) < 1e-12);
    assert(fabs(out.norm_mean - 3.0) < 1e-12 && fabs(out.norm_peak - 5.0) < 1e-12);
    assert(fabs(out.actual_odr_hz - 4.0) < 1e-12);
    assert(fabs(out.coverage_pct - 75.0) < 1e-12);
}

static void test_drops_and_reverse_time(void)
{
    gl_motion_stats stats;
    gl_motion_summary out;
    const double valid[] = {0.0, 1.0, 2.0};
    const double bad[] = {0.0, NAN, 2.0};
    assert(gl_motion_init(&stats, 8u, 0u, 0.0) == 0);
    assert(gl_motion_add_xyz(&stats, 10u, valid) == 0);
    assert(gl_motion_add_xyz(&stats, 11u, bad) == -1);
    assert(gl_motion_add_xyz(&stats, 9u, valid) == -1);
    assert(gl_motion_add_xyz(&stats, 10u, valid) == -1);
    assert(gl_motion_finish(&stats, &out) == 0);
    assert(out.sample_count == 1u && out.drop_count == 3u);
    assert(out.mean[0] == 0.0 && out.mean[1] == 1.0 && out.mean[2] == 2.0);
}

static void test_bounds(void)
{
    gl_motion_stats stats;
    gl_motion_summary out;
    const double xyz[] = {1.0, 1.0, 1.0};
    assert(gl_motion_init(&stats, GL_MOTION_MAX_SAMPLES + 1u, 1000u, 1.0) == 0);
    assert(stats.max_samples == GL_MOTION_MAX_SAMPLES);
    assert(gl_motion_init(&stats, 1u, 1000u, 1.0) == 0);
    assert(gl_motion_add_xyz(&stats, 0u, xyz) == 0);
    assert(gl_motion_add_xyz(&stats, 1u, xyz) == -1);
    assert(gl_motion_finish(&stats, &out) == 0);
    assert(out.sample_count == 1u && out.drop_count == 1u);
}

static gl_motion_summary state_summary(uint64_t start, uint64_t end, double rms, double peak)
{
    gl_motion_summary s = { .has_samples = true, .sample_count = 24u,
        .first_timestamp_ms = start, .last_timestamp_ms = end,
        .population_variance = { rms * rms, 0.0, 0.0 }, .norm_peak = peak };
    return s;
}

static void test_classifier_conservative_states(void)
{
    gl_motion_classifier c;
    gl_motion_decision d;
    gl_motion_context ctx = { .gnss_fresh = false, .window_start_ms = 0u, .window_end_ms = 5000u };
    gl_motion_summary s = state_summary(0u, 5000u, 0.01, 9.81);
    gl_motion_classifier_init(&c);
    assert(gl_motion_classify_window(&c, &s, &ctx, &d) == 0);
    assert(d.state == GL_MOTION_UNKNOWN && !d.emit_stationary_candidate);

    ctx.gnss_fresh = true; ctx.gnss_speed_mps = 0.1; ctx.window_start_ms = 60000u; ctx.window_end_ms = 65000u; ctx.gnss_observed_ms = 62000u;
    s = state_summary(60000u, 65000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &ctx, &d) == 0 && d.state == GL_MOTION_UNKNOWN);
    ctx.window_start_ms = 120000u; ctx.window_end_ms = 125000u; ctx.gnss_observed_ms = 122000u;
    s = state_summary(120000u, 125000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &ctx, &d) == 0);
    assert(d.state == GL_MOTION_STATIONARY && d.emit_stationary_candidate);

    ctx.gnss_fresh = false; ctx.window_start_ms = 180000u; ctx.window_end_ms = 185000u;
    s = state_summary(180000u, 185000u, 0.8, 9.81);
    assert(gl_motion_classify_window(&c, &s, &ctx, &d) == 0);
    assert(d.state == GL_MOTION_MOVING && d.emit_motion_started);

    ctx.gnss_fresh = true; ctx.gnss_speed_mps = 0.0; ctx.window_start_ms = 240000u; ctx.window_end_ms = 245000u; ctx.gnss_observed_ms = 242000u;
    s = state_summary(240000u, 245000u, 0.01, 19.7);
    assert(gl_motion_classify_window(&c, &s, &ctx, &d) == 0 && d.emit_high_accel);
    ctx.window_start_ms = 249000u; ctx.window_end_ms = 254000u; ctx.gnss_observed_ms = 251000u;
    s = state_summary(249000u, 254000u, 0.01, 20.0);
    assert(gl_motion_classify_window(&c, &s, &ctx, &d) == 0 && !d.emit_high_accel);
}

static void test_classifier_accepts_bounded_pvt_age_and_requires_new_pvt(void)
{
    gl_motion_classifier c;
    gl_motion_decision d;
    gl_motion_context x = { .gnss_fresh = true, .gnss_speed_mps = 0.1,
        .gnss_observed_ms = 1000u, .window_start_ms = 31000u, .window_end_ms = 36000u };
    gl_motion_classifier_init(&c);
    gl_motion_summary s = state_summary(31000u, 36000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && d.state == GL_MOTION_UNKNOWN);
    assert(c.quiet_windows == 1 && d.quiet_motion);
    x.window_start_ms = 91000u; x.window_end_ms = 96000u; x.gnss_observed_ms = 61000u;
    s = state_summary(91000u, 96000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && d.state == GL_MOTION_STATIONARY);

    /* A stale or future fix is unavailable, but does not discard the motion window. */
    x.window_start_ms = 151000u; x.window_end_ms = 156000u; x.gnss_observed_ms = 120999u;
    s = state_summary(151000u, 156000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && d.state == GL_MOTION_UNKNOWN);
    assert(c.quiet_windows == 0 && d.quiet_motion);
    x.window_start_ms = 211000u; x.window_end_ms = 216000u; x.gnss_observed_ms = 216001u;
    s = state_summary(211000u, 216000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && c.quiet_windows == 0);

    /* Reusing the same still-fresh PVT cannot accumulate quiet confirmation. */
    x.window_start_ms = 221000u; x.window_end_ms = 226000u; x.gnss_observed_ms = 225000u;
    s = state_summary(221000u, 226000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && c.quiet_windows == 1);
    x.window_start_ms = 241000u; x.window_end_ms = 246000u;
    s = state_summary(241000u, 246000u, 0.01, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && c.quiet_windows == 0);
    x.window_start_ms = 251000u; x.window_end_ms = 256000u; x.gnss_fresh = false;
    s = state_summary(251000u, 256000u, 0.01, 9.81);
    s.sample_count = 1;
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && !d.quiet_motion);
}

static void test_classifier_activity_irq_evidence(void)
{
    gl_motion_classifier classifier;
    gl_motion_decision decision;
    gl_motion_summary summary = state_summary(0u, 5000u, 0.0636, 9.81);
    gl_motion_context context = {
        .gnss_fresh = false,
        .window_start_ms = 0u,
        .window_end_ms = 5000u,
        .activity_triggered = true,
    };
    gl_motion_classifier_init(&classifier);
    assert(gl_motion_classify_window(&classifier, &summary, &context, &decision) == 0);
    assert(decision.state == GL_MOTION_MOVING && decision.emit_motion_started);
    assert(decision.activity_based);

    context.window_start_ms = 6000u;
    context.window_end_ms = 11000u;
    summary = state_summary(6000u, 11000u, 0.0636, 9.81);
    assert(gl_motion_classify_window(&classifier, &summary, &context, &decision) == 0);
    assert(decision.state == GL_MOTION_MOVING && !decision.emit_motion_started);
    assert(!decision.activity_based);

    context.window_start_ms = 12000u;
    context.window_end_ms = 17000u;
    summary = state_summary(12000u, 17000u, 0.0636, 9.81);
    summary.sample_count = 4u;
    gl_motion_classifier_init(&classifier);
    assert(gl_motion_classify_window(&classifier, &summary, &context, &decision) == 0);
    assert(decision.state == GL_MOTION_UNKNOWN && !decision.emit_motion_started);
    assert(!decision.activity_based);
}

static void test_sensor_quiet_confirmation_without_gnss(void)
{
    gl_motion_classifier c;
    gl_motion_decision d;
    gl_motion_context x = { .window_start_ms = 0u, .window_end_ms = 5000u };
    gl_motion_classifier_init(&c);
    gl_motion_summary s = state_summary(0u, 5000u, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(d.state == GL_MOTION_UNKNOWN && !d.stationary_quiet_confirmed);
    x.window_start_ms = 60000u; x.window_end_ms = 65000u;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(d.state == GL_MOTION_UNKNOWN && d.stationary_quiet_confirmed);
    assert(d.stationary_quiet_duration_s == 65u);
    assert(c.sensor_quiet_windows == 2u);

    /* New low speed evidence is optional and does not restart sensor proof. */
    x.window_start_ms = 120000u; x.window_end_ms = 125000u;
    x.gnss_fresh = true; x.gnss_speed_mps = 0.1; x.gnss_observed_ms = 122000u;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && d.stationary_quiet_confirmed);

    x.window_start_ms = 150000u; x.window_end_ms = 155000u;
    x.gnss_fresh = false;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.20, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(!d.stationary_quiet_confirmed && c.sensor_quiet_windows == 0u);

    x.window_start_ms = 180000u; x.window_end_ms = 185000u;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0 && !d.stationary_quiet_confirmed);
    x.window_start_ms = 240000u; x.window_end_ms = 245000u;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    s.sample_count = 1u;
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(!d.stationary_quiet_confirmed && c.sensor_quiet_windows == 0u);

    x.window_start_ms = 300000u; x.window_end_ms = 305000u;
    x.gnss_fresh = true;
    x.gnss_speed_mps = 0.31; x.gnss_observed_ms = 302000u;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(!d.stationary_quiet_confirmed && c.sensor_quiet_windows == 0u);

    x.gnss_fresh = false;
    x.window_start_ms = 380001u; x.window_end_ms = 385001u;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(c.sensor_quiet_windows == 1u && !d.stationary_quiet_confirmed);
    x.window_start_ms = 440001u; x.window_end_ms = 445001u;
    x.activity_triggered = true;
    s = state_summary(x.window_start_ms, x.window_end_ms, 0.04, 9.81);
    assert(gl_motion_classify_window(&c, &s, &x, &d) == 0);
    assert(!d.stationary_quiet_confirmed && c.sensor_quiet_windows == 0u);
}

static void test_six_face_calibration_candidate(void)
{
    gl_motion_summary faces[6] = {0};
    const double bias[3] = {0.20, -0.10, 0.30};
    gl_motion_six_face_calibration candidate;
    const double g = 9.80665;
    for (size_t face = 0; face < 6u; ++face) {
        size_t axis = face / 2u;
        double sign = (face & 1u) ? -1.0 : 1.0;
        faces[face].has_samples = true;
        faces[face].sample_count = 24u;
        faces[face].first_timestamp_ms = face * 6000u;
        faces[face].last_timestamp_ms = faces[face].first_timestamp_ms + 4600u;
        faces[face].mean[axis] = sign * g + bias[axis];
        faces[face].population_variance[0] = 0.01;
        faces[face].population_variance[1] = 0.01;
        faces[face].population_variance[2] = 0.01;
    }
    assert(gl_motion_calibrate_six_face(faces, &candidate) == 0);
    for (size_t axis = 0; axis < 3u; ++axis) {
        assert(fabs(candidate.bias_mps2[axis] - bias[axis]) < 1e-9);
        assert(fabs(candidate.scale[axis] - 1.0) < 1e-9);
    }

    faces[5].mean[2] = -g + 6.0;
    assert(gl_motion_calibrate_six_face(faces, &candidate) == -1);
    faces[5].mean[2] = -g + bias[2];
    faces[5].population_variance[0] = 0.6;
    assert(gl_motion_calibrate_six_face(faces, &candidate) == -1);
    faces[5].population_variance[0] = 0.01;
    faces[5].drop_count = 7u;
    assert(gl_motion_calibrate_six_face(faces, &candidate) == -1);
}

int main(void)
{
    test_empty();
    test_aggregation_and_odr();
    test_drops_and_reverse_time();
    test_bounds();
    test_classifier_conservative_states();
    test_classifier_accepts_bounded_pvt_age_and_requires_new_pvt();
    test_classifier_activity_irq_evidence();
    test_sensor_quiet_confirmation_without_gnss();
    test_six_face_calibration_candidate();
    puts("motion stats tests passed");
    return 0;
}
