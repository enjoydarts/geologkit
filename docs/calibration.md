# Sensor calibration and checks

No calibration coefficients or orientation transform have been applied to production telemetry. The optional USB workflow below collects real six-face, axis-rotation, and magnetic-sweep measurements; it emits an accelerometer candidate as `valid_unapplied` only when all six stable faces form three opposed axis pairs. It does not persist coefficients or produce a heading. BME680 returned status `ok` over USB, but was not compared with a reference instrument. Do not present raw sensor values as calibrated measurements.

## Capture metadata

Record board revision and mounting orientation, SDK revision, firmware commit, target/config, sensor status, requested and effective ODR, full scale, timestamp source, sample count, missed intervals, I/O errors, FIFO overflow, saturation, power source, duration, ambient temperature and reference instrument. Keep metadata out of the telemetry contract until separately approved. Do not turn absent measurements into zero.

## Planned checks

1. With the unit still, capture low-rate XYZ acceleration in six orientations, placing each axis along and against gravity. Verify sign, axis mapping and scale. Repeat in intended mounted orientation.
2. Test BMI270 acceleration and gyro separately. Apply known slow rotations about each axis. Pinned Zephyr API units are m/s² and rad/s.
3. Keep BMM350 measurements away from steel, magnets, speakers, current-carrying wires and the device's own magnetic influences. Heading requires hard/soft iron correction and tilt compensation and stays experimental until validated.
4. Compare BME680 values to a reference. Assess enclosure self-heating and response time before labelling the temperature ambient air.
5. Run repeated fetches for ten minutes. Compare requested ODR to measured intervals and jitter. Exercise only driver-supported triggers and FIFO/streaming paths. Account for every captured, missed, saturated and overflowed sample.
6. Test power rail transitions, suspend/resume and concurrent BME680 access. Confirm no I/O, flash, TLS or heavy computation runs inside an ISR.
7. Measure current with an instrument in each proposed power profile. A profile name does not establish its power cost.

Until these tests pass, use `unsupported`, `unavailable` or `error` status as appropriate, preserve null readings and avoid generating position fixes from uncalibrated inertial data.

## Guided USB motion capture

The diagnostic profile `app_motion_calibration.conf` is isolated from the production image and waits for Button 1 before each bounded capture. Build it with the dedicated overlay:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x-motion-calibration" -- \
  -DEXTRA_CONF_FILE="$PWD/firmware/app/app_motion_calibration.conf" \
  -DEXTRA_DTC_OVERLAY_FILE="$PWD/firmware/app/boards/thingy91x_nrf9151_ns_motion_calibration.overlay"
```

Use USB power and a clear non-magnetic surface. Open the nRF9151 USB console. The workflow emits JSON lines prefixed `GEOLOGKIT_MOTION_PROBE` or `GEOLOGKIT_MOTION_CAL` and does not attach LTE or enqueue observations.

1. For each of six-face steps, place the unit still on a different physical face and press Button 1. Each capture lasts five seconds and emits the measured accelerometer, gyro, and magnetic vectors and summaries. If the six means form stable opposite pairs, the firmware reports a diagonal sensor-frame bias/scale candidate. It is explicitly unapplied and not persisted.
2. For rotation X, Y, and Z, press Button 1 and make one slow full turn about the labelled sensor axis over the ten-second capture. Gyro angle is integrated from measured sample timestamps and reported as `gyro_angle_uncalibrated_deg`; no pose is inferred.
3. For the magnetic sweep, press Button 1 and slowly rotate the unit through varied orientations for 60 seconds. Raw µT samples and per-axis summaries are emitted. No hard/soft-iron correction, magnetic heading, or true heading is calculated.

The workflow has a 120-second button wait timeout per step and bounded streaming accumulators; samples are not retained in a large RAM buffer. Keep the device stationary during the six-face captures. Review all six face means and sensor-frame mapping before using the candidate. Any skipped face, unstable face, duplicate axis, excessive drops, or out-of-range scale rejects the candidate. A later calibration change still requires an explicit versioned persistence format and independent validation before it can affect telemetry.
