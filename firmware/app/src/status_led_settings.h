#ifndef GEOLOGKIT_STATUS_LED_SETTINGS_H
#define GEOLOGKIT_STATUS_LED_SETTINGS_H

#include <stdint.h>
#include "status_led.h"

int gl_led_settings_init(uint8_t partition_id);
int gl_led_settings_apply(uint32_t version, enum gl_status_led_mode mode);
uint32_t gl_led_settings_version(void);

#endif
