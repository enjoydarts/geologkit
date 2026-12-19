# Sensor calibration and checks

No motion sensor calibration or orientation check has been performed on this Thingy:91 X as of 2026-12-19. BME680 returned status `ok` over USB, but was not compared with a reference instrument. Do not present raw sensor values as calibrated measurements.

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
