# GNSS gap recovery

This document describes the v1.2 derived-track feature. A local deterministic candidate evaluator and migration `0010_route_recovery.sql` provide the initial S3 foundation. The evaluator requires GNSS fixes from one device and boot, known time, bounded gap, eligible travel mode, an explicitly complete candidate search, plausible geometry and a margin over alternatives. Synthetic tests cover acceptance, ambiguity and unresolved inputs. The production API has no provider enabled or reconstruction jobs. Current firmware does not produce inertial dead reckoning or map-matched paths. The route renderer splits absent or invalid fixes.

## Data separation

- Keep original location records immutable.
- Store recovered geometry as a separate derived track with algorithm/version, input time range, source observation IDs, map provider/data version, confidence and unresolved sections.
- Label every derived segment as estimated in API, UI and exports. Keep it out of measured distance by default. Allow users to hide it.
- When evidence is insufficient, leave the gap unresolved and record why. Do not draw a straight chord as if it were observed.

## Stages

1. Record fix status, freshness and monotonic time. Classify tunnel candidates from evidence, while preserving an `unknown` class.
2. Acquire IMU only after the checks in [sensor-capabilities.md](sensor-capabilities.md) pass.
3. Compare short-window dead reckoning to reference paths. Anchor to reliable GNSS fixes, bound duration/distance and show uncertainty growth. Stop when a configured bound is exceeded.
4. Evaluate map matching against a pinned road-data source with licensing review. Preserve ambiguity or leave unresolved.
5. Add a derived-track API and separate export/display layer after contract review and golden fixtures.

## Validation

Collect repeated clear-sky, urban-obstruction and known-tunnel routes. Compare outage length, estimated path length, lateral error to a reference, uncertainty, false tunnel classifications and reacquisition. Repeat on foot and in a vehicle. No tunnel route or recovery accuracy has been measured with this device. Do not enable continuous IMU or automatic cellular upload until battery, storage, privacy and cost have been reviewed.
