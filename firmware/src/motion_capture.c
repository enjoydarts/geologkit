#include "geologkit_capture.h"

#include <limits.h>

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { for (unsigned i = 0; i < 4; ++i) p[i] = (uint8_t)(v >> (8u * i)); }
static void put64(uint8_t *p, uint64_t v) { for (unsigned i = 0; i < 8; ++i) p[i] = (uint8_t)(v >> (8u * i)); }

uint32_t gl_capture_crc32(const uint8_t *data, size_t length)
{
    uint32_t crc = UINT32_C(0xffffffff);
    if (data == NULL && length != 0u) return 0u;
    for (size_t i = 0; i < length; ++i) {
        crc ^= data[i];
        for (unsigned bit = 0; bit < 8u; ++bit)
            crc = (crc >> 1) ^ ((crc & 1u) ? UINT32_C(0xedb88320) : 0u);
    }
    return crc ^ UINT32_C(0xffffffff);
}

int gl_capture_encode_frame(uint8_t sensor, uint64_t capture_id,
                            uint32_t frame_index, uint32_t dropped_before_frame,
                            uint64_t first_timestamp_us,
                            const gl_capture_sample *samples, uint16_t count,
                            uint8_t *output, size_t capacity, size_t *written)
{
    size_t payload, total;
    if (written != NULL) *written = 0u;
    if (output == NULL || written == NULL || samples == NULL || count == 0u ||
        count > GL_CAPTURE_MAX_SAMPLES_PER_FRAME || capture_id == 0u ||
        sensor < GL_CAPTURE_ACCELEROMETER || sensor > GL_CAPTURE_BMI270_ACCELEROMETER ||
        samples[0].delta_us != 0u) return -1;
    for (uint16_t i = 1; i < count; ++i) if (samples[i].delta_us == 0u) return -1;
    payload = (size_t)count * GL_CAPTURE_SAMPLE_SIZE;
    total = GL_CAPTURE_HEADER_SIZE + payload + GL_CAPTURE_TRAILER_SIZE;
    if (total > capacity || total > GL_CAPTURE_MAX_FRAME_SIZE || total > GL_CAPTURE_MAX_BYTES) return -1;

    output[0] = 'G'; output[1] = 'L'; output[2] = 'W'; output[3] = 'C';
    output[4] = GL_CAPTURE_VERSION; output[5] = sensor; put16(output + 6, 0u);
    put64(output + 8, capture_id); put32(output + 16, frame_index);
    put16(output + 20, count); put16(output + 22, 0u);
    put32(output + 24, dropped_before_frame); put64(output + 28, first_timestamp_us);
    put32(output + 36, (uint32_t)payload);
    for (uint16_t i = 0; i < count; ++i) {
        uint8_t *p = output + GL_CAPTURE_HEADER_SIZE + (size_t)i * GL_CAPTURE_SAMPLE_SIZE;
        put32(p, samples[i].delta_us);
        for (unsigned axis = 0; axis < 3u; ++axis) put32(p + 4u + axis * 4u, (uint32_t)samples[i].xyz_milli[axis]);
    }
    put32(output + GL_CAPTURE_HEADER_SIZE + payload, gl_capture_crc32(output, GL_CAPTURE_HEADER_SIZE + payload));
    *written = total;
    return 0;
}
