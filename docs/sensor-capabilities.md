# Thingy:91 X sensor capabilities

This guide describes the PCA20065 Thingy:91 X board with the pinned nRF Connect SDK v3.2.0 workspace at `west-workspace/ncs-v3.2.0`. A device-tree node or driver indicates software support; it does not prove that a sensor is powered, reachable or validated in every configuration.

## Board sensors and software support

| Component                       | Board interface                 | Software capability                                                                   | Validation notes                                                          |
| ------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| BME680                          | I2C2, address `0x76`            | Zephyr Bosch environmental sensor driver                                              | Enabled in the application overlay; environmental telemetry is supported. |
| ADXL367 low-power accelerometer | I2C2, address `0x1d`            | Acceleration, data-ready/threshold triggers and FIFO support in driver source         | Optional profile; validate IRQ and FIFO behavior on target.               |
| BMM350 magnetometer             | I2C2, address `0x14`            | Magnetic field channels, trigger and stream/RTIO support in driver source             | Optional profile; calibration and heading accuracy are not implied.       |
| BMI270 IMU                      | SPI3, CS GPIO0.10, up to 10 MHz | XYZ acceleration and gyro channels, sampling/full-scale attributes, triggers and FIFO | Optional profile; validate combined operation, IRQ and FIFO on target.    |
| nPM1300                         | I2C2, address `0x6b`            | Charger telemetry and `nrf_fuel_gauge` integration                                    | Battery estimates depend on battery model and operating conditions.       |

Motion and magnetometer nodes may be disabled in the stock nRF9151 image. Enabling a driver requires checking bus ownership, power rails, interrupt routing, device tree and Kconfig in the built image. Inspect generated `firmware/build/<profile>/app/zephyr/zephyr.dts` and `.config` after configuration changes.

## Build and probe profiles

The target is `thingy91x/nrf9151/ns`. Use the pinned SDK and the firmware profiles under `firmware/app`; optional overlays and configuration fragments are isolated so experimental sensors do not change the default profile. Host-side tests and synthetic decoders do not replace hardware verification. For USB raw motion capture, follow [USB motion waveform capture](motion-capture.md).

The BMM350 driver may need the repository's pinned SDK patch for bounded OTP polling and I2C write framing. Apply only the patch matching the pinned Zephyr revision using the repository helper, then validate initialization and readings on the target. Magnetic vectors remain uncalibrated until a board-appropriate calibration and orientation procedure is completed.

The optional `app_motion_probe.conf` profile can be built from the repository root using the SDK workspace location appropriate for your installation:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x-motion-probe" -- \
  -DEXTRA_CONF_FILE="$PWD/firmware/app/app_motion_probe.conf" \
  -DEXTRA_DTC_OVERLAY_FILE="$PWD/firmware/app/boards/thingy91x_nrf9151_ns_motion_probe.overlay"
```

The probe emits `GEOLOGKIT_MOTION_PROBE` JSON on the USB console. Sample timestamps are monotonic and the measured fetch rate does not establish a sensor's physical ODR or FIFO throughput. Zephyr sensor channel units are m/s² for acceleration, rad/s for angular velocity and Gauss for magnetic flux density. Convert units at the telemetry boundary as defined by the shared schema. For BMM350-specific probes use `app_motion_probe_bmm.conf` with `thingy91x_nrf9151_ns_motion_bmm.overlay`; the additive BMM350 profile remains opt-in. The pinned patch is [`ncs-v3.2.0-bmm350-bounded-otp.patch`](../firmware/patches/ncs-v3.2.0-bmm350-bounded-otp.patch).

## Interpretation limits

- Sensor availability depends on the selected board, SDK version, configuration, bus and power state.
- A read count or successful build does not establish calibration accuracy or real-world classification quality.
- Motion labels and GNSS-derived speed bands are heuristics. Missing, stale or conflicting evidence should remain unknown.
- High-rate sampling and simultaneous sensor operation should be checked for timing, queue and memory limits in the exact firmware profile.
- Keep raw diagnostic captures local and review them before sharing; they may contain movement or location context.

## Sources

- Nordic [Thingy:91 X motion sensors](https://docs.nordicsemi.com/r/bundle/ug_thingy91x/page/ug/thingy91x/hw_description/motion_sensors.html)
- Zephyr [sensor channels](https://docs.zephyrproject.org/latest/hardware/peripherals/sensor/channels.html)
- Pinned board DTS files under `west-workspace/ncs-v3.2.0/nrf/boards/nordic/thingy91x/`
- Pinned drivers under `west-workspace/ncs-v3.2.0/zephyr/drivers/sensor/`
