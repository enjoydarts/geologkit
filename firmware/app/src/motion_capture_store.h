#ifndef GEOLOGKIT_MOTION_CAPTURE_STORE_H
#define GEOLOGKIT_MOTION_CAPTURE_STORE_H

#include "geologkit_capture_store.h"

int gl_motion_capture_store_init(void);
int gl_motion_capture_begin(uint64_t capture_id);
int gl_motion_capture_add(gl_capture_sensor sensor, uint64_t timestamp_us,
			  const int32_t xyz_milli[3]);
int gl_motion_capture_drop(gl_capture_sensor sensor);
int gl_motion_capture_finish(gl_capture_store_manifest *manifest);
int gl_motion_capture_finalize(uint64_t capture_id, uint32_t expected_frames,
			       gl_capture_store_manifest *manifest);
void gl_motion_capture_abort(void);
/* Blocks as the diagnostic USB command service until the device is reset. */
void gl_motion_capture_usb_service(void);

#endif
