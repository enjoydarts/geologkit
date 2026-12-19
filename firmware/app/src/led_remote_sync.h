#ifndef GEOLOGKIT_LED_REMOTE_SYNC_H
#define GEOLOGKIT_LED_REMOTE_SYNC_H

#include "lte_transport.h"
#include "provision.h"

/*
 * Pull and acknowledge LED configuration using an existing provision snapshot.
 * Caller must invoke only after a successful production telemetry upload while
 * LTE is already registered; this API never authorizes network attach. The
 * caller supplies the transport response buffer to avoid another 16 KiB static
 * allocation or a large stack allocation.
 */
int gl_led_remote_sync(const struct gl_provision_snapshot *provision,
		      struct gl_lte_response *response);

#endif
