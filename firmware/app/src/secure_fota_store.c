#include "secure_fota_store.h"

#include <errno.h>
#include <string.h>
#include <zephyr/settings/settings.h>

#define FOTA_STORE_KEY "geologkit/fota/offer"
#define FOTA_REJECTED_KEY "geologkit/fota/rejected"
#define FOTA_STORE_SIZE (4u + 1u + GL_FOTA_MANIFEST_WIRE_SIZE)

int gl_fota_store_load(uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE], uint8_t *stored_state)
{
	if (wire == NULL || stored_state == NULL) {
		return -EINVAL;
	}
	uint8_t record[FOTA_STORE_SIZE];
	ssize_t len = settings_load_one(FOTA_STORE_KEY, record, sizeof(record));
	if (len < 0) {
		return (int)len;
	}
	if ((size_t)len != sizeof(record) || memcmp(record, "GLFS", 4u) != 0 ||
	    (record[4] != GL_FOTA_STORED_DOWNLOADING &&
	     record[4] != GL_FOTA_STORED_REBOOT_PENDING)) {
		return -EBADMSG;
	}
	*stored_state = record[4];
	memcpy(wire, record + 5u, GL_FOTA_MANIFEST_WIRE_SIZE);
	return 0;
}

int gl_fota_store_save(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE], uint8_t stored_state)
{
	if (wire == NULL || (stored_state != GL_FOTA_STORED_DOWNLOADING &&
			     stored_state != GL_FOTA_STORED_REBOOT_PENDING)) {
		return -EINVAL;
	}
	uint8_t record[FOTA_STORE_SIZE];
	memcpy(record, "GLFS", 4u);
	record[4] = stored_state;
	memcpy(record + 5u, wire, GL_FOTA_MANIFEST_WIRE_SIZE);
	return settings_save_one(FOTA_STORE_KEY, record, sizeof(record));
}

int gl_fota_store_clear(void)
{
	int rc = settings_delete(FOTA_STORE_KEY);
	return rc == -ENOENT ? 0 : rc;
}

int gl_fota_store_rejected_save(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE])
{
	if (wire == NULL) {
		return -EINVAL;
	}
	return settings_save_one(FOTA_REJECTED_KEY, wire, GL_FOTA_MANIFEST_WIRE_SIZE);
}

int gl_fota_store_rejected_match(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE], bool *matches)
{
	if (wire == NULL || matches == NULL) {
		return -EINVAL;
	}
	uint8_t rejected[GL_FOTA_MANIFEST_WIRE_SIZE];
	ssize_t len = settings_load_one(FOTA_REJECTED_KEY, rejected, sizeof(rejected));
	if (len == -ENOENT) {
		*matches = false;
		return 0;
	}
	if (len < 0) {
		return (int)len;
	}
	if ((size_t)len != sizeof(rejected)) {
		return -EBADMSG;
	}
	*matches = gl_fota_same_offer(rejected, wire);
	return 0;
}

int gl_fota_store_rejected_floor(uint32_t *version_floor)
{
	if (version_floor == NULL) {
		return -EINVAL;
	}
	uint8_t rejected[GL_FOTA_MANIFEST_WIRE_SIZE];
	ssize_t len = settings_load_one(FOTA_REJECTED_KEY, rejected, sizeof(rejected));
	if (len == -ENOENT) {
		*version_floor = 0u;
		return 0;
	}
	if (len < 0) {
		return (int)len;
	}
	if ((size_t)len != sizeof(rejected)) {
		return -EBADMSG;
	}
	*version_floor = ((uint32_t)rejected[8] << 24) | ((uint32_t)rejected[9] << 16) |
			 ((uint32_t)rejected[10] << 8) | rejected[11];
	return 0;
}

int gl_fota_store_rejected_clear(void)
{
	int rc = settings_delete(FOTA_REJECTED_KEY);
	return rc == -ENOENT ? 0 : rc;
}

