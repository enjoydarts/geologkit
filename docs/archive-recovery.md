# Private raw archive and recovery

GeoLogKit archives raw telemetry per device and UTC day into private R2 JSONL gzip segments. A request reads at most 98 records and 2 MiB of uncompressed payload. It writes a deterministic object key, verifies the object's size and SHA-256 through R2 metadata, then commits its D1 manifest, record-ID/digest mappings, and coordinate-free audit event. Repeating an archive request is idempotent. Records received after a completed segment are emitted into a later generation; prior objects are not rewritten.

Each line keeps the original record payload, record ID, kind, observation and receipt times, boot ID, monotonic time, time quality, and original canonical SHA-256. The manifest stores UTC day, generation, schema version, record count, effective time range, compressed and uncompressed byte counts, object hash, and verification time. R2 keys include the authenticated owner and device scope and are not exposed as public URLs.

## Restore

Restore is an explicit two-step owner action. Dry-run checks the manifest owner, compressed size and hash, gzip stream, schema, line count, unique record IDs, archived mapping digests, and collisions against current D1 rows. Restore requires a recent successful dry-run for the same segment hash and a second explicit confirmation. Identical existing rows are skipped; a different payload for the same record ID fails closed. Missing rows are reinserted in bounded D1 batches through a temporary restore allowlist. The allowlist suppresses incremental rollup triggers, preserving the original aggregate values and avoiding double-counting when another segment in the same hour is still archived. Restore verifies the complete raw set again after insertion.

The archived record-ID/digest mapping is a persistent tombstone. Once the raw row is absent, ingestion ACKs an identical replay as a duplicate and rejects a conflicting payload. Restore does not remove the tombstone.

## Retention and deletion

Automatic retention is disabled. An owner may explicitly prune raw rows from a segment only after its UTC day is at least 365 days old, the R2 object passes full hash/decompression/content verification, a successful restore dry-run found every raw row present with matching digests within the last 24 hours, and no route-gap anchor references those records. The delete is limited to exact `(device, record_id, digest)` matches; the R2 object, manifest, tombstones, and original rollups remain. A later restore suppresses rollup triggers so it cannot double-count records when sibling segments are still pruned. Repeated prune is idempotently rejected when raw rows are absent. Automatic deletion remains off.

Rollup rebuild is a separate disaster-recovery operation, not part of segment restore. If an operator has evidence that aggregate rows are missing, first restore all segments covering each affected device/hour and verify complete raw coverage; only then rebuild those buckets from the complete raw set in a separately reviewed maintenance procedure. Never rebuild a bucket from a partial set while other segments for that hour remain pruned. Tombstones must outlive the longest device backlog and replay window. Audit entries record only segment identity, action, and time; they contain no coordinates or raw payloads.
