#ifndef GEOLOGKIT_PROVISION_H
#define GEOLOGKIT_PROVISION_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GL_PROVISION_UUID_LEN 36U
#define GL_PROVISION_TOKEN_MAX 512U
#define GL_PROVISION_APN_MAX 63U
#define GL_PROVISION_CA_MAX 8192U
#define GL_ONOMONDO_TRIAL_BUDGET_MS (30U * 60U * 1000U)
#define GL_PROVISION_CA_WIRE_MAX GL_PROVISION_FRAME_MAX
#define GL_PROVISION_CA_SEC_TAG 0x474C4B01U
#define GL_PROVISION_FRAME_MAX 12288U
#define GL_PROVISION_IDENTITY_PUBLIC_DER_MAX 128U

/* Values are decoded by the USB provisioning command. Never log this object. */
struct gl_provision_config {
	char device_uuid[GL_PROVISION_UUID_LEN + 1U];
	char bearer_token[GL_PROVISION_TOKEN_MAX + 1U];
	char profile[24];
	char apn[GL_PROVISION_APN_MAX + 1U];
	char rat[8];
	char ca_pem[GL_PROVISION_CA_WIRE_MAX + 1U];
	size_t ca_len;
};

enum gl_provision_profile {
	GL_PROVISION_PROFILE_SORACOM,
	GL_PROVISION_PROFILE_ONOMONDO_TRIAL,
	GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION,
};
struct gl_provision_snapshot {
	char device_uuid[GL_PROVISION_UUID_LEN + 1U];
	char bearer_token[GL_PROVISION_TOKEN_MAX + 1U];
	char apn[GL_PROVISION_APN_MAX + 1U];
	char rat[8];
	char test_run_id[37];
	enum gl_provision_profile profile;
	uint32_t ca_sec_tag;
	uint32_t trial_budget_ms;
	int64_t trial_deadline_ms;
	bool trial_only;
	bool sim_binding_valid;
	bool send_enabled;
	bool identity_auth;
	bool identity_pending;
	bool identity_rebind_pending;
};

/* Rejects unsupported SIM profiles and malformed fields without side effects. */
int gl_provision_validate(const struct gl_provision_config *config);

/* Installs only the CA chain in modem credential storage. Does not attach. */
int gl_provision_install_ca(const struct gl_provision_config *config);

/* Call after modem init; binds the current UICC in RAM, without LTE attach. */
int gl_provision_apply(const struct gl_provision_config *config);
int gl_provision_start(void);
int gl_provision_stop(void);
int gl_provision_snapshot(struct gl_provision_snapshot *out);
int gl_provision_verify_current_sim(void);
void gl_provision_set_busy(bool busy);
bool gl_provision_is_started(void);
int gl_provision_receiver_start(void);
/* Returns stored non-secret DER SPKI only while USB provision is pending. */
int gl_provision_identity_public_der(uint8_t *der, size_t capacity, size_t *length);
/* Called only after the enrollment response has been strictly validated. */
int gl_provision_identity_activate(void);

#endif
