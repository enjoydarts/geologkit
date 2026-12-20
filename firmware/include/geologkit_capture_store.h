#ifndef GEOLOGKIT_CAPTURE_STORE_H
#define GEOLOGKIT_CAPTURE_STORE_H

#include "geologkit_capture.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GL_CAPTURE_STORE_SLOT_SIZE (128u * 1024u)
#define GL_CAPTURE_STORE_HEADER_SIZE 8192u
#define GL_CAPTURE_STORE_DATA_CAPACITY (GL_CAPTURE_STORE_SLOT_SIZE - GL_CAPTURE_STORE_HEADER_SIZE)
#define GL_CAPTURE_STORE_SAMPLES_PER_FRAME 32u
#define GL_CAPTURE_STORE_SENSOR_COUNT 4u
#define GL_CAPTURE_STORE_MAX_SLOTS 32u
#define GL_CAPTURE_STORE_MANIFEST_SIZE 128u

typedef enum {
	GL_CAPTURE_STORE_WRITING = 1,
	GL_CAPTURE_STORE_COMPLETE = 2,
} gl_capture_store_state;

typedef struct {
	uint64_t capture_id;
	gl_capture_store_state state;
	uint32_t data_size;
	uint32_t frame_count;
	uint32_t sensor_mask;
	uint32_t sample_count[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint32_t dropped_count[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint32_t sensor_frame_count[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint64_t first_timestamp_us;
	uint64_t last_timestamp_us;
	uint8_t sha256[32];
	uint8_t slot;
} gl_capture_store_manifest;

/* Callbacks must enforce the backend's normal bounds and write granularity. */
typedef struct {
	void *context;
	size_t size;
	int (*read)(void *context, size_t offset, void *output, size_t length);
	int (*write)(void *context, size_t offset, const void *input, size_t length);
	int (*erase)(void *context, size_t offset, size_t length);
	int (*sha256)(void *context, size_t offset, size_t length, uint8_t digest[32]);
} gl_capture_store_io;

typedef struct {
	gl_capture_store_io io;
	bool active;
	uint8_t slot;
	uint64_t capture_id;
	gl_capture_store_manifest manifest;
	uint32_t next_frame[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint32_t pending_drops[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint64_t last_sample_us[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint64_t pending_start_us[GL_CAPTURE_STORE_SENSOR_COUNT];
	uint8_t pending_count[GL_CAPTURE_STORE_SENSOR_COUNT];
	gl_capture_sample pending[GL_CAPTURE_STORE_SENSOR_COUNT][GL_CAPTURE_STORE_SAMPLES_PER_FRAME];
} gl_capture_store;

int gl_capture_store_init(gl_capture_store *store, const gl_capture_store_io *io);
/* Never reuses a non-empty slot. A completed or interrupted capture must be
 * explicitly erased by id before its slot can be reused. */
int gl_capture_store_begin(gl_capture_store *store, uint64_t capture_id);
int gl_capture_store_add_sample(gl_capture_store *store, gl_capture_sensor sensor,
				uint64_t timestamp_us, const int32_t xyz_milli[3]);
int gl_capture_store_note_drop(gl_capture_store *store, gl_capture_sensor sensor);
int gl_capture_store_finish(gl_capture_store *store, gl_capture_store_manifest *manifest);
/* Recovery is accepted only when the requested frame count exactly matches a
 * contiguous, CRC-valid stream whose next flash bytes remain erased. */
int gl_capture_store_finalize(gl_capture_store *store, uint64_t capture_id,
			      uint32_t expected_frames, gl_capture_store_manifest *manifest);
/* Leaves the current slot marked in_progress and makes the writer available. */
void gl_capture_store_abort(gl_capture_store *store);
int gl_capture_store_list(gl_capture_store *store, uint8_t slot,
			  gl_capture_store_manifest *manifest);
int gl_capture_store_read(gl_capture_store *store, uint64_t capture_id, uint32_t offset,
			  void *output, size_t length);
int gl_capture_store_erase(gl_capture_store *store, uint64_t capture_id);
/* Explicit recovery for a torn metadata record that no longer has a valid id. */
int gl_capture_store_erase_slot(gl_capture_store *store, uint8_t slot);

#endif
