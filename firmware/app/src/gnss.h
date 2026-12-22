#ifndef GEOLOGKIT_GNSS_H
#define GEOLOGKIT_GNSS_H

#include <stdbool.h>
#include <stdint.h>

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
    double altitude_m;
    double altitude_accuracy_m;
    double speed_mps;
    uint64_t pvt_monotonic_ms;
    uint64_t ttff_ms;
    bool has_ttff;
    bool valid;
    uint8_t satellites_visible;
    uint8_t satellites_used;
    bool blocked;
    bool window_time_limited;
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

/* Continuous tracking keeps the modem GNSS engine running (one-second PVT
 * interval). Poll returns 0 when no new PVT frame is available and 1 when a
 * new frame is available. A frame without a valid GNSS fix is reported as
 * GL_GNSS_NO_FIX; callers must not enqueue the previous fix again. LTE can
 * remain active concurrently. After a modem functional-mode reset, call
 * resume once LTE/GNSS functional mode is restored. */
int gl_gnss_tracking_start(void);
int gl_gnss_tracking_poll(struct gl_gnss_fix *fix);
/* Selects the modem's duty-cycling performance mode for the next tracking
 * engine start/resume. Changing the desired setting does not restart GNSS.
 */
void gl_gnss_tracking_set_power_saving(bool enabled);
/* True only while tracking is running with performance duty cycling applied. */
bool gl_gnss_tracking_power_saving_active(void);
/* Returns 1 only for a <=35s old, valid PVT with <=50m accuracy and sane speed. */
int gl_gnss_tracking_speed_snapshot(double *speed_mps, uint64_t *pvt_monotonic_ms);
int gl_gnss_tracking_pause(void);
int gl_gnss_tracking_resume(void);
int gl_gnss_tracking_stop(void);

#endif
