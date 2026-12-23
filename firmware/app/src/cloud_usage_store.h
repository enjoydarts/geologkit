#ifndef GEOLOGKIT_CLOUD_USAGE_STORE_H
#define GEOLOGKIT_CLOUD_USAGE_STORE_H

#include "cloud_usage_budget.h"

int gl_cloud_store_init(uint8_t partition_id);
int gl_cloud_store_install(const struct gl_cub_grant *grant, uint64_t utc_s);
int gl_cloud_store_reserve(enum gl_cub_meter meter, uint64_t utc_s,
			   char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1U]);
const struct gl_cub_meter_state *gl_cloud_store_meter(enum gl_cub_meter meter);
int gl_cloud_store_ack(enum gl_cub_meter meter, const char *attempt_id);

/* Separate persistent dispatch watermarks for the two assistance products
 * that share one billing meter. */
enum gl_assistance_product {
	GL_ASSISTANCE_AGNSS,
	GL_ASSISTANCE_PGPS,
};
int gl_cloud_store_assistance_last(enum gl_assistance_product product, uint64_t *utc_s);
int gl_cloud_store_assistance_mark(enum gl_assistance_product product, uint64_t utc_s);

#endif
