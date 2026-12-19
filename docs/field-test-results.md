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
| GNSS probe | Optional SDK v3.2.0 GNSS-only firmware compiled; no hardware fix test was performed. |
| LTE/TLS transport | Optional transport compilation passed using modem socket offload. No SIM registration, HTTPS request from the modem or queue retirement was performed. |
| Map regression | An empty-location local browser fixture rendered OpenStreetMap tiles, attribution and the non-blocking no-location notice. |

These are device readings, not calibrated measurements. No reference instrument was used.

## Pending

- Battery charging transitions, estimate convergence and discharge duration using Nordic fuel gauge and Asset Tracker Template v1.2.9 LP803448 battery model.
- ADXL367 and BMI270 orientation, IRQ, FIFO/streaming, actual sensor ODR, long-run sample loss and power draw. Resolve the BMM350 initialization hang before enabling magnetic recordings.
- GNSS-only diagnostic acquisition, fix quality, location records and route display from the device.
- LTE registration, firmware-originated cloud ingestion, time synchronization and retries.
- Motion classification, tunnel capture, dead reckoning, map matching, flash persistence and raw sample capacity.
- Return-trip field test. No route/tunnel data collected.

## Reproduction

Use the pinned build command and Nordic MCUboot instructions in `README.md`. Capture the nRF91 VCOM at 115200 baud. Parse `GEOLOGKIT_TELEMETRY ` lines as JSON and validate with the Telemetry v1 schema before ingestion. Keep credentials out of logs.

Tested firmware reads BME680 and nPM1300 and emits telemetry over USB. Cellular transport is disabled and GNSS initialization is pending. The Nordic factory archive is local under ignored `firmware/build/thingy91x-factory.zip`.
