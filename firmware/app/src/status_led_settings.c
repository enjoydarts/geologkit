#include "status_led_settings.h"

#include <errno.h>
#include <zephyr/device.h>
#include <zephyr/devicetree.h>
#include <zephyr/drivers/flash.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/fs/nvs.h>
#include <zephyr/kernel.h>
#include <zephyr/storage/flash_map.h>
#include <zephyr/sys/atomic.h>

#define LED_RECORD_ID 0x4C45U
#define LED_RECORD_MAGIC 0x474C4C31U
#define DEVICE_CONFIG_RECORD_ID 0x4346U
#define DEVICE_CONFIG_RECORD_V2_ID 0x4347U

struct led_record { uint32_t magic, version, mode; };
static struct nvs_fs led_fs;
static bool storage_ready;
static atomic_t applied_version;

#if DT_NODE_EXISTS(DT_ALIAS(sw0))
static const struct gpio_dt_spec button = GPIO_DT_SPEC_GET(DT_ALIAS(sw0), gpios);
static struct gpio_callback button_callback;
static int64_t button_down_at = -1;
static void button_debounce(struct k_work *work)
{
	ARG_UNUSED(work);
	int pressed = gpio_pin_get_dt(&button);
	if (pressed < 0) return;
	int64_t now = k_uptime_get();
	if (pressed) {
		if (button_down_at < 0) button_down_at = now;
	} else if (button_down_at >= 0) {
		int64_t duration = now - button_down_at;
		button_down_at = -1;
		if (duration >= 30 && duration <= 1000) gl_status_led_button_short_press();
	}
}
K_WORK_DELAYABLE_DEFINE(button_work, button_debounce);

static void button_irq(const struct device *port, struct gpio_callback *cb, gpio_port_pins_t pins)
{
	ARG_UNUSED(port); ARG_UNUSED(cb); ARG_UNUSED(pins);
	(void)k_work_reschedule(&button_work, K_MSEC(30));
}

static int init_button(void)
{
	if (!gpio_is_ready_dt(&button)) return -ENODEV;
	int rc = gpio_pin_configure_dt(&button, GPIO_INPUT);
	if (rc) return rc;
	gpio_init_callback(&button_callback, button_irq, BIT(button.pin));
	rc = gpio_add_callback(button.port, &button_callback);
	if (rc) return rc;
	return gpio_pin_interrupt_configure_dt(&button, GPIO_INT_EDGE_BOTH);
}
#else
static int init_button(void) { return -ENODEV; }
#endif

static int mount_settings(uint8_t partition_id)
{
	const struct flash_area *area;
	int rc = flash_area_open(partition_id, &area);
	if (rc) return rc;
	struct flash_pages_info page;
	if (!flash_area_device_is_ready(area)) rc = -ENODEV;
	else rc = flash_get_page_info_by_offs(area->fa_dev, area->fa_off, &page);
	if (!rc && (!page.size || area->fa_off % page.size || area->fa_size % page.size ||
		    area->fa_size / page.size < 3U || page.size > UINT16_MAX)) rc = -EINVAL;
	if (!rc) {
		led_fs.flash_device = area->fa_dev;
		led_fs.offset = area->fa_off;
		led_fs.sector_size = page.size;
		led_fs.sector_count = area->fa_size / page.size;
		rc = nvs_mount(&led_fs);
	}
	flash_area_close(area);
	return rc;
}

int gl_led_settings_init(uint8_t partition_id)
{
	int rc = mount_settings(partition_id);
	if (!rc) {
		struct led_record record;
		ssize_t n = nvs_read(&led_fs, LED_RECORD_ID, &record, sizeof(record));
		if (n == (ssize_t)sizeof(record) && record.magic == LED_RECORD_MAGIC &&
		    record.version > 0 && record.version <= INT32_MAX && record.mode <= GL_STATUS_LED_DEBUG) {
			(void)gl_status_led_set_mode((enum gl_status_led_mode)record.mode);
			atomic_set(&applied_version, (atomic_val_t)record.version);
			storage_ready = true;
		} else if (n == -ENOENT) {
			storage_ready = true;
		} else rc = -EILSEQ;
	}
	/* An unreadable preference must not accidentally illuminate a previously silent device. */
	if (rc) (void)gl_status_led_set_mode(GL_STATUS_LED_SILENT);
	int led_rc = gl_status_led_init();
	int button_rc = init_button();
	if (rc) return rc;
	if (led_rc) return led_rc;
	return button_rc;
}

uint32_t gl_led_settings_version(void)
{
	return (uint32_t)atomic_get(&applied_version);
}

int gl_device_config_record_read(void *record, size_t size)
{
	if (!storage_ready || !record || !size) return -EINVAL;
	ssize_t n = nvs_read(&led_fs, DEVICE_CONFIG_RECORD_ID, record, size);
	return n < 0 ? (int)n : (n <= (ssize_t)size ? (int)n : -EMSGSIZE);
}

int gl_device_config_record_write(const void *record, size_t size)
{
	if (!storage_ready || !record || !size) return -EINVAL;
	ssize_t n = nvs_write(&led_fs, DEVICE_CONFIG_RECORD_ID, record, size);
	return n < 0 || (n != 0 && n != (ssize_t)size) ? -EIO : 0;
}

int gl_device_config_record_read_v2(void *record, size_t size)
{
	if (!storage_ready || !record || !size) return -EINVAL;
	ssize_t n = nvs_read(&led_fs, DEVICE_CONFIG_RECORD_V2_ID, record, size);
	return n < 0 ? (int)n : (n <= (ssize_t)size ? (int)n : -EMSGSIZE);
}

int gl_device_config_record_write_v2(const void *record, size_t size)
{
	if (!storage_ready || !record || !size) return -EINVAL;
	ssize_t n = nvs_write(&led_fs, DEVICE_CONFIG_RECORD_V2_ID, record, size);
	return n < 0 || (n != 0 && n != (ssize_t)size) ? -EIO : 0;
}

int gl_led_settings_apply(uint32_t version, enum gl_status_led_mode mode)
{
	if (!storage_ready) return -EIO;
	if (!gl_status_led_available()) return -ENODEV;
	if (!version || version > INT32_MAX || mode < GL_STATUS_LED_STANDARD || mode > GL_STATUS_LED_DEBUG)
		return -EINVAL;
	uint32_t current = gl_led_settings_version();
	if (version < current) return -ESTALE;
	if (version == current) return mode == gl_status_led_get_mode() ? 0 : -EINVAL;
	struct led_record record = { .magic = LED_RECORD_MAGIC, .version = version, .mode = mode };
	ssize_t n = nvs_write(&led_fs, LED_RECORD_ID, &record, sizeof(record));
	if (n < 0 || (n != 0 && n != (ssize_t)sizeof(record))) return -EIO;
	int rc = gl_status_led_set_mode(mode);
	if (!rc) atomic_set(&applied_version, (atomic_val_t)version);
	return rc;
}
