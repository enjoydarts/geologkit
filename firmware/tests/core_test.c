#include "geologkit_core.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
static void test_telemetry(bool fixture_only) {
 gl_batch_encoder encoder = { .boot_nonce = UINT64_C(0xdecade1234567890), .sequence = 7, .firmware_version = "0.1.0" };
 gl_observation_time time = { .monotonic_ms = 10, .timestamp_known = false, .time_quality = "unknown" };
 gl_location location = { .latitude = -32.1234567, .longitude = 0, .accuracy_m = 8, .has_accuracy = true, .altitude_m = -12.5, .altitude_accuracy_m = 2.25, .speed_mps = 0.0, .ttff_ms = 12345, .has_altitude = true, .has_altitude_accuracy = true, .has_speed = true, .has_ttff_ms = true, .altitude_datum = "ellipsoid", .method = "gnss", .status = "ok" };
 gl_environment environment = { .temperature_c = 0, .humidity_pct = 0, .pressure_hpa = 1013.25, .has_temperature = true, .has_pressure = true, .status = "partial" };
 gl_health health = { .battery_pct = 0, .has_battery_pct = true };
 char json[2048]; size_t length;
 assert(gl_encode_batch(&encoder, &time, &location, &environment, &health, json, 10, &length) != 0);
 assert(length == 0 && encoder.sequence == 7 && json[0] == '\0');
 assert(gl_encode_batch(&encoder, &time, &location, &environment, &health, json, sizeof json, &length) == 0);
 assert(length == strlen(json) && encoder.sequence == 10);
 assert(strstr(json, "\"altitude_m\":-12.500") && strstr(json, "\"altitude_datum\":\"ellipsoid\"") && strstr(json, "\"altitude_accuracy_m\":2.250") && strstr(json, "\"speed_mps\":0.000") && strstr(json, "\"ttff_ms\":12345"));
 assert(strstr(json, "decade1234567890-7") && strstr(json, "decade1234567890-8") && strstr(json, "decade1234567890-9"));
 assert(strstr(json, "\"observed_at_ms\":null") && strstr(json, "\"temperature_c\":0.000"));
 assert(strstr(json, "\"lat\":-32.1234567") && strstr(json, "\"humidity_pct\":null"));
 if (fixture_only) { puts(json); return; }
 /* Older/ordinary location records omit the optional fulfilled_with field. */
 assert(!strstr(json, "fulfilled_with"));
 gl_batch_encoder fulfilled_encoder = encoder;
 gl_location cloud_location = location;
 cloud_location.method = "groundfix";
 cloud_location.has_ttff_ms = false;
 cloud_location.fulfilled_with = "wifi";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"method\":\"groundfix\"") &&
        strstr(json, "\"fulfilled_with\":\"wifi\""));
 cloud_location.fulfilled_with = "scell";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"fulfilled_with\":\"scell\""));
 cloud_location.fulfilled_with = "mcell";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"fulfilled_with\":\"mcell\""));
 cloud_location.fulfilled_with = "unknown";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) != 0);
 cloud_location.fulfilled_with = "wifi";
 cloud_location.status = "error";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) != 0);
 cloud_location.status = "ok";
 cloud_location.method = "gnss";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) != 0);
 cloud_location.method = "none";
 assert(gl_encode_batch(&fulfilled_encoder, &time, &cloud_location, NULL, NULL, json, sizeof json, &length) != 0);
 location.latitude = 100;
 assert(gl_encode_batch(&encoder, &time, &location, NULL, NULL, json, sizeof json, &length) != 0);
 assert(encoder.sequence == 10);
 location.status = "timeout";
 assert(gl_encode_batch(&encoder, &time, &location, NULL, NULL, json, sizeof json, &length) != 0);
 location.has_ttff_ms = false;
 location.has_altitude = location.has_altitude_accuracy = location.has_speed = false;
 assert(gl_encode_batch(&encoder, &time, &location, NULL, NULL, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"lat\":null") && strstr(json, "\"lon\":null"));
 location.status = "ok";
 location.has_ttff_ms = true;
 location.ttff_ms = UINT64_MAX;
 assert(gl_encode_batch(&encoder, &time, &location, NULL, NULL, json, sizeof json, &length) != 0);
 location.has_ttff_ms = false;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(!strstr(json, "\"charging\":"));
 health.has_charging = true;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"charging\":false"));
 health.charging = true;
 health.has_queue_pending = true;
 health.queue_pending = 4;
 health.has_queue_dropped_total = true;
 health.queue_dropped_total = 2;
 time.test_run_id = "trial-123";
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"charging\":true"));
 assert(strstr(json, "\"test_run_id\":\"trial-123\""));
 assert(strstr(json, "\"queue_pending\":4") && strstr(json, "\"queue_dropped_total\":2"));
 assert(!strstr(json, "\"power\":") && encoder.sequence == 14);
 health.power = (gl_power_data){
  .enabled = true, .battery_current_ma = -12.375, .has_battery_current_ma = true,
  .battery_temp_c = 23.25, .has_battery_temp_c = true,
  .soc_pct = 0.0, .has_soc_pct = true, .has_current_sample_count = true,
  .current_sample_count = 60, .current_coverage_ratio = 0.95,
  .has_current_coverage_ratio = true, .soc_quality = "estimated",
  .elapsed_battery_only_s = 58, .has_elapsed_battery_only_s = true,
  .model_id = "lp803448-test", .power_source = "usb", .charging_state = "not_charging",
  .requested_mode = "normal_moving", .effective_mode = "normal_moving",
  .mode_reason = "automatic_policy_disabled", .policy_version = 1,
  .has_policy_version = true, .quality_flags = { "model_accuracy_unverified" },
  .quality_flag_count = 1,
  .has_schedule = true, .has_config_version = true, .config_version = 7,
  .gps_interval_s = 60, .env_interval_s = 300, .upload_interval_s = 0,
 };
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"power\":{\"battery_current_ma\":-12.375"));
 assert(strstr(json, "\"battery_temp_c\":23.25") && strstr(json, "\"soc_pct\":0.00"));
 assert(strstr(json, "\"current_sample_count\":60") && strstr(json, "\"current_coverage_ratio\":0.950"));
 assert(strstr(json, "\"elapsed_battery_only_s\":58"));
 assert(strstr(json, "\"config_version\":7") && strstr(json, "\"gps_interval_s\":60"));
 assert(strstr(json, "\"env_interval_s\":300") && strstr(json, "\"upload_interval_s\":0"));
 assert(strstr(json, "\"power_source\":\"usb\"") && strstr(json, "model_accuracy_unverified"));
 const char *const adaptive_modes[] = {"walking", "cycling", "vehicle", "long_stationary"};
 health.power.has_motion_evidence = true;
 health.power.motion_fresh = true;
 health.power.stationary_quiet_confirmed = true;
 health.power.motion_irq_available = true;
 health.power.stationary_quiet_duration_s = 1830;
 for (size_t i = 0; i < sizeof adaptive_modes / sizeof adaptive_modes[0]; ++i) {
     health.power.effective_mode = adaptive_modes[i];
     assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
     assert(strstr(json, adaptive_modes[i]));
     assert(strstr(json, "\"stationary_quiet_confirmed\":true") &&
            strstr(json, "\"stationary_quiet_duration_s\":1830"));
 }
 health.power.requested_mode = "long_stationary";
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) != 0);
 health.power.requested_mode = "normal_moving";
 health.power.battery_current_ma = 10001.0;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) != 0);
 health.power.has_battery_current_ma = false;
 health.power.has_current_sample_count = false;
 health.power.has_current_coverage_ratio = false;
 health.power.has_elapsed_battery_only_s = false;
 health.power.pmic_sampling = (gl_pmic_sampling_data){ .enabled = true, .window_ms = 9000,
     .covered_ms = 5000, .sample_count = 2, .slow_sample_count = 1, .estimated_current_ma = 0.0 };
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"battery_current_ma\":null") && !strstr(json, "\"current_sample_count\""));
 assert(strstr(json, "\"pmic_sampling\":{\"method\":\"battery_trapezoidal_v1\",\"window_ms\":9000,"
                    "\"covered_ms\":5000,\"sample_count\":2,\"slow_sample_count\":1,"
                    "\"estimated_current_ma\":0.000}"));
 health.power.pmic_sampling.covered_ms = 9001;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) != 0);
 health.power.pmic_sampling.covered_ms = 0;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"estimated_current_ma\":null"));
 health.power.enabled = false;
 health.network = (gl_network_data){ .profile_id = "onomondo_production", .rat = "lte-m",
  .serving_plmn = "44010", .rsrp_dbm = -96, .rsrq_db = -10.5, .snr_db = 5,
  .has_rsrp = true, .has_rsrq = true, .has_snr = true, .has_roaming = true,
  .roaming = true, .has_attach_ms = true, .attach_ms = 123, .has_session_failures = true };
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) == 0);
 assert(strstr(json, "\"cellular_profile_id\":\"onomondo_production\"") && strstr(json, "\"serving_plmn\":\"44010\""));
 assert(strstr(json, "\"rsrp_dbm\":-96.0") && strstr(json, "\"rsrq_db\":-10.5") && strstr(json, "\"snr_db\":5.0"));
 assert(strstr(json, "\"attach_ms\":123") && strstr(json, "\"roaming\":true") && strstr(json, "\"session_failures_total\":0"));
 health.network.serving_plmn[0] = 'x';
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, json, sizeof json, &length) != 0);
 health.network.serving_plmn[0] = '\0';
 health.has_gnss_assistance = true;
 health.gnss_assistance = (gl_gnss_assistance){ .agnss_enabled = true, .pgps_enabled = true,
   .events = 3, .provider_started = 1, .assistance_applied = 1 };
 char health_json[2048];
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, health_json, sizeof health_json, &length) == 0);
 assert(length <= sizeof health_json && strstr(health_json, "\"agnss_enabled\":true") &&
        strstr(health_json, "\"provider_started\":1"));
 health.gnss_assistance.has_pgps = true;
 health.gnss_assistance.pgps = (gl_pgps_health){ .stage = "rest", .code = -110,
   .cache_ready = false, .fill_started = 1, .fill_stored = 0, .fill_failed = 1,
   .inject_applied = 2, .inject_failed = 1, .http_status = 200, .response_bytes = 4096,
   .has_http_status = true, .has_response_bytes = true };
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, health_json, sizeof health_json, &length) == 0);
 assert(length <= sizeof health_json && strstr(health_json, "\"stage\":\"rest\"") &&
        strstr(health_json, "\"http_status\":200") && strstr(health_json, "\"response_bytes\":4096"));
 health.gnss_assistance.pgps.stage = "ledger_report";
 health.gnss_assistance.pgps.code = -13;
 health.gnss_assistance.pgps.has_http_status = false;
 health.gnss_assistance.pgps.has_ledger_http_status = true;
 health.gnss_assistance.pgps.ledger_http_status = 409;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, health_json, sizeof health_json, &length) == 0);
 assert(strstr(health_json, "\"stage\":\"ledger_report\"") &&
        strstr(health_json, "\"ledger_http_status\":409") &&
        strstr(health_json, "\"http_status\":null"));
 health.gnss_assistance.pgps.ledger_http_status = 600;
 assert(gl_encode_batch(&encoder, &time, NULL, NULL, &health, health_json, sizeof health_json, &length) != 0);
 gl_batch_encoder envelope_encoder = { .boot_nonce = UINT64_C(0xdecade1234567890), .sequence = 1, .firmware_version = "0.1.9" };
 gl_environment full_environment = { .temperature_c = 25.125, .humidity_pct = 99.9, .pressure_hpa = 1100.0,
   .has_temperature = true, .has_humidity = true, .has_pressure = true, .status = "ok" };
 gl_health full_health = {
   .battery_pct = 100, .battery_mv = 10000, .has_battery_pct = true, .has_battery_mv = true,
   .charging = true, .has_charging = true, .queue_pending = UINT32_MAX, .queue_dropped_total = UINT32_MAX,
   .has_queue_pending = true, .has_queue_dropped_total = true,
   .network = { .profile_id = "onomondo_production", .rat = "nb-iot", .serving_plmn = "123456",
     .rsrp_dbm = 100, .rsrq_db = 50, .snr_db = 100, .attach_ms = UINT32_MAX,
     .session_failures_total = UINT32_MAX, .uplink_tx_bytes_total = UINT64_C(9007199254740991),
     .uplink_rx_bytes_total = UINT64_C(9007199254740991), .has_rsrp = true, .has_rsrq = true,
     .has_snr = true, .has_attach_ms = true, .has_roaming = true, .roaming = true,
     .has_session_failures = true, .has_byte_totals = true },
   .power = { .battery_current_ma = 10000, .battery_temp_c = 100, .soc_pct = 100,
     .current_coverage_ratio = 1, .has_battery_current_ma = true, .has_battery_temp_c = true,
     .has_soc_pct = true, .has_current_coverage_ratio = true, .soc_quality = "estimated",
     .model_id = "lp803448-test", .power_source = "battery", .charging_state = "charging",
     .requested_mode = "normal_moving", .effective_mode = "normal_moving", .mode_reason = "automatic_policy_disabled",
     .policy_version = UINT32_MAX, .current_sample_count = UINT32_MAX, .elapsed_battery_only_s = UINT32_MAX,
     .has_policy_version = true, .has_current_sample_count = true, .has_elapsed_battery_only_s = true,
     .config_version = UINT32_MAX, .gps_interval_s = UINT32_MAX, .env_interval_s = UINT32_MAX,
     .upload_interval_s = UINT32_MAX, .has_config_version = true, .has_schedule = true,
     .quality_flags = { "model_accuracy_unverified" }, .quality_flag_count = 1, .enabled = true },
   .has_gnss_assistance = true,
   .gnss_assistance = { .agnss_enabled = true, .pgps_enabled = true, .events = UINT32_MAX,
     .read_errors = UINT32_MAX, .queued = UINT32_MAX, .queue_drops = UINT32_MAX,
     .expiry_checks = UINT32_MAX, .expiry_errors = UINT32_MAX, .expiry_requests = UINT32_MAX,
     .provider_started = UINT32_MAX, .assistance_applied = UINT32_MAX, .provider_uncertain = UINT32_MAX,
     .has_pgps = true, .pgps = { .stage = "ready", .code = -2147483647, .cache_ready = true,
       .fill_started = UINT32_MAX, .fill_stored = UINT32_MAX, .fill_failed = UINT32_MAX,
       .inject_applied = UINT32_MAX, .inject_failed = UINT32_MAX, .http_status = 599,
       .response_bytes = UINT32_MAX, .has_http_status = true, .has_response_bytes = true } },
 };
 char full_health_json[4096];
 assert(gl_encode_batch(&envelope_encoder, &time, NULL, &full_environment, &full_health,
                        full_health_json, sizeof full_health_json, &length) == 0);
 assert(length <= sizeof full_health_json && strstr(full_health_json, "\"environment\"") &&
        strstr(full_health_json, "\"power\"") && strstr(full_health_json, "\"provider_uncertain\":4294967295"));
 const size_t legacy_size = length;
 full_health.power.has_battery_current_ma = false;
 full_health.power.has_current_sample_count = false;
 full_health.power.has_current_coverage_ratio = false;
 full_health.power.has_elapsed_battery_only_s = false;
 full_health.power.pmic_sampling = (gl_pmic_sampling_data){ .enabled = true,
     .window_ms = 300000, .covered_ms = 285000, .sample_count = 64, .slow_sample_count = 58,
     .estimated_current_ma = 4.5 };
 assert(gl_encode_batch(&envelope_encoder, &time, NULL, &full_environment, &full_health,
                        full_health_json, sizeof full_health_json, &length) == 0);
 assert(length < legacy_size + 128 && strstr(full_health_json, "\"slow_sample_count\":58"));
}
static void test_motion_telemetry(void) {
 gl_batch_encoder encoder = { .boot_nonce = UINT64_C(0xdecade1234567890), .sequence = UINT32_C(0x80000000), .firmware_version = "0.1.5" };
 gl_observation_time time = { .monotonic_ms = 65000, .timestamp_known = false, .time_quality = "unknown" };
 gl_motion_telemetry_summary summary = {
     .window_start_monotonic_ms = 60000, .window_end_monotonic_ms = 65000,
     .sample_count = 23, .drop_count = 2, .actual_odr_hz = 4.6, .norm_peak = 10.1,
     .mean = { .1, .2, 9.8 }, .min = { 0, .1, 9.7 }, .max = { .2, .3, 9.9 },
     .variance = { .01, .01, .01 }, .has_samples = true, .partial = true,
 };
 char json[2048]; size_t length;
 assert(gl_encode_motion_batch(&encoder, &time, &summary, json, 128, &length) != 0);
 assert(length == 0 && encoder.sequence == UINT32_C(0x80000000));
 assert(gl_encode_motion_batch(&encoder, &time, &summary, json, sizeof json, &length) == 0);
 assert(length == strlen(json) && encoder.sequence == UINT32_C(0x80000001));
 assert(strstr(json, "\"kind\":\"motion_summary\"") && strstr(json, "\"status\":\"partial\""));
 assert(strstr(json, "\"boot_id\":\"decade1234567890\"") && strstr(json, "\"accel\":23"));
 assert(strstr(json, "\"quality_flags\":[]") && strstr(json, "\"algorithm_version\":\"welford-v1\""));
 gl_motion_telemetry_event events[2] = {
  { .event_type = "high_accel", .start_monotonic_ms = 64000, .end_monotonic_ms = 65000,
    .peak_accel_mps2 = 20.0, .threshold_mps2 = 19.6133, .has_peak_accel = true,
    .has_threshold = true, .partial = true, .uncalibrated = true },
  { .event_type = "motion_started", .start_monotonic_ms = 64000, .end_monotonic_ms = 65000 }
 };
 summary.motion_state = "moving";
 summary.gyro_supported = true; summary.gyro_has_samples = true;
 summary.gyro_sample_count = 24; summary.gyro_actual_odr_hz = 4.8;
 summary.gyro_mean[0] = 0.001; summary.gyro_mean[1] = -0.002; summary.gyro_mean[2] = 0.003;
 summary.gyro_min[0] = -0.01; summary.gyro_min[1] = -0.02; summary.gyro_min[2] = -0.03;
 summary.gyro_max[0] = 0.01; summary.gyro_max[1] = 0.02; summary.gyro_max[2] = 0.03;
 summary.gyro_variance[0] = 0.0001; summary.gyro_variance[1] = 0.0002; summary.gyro_variance[2] = 0.0003;
 assert(gl_encode_motion_batch_with_events(&encoder, &time, &summary, events, 2, json, sizeof json, &length) == 0);
 assert(length <= sizeof json && encoder.sequence == UINT32_C(0x80000004));
 assert(strstr(json, "\"motion_state\":\"moving\"") && strstr(json, "\"dynamic_rms\":0.1732"));
 assert(strstr(json, "\"kind\":\"motion_event\"") && strstr(json, "\"event_type\":\"high_accel\""));
 assert(strstr(json, "\"quality_flags\":[\"partial\",\"uncalibrated\"]"));
 assert(strstr(json, "\"sample_counts\":{\"accel\":23,\"gyro\":24,\"mag\":0}"));
 assert(strstr(json, "\"actual_odr_hz\":{\"accel\":4.600,\"gyro\":4.800,\"mag\":null}"));
 assert(strstr(json, "\"sensor_ids\":{\"accel\":\"adxl367\",\"gyro\":\"bmi270\""));
 assert(strstr(json, "\"gyro_rad_s\":{\"mean\":[0.00100,-0.00200,0.00300]"));
 summary.mag_supported = true; summary.mag_has_samples = true;
 summary.mag_sample_count = 21; summary.mag_actual_odr_hz = 4.2;
 summary.mag_mean[0] = 46.92; summary.mag_mean[1] = -91.48; summary.mag_mean[2] = -6.36;
 summary.mag_min[0] = 45.0; summary.mag_min[1] = -93.0; summary.mag_min[2] = -8.0;
 summary.mag_max[0] = 49.0; summary.mag_max[1] = -90.0; summary.mag_max[2] = -4.0;
 summary.mag_variance[0] = 1.25; summary.mag_variance[1] = 0.75; summary.mag_variance[2] = 0.5;
 summary.mag_norm_mean = 103.0; summary.mag_norm_peak = 110.0;
 assert(gl_encode_motion_batch_with_events(&encoder, &time, &summary, events, 2, json, sizeof json, &length) == 0);
 assert(length <= 2048 && encoder.sequence == UINT32_C(0x80000007));
 assert(strstr(json, "\"sample_counts\":{\"accel\":23,\"gyro\":24,\"mag\":21}"));
 assert(strstr(json, "\"actual_odr_hz\":{\"accel\":4.600,\"gyro\":4.800,\"mag\":4.200}"));
 assert(strstr(json, "\"sensor_ids\":{\"accel\":\"adxl367\",\"gyro\":\"bmi270\",\"mag\":\"bmm350\"}"));
 assert(strstr(json, "\"mag_ut\":{\"mean\":[46.9200,-91.4800,-6.3600]"));
 assert(strstr(json, "\"quality_flags\":[\"uncalibrated\"]"));
 if (getenv("GL_TEST_EMIT_MOTION_JSON")) puts(json);
 summary.has_samples = false;
 assert(gl_encode_motion_batch(&encoder, &time, &summary, json, sizeof json, &length) != 0);
}
int main(int argc, char **argv) {
 assert(gl_power_current_a_to_ma(-0.012375) == -12.375);
 if (argc == 2 && strcmp(argv[1], "--fixture") == 0) { test_telemetry(true); return 0; }
 test_telemetry(false);
 test_motion_telemetry();
 gl_test_budget b; assert(!gl_budget_start(&b, 0, 1000000, false));
 assert(gl_budget_start(&b, 100, 1000, true)); assert(gl_budget_charge(&b, 200, 300));
 assert(b.used_bytes == 600); assert(!gl_budget_charge(&b, 500, 0)); assert(!b.active);
 assert(gl_profile_may_attach(GL_PROFILE_SORACOM, GL_PROFILE_SORACOM, true, false));
 assert(!gl_profile_may_attach(GL_PROFILE_ONOMONDO, GL_PROFILE_ONOMONDO, true, false));
 assert(gl_profile_may_attach(GL_PROFILE_ONOMONDO, GL_PROFILE_ONOMONDO, true, true));
 assert(gl_profile_may_attach(GL_PROFILE_ONOMONDO_PRODUCTION, GL_PROFILE_ONOMONDO_PRODUCTION, true, false));
 assert(!gl_profile_may_attach(GL_PROFILE_ONOMONDO_PRODUCTION, GL_PROFILE_ONOMONDO, true, true));
 assert(!gl_profile_may_attach(GL_PROFILE_SORACOM, GL_PROFILE_ONOMONDO, true, true));
 int mcc = 0, mnc = 0;
 assert(gl_parse_plmn("44010", &mcc, &mnc) && mcc == 440 && mnc == 10);
 assert(gl_parse_plmn("310260", &mcc, &mnc) && mcc == 310 && mnc == 260);
 assert(gl_parse_plmn("234015", &mcc, &mnc) && mcc == 234 && mnc == 15);
 assert(!gl_parse_plmn("4401", &mcc, &mnc));
 assert(!gl_parse_plmn("4401000", &mcc, &mnc));
 assert(!gl_parse_plmn("4401x", &mcc, &mnc));
 assert(!gl_parse_plmn("00101", &mcc, &mnc));
 assert(!gl_parse_plmn(NULL, &mcc, &mnc));
 const char *ids[] = { "a", "b" }; assert(gl_record_acknowledged("b", ids, 2)); assert(!gl_record_acknowledged("c", ids, 2));
 const char *queue = "/tmp/geologkit-queue-test.log";
 remove(queue);
 assert(gl_queue_append(queue, "record-1", "payload") == 0);
 FILE *f = fopen(queue, "a"); assert(f); fputs("P\ttorn", f); fclose(f);
 assert(gl_queue_recover(queue) == 0);
 char pending[256]; size_t pending_len = gl_queue_pending(queue, pending, sizeof pending);
 assert(pending_len == strlen("record-1\n")); assert(strcmp(pending, "record-1\n") == 0);
 assert(gl_queue_append(queue, "record-2", "payload") == 0);
 assert(gl_queue_ack(queue, "record-1") == 0);
 pending_len = gl_queue_pending(queue, pending, sizeof pending);
 assert(pending_len == strlen("record-2\n")); assert(strcmp(pending, "record-2\n") == 0);
 remove(queue);
 assert(gl_queue_append(queue, "crc-record", "payload") == 0);
 f = fopen(queue, "r+"); assert(f); assert(fseek(f, 10, SEEK_SET) == 0); fputc('X', f); fclose(f);
 assert(gl_queue_recover(queue) != 0);
 assert(gl_queue_pending(queue, pending, sizeof pending) == 0);
 remove(queue);
 return 0;
}
