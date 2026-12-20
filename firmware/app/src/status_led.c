#include "status_led.h"

#include <errno.h>

#include <zephyr/devicetree.h>
#include <zephyr/drivers/led.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/atomic.h>

#if DT_NODE_EXISTS(DT_ALIAS(pwm_led0)) && DT_NODE_EXISTS(DT_ALIAS(pwm_led1)) && \
	DT_NODE_EXISTS(DT_ALIAS(pwm_led2))
#define GL_STATUS_LED_HAS_RGB 1
static const struct led_dt_spec red = LED_DT_SPEC_GET(DT_ALIAS(pwm_led0));
static const struct led_dt_spec green = LED_DT_SPEC_GET(DT_ALIAS(pwm_led1));
static const struct led_dt_spec blue = LED_DT_SPEC_GET(DT_ALIAS(pwm_led2));
#else
#define GL_STATUS_LED_HAS_RGB 0
#endif

#define CONDITION_MASK ((1U << (GL_STATUS_LED_BOOT + 1U)) - 1U)
#define BOOT_DURATION_MS 140U
#define SILENT_PEEK_MS 3500U

enum rgb_bits {
	RGB_RED = 1U,
	RGB_GREEN = 2U,
	RGB_BLUE = 4U,
};

static struct k_work_delayable render_work;
static atomic_t conditions;
static atomic_t mode = GL_STATUS_LED_STANDARD;
static atomic_t low_power;
static atomic_t initialized;
static atomic_t silent_peek_deadline_ms;
static atomic_t silent_peek_started_ms;
static int64_t boot_deadline_ms;
static uint8_t last_rgb = UINT8_MAX;
static enum gl_status_led_condition last_condition = GL_STATUS_LED_ERROR;

static uint8_t color_for(enum gl_status_led_condition condition)
{
	switch (condition) {
	case GL_STATUS_LED_ERROR:
		return RGB_RED;
	case GL_STATUS_LED_BOOT:
		return RGB_RED | RGB_GREEN | RGB_BLUE;
	case GL_STATUS_LED_LOW_BATTERY:
		return RGB_RED | RGB_GREEN;
	case GL_STATUS_LED_SENDING:
		return RGB_RED | RGB_BLUE;
	case GL_STATUS_LED_GNSS_SEEKING:
		return RGB_BLUE;
	case GL_STATUS_LED_OFFLINE:
		return RGB_RED | RGB_GREEN;
	case GL_STATUS_LED_NORMAL:
	default:
		return RGB_GREEN;
	}
}

static bool standard_pattern(enum gl_status_led_condition condition,
			     uint32_t now_ms, uint8_t *rgb, uint32_t *delay_ms)
{
	uint32_t period;
	uint32_t on_ms;
	uint32_t phase;

	switch (condition) {
	case GL_STATUS_LED_ERROR:
		period = 300U;
		on_ms = 70U;
		break;
	case GL_STATUS_LED_BOOT:
		*rgb = color_for(condition);
		*delay_ms = 120U;
		return true;
	case GL_STATUS_LED_LOW_BATTERY:
		phase = now_ms % 2200U;
		if (phase < 80U || (phase >= 210U && phase < 290U)) {
			*rgb = RGB_RED | RGB_GREEN;
			*delay_ms = phase < 80U ? 80U - phase : 290U - phase;
			return true;
		}
		*rgb = 0U;
		*delay_ms = phase < 210U ? 210U - phase : 2200U - phase;
		return false;
	case GL_STATUS_LED_SENDING:
		period = 600U;
		on_ms = 70U;
		break;
	case GL_STATUS_LED_GNSS_SEEKING:
		period = 700U;
		on_ms = 120U;
		break;
	case GL_STATUS_LED_OFFLINE:
		period = 3000U;
		on_ms = 80U;
		break;
	case GL_STATUS_LED_NORMAL:
	default:
		period = 5000U;
		on_ms = 70U;
		break;
	}

	phase = now_ms % period;
	*rgb = phase < on_ms ? color_for(condition) : 0U;
	*delay_ms = phase < on_ms ? on_ms - phase : period - phase;
	return phase < on_ms;
}

static bool debug_pattern(enum gl_status_led_condition condition,
			 uint32_t now_ms, uint8_t *rgb, uint32_t *delay_ms)
{
	unsigned int pulses;
	uint32_t phase = now_ms % 2400U;
	uint32_t slot;

	switch (condition) {
	case GL_STATUS_LED_ERROR:
		pulses = 5U;
		break;
	case GL_STATUS_LED_LOW_BATTERY:
		pulses = 4U;
		break;
	case GL_STATUS_LED_SENDING:
		pulses = 3U;
		break;
	case GL_STATUS_LED_GNSS_SEEKING:
		pulses = 2U;
		break;
	default:
		pulses = 1U;
		break;
	}

	slot = phase / 180U;
	if (slot < pulses && phase % 180U < 55U) {
		*rgb = color_for(condition);
		*delay_ms = 55U - (phase % 180U);
		return true;
	}
	*rgb = 0U;
	*delay_ms = slot < pulses ? 180U - (phase % 180U) : 2400U - phase;
	return false;
}

static void write_rgb(uint8_t rgb, enum gl_status_led_condition condition)
{
#if GL_STATUS_LED_HAS_RGB
	if (rgb == last_rgb && condition == last_condition) {
		return;
	}
	uint8_t red_pct = (rgb & RGB_RED) != 0U ? 100U : 0U;
	uint8_t green_pct = (rgb & RGB_GREEN) != 0U ? 100U : 0U;
	uint8_t blue_pct = (rgb & RGB_BLUE) != 0U ? 100U : 0U;
	if (condition == GL_STATUS_LED_LOW_BATTERY) {
		if ((rgb & RGB_GREEN) != 0U) {
			green_pct = 22U;
		}
	} else if (condition == GL_STATUS_LED_SENDING) {
		if ((rgb & RGB_RED) != 0U) {
			red_pct = 45U;
		}
	} else if (condition == GL_STATUS_LED_OFFLINE) {
		if ((rgb & RGB_GREEN) != 0U) {
			green_pct = 78U;
		}
	}
	int red_rc = led_set_brightness_dt(&red, red_pct);
	int green_rc = led_set_brightness_dt(&green, green_pct);
	int blue_rc = led_set_brightness_dt(&blue, blue_pct);
	if (red_rc != 0 || green_rc != 0 || blue_rc != 0) {
		/* Leave the cache stale so the next work pass retries failed channels. */
		return;
	}
	last_rgb = rgb;
	last_condition = condition;
#else
	ARG_UNUSED(rgb);
	ARG_UNUSED(condition);
#endif
}

static void render_work_handler(struct k_work *work)
{
	ARG_UNUSED(work);
	if (!atomic_get(&initialized)) {
		return;
	}

	int64_t now = k_uptime_get();
	uint32_t flags = (uint32_t)atomic_get(&conditions) & CONDITION_MASK;
	if ((flags & GL_STATUS_LED_FLAG(GL_STATUS_LED_BOOT)) != 0U &&
	now >= boot_deadline_ms) {
		atomic_and(&conditions, ~GL_STATUS_LED_FLAG(GL_STATUS_LED_BOOT));
		flags &= ~GL_STATUS_LED_FLAG(GL_STATUS_LED_BOOT);
	}

	enum gl_status_led_mode current_mode = (enum gl_status_led_mode)atomic_get(&mode);
	enum gl_status_led_condition condition = gl_status_led_select(flags);
	uint8_t rgb = 0U;
	uint32_t delay_ms = 1000U;
	bool pulse = false;
	bool reschedule = true;
	uint32_t now_ms = (uint32_t)now;

	if (current_mode == GL_STATUS_LED_ECO) {
		uint32_t phase = now_ms % 30000U;
		pulse = phase < 70U;
		rgb = pulse ? RGB_GREEN : 0U;
		delay_ms = pulse ? 70U - phase : 30000U - phase;
		condition = GL_STATUS_LED_NORMAL;
	} else if (current_mode == GL_STATUS_LED_SILENT) {
		uint32_t peek_deadline = (uint32_t)atomic_get(&silent_peek_deadline_ms);
		if ((int32_t)(peek_deadline - now_ms) > 0) {
			uint32_t peek_started =
				(uint32_t)atomic_get(&silent_peek_started_ms);
			uint32_t peek_phase = now_ms - peek_started;
			if (peek_phase < 70U) {
				rgb = color_for(condition);
				delay_ms = 70U - peek_phase;
				pulse = true;
			} else {
				pulse = standard_pattern(condition, now_ms, &rgb, &delay_ms);
			}
		} else {
			atomic_set(&silent_peek_deadline_ms, 0);
			rgb = 0U;
			reschedule = false;
		}
	} else if (current_mode == GL_STATUS_LED_DEBUG) {
		pulse = debug_pattern(condition, now_ms, &rgb, &delay_ms);
	} else {
		pulse = standard_pattern(condition, now_ms, &rgb, &delay_ms);
	}

	if (atomic_get(&low_power)) {
		/* At critical reserve, disable the LED and its periodic work entirely. */
		rgb = 0U;
		reschedule = false;
	}
	write_rgb(rgb, condition);
	if (reschedule) {
		(void)k_work_reschedule(&render_work,
					K_MSEC(delay_ms == 0U ? 1U : delay_ms));
	}
}

int gl_status_led_init(void)
{
#if !GL_STATUS_LED_HAS_RGB
	return -ENODEV;
#else
	if (!led_is_ready_dt(&red) || !led_is_ready_dt(&green) ||
	    !led_is_ready_dt(&blue)) {
		return -ENODEV;
	}
	k_work_init_delayable(&render_work, render_work_handler);
	atomic_set(&conditions, GL_STATUS_LED_FLAG(GL_STATUS_LED_NORMAL) |
				 GL_STATUS_LED_FLAG(GL_STATUS_LED_BOOT));
	boot_deadline_ms = k_uptime_get() + BOOT_DURATION_MS;
	atomic_set(&initialized, 1);
	(void)k_work_schedule(&render_work, K_NO_WAIT);
	return 0;
#endif
}

bool gl_status_led_available(void)
{
#if GL_STATUS_LED_HAS_RGB
	return atomic_get(&initialized) != 0;
#else
	return false;
#endif
}

void gl_status_led_set_condition(enum gl_status_led_condition condition,
				 bool active)
{
	if (condition < GL_STATUS_LED_NORMAL || condition > GL_STATUS_LED_BOOT) {
		return;
	}
	atomic_val_t mask = (atomic_val_t)GL_STATUS_LED_FLAG(condition);
	for (;;) {
		atomic_val_t previous = atomic_get(&conditions);
		atomic_val_t next = active ? (previous | mask) : (previous & ~mask);
		if (next == previous) {
			return;
		}
		if (atomic_cas(&conditions, previous, next)) {
			break;
		}
	}
	if (atomic_get(&initialized)) {
		(void)k_work_reschedule(&render_work, K_NO_WAIT);
	}
}

int gl_status_led_set_mode(enum gl_status_led_mode new_mode)
{
	if (new_mode < GL_STATUS_LED_STANDARD || new_mode > GL_STATUS_LED_DEBUG) {
		return -EINVAL;
	}
	if (atomic_get(&mode) == new_mode) {
		return 0;
	}
	atomic_set(&mode, new_mode);
	if (new_mode != GL_STATUS_LED_SILENT) {
		atomic_set(&silent_peek_deadline_ms, 0);
	}
	if (atomic_get(&initialized)) {
		(void)k_work_reschedule(&render_work, K_NO_WAIT);
	}
	return 0;
}

enum gl_status_led_mode gl_status_led_get_mode(void)
{
	return (enum gl_status_led_mode)atomic_get(&mode);
}

void gl_status_led_set_low_power(bool enabled)
{
	atomic_val_t next = enabled ? 1 : 0;
	atomic_val_t previous = atomic_get(&low_power);
	if (previous == next) {
		return;
	}
	while (!atomic_cas(&low_power, previous, next)) {
		previous = atomic_get(&low_power);
		if (previous == next) {
			return;
		}
	}
	if (atomic_get(&initialized)) {
		(void)k_work_reschedule(&render_work, K_NO_WAIT);
	}
}

void gl_status_led_button_short_press(void)
{
	if (gl_status_led_get_mode() != GL_STATUS_LED_SILENT ||
	    !atomic_get(&initialized)) {
		return;
	}
	uint32_t now = k_uptime_get_32();
	uint32_t deadline = (uint32_t)atomic_get(&silent_peek_deadline_ms);
	if ((int32_t)(deadline - now) > 0) {
		return;
	}
	atomic_set(&silent_peek_started_ms, (atomic_val_t)now);
	atomic_set(&silent_peek_deadline_ms,
		   (atomic_val_t)(now + SILENT_PEEK_MS));
	(void)k_work_reschedule(&render_work, K_NO_WAIT);
}
