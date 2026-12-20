# Thingy:91 X sensor capabilities

Scope is the physical PCA20065 board and pinned nRF Connect SDK v3.2.0 at `west-workspace/ncs-v3.2.0`. Evidence is from SDK source and the successful nRF9151 non-secure build on 2026-12-19. A DTS node or driver indicates software support, not physical sensor communication.

## Verified baseline

Target `thingy91x/nrf9151/ns`. Sysbuild uses MCUboot, B0 and S1 images. The app overlay enables BME680 and nPM1300 charger. The signed application was programmed over USB to a Thingy:91 X reported as PCA20065. Two environmental telemetry samples 60.035 seconds apart returned `status: ok`. Firmware 0.1.1 also produced battery percentage, voltage and charging state. See [field-test-results.md](field-test-results.md).

Build artifacts `firmware/build/thingy91x/app/zephyr/zephyr.dts` and `.config` record resolved DTS and Kconfig. Recheck them after every configuration change.

## Fixed SDK nodes and drivers

| Component                       | v3.2.0 DTS                                                  | Driver/source capability                                                                                                                           | Tested state                                                                                       |
| ------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| BME680                          | `bosch,bme680`, I2C2, address `0x76`                        | Zephyr Bosch BME680 sensor driver                                                                                                                  | App overlay enables it. Environmental readings verified via USB.                                   |
| ADXL367 low-power accelerometer | `adi,adxl367`, I2C2, address `0x1d`, common DTS `odr = <3>` | Zephyr ADXL367 driver; data-ready/threshold trigger and FIFO register support in source                                                            | 20 valid readings in single-sensor USB probe; IRQ/FIFO not tested.                                 |
| BMM350 magnetometer             | `bosch,bmm350`, I2C2, address `0x14`                        | Zephyr BMM350 driver; data-ready trigger and stream/RTIO support in source                                                                         | 25 valid magnetic readings after the SDK I2C write fix.                                            |
| BMI270 IMU                      | `bosch,bmi270`, SPI3, CS GPIO0.10, up to 10 MHz             | Zephyr driver supports XYZ acceleration and gyro channels, sampling/full-scale attributes, data-ready/motion triggers and FIFO functions in source | 20 valid readings each for accelerometer and gyro in single-sensor USB probe; IRQ/FIFO not tested. |
| nPM1300                         | I2C2, address `0x6b`, charger child node                    | NCS nPM13xx sensor driver and `nrf_fuel_gauge`                                                                                                     | USB-connected battery telemetry verified on firmware 0.1.1 with LP803448 model.                    |

The three motion/magnetic nodes originate in `thingy91x_common.dtsi` and remain disabled in the stock nRF9151 image. Their driver source does not prove working bus ownership, power rails, IRQ routing, FIFO, or samples on this unit. Hardware-extension documentation identifies BMI270 IRQ as P0.06. Verify every interrupt against the correct revision schematic and resolved DTS before enabling it.

Zephyr v3.2.0 `sensor.h` defines `SENSOR_CHAN_ACCEL_XYZ`, `SENSOR_CHAN_GYRO_XYZ` and `SENSOR_CHAN_MAGN_XYZ`. API units are acceleration m/s², angular velocity rad/s and magnetic flux density Gauss. Convert explicitly at the telemetry boundary. Requested 25/50 Hz rates in v1.2 are targets only. Driver fetch/get, attributes, trigger, FIFO and RTIO support differ. Read the pinned driver implementation to confirm supported ODR/full scale and buffered path before selecting a rate.

## v1.2 S0 status and next checks

- Verified: SDK revision, target qualifier, PCA20065 identity, build DTS/config, BME680 measurements and USB Telemetry v1 stream.
- Verified one USB-connected reading from nPM1300 and Nordic fuel gauge using Asset Tracker Template v1.2.9 LP803448 model. Charge transitions and estimate accuracy remain unverified.
- Verified ADXL367 and BMI270 XYZ reads in separate short USB probes. Confirmed BMM350 nodes and APIs in source; initialization test remains unresolved.
- Not verified: XYZ orientation or scale, sensor readiness, IRQ, ODR, FIFO, loss/overflow, power use, rail control, suspend/resume, bus arbitration, flash budget, magnetic calibration.
- Not implemented in this firmware: GNSS initialization, LTE/cloud transport, dead reckoning. First firmware test transmitted diagnostics over USB.

For S0, enable one device at a time in a test overlay. Check `device_is_ready`, identity and repeated reads. Compare XYZ to known physical orientations, log sample timestamps/count/gaps, then exercise supported triggers and FIFO. Test sleep/resume and simultaneous BME680 access. Measure current and flash use before combining profiles. Keep unavailable values null with a status.

The optional S0 probe uses a separate build configuration for ADXL367 and BMI270, both individually verified. From the repository root:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x-motion-probe" -- \
  -DEXTRA_CONF_FILE="$PWD/firmware/app/app_motion_probe.conf" \
  -DEXTRA_DTC_OVERLAY_FILE="$PWD/firmware/app/boards/thingy91x_nrf9151_ns_motion_probe.overlay"
```

The probe waits 15 seconds after boot and then emits a five-second window of `GEOLOGKIT_MOTION_PROBE` JSON lines at the nRF91 USB console. XYZ values are milli-units of the indicated sensor unit; timestamps are monotonic. Polling rates are measured from fetch timestamps and do not establish sensor ODR or FIFO throughput. The probe preserves normal battery and environment reporting and does not send telemetry independently.

BMM350 initialization blocked both the combined and single-sensor diagnostic images. Deferring initialization allowed the application to start, but the driver call still did not return. Pinned Zephyr source showed an unbounded OTP status poll and an OTP dump that could hide an earlier word-read error. `firmware/patches/ncs-v3.2.0-bmm350-bounded-otp.patch` adds a 20-poll, 1 ms limit per OTP word and stops at the first failed word. Its apply script checks the pinned Zephyr revision and exact original/patched source hashes. The working SDK copy is patched; the repository patch preserves the change for clean SDK installs.

The BMM-only config and overlay remain isolated at `firmware/app/app_motion_probe_bmm.conf` and `firmware/app/boards/thingy91x_nrf9151_ns_motion_bmm.overlay`; the probe enables UART sensor and board debug logs. The initial bounded-OTP probe identified a bus-write framing defect: the driver sent register and value as separate I2C RTIO writes, so OTP and PMU commands were ignored even though chip-ID reads worked. The pinned SDK patch now sends register and value together in one write. The follow-up physical probe initialized successfully and returned 25 valid magnetic samples; measured mean was (46.92, -91.48, -6.36) µT. The Thingy:91 X device tree keeps the nPM1300 LDO2 sensor load switch `boot-on`, with the BMM350 on I2C2 at `0x14`. This is an initial sample check only; calibration and magnetic heading accuracy are unverified. An additive `app_motion_bmm350.conf` and `thingy91x_nrf9151_ns_motion_bmm350.overlay` enable magnetic summaries in the v0.1.7 combined profile. Other profiles remain opt-in.

The local waveform decoder can inspect a captured binary stream and validate it against a device manifest when available:

```sh
node scripts/motion-capture.mjs inspect capture.bin
node scripts/motion-capture.mjs decode capture.bin device-manifest.json verified-capture.bin
```

The decoder enforces frame CRCs, per-sensor sequence and time ordering, the 4 MiB limit, and the supplied manifest SHA-256 and counts. Device flash recording and USB binary transfer are pending; current tests use synthetic frames only.

## v1.5 production motion-summary test

The opt-in `app_motion.conf` and motion devicetree overlay enable the previously verified ADXL367. A separate bounded worker captures a five-second window once per minute and stores a motion summary in the normal durable LTE queue. It uses the real device boot identity, a disjoint record sequence range, measured sampling rate and bounded streaming statistics. The normal GNSS and environment schedules remain independent. Gyroscope, magnetometer, event classification and raw binary capture require further hardware or integration validation.

On 2026-12-19 the combined LED, persistent device identity, Wi-Fi ground-fix and motion image was programmed to the hardware. The ADXL367 repeatedly returned 23–25 observations per five-second window with zero reported read errors. The summaries were queued locally and the production API motion feature was enabled after the actual encoder output passed contract validation. The same running image successfully sent and acknowledged multiple HTTPS observation batches via Onomondo LTE-M. The first three production motion summaries contained 70 measured acceleration samples, an average observed polling rate of 4.63 Hz and zero reported drops. These first windows had unsynchronized observation times; their received timestamps are available independently of the unknown observation time.

The combined image uses bounded 8 KiB upload and response buffers with up to 10 queued items per request and three requests per LTE session. Upload construction and acknowledged retirement each use one queue scan per batch of items. This restored LTE delivery of a backlog that had repeatedly stalled in the older per-item scanning path. Static RAM use after these changes is approximately 93.3%. The standard motion/LED/identity image without Wi-Fi ground-fix used 77.45% RAM before the later queue changes.

## 2026-12-20 memory and location diagnostic update

The current combined production build uses 200,432 of 227,992 bytes of RAM (87.91%) and 382,012 bytes of flash. This is 12,288 bytes less static RAM than the preceding 212,720-byte build. The CA token is now decoded in place through a pointer into the existing receive frame, avoiding a separate 12 KiB CA buffer. The 12 KiB wire-frame capacity and 8,192-byte decoded-CA limit are preserved. The combined image remains the default; `app_location_cell_only.conf` is an explicit diagnostic option. Its image used 200,432 bytes RAM and 382,068 bytes flash, and its partition map matched the combined image. It restored the active persisted identity and CA/key, passed normal HTTPS telemetry with HTTP 200 and record ACK, and completed an explicit cell-only location request with `code:0` and `ledger:0`. The result reached production D1 as a `cell` record with a provider-reported accuracy of 299 m.

After restoring the combined image, normal LTE HTTPS delivery and ACK succeeded without resending USB configuration. A synthetic provisioning boundary probe used the existing host transport pacing and a non-secret CA-shaped input with escaped CRLFs. An 8,192-byte decoded value passed input validation and was rejected by the active-provisioning guard (`-EBUSY`); an 8,193-byte value was rejected by validation (`-EINVAL`). Neither probe sent START or STOP or changed the active configuration.

## v1.2 implementation gates

| Feature | Target                      | Current evidence and next gate                                                                                                                                                                                           |
| ------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1      | Low-power motion detection  | ADXL367 driver and board node identified. IRQ, hysteresis, GNSS freshness and power behavior need hardware validation.                                                                                                   |
| M2      | IMU and magnetic summaries  | Bounded S1 contracts, UI, and S2 aggregation core are implemented. Individual acceleration, gyro and magnetic readings are verified; combined operation, calibration and high-rate sampling require target validation.   |
| M3      | Motion events               | S1 event contract and owner-scoped retrieval implemented. Thresholds, cooldown and capture timing need S2 validation.                                                                                                    |
| M4      | GNSS-gap recovery           | S1 gap contract plus offline S3 candidate evaluator and derived table migration are implemented. Provider authorization, job execution, derived UI and actual route comparison remain pending.                           |
| M5      | Experimental dead reckoning | Disabled pending S4 comparison and calibrated fixed mounting.                                                                                                                                                            |
| M6      | Movement classification     | Unknown until validated against labelled reference journeys.                                                                                                                                                             |
| M7      | Detailed waveforms          | Versioned binary codec and offline CRC/SHA manifest-checked decoder pass synthetic tests. Device storage partition, serial transfer and capture controls remain pending. Raw cellular uploads require separate approval. |

## Sources

- Pinned DTS: `west-workspace/ncs-v3.2.0/nrf/boards/nordic/thingy91x/thingy91x_common.dtsi` and `thingy91x_nrf9151_common.dtsi`
- Pinned drivers: `west-workspace/ncs-v3.2.0/zephyr/drivers/sensor/adi/adxl367/`, `.../bosch/bmi270/`, `.../bosch/bmm350/`, `.../bosch/bme680/`
- Fuel gauge example: `west-workspace/ncs-v3.2.0/nrf/samples/pmic/native/npm13xx_fuel_gauge/`
- [Nordic Thingy:91 X motion sensors](https://docs.nordicsemi.com/r/bundle/ug_thingy91x/page/ug/thingy91x/hw_description/motion_sensors.html)
- [Zephyr sensor channels](https://docs.zephyrproject.org/latest/hardware/peripherals/sensor/channels.html)

## 2026-12-20 remote configuration and gyro validation

A combined v0.1.6 application with ADXL367, BMI270, LED, power telemetry, persistent identity and ground-fix support built with 200,872 / 227,992 bytes of RAM (88.10%). It was programmed onto the Thingy:91 X and SORACOM LTE-M delivery resumed. Production D1 recorded 13 summaries with nonzero gyro counts, up to 24 measured samples per five-second window. BMM350 isolated diagnostic initialization now returns promptly after the OTP timeout fix, but returned `-EIO` and no valid magnetic samples; BMM350 is kept disabled in the production profile. The initial sampled movement test did not classify a real motion event; measured RMS during those quiet windows remained below the activity threshold.

The subsequent IRQ-enabled production build registered the ADXL367 activity trigger successfully (`activity_irq_available: true`). Its fallback windows measured 21 samples in five seconds with zero errors, and normal LTE delivery acknowledged the queued telemetry. Actual movement-triggered capture and event thresholds still need a controlled movement test.

The v0.1.7 combined application adds the BMM350 profile to the existing autonomous, power, ground-fix, LED, identity, motion, BMI270 and A-GNSS profiles. The v0.1.7 profile uses 209,536 / 227,992 bytes (91.90%) of RAM after increasing the motion worker stack for the three-sensor capture. The motion worker initializes the magnetometer independently, sets its ODR to 6.25 Hz once, captures bounded five-second windows and emits actual µT axis and norm statistics with sample counts and measured read rate. The magnetic vectors are uncalibrated, and heading is withheld until calibration and orientation verification. The host test for a combined sensor summary plus two motion events fits within the 2,048-byte durable queue limit. The v0.1.7 signed application was programmed onto the Thingy:91 X; the device logged successful ADXL367 activity IRQ registration and BMM350 initialization. The first combined window queued 19 BMM350 magnetic samples with zero magnetic read errors and a measured sampling rate of 3.688 Hz. LTE returned HTTP 200 and acknowledged its queued records. The SDK patch addresses [Zephyr issue #100658](https://github.com/zephyrproject-rtos/zephyr/issues/100658).

## Web-side movement-mode hint

The Motion page derives a separate, read-only movement-mode hint from the latest synchronized motion window and up to three minutes of existing GNSS location records. It requires known UTC time, the same device boot, at least two valid fixes with accuracy at most 30 m and a 30-second span, no fix gap over 90 seconds, and a latest fix no older than 90 seconds. It also requires multiple valid motion windows in the same boot. The provisional stationary thresholds are GNSS speed at most 0.3 m/s and dynamic RMS at most 0.15 m/s²; walking requires moving windows with RMS at least 0.7 m/s² and GNSS speed between 0.7 and 2.2 m/s. These are heuristics, not validated transport labels. Faster movement remains unclassified because road vehicle and rail cannot be distinguished from these observations. Missing, stale, unsynchronized, incomplete, or conflicting data stays unknown. This display does not alter stored telemetry, movement state, power policy, or route recovery.
