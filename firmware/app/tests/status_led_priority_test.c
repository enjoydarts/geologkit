#include "status_led.h"

#include <assert.h>

int main(void)
{
	uint32_t flags = GL_STATUS_LED_FLAG(GL_STATUS_LED_NORMAL) |
			 GL_STATUS_LED_FLAG(GL_STATUS_LED_OFFLINE) |
			 GL_STATUS_LED_FLAG(GL_STATUS_LED_GNSS_SEEKING);
	assert(gl_status_led_select(flags) == GL_STATUS_LED_GNSS_SEEKING);

	flags |= GL_STATUS_LED_FLAG(GL_STATUS_LED_SENDING);
	assert(gl_status_led_select(flags) == GL_STATUS_LED_SENDING);
	flags |= GL_STATUS_LED_FLAG(GL_STATUS_LED_LOW_BATTERY);
	assert(gl_status_led_select(flags) == GL_STATUS_LED_LOW_BATTERY);
	flags |= GL_STATUS_LED_FLAG(GL_STATUS_LED_BOOT);
	assert(gl_status_led_select(flags) == GL_STATUS_LED_BOOT);
	flags |= GL_STATUS_LED_FLAG(GL_STATUS_LED_ERROR);
	assert(gl_status_led_select(flags) == GL_STATUS_LED_ERROR);
	assert(gl_status_led_select(0U) == GL_STATUS_LED_NORMAL);
	return 0;
}
