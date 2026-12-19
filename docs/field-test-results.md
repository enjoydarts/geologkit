# Field test results

Updated 2026-12-19 JST. Device Thingy:91 X, board PCA20065. SDK nRF Connect SDK `v3.2.0`, toolchain bundle `322ac893fe`, build target `thingy91x/nrf9151/ns`.

## Completed checks

| Check | Observed result |
|---|---|
| nRF9151 sysbuild | Passed. Signed application and DFU archive generated. |
| USB MCUboot program | Passed for nRF91 application core. |
| BME680 output | Two serial telemetry samples 60.035 s apart, both `status: ok`; temperature, humidity and pressure were present. |
| Telemetry v1 | First captured sample validated against repository schema. `observed_at_ms` was explicitly null with unknown time quality. |
| Production ingest | With user approval, one measured environment record received HTTP 200, accepted count 1, duplicate count 0. Read-only DB query confirmed its stored values. |
| Dashboard | After the API fix, overview displayed the ingested temperature, humidity and pressure and labelled measurement time unavailable. |
| nPM1300 battery health | Firmware 0.1.1 was built and programmed. The LP803448 fuel gauge reported a valid percentage and voltage, with charging stopped. Only the USB-connected condition was checked; charge/discharge transitions and estimate accuracy are unverified. |
| ADXL367 | Single-sensor diagnostic returned 20 valid XYZ observations in 5107 ms. No read errors; requested sensor ODR 25 Hz accepted. Observed polling rate 3.936 Hz. |
| BMI270 | Single-sensor diagnostic returned 20 valid accelerometer and 20 valid gyroscope observations in 5038 ms. No read errors; both 25 Hz ODR requests were accepted. Observed polling rates 3.994 and 3.993 Hz. |
| BMM350 | Simultaneous and magnetometer-only images produced no UART output. With deferred initialization, the application and diagnostic thread started, but the driver did not return from initialization within the diagnostic timeout. Magnetic measurements remain unavailable. |
| Recovery | After magnetometer diagnostics, rewrote the validated 0.1.1 image; USB telemetry again contained `environment` and `health` records. |
| GNSS acquisition | Autonomous 0.1.2 image ran GNSS acquisition alongside environmental and power sampling. Indoor attempts returned `timeout`; no location fix was fabricated. |
| Autonomous flash queue | Dedicated normal and trial areas mounted successfully. A normal queue of 21 pending batches survived application-only USB MCUboot updates; USB sampling continued after stopping the trial. |
| Onomondo LTE-M | Explicit local SIM binding and trial START succeeded. The device registered roaming on LTE-M in 8.009 s, then 2.536 s on a second attach. Both HTTPS requests returned HTTP 200 from the production API. |
| Onomondo cloud ingestion and deduplication | Production D1 showed two Onomondo receipts, two accepted records (one environment, one health), and two duplicates from retrying the first batch. No Mac relay posted those records. |
| Network time | Following LTE registration, subsequent environment, health and GNSS timeout records reported `time_quality: network`. Earlier unsynchronized observations retained `unknown`. |
| Trial limits | Two dispatch reservations of 128 KiB each were persisted before radio work, and explicit USB STOP ended the trial. The estimate is a conservative dispatch budget; carrier-billed usage was unavailable. |
| ACK retirement | The first real LTE run exposed an HTTP response parser defect after HTTP 200. The batch remained queued and retry resulted in server-side duplicates. The corrected image registered in 7.831 s, parsed HTTP 200, validated the exact ACK and retired two records from the hardware queue; D1 showed two additional accepted records. |
| Autonomous repeat | Five minutes after the first successful ACK, the corrected device reattached on LTE-M in 2.694 s and independently sent its next queued location-timeout record. HTTP 200 and exact ACK validation retired that record. USB was used for diagnostic reading, with the device itself sending HTTPS. |
| Onomondo production profile | Version 0.1.3 was programmed with the standard layout and explicitly STARTed with `onomondo_production`. The first LTE-M roaming attach took 7.428 s. Two aggregated HTTPS requests received exact ACKs for 44 and 22 records, retiring 32 and 16 queued batches. Production D1 recorded 66 newly accepted records and zero duplicates (18 environment, 18 health, 30 location attempts). The production profile remains active without the trial limit while powered. |
| Production deployment | The existing production API and Web Workers were redeployed after dry-run validation to accept and display `onomondo_production`. The motion feature flag remains off. |
| Map regression | An empty-location local browser fixture rendered OpenStreetMap tiles, attribution and the non-blocking no-location notice. |

These are device readings, not calibrated measurements. No reference instrument was used.

## Pending

- Battery charging transitions, estimate convergence and discharge duration using Nordic fuel gauge and Asset Tracker Template v1.2.9 LP803448 battery model.
- ADXL367 and BMI270 orientation, IRQ, FIFO/streaming, actual sensor ODR, long-run sample loss and power draw. Resolve the BMM350 initialization hang before enabling magnetic recordings.
- Outdoor GNSS fix quality and route display from the device.
- Validate credential persistence on supported hardware and SORACOM operation with a SORACOM SIM. The alternate HUK vault layout was compiled and flashed after explicit approval of the secure-partition change, but produced no application telemetry or USB provisioning response. The standard-layout image restored the USB command path. HUK availability remains unconfirmed, and no hardware key was written.
- Motion classification, tunnel capture, dead reckoning, map matching, flash persistence and raw sample capacity.
- Return-trip field test. No route/tunnel data collected.

## Reproduction

Use the pinned build command and Nordic MCUboot instructions in `README.md`. Capture the nRF91 VCOM at 115200 baud. Parse `GEOLOGKIT_TELEMETRY ` lines as JSON and validate with the Telemetry v1 schema before ingestion. Keep credentials out of logs.

Use the opt-in autonomous build and explicit USB provisioning procedure for LTE-M. The Nordic factory archive is local under ignored `firmware/build/thingy91x-factory.zip`.
