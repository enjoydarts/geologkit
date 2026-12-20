#include "motion_capture_store.h"

#include <errno.h>
#include <tinycrypt/sha256.h>
#include <tinycrypt/constants.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zephyr/device.h>
#include <zephyr/drivers/uart.h>
#include <zephyr/kernel.h>
#include <zephyr/storage/flash_map.h>
#include <zephyr/sys/printk.h>

#define CAPTURE_PARTITION_ID FIXED_PARTITION_ID(geologkit_motion_capture)
#define USB_LINE_MAX 112u
#define USB_READ_MAX 512u
#define SHA_CHUNK_SIZE 512u

static const struct device *const capture_uart = DEVICE_DT_GET(DT_CHOSEN(zephyr_console));
static const struct flash_area *capture_area;
static gl_capture_store capture_store;
static int capture_store_status = -ENODEV;

static int area_read(void *context, size_t offset, void *output, size_t length)
{
	const struct flash_area *area = context;
	return flash_area_read(area, offset, output, length);
}

static int area_write(void *context, size_t offset, const void *input, size_t length)
{
	const struct flash_area *area = context;
	int rc = flash_area_write(area, offset, input, length);
	if (rc != 0)
		printk("GEOLOGKIT_MOTION_CAL {\"event\":\"capture_flash_write_error\","
		       "\"rc\":%d,\"offset\":%u,\"length\":%u}\n", rc,
		       (unsigned int)offset, (unsigned int)length);
	return rc;
}

static int area_erase(void *context, size_t offset, size_t length)
{
	const struct flash_area *area = context;
	return flash_area_erase(area, offset, length);
}

static int area_sha256(void *context, size_t offset, size_t length, uint8_t digest[32])
{
	const struct flash_area *area = context;
	struct tc_sha256_state_struct state;
	if (tc_sha256_init(&state) != TC_CRYPTO_SUCCESS) return -EIO;
	uint8_t buffer[SHA_CHUNK_SIZE];
	for (size_t cursor = 0u; cursor < length;) {
		size_t count = length - cursor;
		if (count > sizeof(buffer)) count = sizeof(buffer);
		int rc = flash_area_read(area, offset + cursor, buffer, count);
		if (rc != 0) return rc;
		if (tc_sha256_update(&state, buffer, count) != TC_CRYPTO_SUCCESS) return -EIO;
		cursor += count;
	}
	int rc = tc_sha256_final(digest, &state) == TC_CRYPTO_SUCCESS ? 0 : -EIO;
	memset(buffer, 0, sizeof(buffer));
	return rc;
}

int gl_motion_capture_store_init(void)
{
	if (!device_is_ready(capture_uart)) return -ENODEV;
	int rc = flash_area_open(CAPTURE_PARTITION_ID, &capture_area);
	if (rc != 0) return rc;
	gl_capture_store_io io = {
		.context = (void *)capture_area,
		.size = capture_area->fa_size,
		.read = area_read,
		.write = area_write,
		.erase = area_erase,
		.sha256 = area_sha256,
	};
	capture_store_status = gl_capture_store_init(&capture_store, &io);
	return capture_store_status;
}

int gl_motion_capture_begin(uint64_t capture_id)
{
	if (capture_store_status != 0) return capture_store_status;
	return gl_capture_store_begin(&capture_store, capture_id);
}

int gl_motion_capture_add(gl_capture_sensor sensor, uint64_t timestamp_us,
			  const int32_t xyz_milli[3])
{
	if (capture_store_status != 0) return capture_store_status;
	return gl_capture_store_add_sample(&capture_store, sensor, timestamp_us, xyz_milli);
}

int gl_motion_capture_drop(gl_capture_sensor sensor)
{
	if (capture_store_status != 0) return capture_store_status;
	return gl_capture_store_note_drop(&capture_store, sensor);
}

int gl_motion_capture_finish(gl_capture_store_manifest *manifest)
{
	if (capture_store_status != 0) return capture_store_status;
	return gl_capture_store_finish(&capture_store, manifest);
}

int gl_motion_capture_finalize(uint64_t capture_id, uint32_t expected_frames,
			       gl_capture_store_manifest *manifest)
{
	if (capture_store_status != 0) return capture_store_status;
	return gl_capture_store_finalize(&capture_store, capture_id, expected_frames, manifest);
}

void gl_motion_capture_abort(void)
{
	gl_capture_store_abort(&capture_store);
}

static void usb_write(const uint8_t *bytes, size_t length)
{
	for (size_t i = 0u; i < length; ++i) uart_poll_out(capture_uart, bytes[i]);
}

static void usb_text(const char *text)
{
	usb_write((const uint8_t *)text, strlen(text));
}

static void usb_printf(const char *format, ...)
{
	char buffer[800];
	va_list args;
	va_start(args, format);
	int length = vsnprintk(buffer, sizeof(buffer), format, args);
	va_end(args);
	if (length > 0) {
		size_t count = (size_t)length;
		if (count >= sizeof(buffer)) count = sizeof(buffer) - 1u;
		usb_write((const uint8_t *)buffer, count);
	}
}

static void manifest_reply(const gl_capture_store_manifest *m)
{
	static const char *const names[GL_CAPTURE_STORE_SENSOR_COUNT] = {
		"accelerometer", "gyroscope", "magnetometer", "bmi270_accelerometer",
	};
	uint32_t samples = 0u, dropped = 0u;
	for (unsigned i = 0; i < GL_CAPTURE_STORE_SENSOR_COUNT; ++i) {
		samples += m->sample_count[i];
		dropped += m->dropped_count[i];
	}
	usb_printf("GLC1:M {\"format\":\"GeoLogKit USB waveform capture\",\"version\":1,"
		   "\"capture_id\":\"%016llx\",\"state\":\"%s\","
		   "\"encoding\":\"i32_milli_units_xyz_delta_us\",\"byte_order\":\"little-endian\","
		   "\"size_bytes\":%u,\"frame_count\":%u,\"sample_count\":%u,"
		   "\"dropped_count\":%u,\"first_timestamp_us\":%llu,"
		   "\"last_timestamp_us\":%llu,\"time_quality\":\"monotonic\",\"sha256\":\"",
		   (unsigned long long)m->capture_id,
		   m->state == GL_CAPTURE_STORE_COMPLETE ? "complete" : "in_progress",
		   m->data_size, m->frame_count, samples, dropped,
		   (unsigned long long)m->first_timestamp_us,
		   (unsigned long long)m->last_timestamp_us);
	for (unsigned i = 0; i < sizeof(m->sha256); ++i) usb_printf("%02x", m->sha256[i]);
	usb_text("\",\"sensors\":{");
	bool first = true;
	for (unsigned i = 0; i < GL_CAPTURE_STORE_SENSOR_COUNT; ++i) {
		if ((m->sensor_mask & (1u << i)) == 0u) continue;
		usb_printf("%s\"%s\":{\"frame_count\":%u,\"sample_count\":%u,\"dropped_count\":%u}",
		   first ? "" : ",", names[i], m->sensor_frame_count[i],
			   m->sample_count[i], m->dropped_count[i]);
		first = false;
	}
	usb_printf("},\"slot\":%u}\r\n", m->slot);
}

static void command_list(void)
{
	if (capture_store_status != 0) {
		usb_printf("GLC1:ERR %d\r\n", capture_store_status);
		return;
	}
	for (uint8_t slot = 0u; slot < capture_store.io.size / GL_CAPTURE_STORE_SLOT_SIZE; ++slot) {
		gl_capture_store_manifest manifest;
		if (gl_capture_store_list(&capture_store, slot, &manifest) == 0) manifest_reply(&manifest);
	}
	usb_text("GLC1:END\r\n");
}

static void command_read(unsigned long long id, unsigned long offset, unsigned long length)
{
	if (capture_store_status != 0 || length == 0u || length > USB_READ_MAX || offset > UINT32_MAX) {
		usb_text("GLC1:ERR invalid_read\r\n");
		return;
	}
	uint8_t buffer[USB_READ_MAX];
	int rc = gl_capture_store_read(&capture_store, (uint64_t)id, (uint32_t)offset,
				       buffer, length);
	if (rc != 0) {
		usb_printf("GLC1:ERR %d\r\n", rc);
		return;
	}
	usb_printf("GLC1:DATA %lu %lu\r\n", offset, length);
	usb_write(buffer, length);
	usb_text("GLC1:END\r\n");
}

static void command_erase(unsigned long long id)
{
	int rc = capture_store_status == 0 ? gl_capture_store_erase(&capture_store, (uint64_t)id) :
		capture_store_status;
	usb_text(rc == 0 ? "GLC1:OK\r\n" : "GLC1:ERR\r\n");
}

static void command_erase_slot(unsigned long slot)
{
	int rc = capture_store_status == 0 && slot < GL_CAPTURE_STORE_MAX_SLOTS ?
		gl_capture_store_erase_slot(&capture_store, (uint8_t)slot) : -EINVAL;
	usb_text(rc == 0 ? "GLC1:OK\r\n" : "GLC1:ERR\r\n");
}

static void command_finalize(unsigned long long id, unsigned long frames)
{
	gl_capture_store_manifest manifest;
	int rc = capture_store_status == 0 && frames <= UINT32_MAX ?
		gl_motion_capture_finalize((uint64_t)id, (uint32_t)frames, &manifest) : -EINVAL;
	if (rc == 0) manifest_reply(&manifest);
	else usb_printf("GLC1:ERR %d\r\n", rc);
	usb_text("GLC1:END\r\n");
}

static void handle_line(char *line)
{
	unsigned long long id = 0u;
	unsigned long offset = 0u, length = 0u;
	if (strcmp(line, "GLC1:LIST") == 0) {
		command_list();
	} else if (sscanf(line, "GLC1:READ %llx %lu %lu", &id, &offset, &length) == 3) {
		command_read(id, offset, length);
	} else if (sscanf(line, "GLC1:ERASE %llx", &id) == 1) {
		command_erase(id);
	} else if (sscanf(line, "GLC1:FINALIZE %llx %lu", &id, &offset) == 2) {
		command_finalize(id, offset);
	} else if (sscanf(line, "GLC1:ERASE_SLOT %lu", &offset) == 1) {
		command_erase_slot(offset);
	} else {
		usb_text("GLC1:ERR command\r\n");
	}
}

void gl_motion_capture_usb_service(void)
{
	char line[USB_LINE_MAX];
	size_t length = 0u;
	usb_text("GLC1:READY\r\n");
	for (;;) {
		uint8_t byte;
		if (uart_poll_in(capture_uart, &byte) != 0) {
			k_sleep(K_MSEC(10));
			continue;
		}
		if (byte == '\r') continue;
		if (byte == '\n') {
			line[length] = '\0';
			handle_line(line);
			length = 0u;
			continue;
		}
		if (length + 1u >= sizeof(line)) {
			length = 0u;
			usb_text("GLC1:ERR line_too_long\r\n");
			continue;
		}
		line[length++] = (char)byte;
	}
}
