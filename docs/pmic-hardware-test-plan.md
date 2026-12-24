# PMIC bench and device comparison

## Before changing the device

Record the tested board revision, application build and hash, modem version, SIM profile, applied settings, power profile and current boot/DFU layout. Keep device identifiers, routes, keys and raw measurements in a private test directory. Retain a known-good image for the installed bootloader and identify the authorized USB or SWD recovery route. Verify recovery and queue, credentials and configuration retention with the operator before changing a tracking unit. [Firmware builds](firmware.md) [USB provisioning](usb-provisioning.md)

Confirm the supported current-measurement connection using the Thingy:91 X guide and PCA64165 board documentation. Verify meter range against expected LTE peaks and confirm power source, polarity, common ground and backfeed for the specific setup. Stop if the connection or limits are uncertain. Use the stock battery and approved charging settings. [Thingy:91 X guide](https://docs.nordicsemi.com/r/bundle/ug_thingy91x) [Power Profiler Kit II](https://www.nordicsemi.com/Products/Development-hardware/Power-Profiler-Kit-2)

PCA64165 exposes the nRF9151, nRF7002 and nRF5340 supply domains. Label each trace with its measured rail. Report whole-device current only when an approved measurement setup covers the entire battery path. [PCA64165 connector and measurement domains](https://docs.nordicsemi.com/r/bundle/ug_thingy91x/page/ug/thingy91x/hw_description/debug_connector.html)

## Runs

1. Preserve and measure the installed known-good build (A0). A source-matched compilation alone is insufficient to identify the installed image.
2. Compare the changes with the flag off (A1), then enable the adaptive profile as an independent B2 run. Keep the production schedule, battery, SIM, spatial conditions, time window, software profile, orientation, network, temperature and GNSS cache conditions comparable. Record drift and analyze separately when these change.
3. Capture battery-only conditions with the instrument and label USB/charge transitions separately. Use at least three independent bench runs per mode in an alternating order. Predeclare windows and compare run medians and ranges. Before combined adoption, collect representative stationary (2–4 hours), walking, normal moving and vehicle runs (30–60 minutes each) and a 24–72 hour soak.
4. Record coverage, measured mean and peak current, charge, instrument voltage and energy if available, health acquisition count, GNSS attempts/fixes/TTFF/accuracy/gaps, fallback and assistance counts, environment and motion validity, LTE sessions/results, queue/ACK/drop, unexpected reset and temperature. Preserve real GNSS fixes and estimated routes as separate inputs.
5. Validate USB boot and transitions, stationary motion wake, normal motion and vehicle behavior, natural outage and recovery, fallback and gyro/magnetometer operation, protection thresholds and rollback. Use host mocks for I²C failures, unsafe temperatures and low SOC. A watchdog or hibernate test requires its own authorized image, recovery check and run plan.

For the comparison, use `Q[mAh] = ∫ I[mA] dt[s] / 3600` and `E[Wh] = ∫ V[V] × I[A] dt[s] / 3600`. Compute percentage reduction per matched workload as `(A − B) / A × 100` when the baseline is positive and measured. Exclude charging, USB, missed observations and unverified source spans from battery-only comparisons. The Power screen's PMIC estimate can support preliminary analysis. Instrument readings establish measured consumption.

## Acceptance and stopping criteria

Target at least a 10% median current reduction in the affected workload, above meter and run variation. Allow at most a two-percentage-point reduction in measured GNSS fix and sensor validity rates, and investigate changes above 10% in p95 TTFF, interval and accuracy. Require unchanged GNSS, environment and upload schedules, movement wake behavior, charging protection and exact ACK, no confirmed loss of persisted records, no added periodic LTE sessions, and successful rollback. Treat unmatchable evidence as inconclusive. Stop on overheating, battery damage, instrument limits, unexpected resets, flash issues, or loss of the confirmed recovery path.
