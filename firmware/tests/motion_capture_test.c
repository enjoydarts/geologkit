#include "geologkit_capture.h"
#include <assert.h>
#include <string.h>

int main(void)
{
    gl_capture_sample samples[2] = {{0u, {1000, -2000, 3000}}, {5000u, {-1, 2, -3}}};
    uint8_t frame[GL_CAPTURE_MAX_FRAME_SIZE]; size_t n = 0;
    assert(gl_capture_encode_frame(GL_CAPTURE_ACCELEROMETER, 7, 0, 2, 100000,
                                   samples, 2, frame, sizeof frame, &n) == 0);
    assert(n == GL_CAPTURE_HEADER_SIZE + 2 * GL_CAPTURE_SAMPLE_SIZE + GL_CAPTURE_TRAILER_SIZE);
    assert(memcmp(frame, "GLWC", 4) == 0 && frame[4] == 1 && frame[5] == 1);
    assert(gl_capture_crc32(frame, n - 4) == (uint32_t)frame[n-4] + ((uint32_t)frame[n-3] << 8) + ((uint32_t)frame[n-2] << 16) + ((uint32_t)frame[n-1] << 24));
    assert(gl_capture_encode_frame(GL_CAPTURE_BMI270_ACCELEROMETER, 8, 0, 0, 200000,
                                   samples, 2, frame, sizeof frame, &n) == 0);
    assert(frame[5] == GL_CAPTURE_BMI270_ACCELEROMETER);
    assert(gl_capture_encode_frame(0, 7, 0, 0, 100000, samples, 2, frame, sizeof frame, &n) != 0);
    samples[0].delta_us = 1;
    assert(gl_capture_encode_frame(1, 7, 0, 0, 100000, samples, 2, frame, sizeof frame, &n) != 0);
    samples[0].delta_us = 0;
    assert(gl_capture_encode_frame(1, 7, 0, 0, 100000, samples, 2, frame, 10, &n) != 0 && n == 0);
    return 0;
}
