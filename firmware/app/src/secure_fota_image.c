#include "secure_fota_image.h"

#include <errno.h>
#include <psa/crypto.h>
#include <string.h>
#include <zephyr/storage/flash_map.h>

#define GL_FOTA_HASH_CHUNK 512u

int gl_fota_secondary_slot_size_get(size_t *size_out)
{
	if (size_out == NULL) {
		return -EINVAL;
	}
	const struct flash_area *area = NULL;
	int rc = flash_area_open(FIXED_PARTITION_ID(slot1_partition), &area);
	if (rc != 0) {
		return rc;
	}
	*size_out = area->fa_size;
	flash_area_close(area);
	return 0;
}

int gl_fota_secondary_image_sha256(size_t image_size, uint8_t digest_out[32])
{
	if (image_size == 0u || digest_out == NULL) {
		return -EINVAL;
	}
	const struct flash_area *area = NULL;
	int rc = flash_area_open(FIXED_PARTITION_ID(slot1_partition), &area);
	if (rc != 0) {
		return rc;
	}
	if (image_size > area->fa_size) {
		flash_area_close(area);
		return -EFBIG;
	}
	psa_status_t status = psa_crypto_init();
	psa_hash_operation_t operation = PSA_HASH_OPERATION_INIT;
	if (status == PSA_SUCCESS) {
		status = psa_hash_setup(&operation, PSA_ALG_SHA_256);
	}
	uint8_t buffer[GL_FOTA_HASH_CHUNK];
	for (size_t offset = 0u; status == PSA_SUCCESS && offset < image_size;) {
		size_t count = image_size - offset;
		if (count > sizeof(buffer)) {
			count = sizeof(buffer);
		}
		rc = flash_area_read(area, offset, buffer, count);
		if (rc != 0) {
			status = PSA_ERROR_STORAGE_FAILURE;
			break;
		}
		status = psa_hash_update(&operation, buffer, count);
		offset += count;
	}
	if (status == PSA_SUCCESS) {
		size_t output_length = 0u;
		status = psa_hash_finish(&operation, digest_out, 32u, &output_length);
		if (status == PSA_SUCCESS && output_length != 32u) {
			status = PSA_ERROR_CORRUPTION_DETECTED;
		}
	} else {
		(void)psa_hash_abort(&operation);
	}
	flash_area_close(area);
	memset(buffer, 0, sizeof(buffer));
	return status == PSA_SUCCESS ? 0 : -EIO;
}
