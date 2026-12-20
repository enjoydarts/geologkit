#include "geologkit_core.h"
#include <limits.h>
#include <string.h>

const gl_cellular_profile gl_profiles[3] = {
    { GL_PROFILE_SORACOM, "soracom_air_jp", "soracom.io", "sora", "sora", false },
    { GL_PROFILE_ONOMONDO, "onomondo_trial", "onomondo", "", "", true },
    { GL_PROFILE_ONOMONDO_PRODUCTION, "onomondo_production", "onomondo", "", "", false },
};

bool gl_profile_may_attach(gl_profile_id selected, gl_profile_id bound_sim, bool sim_known, bool test_started) {
    if (!sim_known || selected == GL_PROFILE_UNKNOWN || selected != bound_sim) return false;
    if (selected == GL_PROFILE_ONOMONDO) return test_started;
    return selected == GL_PROFILE_SORACOM || selected == GL_PROFILE_ONOMONDO_PRODUCTION;
}

bool gl_parse_plmn(const char *plmn, int *mcc, int *mnc) {
    if (!plmn || !mcc || !mnc) return false;
    size_t length = strlen(plmn);
    if (length != 5 && length != 6) return false;
    int country = 0, network = 0;
    for (size_t i = 0; i < length; ++i) {
        if (plmn[i] < '0' || plmn[i] > '9') return false;
        int digit = plmn[i] - '0';
        if (i < 3) country = country * 10 + digit;
        else network = network * 10 + digit;
    }
    if (country < 100) return false;
    *mcc = country;
    *mnc = network;
    return true;
}

bool gl_budget_start(gl_test_budget *budget, uint64_t persisted_used, uint64_t limit, bool remaining_confirmed) {
    if (!budget || !remaining_confirmed || limit == 0 || persisted_used >= limit) return false;
    *budget = (gl_test_budget){ persisted_used, limit, true };
    return true;
}

bool gl_budget_charge(gl_test_budget *budget, uint64_t tx_bytes, uint64_t rx_bytes) {
    if (!budget || !budget->active || UINT64_MAX - tx_bytes < rx_bytes) return false;
    uint64_t amount = tx_bytes + rx_bytes;
    if (amount > budget->limit_bytes - budget->used_bytes) {
        budget->active = false;
        return false;
    }
    budget->used_bytes += amount;
    if (budget->used_bytes == budget->limit_bytes) budget->active = false;
    return true;
}

uint32_t gl_retry_delay(const gl_retry *retry, uint32_t jitter_s) {
    if (!retry) return 30;
    if (retry->retry_after_s) return retry->retry_after_s;
    uint32_t delay = 30;
    for (uint32_t i = 0; i < retry->attempts && delay < 1800; ++i) delay = delay > 900 ? 1800 : delay * 2;
    if (jitter_s >= 1800 || delay > 1800 - jitter_s) return 1800;
    return delay + jitter_s;
}
gl_retry_class gl_classify_http_status(unsigned status) {
    if (status == 429 || status == 503) return GL_RETRY_RETRY_AFTER;
    if (status == 408 || status >= 500) return GL_RETRY_RETRYABLE;
    return GL_RETRY_PERMANENT;
}

bool gl_record_acknowledged(const char *record_id, const char *const *accepted, size_t count) {
    if (!record_id || !accepted) return false;
    for (size_t i = 0; i < count; ++i) if (accepted[i] && __builtin_strcmp(record_id, accepted[i]) == 0) return true;
    return false;
}

bool gl_due(uint64_t now_ms, uint64_t last_ms, uint32_t interval_s) {
    uint64_t interval_ms = (uint64_t)interval_s * 1000u;
    return interval_s > 0 && (now_ms < last_ms || now_ms - last_ms >= interval_ms);
}

