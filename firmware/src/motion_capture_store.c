#include "geologkit_capture_store.h"

#include <errno.h>
#include <limits.h>
#include <string.h>

#define RECORD_MAGIC "GLCM"
#define RECORD_VERSION 1u
#define RECORD_PROGRESS_OFFSET 0u
#define RECORD_FINAL_OFFSET 4096u
#define RECORDS_PER_PROGRESS_PAGE 32u
#define PROGRESS_INTERVAL_FRAMES 8u
#define FRAME_BUFFER_SIZE (GL_CAPTURE_HEADER_SIZE + \
	GL_CAPTURE_STORE_SAMPLES_PER_FRAME * GL_CAPTURE_SAMPLE_SIZE + GL_CAPTURE_TRAILER_SIZE)

static void put16(uint8_t *p, uint16_t v)
{
	p[0] = (uint8_t)v;
	p[1] = (uint8_t)(v >> 8);
}

static void put32(uint8_t *p, uint32_t v)
{
	for (unsigned i = 0; i < 4u; ++i) p[i] = (uint8_t)(v >> (8u * i));
}

static void put64(uint8_t *p, uint64_t v)
{
	for (unsigned i = 0; i < 8u; ++i) p[i] = (uint8_t)(v >> (8u * i));
}

static uint16_t get16(const uint8_t *p)
{
	return (uint16_t)p[0] | (uint16_t)((uint16_t)p[1] << 8);
}

static uint32_t get32(const uint8_t *p)
{
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
	       ((uint32_t)p[3] << 24);
}

static uint64_t get64(const uint8_t *p)
{
	uint64_t v = 0u;
	for (unsigned i = 0; i < 8u; ++i) v |= (uint64_t)p[i] << (8u * i);
	return v;
}

static size_t slot_base(uint8_t slot)
{
	return (size_t)slot * GL_CAPTURE_STORE_SLOT_SIZE;
}

static size_t data_base(uint8_t slot)
{
	return slot_base(slot) + GL_CAPTURE_STORE_HEADER_SIZE;
}

static int sensor_index(uint8_t sensor)
{
	if (sensor >= GL_CAPTURE_ACCELEROMETER && sensor <= GL_CAPTURE_BMI270_ACCELEROMETER)
		return (int)sensor - 1;
	return -1;
}

static void encode_manifest(const gl_capture_store_manifest *m, uint8_t out[GL_CAPTURE_STORE_MANIFEST_SIZE])
{
	memset(out, 0, GL_CAPTURE_STORE_MANIFEST_SIZE);
	memcpy(out, RECORD_MAGIC, 4u);
	put16(out + 4u, RECORD_VERSION);
	put16(out + 6u, (uint16_t)m->state);
	put64(out + 8u, m->capture_id);
	put32(out + 16u, m->data_size);
	put32(out + 20u, m->frame_count);
	put32(out + 24u, m->sensor_mask);
	for (unsigned i = 0; i < GL_CAPTURE_STORE_SENSOR_COUNT; ++i)
		put32(out + 28u + i * 4u, m->sample_count[i]);
	for (unsigned i = 0; i < GL_CAPTURE_STORE_SENSOR_COUNT; ++i)
		put32(out + 44u + i * 4u, m->dropped_count[i]);
	put64(out + 60u, m->first_timestamp_us);
	put64(out + 68u, m->last_timestamp_us);
	memcpy(out + 76u, m->sha256, sizeof(m->sha256));
	for (unsigned i = 0; i < GL_CAPTURE_STORE_SENSOR_COUNT; ++i)
		put32(out + 108u + i * 4u, m->sensor_frame_count[i]);
	put32(out + 124u, gl_capture_crc32(out, 124u));
}

static int decode_manifest(const uint8_t in[GL_CAPTURE_STORE_MANIFEST_SIZE], uint8_t slot,
			   gl_capture_store_manifest *m)
{
	if (memcmp(in, RECORD_MAGIC, 4u) != 0 || get16(in + 4u) != RECORD_VERSION ||
	    get32(in + 124u) != gl_capture_crc32(in, 124u)) return -EBADMSG;
	uint16_t state = get16(in + 6u);
	if ((state != GL_CAPTURE_STORE_WRITING && state != GL_CAPTURE_STORE_COMPLETE) ||
	    get64(in + 8u) == 0u || get32(in + 16u) > GL_CAPTURE_STORE_DATA_CAPACITY ||
	    get32(in + 20u) > GL_CAPTURE_STORE_DATA_CAPACITY / GL_CAPTURE_HEADER_SIZE)
		return -EBADMSG;
	memset(m, 0, sizeof(*m));
	m->state = (gl_capture_store_state)state;
	m->capture_id = get64(in + 8u);
	m->data_size = get32(in + 16u);
	m->frame_count = get32(in + 20u);
	m->sensor_mask = get32(in + 24u);
	for (unsigned i = 0; i < GL_CAPTURE_STORE_SENSOR_COUNT; ++i) {
		m->sample_count[i] = get32(in + 28u + i * 4u);
		m->dropped_count[i] = get32(in + 44u + i * 4u);
		m->sensor_frame_count[i] = get32(in + 108u + i * 4u);
	}
	m->first_timestamp_us = get64(in + 60u);
	m->last_timestamp_us = get64(in + 68u);
	memcpy(m->sha256, in + 76u, sizeof(m->sha256));
	m->slot = slot;
	return 0;
}

static int read_record(gl_capture_store *store, uint8_t slot, size_t relative,
		       gl_capture_store_manifest *manifest)
{
	uint8_t bytes[GL_CAPTURE_STORE_MANIFEST_SIZE];
	int rc = store->io.read(store->io.context, slot_base(slot) + relative, bytes, sizeof(bytes));
	if (rc != 0) return rc;
	return decode_manifest(bytes, slot, manifest);
}

static int write_record(gl_capture_store *store, uint8_t slot, size_t relative,
			const gl_capture_store_manifest *manifest)
{
	uint8_t bytes[GL_CAPTURE_STORE_MANIFEST_SIZE];
	encode_manifest(manifest, bytes);
	return store->io.write(store->io.context, slot_base(slot) + relative, bytes, sizeof(bytes));
}

static int slot_is_erased(gl_capture_store *store, uint8_t slot, bool *erased)
{
	uint8_t buffer[256];
	*erased = true;
	for (size_t offset = 0u; offset < GL_CAPTURE_STORE_SLOT_SIZE; offset += sizeof(buffer)) {
		int rc = store->io.read(store->io.context, slot_base(slot) + offset, buffer, sizeof(buffer));
		if (rc != 0) return rc;
		for (size_t i = 0; i < sizeof(buffer); ++i) {
			if (buffer[i] != 0xffu) {
				*erased = false;
				return 0;
			}
		}
	}
	return 0;
}

static int progress_record(gl_capture_store *store)
{
	if (store->manifest.frame_count == 0u ||
	    store->manifest.frame_count % PROGRESS_INTERVAL_FRAMES != 0u) return 0;
	uint32_t record_index = store->manifest.frame_count / PROGRESS_INTERVAL_FRAMES;
	if (record_index >= RECORDS_PER_PROGRESS_PAGE) return -ENOSPC;
	return write_record(store, store->slot,
		RECORD_PROGRESS_OFFSET + (size_t)record_index * GL_CAPTURE_STORE_MANIFEST_SIZE,
		&store->manifest);
}

static int flush_sensor(gl_capture_store *store, unsigned index)
{
	uint8_t count = store->pending_count[index];
	if (count == 0u) return 0;
	uint8_t frame[FRAME_BUFFER_SIZE];
	size_t length = 0u;
	uint8_t sensor = (uint8_t)(index + 1u);
	int rc = gl_capture_encode_frame(sensor, store->capture_id, store->next_frame[index],
		store->pending_drops[index], store->pending_start_us[index], store->pending[index],
		count, frame, sizeof(frame), &length);
	if (rc != 0) return -EINVAL;
	if (length > GL_CAPTURE_STORE_DATA_CAPACITY - store->manifest.data_size) return -ENOSPC;
	rc = store->io.write(store->io.context, data_base(store->slot) + store->manifest.data_size,
			     frame, length);
	if (rc != 0) return rc;
	store->manifest.data_size += (uint32_t)length;
	store->manifest.frame_count++;
	store->manifest.sensor_frame_count[index]++;
	store->manifest.sample_count[index] += count;
	store->manifest.dropped_count[index] += store->pending_drops[index];
	store->manifest.sensor_mask |= 1u << index;
	if (store->manifest.first_timestamp_us == 0u ||
	    store->manifest.first_timestamp_us > store->pending_start_us[index])
		store->manifest.first_timestamp_us = store->pending_start_us[index];
	store->manifest.last_timestamp_us = store->last_sample_us[index] > store->manifest.last_timestamp_us ?
		store->last_sample_us[index] : store->manifest.last_timestamp_us;
	store->next_frame[index]++;
	store->pending_count[index] = 0u;
	store->pending_drops[index] = 0u;
	return progress_record(store);
}

int gl_capture_store_init(gl_capture_store *store, const gl_capture_store_io *io)
{
	if (store == NULL || io == NULL || io->read == NULL || io->write == NULL ||
	    io->erase == NULL || io->sha256 == NULL ||
	    io->size < GL_CAPTURE_STORE_SLOT_SIZE ||
	    io->size / GL_CAPTURE_STORE_SLOT_SIZE > GL_CAPTURE_STORE_MAX_SLOTS) return -EINVAL;
	memset(store, 0, sizeof(*store));
	store->io = *io;
	return 0;
}

int gl_capture_store_list(gl_capture_store *store, uint8_t slot, gl_capture_store_manifest *manifest)
{
	if (store == NULL || manifest == NULL || slot >= store->io.size / GL_CAPTURE_STORE_SLOT_SIZE)
		return -EINVAL;
	gl_capture_store_manifest first;
	int rc = read_record(store, slot, RECORD_PROGRESS_OFFSET, &first);
	if (rc != 0) return rc;
	gl_capture_store_manifest completed;
	if (read_record(store, slot, RECORD_FINAL_OFFSET, &completed) == 0 &&
	    completed.state == GL_CAPTURE_STORE_COMPLETE && completed.capture_id == first.capture_id) {
		*manifest = completed;
		return 0;
	}
	*manifest = first;
	uint32_t last_index = 0u;
	for (uint32_t index = 1u; index < RECORDS_PER_PROGRESS_PAGE; ++index) {
		gl_capture_store_manifest next;
		rc = read_record(store, slot,
			RECORD_PROGRESS_OFFSET + (size_t)index * GL_CAPTURE_STORE_MANIFEST_SIZE, &next);
		if (rc != 0 || next.capture_id != first.capture_id || next.state != GL_CAPTURE_STORE_WRITING)
			break;
		if (next.frame_count <= manifest->frame_count) break;
		*manifest = next;
		last_index = index;
	}
	(void)last_index;
	return 0;
}

int gl_capture_store_begin(gl_capture_store *store, uint64_t capture_id)
{
	if (store == NULL || capture_id == 0u || store->active) return -EINVAL;
	uint8_t slot = 0u;
	bool found = false;
	for (; slot < store->io.size / GL_CAPTURE_STORE_SLOT_SIZE; ++slot) {
		bool erased = false;
		int rc = slot_is_erased(store, slot, &erased);
		if (rc != 0) return rc;
		if (erased) {
			found = true;
			break;
		}
	}
	if (!found) return -ENOSPC;
	memset(&store->manifest, 0, sizeof(store->manifest));
	memset(store->next_frame, 0, sizeof(store->next_frame));
	memset(store->pending_drops, 0, sizeof(store->pending_drops));
	memset(store->last_sample_us, 0, sizeof(store->last_sample_us));
	memset(store->pending_start_us, 0, sizeof(store->pending_start_us));
	memset(store->pending_count, 0, sizeof(store->pending_count));
	memset(store->pending, 0, sizeof(store->pending));
	store->active = true;
	store->slot = slot;
	store->capture_id = capture_id;
	store->manifest.capture_id = capture_id;
	store->manifest.state = GL_CAPTURE_STORE_WRITING;
	store->manifest.slot = slot;
	int rc = write_record(store, slot, RECORD_PROGRESS_OFFSET, &store->manifest);
	if (rc != 0) store->active = false;
	return rc;
}

int gl_capture_store_note_drop(gl_capture_store *store, gl_capture_sensor sensor)
{
	int index = sensor_index((uint8_t)sensor);
	if (store == NULL || !store->active || index < 0) return -EINVAL;
	if (store->pending_drops[index] == UINT32_MAX) return -EOVERFLOW;
	store->pending_drops[index]++;
	return 0;
}

int gl_capture_store_add_sample(gl_capture_store *store, gl_capture_sensor sensor,
				uint64_t timestamp_us, const int32_t xyz_milli[3])
{
	int index = sensor_index((uint8_t)sensor);
	if (store == NULL || !store->active || xyz_milli == NULL || index < 0 || timestamp_us == 0u)
		return -EINVAL;
	if (store->last_sample_us[index] != 0u && timestamp_us <= store->last_sample_us[index])
		return -ERANGE;
	if (store->pending_count[index] == GL_CAPTURE_STORE_SAMPLES_PER_FRAME) {
		int rc = flush_sensor(store, (unsigned)index);
		if (rc != 0) return rc;
	}
	uint8_t n = store->pending_count[index];
	uint64_t delta = n == 0u ? 0u : timestamp_us - store->last_sample_us[index];
	if (delta > UINT32_MAX) return -ERANGE;
	store->pending[index][n].delta_us = (uint32_t)delta;
	memcpy(store->pending[index][n].xyz_milli, xyz_milli, sizeof(store->pending[index][n].xyz_milli));
	if (n == 0u) store->pending_start_us[index] = timestamp_us;
	store->pending_count[index]++;
	store->last_sample_us[index] = timestamp_us;
	return 0;
}

int gl_capture_store_finish(gl_capture_store *store, gl_capture_store_manifest *manifest)
{
	if (store == NULL || !store->active) return -EINVAL;
	for (unsigned index = 0; index < GL_CAPTURE_STORE_SENSOR_COUNT; ++index) {
		int rc = flush_sensor(store, index);
		if (rc != 0) return rc;
		store->manifest.dropped_count[index] += store->pending_drops[index];
		store->pending_drops[index] = 0u;
	}
	if (store->manifest.frame_count == 0u) return -ENODATA;
	int rc = store->io.sha256(store->io.context, data_base(store->slot),
				  store->manifest.data_size, store->manifest.sha256);
	if (rc != 0) return rc;
	store->manifest.state = GL_CAPTURE_STORE_COMPLETE;
	rc = write_record(store, store->slot, RECORD_FINAL_OFFSET, &store->manifest);
	if (rc != 0) return rc;
	store->active = false;
	if (manifest != NULL) *manifest = store->manifest;
	return 0;
}

int gl_capture_store_finalize(gl_capture_store *store, uint64_t capture_id,
			      uint32_t expected_frames, gl_capture_store_manifest *manifest_out)
{
	if (store == NULL || capture_id == 0u || expected_frames == 0u || store->active)
		return -EINVAL;
	gl_capture_store_manifest manifest;
	uint8_t slot = 0u;
	bool found = false;
	for (; slot < store->io.size / GL_CAPTURE_STORE_SLOT_SIZE; ++slot) {
		if (gl_capture_store_list(store, slot, &manifest) == 0 &&
		    manifest.capture_id == capture_id) {
			found = true;
			break;
		}
	}
	if (!found) return -ENOENT;
	if (manifest.state == GL_CAPTURE_STORE_COMPLETE) {
		if (manifest_out != NULL) *manifest_out = manifest;
		return expected_frames == manifest.frame_count ? 0 : -EINVAL;
	}
	if (expected_frames > GL_CAPTURE_STORE_DATA_CAPACITY /
					      (GL_CAPTURE_HEADER_SIZE + GL_CAPTURE_TRAILER_SIZE + GL_CAPTURE_SAMPLE_SIZE))
		return -EFBIG;
	if (manifest.frame_count > expected_frames) return -EINVAL;

	memset(&manifest, 0, sizeof(manifest));
	manifest.capture_id = capture_id;
	manifest.state = GL_CAPTURE_STORE_WRITING;
	manifest.slot = slot;
	uint32_t next_frame[GL_CAPTURE_STORE_SENSOR_COUNT] = {0};
	uint64_t last_timestamp[GL_CAPTURE_STORE_SENSOR_COUNT] = {0};
	uint8_t frame[GL_CAPTURE_STORE_HEADER_SIZE + GL_CAPTURE_STORE_SAMPLES_PER_FRAME *
		      GL_CAPTURE_SAMPLE_SIZE + GL_CAPTURE_TRAILER_SIZE];
	uint32_t cursor = 0u;
	for (uint32_t frame_number = 0u; frame_number < expected_frames; ++frame_number) {
		uint8_t header[GL_CAPTURE_HEADER_SIZE];
		int rc = store->io.read(store->io.context, data_base(slot) + cursor,
				       header, sizeof(header));
		if (rc != 0) return rc;
		uint8_t sensor = header[5];
		int index = sensor_index(sensor);
		uint16_t count = get16(header + 20u);
		uint32_t payload = get32(header + 36u);
		if (memcmp(header, "GLWC", 4u) != 0 || header[4] != GL_CAPTURE_VERSION ||
		    get16(header + 6u) != 0u || get16(header + 22u) != 0u || index < 0 ||
		    get64(header + 8u) != capture_id || get32(header + 16u) != next_frame[index] ||
		    count == 0u || count > GL_CAPTURE_STORE_SAMPLES_PER_FRAME ||
		    payload != (uint32_t)count * GL_CAPTURE_SAMPLE_SIZE) return -EBADMSG;
		size_t frame_length = GL_CAPTURE_HEADER_SIZE + payload + GL_CAPTURE_TRAILER_SIZE;
		if (frame_length > sizeof(frame) || cursor > GL_CAPTURE_STORE_DATA_CAPACITY - frame_length)
			return -EFBIG;
		memcpy(frame, header, sizeof(header));
		rc = store->io.read(store->io.context, data_base(slot) + cursor + sizeof(header),
				    frame + sizeof(header), payload + GL_CAPTURE_TRAILER_SIZE);
		if (rc != 0) return rc;
		if (get32(frame + GL_CAPTURE_HEADER_SIZE + payload) !=
		    gl_capture_crc32(frame, GL_CAPTURE_HEADER_SIZE + payload)) return -EBADMSG;
		uint64_t timestamp = get64(frame + 28u);
		for (uint16_t sample = 0u; sample < count; ++sample) {
			uint32_t delta = get32(frame + GL_CAPTURE_HEADER_SIZE +
					       (size_t)sample * GL_CAPTURE_SAMPLE_SIZE);
			if ((sample == 0u && delta != 0u) || (sample != 0u && delta == 0u) ||
			    (sample != 0u && UINT64_MAX - timestamp < delta)) return -EBADMSG;
			if (sample != 0u) timestamp += delta;
			if (last_timestamp[index] != 0u && sample == 0u && timestamp <= last_timestamp[index])
				return -EBADMSG;
			last_timestamp[index] = timestamp;
		}
		uint32_t dropped = get32(frame + 24u);
		if (UINT32_MAX - manifest.sample_count[index] < count ||
		    UINT32_MAX - manifest.dropped_count[index] < dropped) return -EOVERFLOW;
		manifest.sample_count[index] += count;
		manifest.dropped_count[index] += dropped;
		manifest.sensor_frame_count[index]++;
		manifest.sensor_mask |= 1u << index;
		uint64_t first_timestamp = get64(frame + 28u);
		if (manifest.first_timestamp_us == 0u || first_timestamp < manifest.first_timestamp_us)
			manifest.first_timestamp_us = first_timestamp;
		if (timestamp > manifest.last_timestamp_us) manifest.last_timestamp_us = timestamp;
		next_frame[index]++;
		manifest.frame_count++;
		cursor += (uint32_t)frame_length;
	}
	if (manifest.frame_count != expected_frames) return -EBADMSG;
	uint8_t tail[4];
	int rc = store->io.read(store->io.context, data_base(slot) + cursor, tail, sizeof(tail));
	if (rc != 0) return rc;
	if (tail[0] != 0xffu || tail[1] != 0xffu || tail[2] != 0xffu || tail[3] != 0xffu)
		return -EBADMSG;
	manifest.data_size = cursor;
	rc = store->io.sha256(store->io.context, data_base(slot), cursor, manifest.sha256);
	if (rc != 0) return rc;
	manifest.state = GL_CAPTURE_STORE_COMPLETE;
	rc = write_record(store, slot, RECORD_FINAL_OFFSET, &manifest);
	if (rc == 0 && manifest_out != NULL) *manifest_out = manifest;
	return rc;
}

void gl_capture_store_abort(gl_capture_store *store)
{
	if (store != NULL) store->active = false;
}

int gl_capture_store_read(gl_capture_store *store, uint64_t capture_id, uint32_t offset,
			  void *output, size_t length)
{
	if (store == NULL || output == NULL || length == 0u || length > 1024u) return -EINVAL;
	for (uint8_t slot = 0; slot < store->io.size / GL_CAPTURE_STORE_SLOT_SIZE; ++slot) {
		gl_capture_store_manifest manifest;
		if (gl_capture_store_list(store, slot, &manifest) != 0 ||
		    manifest.capture_id != capture_id) continue;
		if (manifest.state != GL_CAPTURE_STORE_COMPLETE) return -EINPROGRESS;
		if (offset > manifest.data_size || length > manifest.data_size - offset) return -ERANGE;
		return store->io.read(store->io.context, data_base(slot) + offset, output, length);
	}
	return -ENOENT;
}

int gl_capture_store_erase(gl_capture_store *store, uint64_t capture_id)
{
	if (store == NULL || capture_id == 0u || store->active) return -EINVAL;
	for (uint8_t slot = 0; slot < store->io.size / GL_CAPTURE_STORE_SLOT_SIZE; ++slot) {
		gl_capture_store_manifest manifest;
		if (gl_capture_store_list(store, slot, &manifest) != 0 || manifest.capture_id != capture_id)
			continue;
		return store->io.erase(store->io.context, slot_base(slot), GL_CAPTURE_STORE_SLOT_SIZE);
	}
	return -ENOENT;
}

int gl_capture_store_erase_slot(gl_capture_store *store, uint8_t slot)
{
	if (store == NULL || store->active || slot >= store->io.size / GL_CAPTURE_STORE_SLOT_SIZE)
		return -EINVAL;
	return store->io.erase(store->io.context, slot_base(slot), GL_CAPTURE_STORE_SLOT_SIZE);
}
