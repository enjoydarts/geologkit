#ifndef GEOLOGKIT_SECURE_FOTA_STORE_H
#define GEOLOGKIT_SECURE_FOTA_STORE_H

#include "secure_fota_manifest.h"

int gl_fota_store_load(uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE], uint8_t *stored_state);
int gl_fota_store_save(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE], uint8_t stored_state);
int gl_fota_store_clear(void);
int gl_fota_store_rejected_save(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE]);
int gl_fota_store_rejected_match(const uint8_t wire[GL_FOTA_MANIFEST_WIRE_SIZE], bool *matches);
int gl_fota_store_rejected_floor(uint32_t *version_floor);
int gl_fota_store_rejected_clear(void);

#define GL_FOTA_STORED_DOWNLOADING 1u
#define GL_FOTA_STORED_REBOOT_PENDING 2u

#endif
