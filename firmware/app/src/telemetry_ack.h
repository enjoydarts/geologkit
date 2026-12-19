#ifndef GEOLOGKIT_TELEMETRY_ACK_H
#define GEOLOGKIT_TELEMETRY_ACK_H

#include <stddef.h>
#include <stdint.h>

#define GL_ACK_MAX_RECORDS 100U
#define GL_ACK_ID_MAX 128U

/* Validate the complete API ACK against a submitted batch. Returns 0 only if
 * schema_version, batch_id, and the accepted/duplicates partition match it
 * exactly. A caller may retire records only after this succeeds. If provided,
 * server_time_ms is written only on success (zero when the optional field is absent).
 */
int gl_telemetry_ack_validate(const char *json, size_t json_len,
			      const char *batch_id,
			      const char *const *record_ids, size_t record_count,
			      uint64_t *server_time_ms);

#endif
