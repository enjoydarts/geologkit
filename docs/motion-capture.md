# USB motion waveform capture

The raw capture workflow is an isolated USB diagnostic image. It records the ADXL367 low-power accelerometer, BMI270 accelerometer and gyro, and BMM350 magnetometer as versioned `GLWC` frames in a separate 4 MiB external-flash partition. It does not add raw samples to the production telemetry queue or send them over LTE.

The partition starts at `0x701000`, immediately after the pinned board's P-GNSS region. It contains 32 fixed 128 KiB slots. Each slot reserves 8 KiB for two CRC-protected manifest areas and stores at most 120 KiB of frames. Device slots are retained until the owner explicitly erases them; a full store rejects new capture stages. An interrupted stage remains marked `in_progress` and is not exported as a completed file.

## Build the diagnostic image

This command builds only. It does not flash the board:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 \
  --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" \
    -d "$PWD/firmware/build/thingy91x-motion-capture" -- \
    -DEXTRA_CONF_FILE="$PWD/firmware/app/app_motion_capture.conf" \
    -DDTC_OVERLAY_FILE="$PWD/firmware/app/boards/thingy91x_nrf9151_ns.overlay;$PWD/firmware/app/boards/thingy91x_nrf9151_ns_motion_calibration.overlay" \
    -DPM_STATIC_YML_FILE="$PWD/firmware/app/pm_static_motion_capture.yml"
```

The image runs the six-face, three-axis rotation, and magnetic sweep workflow. Button prompts and sensor acquisition remain bounded. It then prints `GLC1:READY` and waits for USB serial commands.

## Download and validate

Install pyserial once, list captures, then download a completed capture by its ID:

```sh
python3 -m pip install pyserial
python3 scripts/motion-capture-download.py --port /dev/cu.usbmodemXXXX --list
python3 scripts/motion-capture-download.py --port /dev/cu.usbmodemXXXX --capture-id <16-hex-id>
node scripts/motion-capture.mjs decode \
  captures/<capture-id>.bin captures/<capture-id>.json captures/<capture-id>-validated.bin
```

The download tool checks the device SHA-256 and refuses to overwrite local files. The decoder checks frame CRCs, sensor streams, indexes, sample times, counts, and manifest digest before writing a validated file.

The serial protocol also supports `GLC1:LIST`, `GLC1:READ <id> <offset> <length>`, and explicit `GLC1:ERASE <id>`. A damaged slot with an unreadable manifest can be removed only by an explicit `GLC1:ERASE_SLOT <slot>` command. Neither capture nor export erases device data automatically.

## Stored sensor ids

| ID | Stream | Units |
| --- | --- | --- |
| 1 | ADXL367 accelerometer | milli-m/s² |
| 2 | BMI270 gyroscope | milli-rad/s |
| 3 | BMM350 magnetometer | milli-µT |
| 4 | BMI270 accelerometer | milli-m/s² |

The manifest includes monotonic first/last capture times and explicitly says `time_quality: monotonic`. It does not imply wall-clock synchronization, calibrated orientation, or heading.

For recovery after a hash failure, build with the same partition map and append `app_motion_capture_recovery.conf` to the application extra configurations. The recovery-only profile starts the USB service without a new sensor capture. It uses the SDK-pinned MCUboot TinyCrypt SHA-256 implementation (Intel Corporation, BSD-3-Clause) for file integrity, since the Thingy:91 X minimal TF-M profile rejects PSA hash operations. Do not erase any interrupted slots. Only when an independent completed capture log confirms the expected frame count, run:

```sh
python3 scripts/motion-capture-download.py --port /dev/cu.usbmodemXXXX   --capture-id <16-hex-id> --finalize-frames <verified-frame-count>
```

The firmware checks each frame CRC, sequence, sensor, timestamp, size and the expected erased tail before recording a final SHA-256. Host download verifies that digest again. Partial measurements without completed capture evidence remain in-progress.

## Physical verification (2026-12-20)

An actual Thingy:91 X recorded six static faces and three axis rotations. Nine completed intervals (924 sensor samples) were recovered from flash after diagnosing the minimal TF-M SHA capability. Each recovered manifest matched the independently logged sample/frame counts, host SHA-256 and decoder CRC checks. During the last magnetic sweep, the USB log stopped partway through the measurement; its slot remains in-progress. The initial six-face evaluation rejected a window with hand movement; applying the existing evaluator to the same fixed three-second tail of every face produced an unapplied diagonal accelerometer candidate. No coefficients were persisted. Raw captures and console logs remain in the ignored local capture directory. The device was restored to production firmware 0.1.8 and LTE ingestion resumed.
