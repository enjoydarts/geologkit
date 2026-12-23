#include "cloud_usage_store.h"

#include <errno.h>
#include <string.h>
#include <zephyr/drivers/flash.h>
#include <zephyr/fs/nvs.h>
#include <zephyr/storage/flash_map.h>

#define CLOUD_GRANT_RECORD_ID 0x4742U
#define CLOUD_AGNSS_DISPATCH_ID 0x4743U
#define CLOUD_PGPS_DISPATCH_ID 0x4744U

/* All calls are serialized by the autonomous uplink worker. */
static struct nvs_fs store;
static struct gl_cloud_usage_budget current;
static struct gl_cloud_usage_budget candidate;
static uint8_t serialized[GL_CUB_SERIALIZED_SIZE];
static bool ready, have_state;

static uint16_t assistance_record_id(enum gl_assistance_product product)
{
	return product == GL_ASSISTANCE_AGNSS ? CLOUD_AGNSS_DISPATCH_ID : CLOUD_PGPS_DISPATCH_ID;
}

int gl_cloud_store_assistance_last(enum gl_assistance_product product, uint64_t *utc_s)
{
	if (!ready || !utc_s) return -EACCES;
	if (product != GL_ASSISTANCE_AGNSS && product != GL_ASSISTANCE_PGPS) return -EINVAL;
	*utc_s = 0;
	ssize_t n = nvs_read(&store, assistance_record_id(product), utc_s, sizeof(*utc_s));
	if (n == -ENOENT) return 0;
	return n == (ssize_t)sizeof(*utc_s) ? 0 : (n < 0 ? (int)n : -EILSEQ);
}

int gl_cloud_store_assistance_mark(enum gl_assistance_product product, uint64_t utc_s)
{
	if (!ready || !utc_s) return -EACCES;
	if (product != GL_ASSISTANCE_AGNSS && product != GL_ASSISTANCE_PGPS) return -EINVAL;
	ssize_t n = nvs_write(&store, assistance_record_id(product), &utc_s, sizeof(utc_s));
	return n == (ssize_t)sizeof(utc_s) || n == 0 ? 0 : (n < 0 ? (int)n : -EIO);
}

static int persist(void)
{
	int rc = gl_cub_encode(&candidate, serialized);
	if (!rc) {
		ssize_t n = nvs_write(&store, CLOUD_GRANT_RECORD_ID, serialized, sizeof(serialized));
		rc = n < 0 ? (int)n : ((size_t)n == sizeof(serialized) || n == 0 ? 0 : -EIO);
	}
	if (rc) {
		/* An uncertain write cannot authorize another request this boot. */
		ready = false;
		return rc;
	}
	current = candidate;
	have_state = true;
	return 0;
}

int gl_cloud_store_init(uint8_t partition_id)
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
		store.flash_device = area->fa_dev;
		store.offset = area->fa_off;
		store.sector_size = page.size;
		store.sector_count = area->fa_size / page.size;
		rc = nvs_mount(&store);
	}
	flash_area_close(area);
	if (rc) return rc;
	ssize_t n = nvs_read(&store, CLOUD_GRANT_RECORD_ID, serialized, sizeof(serialized));
	if (n == -ENOENT) {
		have_state = false;
	} else if (n == (ssize_t)sizeof(serialized)) {
		rc = gl_cub_decode(&current, serialized);
		if (rc) return rc;
		have_state = true;
	} else return n < 0 ? (int)n : -EILSEQ;
	ready = true;
	return 0;
}

int gl_cloud_store_install(const struct gl_cub_grant *grant, uint64_t utc_s)
{
	if (!ready || !grant || !utc_s) return -EACCES;
	int rc;
	if (have_state) {
		candidate = current;
		if (strcmp(candidate.device_id, grant->device_id)) return -EPERM;
		if (strcmp(candidate.period_id, grant->period_id)) {
			rc = gl_cub_rollover_period(&candidate, grant->period_id, utc_s, true);
			if (rc) return rc;
		}
	} else {
		rc = gl_cub_init(&candidate, grant->device_id, grant->period_id);
		if (rc) return rc;
	}
	rc = gl_cub_install_grant(&candidate, grant, utc_s, true);
	return rc ? rc : persist();
}

int gl_cloud_store_reserve(enum gl_cub_meter meter, uint64_t utc_s,
			   char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1U])
{
	if (!ready || !have_state) return -EACCES;
	candidate = current;
	int rc = gl_cub_reserve(&candidate, meter, utc_s, utc_s != 0, true, attempt_id);
	return rc ? rc : persist();
}

const struct gl_cub_meter_state *gl_cloud_store_meter(enum gl_cub_meter meter)
{
	if (!ready || !have_state || meter < GL_CUB_METER_WIFI_CELL ||
	    meter > GL_CUB_METER_GROUNDFIX) return NULL;
	return &current.meters[(unsigned)meter - 1U];
}

int gl_cloud_store_ack(enum gl_cub_meter meter, const char *attempt_id)
{
	if (!ready || !have_state) return -EACCES;
	candidate = current;
	int rc = gl_cub_reconcile(&candidate, meter, attempt_id, true);
	return rc ? rc : persist();
}
