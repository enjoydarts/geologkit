#ifndef GEOLOGKIT_GNSS_H
#define GEOLOGKIT_GNSS_H

#include <stdbool.h>

enum gl_gnss_result {
    GL_GNSS_FIX,
    GL_GNSS_NO_FIX,
    GL_GNSS_TIMEOUT,
    GL_GNSS_ERROR
};

struct gl_gnss_fix {
    enum gl_gnss_result result;
    double latitude;
    double longitude;
    double accuracy_m;
    bool valid;
    unsigned year, month, day, hour, minute, second, millisecond;
};

/* Collect one modem GNSS fix, bounded by timeout_ms. Caller must initialize
 * the modem and enable GNSS in its functional mode; only one capture at a time. */
int gl_gnss_acquire(unsigned timeout_ms, struct gl_gnss_fix *fix);

#endif
