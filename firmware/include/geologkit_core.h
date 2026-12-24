#ifndef GEOLOGKIT_CORE_H
#define GEOLOGKIT_CORE_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { GL_PROFILE_SORACOM, GL_PROFILE_ONOMONDO, GL_PROFILE_CUSTOM, GL_PROFILE_UNKNOWN, GL_PROFILE_ONOMONDO_PRODUCTION } gl_profile_id;
typedef struct { gl_profile_id id; const char *name; const char *apn; const char *username; const char *password; bool test_only; } gl_cellular_profile;
typedef struct { uint64_t used_bytes; uint64_t limit_bytes; bool active; } gl_test_budget;
typedef struct { uint32_t gps_s, environment_s, upload_s; } gl_schedule;
typedef struct { uint32_t attempts; uint32_t retry_after_s; } gl_retry;

extern const gl_cellular_profile gl_profiles[3];
/* Only the selected profile and an explicit local SIM binding may enable IP. */
bool gl_profile_may_attach(gl_profile_id selected, gl_profile_id bound_sim, bool sim_known, bool test_started);
/* A serving PLMN contains a three-digit MCC and a two- or three-digit MNC. */
bool gl_parse_plmn(const char *plmn, int *mcc, int *mnc);
bool gl_budget_charge(gl_test_budget *budget, uint64_t tx_bytes, uint64_t rx_bytes);
bool gl_budget_start(gl_test_budget *budget, uint64_t persisted_used, uint64_t limit, bool remaining_confirmed);
uint32_t gl_retry_delay(const gl_retry *retry, uint32_t jitter_s);
/* ACK list is applied only after server commit. */
bool gl_record_acknowledged(const char *record_id, const char *const *accepted, size_t count);
typedef struct { uint32_t gps_s, environment_s, upload_s; } gl_intervals;
bool gl_due(uint64_t now_ms, uint64_t last_ms, uint32_t interval_s);
/* File-backed host reference queue, append+fsync; ACK tombstones are durable. */
int gl_queue_append(const char *path, const char *record_id, const char *payload);
int gl_queue_ack(const char *path, const char *record_id);
size_t gl_queue_pending(const char *path, char *out, size_t capacity);
/* Removes a torn final append before future writes. Returns 0 on success. */
int gl_queue_recover(const char *path);
typedef enum { GL_RETRY_RETRYABLE, GL_RETRY_PERMANENT, GL_RETRY_RETRY_AFTER } gl_retry_class;
gl_retry_class gl_classify_http_status(unsigned status);
typedef struct {
    uint64_t boot_nonce;
    uint32_t sequence;
    const char *firmware_version;
} gl_batch_encoder;
typedef struct {
    uint64_t observed_at_ms;
    uint64_t monotonic_ms;
    bool timestamp_known;
    const char *time_quality;
    const char *test_run_id;
} gl_observation_time;
typedef struct {
    double latitude, longitude, accuracy_m;
    double altitude_m, altitude_accuracy_m, speed_mps;
    uint64_t ttff_ms;
    bool has_accuracy, has_altitude, has_altitude_accuracy, has_speed;
    bool has_ttff_ms;
    const char *altitude_datum;
    const char *method;
    const char *status;
    const char *fulfilled_with; /* Optional nRF Cloud ground fix result type. */
} gl_location;
typedef struct {
    uint64_t window_start_monotonic_ms;
    uint64_t window_end_monotonic_ms;
    uint32_t sample_count;
    uint32_t drop_count;
    double mean[3], min[3], max[3], variance[3];
    double actual_odr_hz;
    double norm_peak;
    uint32_t gyro_sample_count;
    double gyro_mean[3], gyro_min[3], gyro_max[3], gyro_variance[3];
    double gyro_actual_odr_hz;
    bool gyro_supported, gyro_has_samples;
    uint32_t mag_sample_count;
    double mag_mean[3], mag_min[3], mag_max[3], mag_variance[3];
    double mag_actual_odr_hz, mag_norm_mean, mag_norm_peak;
    bool mag_supported, mag_has_samples;
    bool has_samples;
    bool partial;
    const char *motion_state; /* optional: moving, stationary, unknown */
} gl_motion_telemetry_summary;
typedef struct {
    const char *event_type;
    uint64_t start_monotonic_ms;
    uint64_t end_monotonic_ms;
    double peak_accel_mps2;
    double threshold_mps2;
    bool has_peak_accel;
    bool has_threshold;
    bool partial;
    bool uncalibrated;
} gl_motion_telemetry_event;
typedef struct { double temperature_c, humidity_pct, pressure_hpa; bool has_temperature, has_humidity, has_pressure; const char *status; } gl_environment;
/* The nPM13xx sensor API returns current in amperes; telemetry is in mA. */
static inline double gl_power_current_a_to_ma(double current_a)
{
    return current_a * 1000.0;
}
typedef struct {
    uint32_t window_ms, covered_ms, sample_count, slow_sample_count;
    double estimated_current_ma;
    bool enabled;
} gl_pmic_sampling_data;
typedef struct {
    double battery_current_ma, battery_temp_c, soc_pct, current_coverage_ratio;
    bool has_battery_current_ma, has_battery_temp_c, has_soc_pct, has_current_coverage_ratio;
    const char *soc_quality, *model_id, *power_source, *charging_state;
    const char *requested_mode, *effective_mode, *mode_reason;
    uint32_t policy_version, current_sample_count;
    uint32_t elapsed_battery_only_s;
    bool has_policy_version, has_current_sample_count;
    bool has_elapsed_battery_only_s;
    uint32_t config_version, gps_interval_s, env_interval_s, upload_interval_s;
    bool has_config_version, has_schedule;
    bool has_motion_evidence, motion_fresh, stationary_quiet_confirmed, motion_irq_available;
    uint32_t stationary_quiet_duration_s;
    gl_pmic_sampling_data pmic_sampling;
    const char *quality_flags[8];
    size_t quality_flag_count;
    bool enabled;
} gl_power_data;
typedef struct {
    const char *profile_id, *rat;
    char serving_plmn[7];
    double rsrp_dbm, rsrq_db, snr_db;
    uint32_t attach_ms, session_failures_total;
    uint64_t uplink_tx_bytes_total, uplink_rx_bytes_total;
    bool has_rsrp, has_rsrq, has_snr, has_attach_ms;
    bool has_roaming, roaming, has_session_failures, has_byte_totals;
} gl_network_data;
typedef struct {
    const char *stage;
    int32_t code;
    bool cache_ready;
    uint32_t fill_started, fill_stored, fill_failed, inject_applied, inject_failed;
    int http_status;
    int ledger_http_status;
    uint32_t response_bytes;
    bool has_http_status, has_response_bytes, has_ledger_http_status;
} gl_pgps_health;
typedef struct {
    bool agnss_enabled, pgps_enabled;
    uint32_t events, read_errors, queued, queue_drops;
    uint32_t expiry_checks, expiry_errors, expiry_requests;
    uint32_t provider_started, assistance_applied, provider_uncertain;
    bool has_pgps;
    gl_pgps_health pgps;
} gl_gnss_assistance;
typedef struct {
    int battery_pct, battery_mv;
    bool has_battery_pct, has_battery_mv;
    bool charging, has_charging;
    uint32_t queue_pending, queue_dropped_total;
    bool has_queue_pending, has_queue_dropped_total;
    gl_network_data network;
    gl_power_data power;
    bool has_gnss_assistance;
    gl_gnss_assistance gnss_assistance;
} gl_health;
/* IDs derive from a boot nonce and persistent sequence number. */
int gl_encode_batch(gl_batch_encoder *encoder, const gl_observation_time *time,
                    const gl_location *location, const gl_environment *environment,
                    const gl_health *health, char *output, size_t capacity, size_t *written);
int gl_encode_motion_batch(gl_batch_encoder *encoder, const gl_observation_time *time,
                           const gl_motion_telemetry_summary *summary,
                           char *output, size_t capacity, size_t *written);
/* Encodes one summary plus up to two event records with consecutive IDs. */
int gl_encode_motion_batch_with_events(gl_batch_encoder *encoder,
                           const gl_observation_time *time,
                           const gl_motion_telemetry_summary *summary,
                           const gl_motion_telemetry_event *events, size_t event_count,
                           char *output, size_t capacity, size_t *written);
#endif
