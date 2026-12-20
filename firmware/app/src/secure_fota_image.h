#ifndef GEOLOGKIT_SECURE_FOTA_IMAGE_H
#define GEOLOGKIT_SECURE_FOTA_IMAGE_H

#include <stddef.h>
#include <stdint.h>

/* Hash the downloaded image bytes directly from MCUboot's secondary slot.
 * This is a post-dfu_target_done gate and must run before scheduling reboot. */
int gl_fota_secondary_image_sha256(size_t image_size, uint8_t digest_out[32]);
int gl_fota_secondary_slot_size_get(size_t *size_out);

#endif
