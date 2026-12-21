#ifndef GEOLOGKIT_TELEMETRY_QUEUE_H
#define GEOLOGKIT_TELEMETRY_QUEUE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <zephyr/fs/nvs.h>
#include <zephyr/kernel.h>
#include <zephyr/storage/flash_map.h>

#define GL_TQ_CAPACITY 256
#define GL_TQ_ID_MAX 63
#define GL_TQ_RECORD_IDS_MAX 3
#define GL_TQ_PAYLOAD_MAX 2048
#define GL_TQ_STORAGE_RECORD_MAX (20U + 4U * (GL_TQ_ID_MAX + 1U) + \
			      (GL_TQ_ID_MAX + 1U) + GL_TQ_PAYLOAD_MAX)
#define GL_TQ_TRIAL_WINDOW_MS UINT64_C(1800000)
#define GL_TQ_TRIAL_MAX_DISPATCHES 6U
#define GL_TQ_TRIAL_DISPATCH_BYTES (128U * 1024U)
#define GL_TQ_TRIAL_MAX_BYTES (GL_TQ_TRIAL_MAX_DISPATCHES * GL_TQ_TRIAL_DISPATCH_BYTES)

struct gl_telemetry_queue {
    struct nvs_fs fs;
    struct k_mutex lock;
    const struct flash_area *area;
    /* One serialized scratch record avoids several kilobytes of Zephyr thread stack. */
    uint8_t scratch[GL_TQ_STORAGE_RECORD_MAX];
    /* Rebuilt from validated NVS records at mount; avoids repeated flash scans. */
    uint32_t slot_sequence[GL_TQ_CAPACITY];
    uint16_t slot_fingerprint[GL_TQ_CAPACITY];
    size_t indexed_count;
    bool index_valid;
    char bound_uuid[GL_TQ_ID_MAX + 1];
    bool binding_cached;
    bool initialized;
};

struct gl_telemetry_batch {
    char id[GL_TQ_ID_MAX + 1];
    uint32_t queue_sequence;
    size_t record_count;
    char record_ids[GL_TQ_RECORD_IDS_MAX][GL_TQ_ID_MAX + 1];
    size_t payload_len;
    char payload[GL_TQ_PAYLOAD_MAX + 1];
};
typedef int (*gl_telemetry_queue_visitor)(const struct gl_telemetry_batch *batch, void *context);

/* Opens and mounts only the explicitly supplied dedicated flash-area ID. */
int gl_telemetry_queue_init(struct gl_telemetry_queue *queue, uint8_t partition_id);
void gl_telemetry_queue_close(struct gl_telemetry_queue *queue);
/* The first confirmed UUID is bound persistently; later mismatches fail closed. */
int gl_telemetry_queue_bind_device(struct gl_telemetry_queue *queue, const char *uuid);
/* Stores exact serialized payload and its ACK identity metadata. Duplicate identical appends are safe. */
int gl_telemetry_queue_append(struct gl_telemetry_queue *queue, const char *batch_id,
                              const char *const *record_ids, size_t record_count,
                              const char *payload, size_t payload_len);
/* Returns a copy of the oldest immutable item; no state is changed. */
int gl_telemetry_queue_peek(struct gl_telemetry_queue *queue,
                            struct gl_telemetry_batch *batch);
/* Returns the oldest item with a sequence strictly greater than sequence. */
int gl_telemetry_queue_peek_after(struct gl_telemetry_queue *queue, uint32_t sequence,
                                 struct gl_telemetry_batch *batch);
/* Visit up to limit oldest items selected from the RAM slot index. The queue lock is
 * held during callbacks. Return 0 to continue, 1 to stop successfully, or a
 * negative errno to stop with failure. Visitors must not call queue APIs. */
int gl_telemetry_queue_visit_oldest(struct gl_telemetry_queue *queue, size_t limit,
                                    struct gl_telemetry_batch *scratch,
                                    gl_telemetry_queue_visitor visitor, void *context);
/* Retires only oldest item when both persisted queue sequence and batch ID match. */
int gl_telemetry_queue_ack(struct gl_telemetry_queue *queue, uint32_t queue_sequence,
                           const char *batch_id);
/* Validate an oldest prefix under one lock before retiring items in order. */
int gl_telemetry_queue_ack_many(struct gl_telemetry_queue *queue,
                                const uint32_t *sequences,
                                const char *const *batch_ids, size_t count);
int gl_telemetry_queue_count(struct gl_telemetry_queue *queue, size_t *count);
int gl_telemetry_queue_blocked_count(struct gl_telemetry_queue *queue, uint32_t *count);

struct gl_telemetry_trial_status {
    char run_id[GL_TQ_ID_MAX + 1];
    bool active;
    uint64_t started_uptime_ms;
    uint32_t dispatch_attempts;
    uint64_t estimated_bytes;
    uint32_t cumulative_dispatch_attempts;
    uint64_t cumulative_estimated_bytes;
};

/* Trial control lives in its own NVS partition instance. init recovers active -> stopped. */
/* USB START only: run IDs must be unique; previous-run batches remain stored but isolated. */
int gl_telemetry_queue_trial_begin(struct gl_telemetry_queue *queue, const char *run_id);
int gl_telemetry_queue_trial_finish(struct gl_telemetry_queue *queue, const char *run_id);
int gl_telemetry_queue_trial_status(struct gl_telemetry_queue *queue,
                                    struct gl_telemetry_trial_status *status);
/* Persist this reservation before LTE attach/request. Enforces 30 min, 6 attempts, 768 KiB. */
int gl_telemetry_queue_trial_reserve_dispatch(struct gl_telemetry_queue *queue,
                                               const char *run_id, uint32_t estimated_bytes,
                                               struct gl_telemetry_trial_status *status);
int gl_telemetry_queue_append_run(struct gl_telemetry_queue *queue, const char *run_id,
                                  const char *batch_id, const char *const *record_ids,
                                  size_t record_count, const char *payload, size_t payload_len);
int gl_telemetry_queue_peek_run(struct gl_telemetry_queue *queue, const char *run_id,
                                struct gl_telemetry_batch *batch);
int gl_telemetry_queue_ack_run(struct gl_telemetry_queue *queue, const char *run_id,
                               uint32_t queue_sequence, const char *batch_id);

#endif
