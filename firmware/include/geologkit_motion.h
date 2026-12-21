#ifndef GEOLOGKIT_MOTION_H
#define GEOLOGKIT_MOTION_H

#include <stdbool.h>
#include <stdint.h>

/* A stream represents one physical sensor and one bounded collection window. */
#define GL_MOTION_MAX_SAMPLES 8192u

typedef struct {
    uint32_t max_samples;
    uint32_t count;
    uint32_t drop_count;
    uint64_t window_duration_ms;
    uint64_t first_timestamp_ms;
    uint64_t last_timestamp_ms;
    double nominal_odr_hz;
    double mean[3];
    double m2[3];
    double min[3];
    double max[3];
    double norm_mean;
    double norm_m2;
    double norm_peak;
    bool started;
} gl_motion_stats;

typedef struct {
    bool has_samples;
    uint32_t sample_count;
    uint32_t drop_count;
    uint64_t first_timestamp_ms;
    uint64_t last_timestamp_ms;
    double mean[3];
    double min[3];
    double max[3];
    double population_variance[3];
    double norm_mean;
    double norm_peak;
    double actual_odr_hz;
    double coverage_pct;
} gl_motion_summary;

typedef enum { GL_MOTION_UNKNOWN = 0, GL_MOTION_MOVING, GL_MOTION_STATIONARY } gl_motion_state;
#define GL_MOTION_GNSS_MAX_AGE_MS 35000u
typedef struct {
    gl_motion_state state;
    uint32_t quiet_windows;
    uint64_t quiet_since_ms;
    uint64_t last_window_end_ms;
    uint64_t last_shock_ms;
    bool has_shock;
    uint64_t last_quiet_gnss_ms;
    uint32_t sensor_quiet_windows;
    uint64_t sensor_quiet_since_ms;
    bool stationary_quiet_confirmed;
} gl_motion_classifier;
typedef struct {
    bool gnss_fresh;
    double gnss_speed_mps;
    uint64_t gnss_observed_ms;
    uint64_t window_start_ms;
    uint64_t window_end_ms;
    bool activity_triggered;
} gl_motion_context;
typedef struct {
    gl_motion_state state;
    bool state_changed;
    bool emit_motion_started;
    bool emit_stationary_candidate;
    bool emit_high_accel;
    bool activity_based;
    bool quiet_motion;
    bool stationary_quiet_confirmed;
    uint32_t stationary_quiet_duration_s;
    double dynamic_rms_mps2;
} gl_motion_decision;

/* Offline six-face accelerometer candidate in sensor coordinates. Face order
 * is arbitrary: the evaluator assigns each stable capture by dominant axis
 * and sign. These coefficients are diagnostic only until reviewed/persisted. */
typedef struct {
    double bias_mps2[3];
    double scale[3];
    uint32_t samples_per_face[6];
} gl_motion_six_face_calibration;

/* Classifies bounded summaries only. Stationary needs two quiet windows over
 * at least 60s and distinct, recent GNSS fixes <=0.3m/s. */
void gl_motion_classifier_init(gl_motion_classifier *classifier);
int gl_motion_classify_window(gl_motion_classifier *classifier,
                              const gl_motion_summary *summary,
                              const gl_motion_context *context,
                              gl_motion_decision *decision);

/* Derives diagonal bias/scale from six stationary captures. Rejects unstable,
 * incomplete, duplicated-axis, or poorly aligned faces; does not activate or
 * persist the returned candidate. */
int gl_motion_calibrate_six_face(const gl_motion_summary faces[6],
                                 gl_motion_six_face_calibration *candidate);

/* max_samples is clamped to GL_MOTION_MAX_SAMPLES. A zero window duration
 * disables coverage reporting; a zero nominal ODR also disables coverage. */
int gl_motion_init(gl_motion_stats *stats, uint32_t max_samples,
                   uint64_t window_duration_ms, double nominal_odr_hz);
/* Adds one real XYZ observation. Invalid/non-finite values, non-increasing
 * timestamps and capacity overflow are counted as drops and return -1. */
int gl_motion_add_xyz(gl_motion_stats *stats, uint64_t monotonic_ms,
                      const double xyz[3]);
/* Empty streams return a valid summary with has_samples=false and zero values. */
int gl_motion_finish(const gl_motion_stats *stats, gl_motion_summary *summary);

#endif
