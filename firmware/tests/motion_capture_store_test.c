#include "geologkit_capture_store.h"

#include <assert.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static uint8_t flash_bytes[2u * GL_CAPTURE_STORE_SLOT_SIZE];
static bool fail_sha256;

static int mock_read(void *context, size_t offset, void *output, size_t length)
{
	uint8_t *bytes = context;
	if (offset > sizeof(flash_bytes) || length > sizeof(flash_bytes) - offset) return -ERANGE;
	memcpy(output, bytes + offset, length);
	return 0;
}

static int mock_write(void *context, size_t offset, const void *input, size_t length)
{
	uint8_t *bytes = context;
	const uint8_t *source = input;
	if (offset > sizeof(flash_bytes) || length > sizeof(flash_bytes) - offset) return -ERANGE;
	for (size_t i = 0; i < length; ++i) {
		if ((bytes[offset + i] & source[i]) != source[i]) return -EIO;
		bytes[offset + i] = source[i];
	}
	return 0;
}

static int mock_erase(void *context, size_t offset, size_t length)
{
	uint8_t *bytes = context;
	if (offset > sizeof(flash_bytes) || length > sizeof(flash_bytes) - offset) return -ERANGE;
	memset(bytes + offset, 0xff, length);
	return 0;
}

static int mock_sha256(void *context, size_t offset, size_t length, uint8_t digest[32])
{
	if (fail_sha256) return -EIO;
	uint8_t *bytes = context;
	if (offset > sizeof(flash_bytes) || length > sizeof(flash_bytes) - offset) return -ERANGE;
	uint32_t crc = gl_capture_crc32(bytes + offset, length);
	for (unsigned i = 0; i < 32u; ++i) digest[i] = (uint8_t)(crc >> ((i & 3u) * 8u));
	return 0;
}

static gl_capture_store_io io(void)
{
	return (gl_capture_store_io){
		.context = flash_bytes,
		.size = sizeof(flash_bytes),
		.read = mock_read,
		.write = mock_write,
		.erase = mock_erase,
		.sha256 = mock_sha256,
	};
}

int main(void)
{
	memset(flash_bytes, 0xff, sizeof(flash_bytes));
	gl_capture_store store;
	gl_capture_store_io backend = io();
	assert(gl_capture_store_init(&store, &backend) == 0);
	assert(gl_capture_store_begin(&store, 0x1122334455667788ULL) == 0);
	int32_t xyz[3] = {1000, -2000, 3000};
	for (uint32_t i = 0; i < 32u; ++i)
		assert(gl_capture_store_add_sample(&store, GL_CAPTURE_ACCELEROMETER,
						   1000000u + (uint64_t)i * 200000u, xyz) == 0);
	assert(gl_capture_store_note_drop(&store, GL_CAPTURE_MAGNETOMETER) == 0);
	assert(gl_capture_store_add_sample(&store, GL_CAPTURE_MAGNETOMETER, 2000000u, xyz) == 0);
	gl_capture_store_manifest manifest;
	assert(gl_capture_store_finish(&store, &manifest) == 0);
	assert(manifest.state == GL_CAPTURE_STORE_COMPLETE && manifest.data_size > 0u);
	assert(manifest.frame_count == 2u && manifest.sample_count[0] == 32u);
	assert(manifest.sensor_frame_count[0] == 1u && manifest.sensor_frame_count[2] == 1u);
	assert(manifest.dropped_count[2] == 1u && manifest.sensor_mask == 5u);
	gl_capture_store_manifest listed;
	assert(gl_capture_store_list(&store, 0u, &listed) == 0);
	assert(listed.capture_id == manifest.capture_id && listed.state == GL_CAPTURE_STORE_COMPLETE);
	uint8_t prefix[4];
	assert(gl_capture_store_read(&store, manifest.capture_id, 0u, prefix, sizeof(prefix)) == 0);
	assert(memcmp(prefix, "GLWC", sizeof(prefix)) == 0);

	/* Eight committed frames create a durable progress record before completion. */
	assert(gl_capture_store_begin(&store, 0x2233445566778899ULL) == 0);
	for (uint32_t i = 0; i < 9u * GL_CAPTURE_STORE_SAMPLES_PER_FRAME; ++i)
		assert(gl_capture_store_add_sample(&store, GL_CAPTURE_GYROSCOPE,
						   5000000u + (uint64_t)i * 100000u, xyz) == 0);
	fail_sha256 = true;
	assert(gl_capture_store_finish(&store, NULL) == -EIO);
	gl_capture_store_abort(&store);
	fail_sha256 = false;
	gl_capture_store recovered;
	assert(gl_capture_store_init(&recovered, &backend) == 0);
	assert(gl_capture_store_list(&recovered, 1u, &listed) == 0);
	assert(listed.state == GL_CAPTURE_STORE_WRITING && listed.frame_count == 8u);
	assert(gl_capture_store_finalize(&recovered, listed.capture_id, 8u, NULL) == -EBADMSG);
	assert(gl_capture_store_finalize(&recovered, listed.capture_id, 9u, &listed) == 0);
	assert(listed.state == GL_CAPTURE_STORE_COMPLETE && listed.frame_count == 9u);
	assert(listed.data_size > 0u && listed.sample_count[1] == 9u * 32u);
	assert(gl_capture_store_begin(&recovered, 0x33445566778899aaULL) == -ENOSPC);
	assert(gl_capture_store_erase(&recovered, listed.capture_id) == 0);
	assert(gl_capture_store_begin(&recovered, 0x33445566778899aaULL) == 0);
	assert(gl_capture_store_add_sample(&recovered, GL_CAPTURE_BMI270_ACCELEROMETER,
						   9000000u, xyz) == 0);
	assert(gl_capture_store_finish(&recovered, &listed) == 0);
	assert(listed.sensor_frame_count[3] == 1u && listed.sample_count[3] == 1u);
	return 0;
}
