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

/* Caller initializes the modem and enables GNSS in functional mode first.
 * Start returns immediately after starting a bounded single-fix capture.
 * Poll returns 0 while pending, 1 when fix->result is complete, or a negative
 * errno. Only one capture can run at a time. Stop cancels the active capture.
 */
int gl_gnss_start(unsigned timeout_ms);
int gl_gnss_poll(struct gl_gnss_fix *fix);
int gl_gnss_stop(void);

/* Synchronous compatibility wrapper over start/poll. */
int gl_gnss_acquire(unsigned timeout_ms, struct gl_gnss_fix *fix);

#endif
