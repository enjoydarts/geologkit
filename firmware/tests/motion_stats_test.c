#include "geologkit_motion.h"

#include <assert.h>
#include <math.h>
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

int main(void)
{
    test_empty();
    test_aggregation_and_odr();
    test_drops_and_reverse_time();
    test_bounds();
    puts("motion stats tests passed");
    return 0;
}
