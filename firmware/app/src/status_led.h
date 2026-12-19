#ifndef GEOLOGKIT_STATUS_LED_H
#define GEOLOGKIT_STATUS_LED_H

#include <stdbool.h>
#include <stdint.h>

enum gl_status_led_mode {
	GL_STATUS_LED_STANDARD,
	GL_STATUS_LED_ECO,
	GL_STATUS_LED_SILENT,
	GL_STATUS_LED_DEBUG,
};

enum gl_status_led_condition {
	GL_STATUS_LED_NORMAL,
	GL_STATUS_LED_GNSS_SEEKING,
	GL_STATUS_LED_OFFLINE,
	GL_STATUS_LED_SENDING,
	GL_STATUS_LED_LOW_BATTERY,
	GL_STATUS_LED_ERROR,
	GL_STATUS_LED_BOOT,
};

#define GL_STATUS_LED_FLAG(condition) (1U << (condition))

/* Pure priority helper, also used by host tests. */
static inline enum gl_status_led_condition
gl_status_led_select(uint32_t flags)
{
	static const enum gl_status_led_condition priority[] = {
		GL_STATUS_LED_ERROR,
		GL_STATUS_LED_BOOT,
		GL_STATUS_LED_LOW_BATTERY,
		GL_STATUS_LED_SENDING,
		GL_STATUS_LED_GNSS_SEEKING,
		GL_STATUS_LED_OFFLINE,
		GL_STATUS_LED_NORMAL,
	};

	for (unsigned int i = 0; i < sizeof(priority) / sizeof(priority[0]); i++) {
		if ((flags & GL_STATUS_LED_FLAG(priority[i])) != 0U) {
			return priority[i];
		}
	}

	return GL_STATUS_LED_NORMAL;
}

/* Returns 0 when RGB hardware is ready, or a negative errno when unavailable. */
int gl_status_led_init(void);
bool gl_status_led_available(void);

/* Conditions are independent; the renderer applies severity priority. */
void gl_status_led_set_condition(enum gl_status_led_condition condition,
				 bool active);
int gl_status_led_set_mode(enum gl_status_led_mode mode);
enum gl_status_led_mode gl_status_led_get_mode(void);
void gl_status_led_set_low_power(bool low_power);

/* Root's button handler calls this on a short press; only affects Silent mode. */
void gl_status_led_button_short_press(void);

#endif
