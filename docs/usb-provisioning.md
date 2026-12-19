# USB device provisioning

The production provisioning CLI reads the ignored `firmware/.env.production.local` JSON (`deviceId`, `deviceToken`) and an explicitly selected trusted PEM CA file. It requires an explicit profile: `soracom_air_jp` / `soracom.io` / `lte-m`, or `onomondo_trial` / `onomondo` / `lte-m`. Onomondo is test-only, uses a separate queue, and receives a 30-minute limit. No credential, CA, ICCID, or SIM digest is printed.

Validate inputs without opening a serial port:

```sh
python3 scripts/provision-device.py --config firmware/.env.production.local --ca /path/to/trusted-root.pem --profile onomondo_trial --dry-run
```

The field image accepted USB provisioning and explicit START for the installed Onomondo SIM. The LTE upload reached HTTP 200, and the server accepted the environment and health telemetry with the record ACK validated. Actual serial provisioning is an explicit operation (`--port /dev/cu.usbmodem... --start`) and requires pyserial plus firmware built with the separate provisioning mode enabled. The binary wire frame is ASCII `GLP1`, a four-byte unsigned big-endian JSON byte length, then the JSON bytes (maximum 12,288). The response is exactly `GLP1:OK` or `GLP1:ERR`. Only after `GLP1:OK`, the host sends `GLS1` to explicitly authorize LTE sends; the device replies `GLS1:OK` or rejects it. `PROVISION` binds the installed SIM with UICC-only activation and does not itself attach/register on LTE. The host scans status tokens amid other serial output and only displays allowlisted status names and integer error codes; it never prints arbitrary device output.

The local USB command is the operator confirmation. There is no physical button in this firmware. `--configure-only` provisions credentials and binds the installed SIM without enabling LTE sends; `--start-only` explicitly enables an already provisioned RAM or restored vault configuration. A successful Onomondo START opens its separate bounded test session.

With the optional HUK vault, SORACOM resumes after reboot only if a prior explicit START was saved. Use `python3 scripts/provision-device.py --port ... --start-only` for a restored configuration that is still stopped; Onomondo vault records always restore stopped and require a fresh explicit START. Use `python3 scripts/provision-device.py --port ... --stop` to stop sends and clear active credentials from RAM. Both commands require the selected serial port and only transmit a fixed four-byte control token.

The firmware API validates credentials and writes only the CA chain to a dedicated modem credential tag. It refuses to overwrite a different existing certificate and does not attach to LTE. By default the bearer token and SIM binding stay in RAM and must be reprovisioned after reboot. The optional `app_autonomous_vault.conf` plus `pm_static_autonomous_vault.yml` build a TF-M HUK derived AES-GCM vault. The alternate layout expands the secure image and reduces nonsecure app space while preserving primary/secondary image bounds and external partitions. It compiled successfully, but the hardware image was not flashed: automatic review blocked the changed secure partition layout. Confirm installed bootloader/DFU compatibility and that the device already has an accessible HUK before requesting that image. The build never creates or provisions a HUK. Raw ICCID and its digest must never be returned over USB or logged.

The optional vault build command (from the repository root) is:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" \
  -d "$PWD/firmware/build/thingy91x-autonomous-vault" -- \
  "-DEXTRA_CONF_FILE=$PWD/firmware/app/app_autonomous.conf;$PWD/firmware/app/app_autonomous_vault.conf" \
  "-DPM_STATIC_YML_FILE=$PWD/firmware/app/pm_static_autonomous_vault.yml"
```
