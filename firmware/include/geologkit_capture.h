#ifndef GEOLOGKIT_CAPTURE_H
#define GEOLOGKIT_CAPTURE_H

#include <stddef.h>
#include <stdint.h>

/* Standalone USB framing groundwork. This codec does not own storage or USB. */
#define GL_CAPTURE_VERSION 1u
#define GL_CAPTURE_HEADER_SIZE 40u
#define GL_CAPTURE_SAMPLE_SIZE 16u
#define GL_CAPTURE_TRAILER_SIZE 4u
#define GL_CAPTURE_MAX_FRAME_SIZE (GL_CAPTURE_HEADER_SIZE + 1024u * GL_CAPTURE_SAMPLE_SIZE + GL_CAPTURE_TRAILER_SIZE)
#define GL_CAPTURE_MAX_BYTES (4u * 1024u * 1024u)
#define GL_CAPTURE_MAX_SAMPLES_PER_FRAME 1024u

typedef enum {
    GL_CAPTURE_ACCELEROMETER = 1,
    GL_CAPTURE_GYROSCOPE = 2,
    GL_CAPTURE_MAGNETOMETER = 3,
    /* Added in v1 without changing the meaning of existing sensor ids. */
    GL_CAPTURE_BMI270_ACCELEROMETER = 4
} gl_capture_sensor;

typedef struct {
    uint32_t delta_us; /* first sample in a stream must be zero */
    int32_t xyz_milli[3];
} gl_capture_sample;

/* Frame layout is little endian: GLWC, version, sensor, flags(0), capture_id,
 * sensor-local frame_index, count, reserved(0), dropped_before_frame,
 * first_timestamp_us, payload_bytes, count sample records, CRC32-IEEE. */
int gl_capture_encode_frame(uint8_t sensor, uint64_t capture_id,
                            uint32_t frame_index, uint32_t dropped_before_frame,
                            uint64_t first_timestamp_us,
                            const gl_capture_sample *samples, uint16_t count,
                            uint8_t *output, size_t capacity, size_t *written);
uint32_t gl_capture_crc32(const uint8_t *data, size_t length);

#endif
