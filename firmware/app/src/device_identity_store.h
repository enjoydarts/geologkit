#ifndef GEOLOGKIT_DEVICE_IDENTITY_STORE_H
#define GEOLOGKIT_DEVICE_IDENTITY_STORE_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <zephyr/fs/nvs.h>
#include <zephyr/kernel.h>
#include <zephyr/storage/flash_map.h>
#include "provision.h"
#include "device_identity.h"
#define GL_IDENTITY_SIM_DIGEST_SIZE 32U
enum gl_identity_store_state {
	GL_IDENTITY_STORE_PENDING = 1,
	GL_IDENTITY_STORE_ACTIVE = 2,
};
struct gl_device_identity_snapshot {
	char device_uuid[GL_PROVISION_UUID_LEN + 1U];
	enum gl_provision_profile profile;
	char apn[GL_PROVISION_APN_MAX + 1U];
	uint8_t sim_digest[GL_IDENTITY_SIM_DIGEST_SIZE];
	uint8_t public_der[GL_DEVICE_IDENTITY_PUBLIC_DER_MAX];
	uint16_t public_der_len;
	enum gl_identity_store_state state;
	bool started;
};
struct gl_device_identity_store {
	struct nvs_fs fs;
	struct k_mutex lock;
	const struct flash_area *area;
	bool initialized;
};
int gl_identity_store_init(struct gl_device_identity_store *store, uint8_t partition_id);
void gl_identity_store_close(struct gl_device_identity_store *store);
int gl_identity_store_load(struct gl_device_identity_store *store,
			   struct gl_device_identity_snapshot *snapshot);
int gl_identity_store_begin_pending(struct gl_device_identity_store *store,
				    const char *uuid, enum gl_provision_profile profile,
				    const char *apn, const uint8_t sim_digest[32]);
int gl_identity_store_store_public_der(struct gl_device_identity_store *store,
				       const uint8_t *public_der, size_t public_der_len);
/* Rebind candidate is separate; interrupted rebind preserves the active tuple. */
int gl_identity_store_begin_rebind(struct gl_device_identity_store *store,
				   const char *uuid, enum gl_provision_profile profile,
				   const char *apn, const uint8_t sim_digest[32]);
int gl_identity_store_load_rebind(struct gl_device_identity_store *store,
				  struct gl_device_identity_snapshot *snapshot);
int gl_identity_store_activate_rebind(struct gl_device_identity_store *store,
				      bool verified_enrollment_ack, bool explicit_start,
				      const char *uuid, const uint8_t sim_digest[32]);
int gl_identity_store_cancel_rebind(struct gl_device_identity_store *store);
int gl_identity_store_activate(struct gl_device_identity_store *store,
			      bool verified_enrollment_ack, bool explicit_start,
			      const char *uuid, const uint8_t sim_digest[32]);
int gl_identity_store_start(struct gl_device_identity_store *store, bool explicit_start);
int gl_identity_store_stop(struct gl_device_identity_store *store);
int gl_identity_store_clear(struct gl_device_identity_store *store);
#endif
