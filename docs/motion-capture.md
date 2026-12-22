# USB motion waveform capture

The isolated USB diagnostic image records ADXL367 acceleration, BMI270 acceleration and gyroscope, and BMM350 magnetometer readings as versioned `GLWC` frames in a dedicated external-flash partition. Raw samples are not added to the normal telemetry queue or sent over LTE.

The partition contains 32 fixed 128 KiB slots. Each slot reserves 8 KiB for CRC-protected manifests and stores up to 120 KiB of frames. Device slots remain until explicitly erased; a full store rejects new captures. An interrupted stage remains marked `in_progress` and is not exported as a completed file.

## Build the diagnostic image

The following builds the image; it does not flash a board. It assumes the pinned NCS v3.2.0 workspace is at `west-workspace/ncs-v3.2.0`:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 \
  --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" \
    -d "$PWD/firmware/build/thingy91x-motion-capture" -- \
    -DEXTRA_CONF_FILE="$PWD/firmware/app/app_motion_capture.conf" \
    -DDTC_OVERLAY_FILE="$PWD/firmware/app/boards/thingy91x_nrf9151_ns.overlay;$PWD/firmware/app/boards/thingy91x_nrf9151_ns_motion_calibration.overlay" \
    -DPM_STATIC_YML_FILE="$PWD/firmware/app/pm_static_motion_capture.yml"
```

The image runs a guided sensor capture and then waits for USB serial commands.

## Download and validate

Install pyserial, list captures, and download a completed capture by its ID:

```sh
python3 -m pip install pyserial
python3 scripts/motion-capture-download.py --port /dev/cu.usbmodemXXXX --list
python3 scripts/motion-capture-download.py --port /dev/cu.usbmodemXXXX --capture-id <16-hex-id>
node scripts/motion-capture.mjs decode \
  captures/<capture-id>.bin captures/<capture-id>.json captures/<capture-id>-validated.bin
```

The downloader checks the device SHA-256 and refuses to overwrite local files. The decoder checks frame CRCs, sensor streams, indexes, sample times, counts and manifest digest before writing a validated file.

The serial protocol supports `GLC1:LIST`, `GLC1:READ <id> <offset> <length>`, and explicit `GLC1:ERASE <id>`. A damaged slot with an unreadable manifest can be removed only with `GLC1:ERASE_SLOT <slot>`. Capture and export do not erase device data automatically.

| ID  | Stream                | Units       |
| --- | --------------------- | ----------- |
| 1   | ADXL367 accelerometer | milli-m/s²  |
| 2   | BMI270 gyroscope      | milli-rad/s |
| 3   | BMM350 magnetometer   | milli-µT    |
| 4   | BMI270 accelerometer  | milli-m/s²  |

Manifest times are monotonic and marked `time_quality: monotonic`; they do not imply wall-clock synchronization, calibrated orientation or heading.

For recovery after a hash failure, build with the same partition map and append `app_motion_capture_recovery.conf` to the application extra configurations. This recovery profile starts the USB service without taking a new sensor capture. Use `--finalize-frames <verified-frame-count>` only when an independent completed capture log confirms the expected count:

```sh
python3 scripts/motion-capture-download.py --port /dev/cu.usbmodemXXXX \
  --capture-id <16-hex-id> --finalize-frames <verified-frame-count>
```

The firmware checks each frame CRC, sequence, sensor, timestamp, size and expected erased tail before recording a final SHA-256. Host download verifies that digest. Partial measurements without completed capture evidence remain in progress. Avoid erasing any slot needed for recovery.
