#include "geologkit_core.h"

#include <inttypes.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    char *buffer;
    size_t capacity;
    size_t used;
    bool failed;
} json_writer;

static void append(json_writer *writer, const char *format, ...)
{
    if (writer->failed) return;
    va_list args;
    va_start(args, format);
    int count = vsnprintf(writer->buffer + writer->used, writer->capacity - writer->used, format, args);
    va_end(args);
    if (count < 0 || (size_t)count >= writer->capacity - writer->used) {
        writer->failed = true;
        return;
    }
    writer->used += (size_t)count;
}

static void json_string(json_writer *writer, const char *value)
{
    append(writer, "\"");
    for (const unsigned char *p = (const unsigned char *)value; *p; ++p) {
        if (*p == '"' || *p == '\\') append(writer, "\\%c", *p);
        else if (*p < 0x20) append(writer, "\\u%04x", (unsigned)*p);
        else append(writer, "%c", *p);
    }
    append(writer, "\"");
}

static bool one_of(const char *value, const char *const *options, size_t count)
{
    if (!value) return false;
    for (size_t i = 0; i < count; ++i) if (strcmp(value, options[i]) == 0) return true;
    return false;
}

static bool in_range(double value, double minimum, double maximum)
{
    return isfinite(value) && value >= minimum && value <= maximum;
}

/* Format fixed decimal measurements without relying on float printf support. */
static void number(json_writer *writer, double value, bool present, unsigned precision)
{
    if (!present) {
        append(writer, "null");
        return;
    }
    uint64_t scale = 1;
    for (unsigned i = 0; i < precision; ++i) scale *= 10;
    double magnitude = value < 0 ? -value : value;
    uint64_t fixed = (uint64_t)(magnitude * (double)scale + 0.5);
    append(writer, "%s%" PRIu64 ".%0*" PRIu64, value < 0 && fixed ? "-" : "", fixed / scale,
           (int)precision, fixed % scale);
}

static void record_begin(json_writer *writer, const gl_batch_encoder *encoder,
                         const gl_observation_time *time, uint32_t sequence, const char *kind)
{
    append(writer, "{\"id\":\"%016" PRIx64 "-%" PRIu32 "\",\"kind\":\"%s\",\"observed_at_ms\":",
           encoder->boot_nonce, sequence, kind);
    if (time->timestamp_known) append(writer, "%" PRIu64, time->observed_at_ms);
    else append(writer, "null");
    append(writer, ",\"boot_id\":\"%016" PRIx64 "\",\"monotonic_ms\":%" PRIu64 ",\"time_quality\":\"%s\"",
           encoder->boot_nonce, time->monotonic_ms, time->time_quality);
    if (time->test_run_id) {
        append(writer, ",\"test_run_id\":");
        json_string(writer, time->test_run_id);
    }
    append(writer, ",\"data\":{");
}

static bool valid_location(const gl_location *location)
{
    static const char *const methods[] = { "gnss", "wifi", "cell", "groundfix", "none" };
    static const char *const statuses[] = { "ok", "no_fix", "timeout", "error" };
    static const char *const cloud_methods[] = { "wifi", "cell", "groundfix" };
    static const char *const fulfilled_with[] = { "wifi", "scell", "mcell" };
    if (!location) return true;
    if (!one_of(location->method, methods, sizeof methods / sizeof methods[0]) ||
        !one_of(location->status, statuses, sizeof statuses / sizeof statuses[0])) return false;
    if (strcmp(location->status, "ok") == 0 &&
        (!in_range(location->latitude, -90, 90) || !in_range(location->longitude, -180, 180))) return false;
    static const char *const datums[] = { "ellipsoid", "orthometric", "unknown" };
    if (location->fulfilled_with &&
        (strcmp(location->status, "ok") != 0 ||
         !one_of(location->method, cloud_methods, sizeof cloud_methods / sizeof cloud_methods[0]) ||
         !one_of(location->fulfilled_with, fulfilled_with,
                 sizeof fulfilled_with / sizeof fulfilled_with[0]))) return false;
    return (!location->has_accuracy || in_range(location->accuracy_m, 0, 1000000000)) &&
           (!location->has_altitude || (strcmp(location->status, "ok") == 0 &&
             in_range(location->altitude_m, -100000, 100000) &&
             one_of(location->altitude_datum, datums, sizeof datums / sizeof datums[0]))) &&
           (!location->has_altitude_accuracy || (location->has_altitude &&
             in_range(location->altitude_accuracy_m, 0, 100000))) &&
           (!location->has_speed || (strcmp(location->status, "ok") == 0 &&
             in_range(location->speed_mps, 0, 1000))) &&
           (!location->has_ttff_ms || (strcmp(location->status, "ok") == 0 &&
             strcmp(location->method, "gnss") == 0 &&
             location->ttff_ms <= UINT64_C(9007199254740991)));
}

static bool valid_environment(const gl_environment *environment)
{
    static const char *const statuses[] = { "ok", "partial", "error" };
    return !environment || (one_of(environment->status, statuses, sizeof statuses / sizeof statuses[0]) &&
           (!environment->has_temperature || in_range(environment->temperature_c, -80, 100)) &&
           (!environment->has_humidity || in_range(environment->humidity_pct, 0, 100)) &&
           (!environment->has_pressure || in_range(environment->pressure_hpa, 100, 1200)));
}

static bool valid_power(const gl_power_data *power)
{
    static const char *const soc_quality[] = { "measured", "estimated", "initializing", "unavailable", "stale", "error" };
    static const char *const source[] = { "battery", "usb", "unknown" };
    static const char *const charging[] = { "charging", "not_charging", "charged", "unknown" };
    static const char *const modes[] = { "normal_moving", "stationary", "high_accuracy", "eco_moving",
        "low_power", "usb_power", "critical_reserve", "unknown" };
    static const char *const adaptive_modes[] = { "walking", "cycling", "vehicle", "long_stationary" };
    if (!power->enabled) return true;
    const gl_pmic_sampling_data *pmic = &power->pmic_sampling;
    if ((pmic->enabled && (power->has_battery_current_ma || power->has_current_sample_count ||
            power->has_current_coverage_ratio || power->has_elapsed_battery_only_s ||
            pmic->covered_ms > pmic->window_ms || pmic->sample_count > 100000 ||
            pmic->slow_sample_count > pmic->sample_count ||
            (pmic->covered_ms && (pmic->sample_count < 2 ||
                !in_range(pmic->estimated_current_ma, 0, 10000))))) ||
        (power->has_battery_current_ma && !in_range(power->battery_current_ma, -10000, 10000)) ||
        (power->has_battery_temp_c && !in_range(power->battery_temp_c, -50, 100)) ||
        (power->has_soc_pct && !in_range(power->soc_pct, 0, 100)) ||
        (power->has_current_coverage_ratio && !in_range(power->current_coverage_ratio, 0, 1)) ||
        !one_of(power->soc_quality, soc_quality, sizeof soc_quality / sizeof soc_quality[0]) ||
        !one_of(power->power_source, source, sizeof source / sizeof source[0]) ||
        !one_of(power->charging_state, charging, sizeof charging / sizeof charging[0]) ||
        (power->requested_mode && !one_of(power->requested_mode, modes, sizeof modes / sizeof modes[0])) ||
        (power->effective_mode && !one_of(power->effective_mode, modes, sizeof modes / sizeof modes[0]) &&
         !one_of(power->effective_mode, adaptive_modes, sizeof adaptive_modes / sizeof adaptive_modes[0])) ||
        (power->model_id && strlen(power->model_id) > 64) ||
        (power->mode_reason && strlen(power->mode_reason) > 64) ||
        (power->has_policy_version && !power->policy_version) ||
        (power->has_config_version && !power->has_schedule) || power->quality_flag_count > 8) return false;
    for (size_t i = 0; i < power->quality_flag_count; ++i) {
        if (!power->quality_flags[i] || strlen(power->quality_flags[i]) > 64) return false;
        for (size_t j = 0; j < i; ++j)
            if (strcmp(power->quality_flags[i], power->quality_flags[j]) == 0) return false;
    }
    return true;
}

static bool valid_network(const gl_network_data *network)
{
    static const char *const profiles[] = { "soracom_air_jp", "onomondo_trial", "onomondo_production", "custom", "unknown" };
    static const char *const rats[] = { "lte-m", "nb-iot", "unknown" };
    const char *end = memchr(network->serving_plmn, '\0', sizeof network->serving_plmn);
    if (!end) return false;
    size_t length = (size_t)(end - network->serving_plmn);
    if (length && ((length != 5 && length != 6) || strspn(network->serving_plmn, "0123456789") != length)) return false;
    return (!network->profile_id || one_of(network->profile_id, profiles, sizeof profiles / sizeof profiles[0])) &&
           (!network->rat || one_of(network->rat, rats, sizeof rats / sizeof rats[0])) &&
           (!network->has_rsrp || in_range(network->rsrp_dbm, -200, 100)) &&
           (!network->has_rsrq || in_range(network->rsrq_db, -50, 50)) &&
           (!network->has_snr || in_range(network->snr_db, -50, 100)) &&
           (!network->has_byte_totals || (network->uplink_tx_bytes_total <= UINT64_C(9007199254740991) &&
                                         network->uplink_rx_bytes_total <= UINT64_C(9007199254740991)));
}

int gl_encode_batch(gl_batch_encoder *encoder, const gl_observation_time *time,
                    const gl_location *location, const gl_environment *environment,
                    const gl_health *health, char *output, size_t capacity, size_t *written)
{
    static const char *const qualities[] = { "gnss", "network", "estimated", "unknown" };
    const uint64_t safe_integer = UINT64_C(9007199254740991);
    if (written) *written = 0;
    if (!output || !capacity) return -1;
    output[0] = '\0';
    unsigned count = (location != NULL) + (environment != NULL) + (health != NULL);
    if (!encoder || !time || !count || !encoder->firmware_version || strlen(encoder->firmware_version) > 64 ||
        !one_of(time->time_quality, qualities, sizeof qualities / sizeof qualities[0]) ||
        (time->timestamp_known == (strcmp(time->time_quality, "unknown") == 0)) ||
        time->monotonic_ms > safe_integer || (time->timestamp_known && time->observed_at_ms > safe_integer) ||
        (time->test_run_id && (strlen(time->test_run_id) == 0 || strlen(time->test_run_id) > 128)) ||
        count > UINT32_MAX - encoder->sequence || !valid_location(location) || !valid_environment(environment) ||
        (health && ((health->has_battery_pct && (health->battery_pct < 0 || health->battery_pct > 100)) ||
                    (health->has_battery_mv && (health->battery_mv < 0 || health->battery_mv > 10000)) ||
                    !valid_power(&health->power) || !valid_network(&health->network) ||
                    (health->gnss_assistance.has_pgps && !health->gnss_assistance.pgps_enabled) ||
                    (health->gnss_assistance.has_pgps && health->gnss_assistance.pgps.has_http_status &&
                     (health->gnss_assistance.pgps.http_status < 0 || health->gnss_assistance.pgps.http_status > 599))))) return -1;

    /* Leave room for the C terminator while keeping JSON below the API body limit. */
    json_writer writer = { output, capacity > 65537 ? 65537 : capacity, 0, false };
    uint32_t next = encoder->sequence;
    append(&writer, "{\"schema_version\":1,\"batch_id\":\"%016" PRIx64 "-%" PRIu32 "\",\"firmware_version\":",
           encoder->boot_nonce, next);
    json_string(&writer, encoder->firmware_version);
    append(&writer, ",\"records\":[");

    if (location) {
        record_begin(&writer, encoder, time, next++, "location");
        bool fixed = strcmp(location->status, "ok") == 0;
        append(&writer, "\"method\":\"%s\",\"status\":\"%s\",", location->method, location->status);
        if (location->fulfilled_with) {
            /* validated against a fixed set above */
            append(&writer, "\"fulfilled_with\":\"%s\",", location->fulfilled_with);
        }
        append(&writer, "\"lat\":");
        number(&writer, location->latitude, fixed, 7);
        append(&writer, ",\"lon\":");
        number(&writer, location->longitude, fixed, 7);
        append(&writer, ",\"accuracy_m\":");
        number(&writer, location->accuracy_m, location->has_accuracy, 3);
        if (location->has_altitude) {
            append(&writer, ",\"altitude_m\":");
            number(&writer, location->altitude_m, true, 3);
            append(&writer, ",\"altitude_datum\":\"%s\",\"altitude_accuracy_m\":", location->altitude_datum);
            number(&writer, location->altitude_accuracy_m, location->has_altitude_accuracy, 3);
        }
        if (location->has_speed) {
            append(&writer, ",\"speed_mps\":");
            number(&writer, location->speed_mps, true, 3);
        }
        if (location->has_ttff_ms)
            append(&writer, ",\"ttff_ms\":%" PRIu64, location->ttff_ms);
        append(&writer, "}}");
    }
    if (environment) {
        if (location) append(&writer, ",");
        record_begin(&writer, encoder, time, next++, "environment");
        append(&writer, "\"status\":\"%s\",\"temperature_c\":", environment->status);
        number(&writer, environment->temperature_c, environment->has_temperature, 3);
        append(&writer, ",\"humidity_pct\":");
        number(&writer, environment->humidity_pct, environment->has_humidity, 3);
        append(&writer, ",\"pressure_hpa\":");
        number(&writer, environment->pressure_hpa, environment->has_pressure, 3);
        append(&writer, "}}");
    }
    if (health) {
        if (location || environment) append(&writer, ",");
        record_begin(&writer, encoder, time, next++, "health");
        append(&writer, "\"battery_pct\":");
        if (health->has_battery_pct) append(&writer, "%d", health->battery_pct);
        else append(&writer, "null");
        append(&writer, ",\"battery_mv\":");
        if (health->has_battery_mv) append(&writer, "%d", health->battery_mv);
        else append(&writer, "null");
        if (health->has_charging) {
            append(&writer, ",\"charging\":%s", health->charging ? "true" : "false");
        }
        if (health->has_queue_pending) append(&writer, ",\"queue_pending\":%" PRIu32, health->queue_pending);
        if (health->has_queue_dropped_total) append(&writer, ",\"queue_dropped_total\":%" PRIu32, health->queue_dropped_total);
        const gl_network_data *network = &health->network;
        if (network->profile_id) {
            append(&writer, ",\"cellular_profile_id\":");
            json_string(&writer, network->profile_id);
        }
        if (network->rat) {
            append(&writer, ",\"rat\":");
            json_string(&writer, network->rat);
        }
        if (network->serving_plmn[0]) {
            append(&writer, ",\"serving_plmn\":");
            json_string(&writer, network->serving_plmn);
        }
        if (network->has_rsrp) {
            append(&writer, ",\"rsrp_dbm\":");
            number(&writer, network->rsrp_dbm, true, 1);
        }
        if (network->has_rsrq) {
            append(&writer, ",\"rsrq_db\":");
            number(&writer, network->rsrq_db, true, 1);
        }
        if (network->has_snr) {
            append(&writer, ",\"snr_db\":");
            number(&writer, network->snr_db, true, 1);
        }
        if (network->has_attach_ms) append(&writer, ",\"attach_ms\":%" PRIu32, network->attach_ms);
        if (network->has_roaming) append(&writer, ",\"roaming\":%s", network->roaming ? "true" : "false");
        if (network->has_session_failures) append(&writer, ",\"session_failures_total\":%" PRIu32, network->session_failures_total);
        if (network->has_byte_totals) {
            append(&writer, ",\"uplink_tx_bytes_total\":%" PRIu64, network->uplink_tx_bytes_total);
            append(&writer, ",\"uplink_rx_bytes_total\":%" PRIu64, network->uplink_rx_bytes_total);
        }
        if (health->has_gnss_assistance) {
            const gl_gnss_assistance *gnss = &health->gnss_assistance;
            append(&writer, ",\"gnss_assistance\":{\"agnss_enabled\":%s,\"pgps_enabled\":%s,\"events\":%" PRIu32
                   ",\"read_errors\":%" PRIu32 ",\"queued\":%" PRIu32 ",\"queue_drops\":%" PRIu32
                   ",\"expiry_checks\":%" PRIu32 ",\"expiry_errors\":%" PRIu32 ",\"expiry_requests\":%" PRIu32
                   ",\"provider_started\":%" PRIu32 ",\"assistance_applied\":%" PRIu32 ",\"provider_uncertain\":%" PRIu32,
                   gnss->agnss_enabled ? "true" : "false", gnss->pgps_enabled ? "true" : "false",
                   gnss->events, gnss->read_errors, gnss->queued, gnss->queue_drops,
                   gnss->expiry_checks, gnss->expiry_errors, gnss->expiry_requests,
                   gnss->provider_started, gnss->assistance_applied, gnss->provider_uncertain);
            if (gnss->has_pgps) {
                const gl_pgps_health *pgps = &gnss->pgps;
                static const char *const pgps_stages[] = {
                    "idle", "init", "request", "jwt", "rest", "process", "ready", "stored",
                    "inject", "grant", "ledger", "ledger_reserve", "ledger_report",
                    "ledger_reconcile", "ledger_ack"
                };
                const bool valid_stage = one_of(pgps->stage, pgps_stages, sizeof pgps_stages / sizeof pgps_stages[0]);
                if (!valid_stage || (pgps->has_http_status && (pgps->http_status < 0 || pgps->http_status > 599)) ||
                    (pgps->has_ledger_http_status && (pgps->ledger_http_status < 0 || pgps->ledger_http_status > 599))) writer.failed = true;
                append(&writer, ",\"pgps\":{\"stage\":");
                json_string(&writer, valid_stage ? pgps->stage : "idle");
                append(&writer, ",\"code\":%" PRId32
                       ",\"cache_ready\":%s,\"fill_started\":%" PRIu32 ",\"fill_stored\":%" PRIu32
                       ",\"fill_failed\":%" PRIu32 ",\"inject_applied\":%" PRIu32
                       ",\"inject_failed\":%" PRIu32 ",\"http_status\":",
                       pgps->code, pgps->cache_ready ? "true" : "false", pgps->fill_started,
                       pgps->fill_stored, pgps->fill_failed, pgps->inject_applied, pgps->inject_failed);
                if (pgps->has_http_status) append(&writer, "%d", pgps->http_status);
                else append(&writer, "null");
                append(&writer, ",\"ledger_http_status\":");
                if (pgps->has_ledger_http_status) append(&writer, "%d", pgps->ledger_http_status);
                else append(&writer, "null");
                append(&writer, ",\"response_bytes\":");
                if (pgps->has_response_bytes) append(&writer, "%" PRIu32, pgps->response_bytes);
                else append(&writer, "null");
                append(&writer, "}");
            }
            append(&writer, "}");
        }
        if (health->power.enabled) {
            const gl_power_data *power = &health->power;
            append(&writer, ",\"power\":{\"battery_current_ma\":");
            number(&writer, power->battery_current_ma, power->has_battery_current_ma, 3);
            append(&writer, ",\"battery_temp_c\":");
            number(&writer, power->battery_temp_c, power->has_battery_temp_c, 2);
            append(&writer, ",\"soc_pct\":");
            number(&writer, power->soc_pct, power->has_soc_pct, 2);
            append(&writer, ",\"soc_quality\":"); json_string(&writer, power->soc_quality);
            append(&writer, ",\"model_id\":");
            if (power->model_id) json_string(&writer, power->model_id); else append(&writer, "null");
            append(&writer, ",\"power_source\":"); json_string(&writer, power->power_source);
            append(&writer, ",\"charging_state\":"); json_string(&writer, power->charging_state);
            if (power->requested_mode) {
                append(&writer, ",\"requested_mode\":"); json_string(&writer, power->requested_mode);
            }
            if (power->effective_mode) {
                append(&writer, ",\"effective_mode\":"); json_string(&writer, power->effective_mode);
            }
            if (power->mode_reason) {
                append(&writer, ",\"mode_reason\":"); json_string(&writer, power->mode_reason);
            }
            if (power->has_policy_version) append(&writer, ",\"policy_version\":%" PRIu32, power->policy_version);
            if (power->has_schedule) {
                if (power->has_config_version) append(&writer, ",\"config_version\":%" PRIu32, power->config_version);
                append(&writer, ",\"gps_interval_s\":%" PRIu32 ",\"env_interval_s\":%" PRIu32 ",\"upload_interval_s\":%" PRIu32,
                       power->gps_interval_s, power->env_interval_s, power->upload_interval_s);
            }
            if (power->has_motion_evidence)
                append(&writer, ",\"motion_fresh\":%s,\"stationary_quiet_confirmed\":%s"
                       ",\"stationary_quiet_duration_s\":%" PRIu32 ",\"motion_irq_available\":%s",
                       power->motion_fresh ? "true" : "false",
                       power->stationary_quiet_confirmed ? "true" : "false",
                       power->stationary_quiet_duration_s,
                       power->motion_irq_available ? "true" : "false");
            if (power->has_current_sample_count)
                append(&writer, ",\"current_sample_count\":%" PRIu32, power->current_sample_count);
            if (power->has_elapsed_battery_only_s)
                append(&writer, ",\"elapsed_battery_only_s\":%" PRIu32,
                       power->elapsed_battery_only_s);
            if (power->has_current_coverage_ratio) {
                append(&writer, ",\"current_coverage_ratio\":");
                number(&writer, power->current_coverage_ratio, true, 3);
            }
            if (power->pmic_sampling.enabled) {
                const gl_pmic_sampling_data *pmic = &power->pmic_sampling;
                append(&writer, ",\"pmic_sampling\":{\"method\":\"battery_trapezoidal_v1\","
                       "\"window_ms\":%" PRIu32 ",\"covered_ms\":%" PRIu32
                       ",\"sample_count\":%" PRIu32 ",\"slow_sample_count\":%" PRIu32
                       ",\"estimated_current_ma\":", pmic->window_ms, pmic->covered_ms,
                       pmic->sample_count, pmic->slow_sample_count);
                number(&writer, pmic->estimated_current_ma, pmic->covered_ms > 0, 3);
                append(&writer, "}");
            }
            append(&writer, ",\"quality_flags\":[");
            for (size_t i = 0; i < power->quality_flag_count; ++i) {
                if (i) append(&writer, ",");
                json_string(&writer, power->quality_flags[i]);
            }
            append(&writer, "]}");
        }
        append(&writer, "}}");
    }
    append(&writer, "]}");
    if (writer.failed) {
        output[0] = '\0';
        return -1;
    }
    encoder->sequence = next;
    if (written) *written = writer.used;
    return 0;
}

int gl_encode_motion_batch_with_events(gl_batch_encoder *encoder, const gl_observation_time *time,
                           const gl_motion_telemetry_summary *summary,
                           const gl_motion_telemetry_event *events, size_t event_count,
                           char *output, size_t capacity, size_t *written)
{
    static const char *const event_types[] = { "motion_started", "stationary_candidate", "high_accel", "high_rotation", "vibration", "magnetic_anomaly", "gnss_gap_started", "gnss_gap_ended", "capture_truncated" };
    static const char *const states[] = { "moving", "stationary", "unknown" };
    if (written) *written = 0;
    if (!encoder || !time || !summary || !output || capacity < 128 || !summary->has_samples ||
        !summary->sample_count || summary->window_start_monotonic_ms > summary->window_end_monotonic_ms ||
        summary->window_end_monotonic_ms > time->monotonic_ms || event_count > 2u ||
        (summary->gyro_has_samples && (!summary->gyro_supported || !summary->gyro_sample_count ||
         !in_range(summary->gyro_actual_odr_hz, 0.0, 1000.0))) ||
        (summary->mag_has_samples && (!summary->mag_supported || !summary->mag_sample_count ||
         !in_range(summary->mag_actual_odr_hz, 0.0, 1000.0))) ||
        (event_count && !events) || (summary->motion_state &&
        !one_of(summary->motion_state, states, sizeof states / sizeof states[0])) ||
        event_count + 1u > UINT32_MAX - encoder->sequence) return -1;
    for (size_t i = 0; i < event_count; ++i) {
        if (!one_of(events[i].event_type, event_types, sizeof event_types / sizeof event_types[0]) ||
            events[i].start_monotonic_ms > events[i].end_monotonic_ms ||
            events[i].end_monotonic_ms > summary->window_end_monotonic_ms ||
            (events[i].has_peak_accel && !in_range(events[i].peak_accel_mps2, 0.0, 400.0)) ||
            (events[i].has_threshold && !in_range(events[i].threshold_mps2, 0.0, 400.0))) return -1;
    }
    if (summary->gyro_has_samples) {
        for (size_t axis = 0; axis < 3u; ++axis) {
            if (!in_range(summary->gyro_mean[axis], -100.0, 100.0) ||
                !in_range(summary->gyro_min[axis], -100.0, 100.0) ||
                !in_range(summary->gyro_max[axis], -100.0, 100.0) ||
                !in_range(summary->gyro_variance[axis], 0.0, 10000.0)) return -1;
        }
    }
    if (summary->mag_has_samples) {
        if (!in_range(summary->mag_norm_mean, 0.0, 4000.0) ||
            !in_range(summary->mag_norm_peak, 0.0, 4000.0)) return -1;
        for (size_t axis = 0; axis < 3u; ++axis) {
            if (!in_range(summary->mag_mean[axis], -2000.0, 2000.0) ||
                !in_range(summary->mag_min[axis], -2000.0, 2000.0) ||
                !in_range(summary->mag_max[axis], -2000.0, 2000.0) ||
                !in_range(summary->mag_variance[axis], 0.0, 4000000.0)) return -1;
        }
    }
    json_writer w = { output, capacity, 0, false };
    uint32_t sequence = encoder->sequence;
    append(&w, "{\"schema_version\":1,\"batch_id\":\"%016" PRIx64 "-%" PRIu32 "\",\"firmware_version\":", encoder->boot_nonce, sequence);
    json_string(&w, encoder->firmware_version);
    append(&w, ",\"records\":[{\"id\":\"%016" PRIx64 "-%" PRIu32 "\",\"kind\":\"motion_summary\",\"observed_at_ms\":", encoder->boot_nonce, sequence);
    if (time->timestamp_known) append(&w, "%" PRIu64, time->observed_at_ms); else append(&w, "null");
    append(&w, ",\"boot_id\":\"%016" PRIx64 "\",\"monotonic_ms\":%" PRIu64 ",\"time_quality\":\"%s\",\"data\":{", encoder->boot_nonce, time->monotonic_ms, time->time_quality);
    bool partial = summary->partial || (summary->gyro_supported && !summary->gyro_has_samples) ||
                   (summary->mag_supported && !summary->mag_has_samples);
    append(&w, "\"status\":\"%s\",\"window_start_monotonic_ms\":%" PRIu64 ",\"window_end_monotonic_ms\":%" PRIu64 ",\"frame_id\":\"adxl367-normal-v1\",\"sample_counts\":{\"accel\":%u,\"gyro\":%u,\"mag\":%u},\"actual_odr_hz\":{\"accel\":%.3f,\"gyro\":", partial ? "partial" : "ok", summary->window_start_monotonic_ms, summary->window_end_monotonic_ms, summary->sample_count, summary->gyro_sample_count, summary->mag_sample_count, summary->actual_odr_hz);
    number(&w, summary->gyro_actual_odr_hz, summary->gyro_has_samples, 3);
    append(&w, ",\"mag\":"); number(&w, summary->mag_actual_odr_hz, summary->mag_has_samples, 3);
    append(&w, "},\"drop_count\":%u,\"sensor_ids\":{\"accel\":\"adxl367\",\"gyro\":\"%s\",\"mag\":\"%s\"},\"quality_flags\":[", summary->drop_count, summary->gyro_supported ? "bmi270" : "unsupported", summary->mag_supported ? "bmm350" : "unsupported");
    bool has_quality_flag = summary->mag_supported && !summary->mag_has_samples;
    if (has_quality_flag) json_string(&w, "partial");
    if (summary->mag_has_samples) {
        if (has_quality_flag) append(&w, ",");
        json_string(&w, "uncalibrated");
    }
    append(&w, "],\"algorithm_version\":\"welford-v1\",\"accel_mps2\":{\"norm_peak\":%.3f,\"dynamic_rms\":", summary->norm_peak);
    double sum = 0.0;
    bool variance_valid = true;
    for (size_t i = 0; i < 3u; ++i) {
        if (!in_range(summary->variance[i], 0.0, 40000.0)) variance_valid = false;
        else sum += summary->variance[i];
    }
    double dynamic_rms = sqrt(sum);
    if (!in_range(dynamic_rms, 0.0, 200.0)) variance_valid = false;
    number(&w, dynamic_rms, variance_valid, 4);
    append(&w, ",\"mean\":[");
    for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->mean[i]);
    append(&w, "],\"min\":[");
    for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->min[i]);
    append(&w, "],\"max\":[");
    for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->max[i]);
    append(&w, "],\"variance\":[");
    for (int i = 0; i < 3; ++i) append(&w, "%s%.5f", i ? "," : "", summary->variance[i]);
    append(&w, "]}");
    if (summary->gyro_has_samples) {
        append(&w, ",\"gyro_rad_s\":{\"mean\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.5f", i ? "," : "", summary->gyro_mean[i]);
        append(&w, "],\"min\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.5f", i ? "," : "", summary->gyro_min[i]);
        append(&w, "],\"max\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.5f", i ? "," : "", summary->gyro_max[i]);
        append(&w, "],\"variance\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.6f", i ? "," : "", summary->gyro_variance[i]);
        append(&w, "]}");
    }
    if (summary->mag_has_samples) {
        append(&w, ",\"mag_ut\":{\"mean\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->mag_mean[i]);
        append(&w, "],\"min\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->mag_min[i]);
        append(&w, "],\"max\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->mag_max[i]);
        append(&w, "],\"variance\":[");
        for (int i = 0; i < 3; ++i) append(&w, "%s%.4f", i ? "," : "", summary->mag_variance[i]);
        append(&w, "],\"norm_mean\":%.4f,\"norm_peak\":%.4f}", summary->mag_norm_mean, summary->mag_norm_peak);
    }
    if (summary->motion_state) { append(&w, ",\"motion_state\":"); json_string(&w, summary->motion_state); }
    append(&w, "}}");
    for (size_t i = 0; i < event_count; ++i) {
        append(&w, ",{\"id\":\"%016" PRIx64 "-%" PRIu32 "\",\"kind\":\"motion_event\",\"observed_at_ms\":", encoder->boot_nonce, sequence + (uint32_t)i + 1u);
        if (time->timestamp_known) append(&w, "%" PRIu64, time->observed_at_ms); else append(&w, "null");
        append(&w, ",\"boot_id\":\"%016" PRIx64 "\",\"monotonic_ms\":%" PRIu64 ",\"time_quality\":\"%s\",\"data\":{\"event_type\":", encoder->boot_nonce, time->monotonic_ms, time->time_quality);
        json_string(&w, events[i].event_type);
        append(&w, ",\"start_monotonic_ms\":%" PRIu64 ",\"end_monotonic_ms\":%" PRIu64 ",\"peak_accel_mps2\":", events[i].start_monotonic_ms, events[i].end_monotonic_ms);
        number(&w, events[i].peak_accel_mps2, events[i].has_peak_accel, 3);
        append(&w, ",\"threshold_mps2\":"); number(&w, events[i].threshold_mps2, events[i].has_threshold, 3);
        append(&w, ",\"capture_id\":null,\"quality_flags\":[");
        if (events[i].partial) json_string(&w, "partial");
        if (events[i].partial && events[i].uncalibrated) append(&w, ",");
        if (events[i].uncalibrated) json_string(&w, "uncalibrated");
        append(&w, "],\"algorithm_version\":\"bounded-window-v1\"}}");
    }
    append(&w, "]}");
    if (w.failed) { output[0] = '\0'; return -1; }
    encoder->sequence += (uint32_t)event_count + 1u;
    if (written) *written = w.used;
    return 0;
}

int gl_encode_motion_batch(gl_batch_encoder *encoder, const gl_observation_time *time,
                           const gl_motion_telemetry_summary *summary,
                           char *output, size_t capacity, size_t *written)
{
    return gl_encode_motion_batch_with_events(encoder, time, summary, NULL, 0u, output, capacity, written);
}
