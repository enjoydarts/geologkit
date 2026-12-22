# USB device provisioning

The provisioning CLI reads the ignored `firmware/.env.production.local` JSON (`deviceId`, `deviceToken`) and an explicitly selected trusted PEM CA file. Select `soracom_air_jp` / `soracom.io` / `lte-m` or `onomondo_production` / `onomondo` / `lte-m` for normal service. `onomondo_trial` remains a separate test profile with an isolated queue and a 30-minute limit. The operator must explicitly select a profile and authorize START over the local USB serial connection. No credential, CA, ICCID, or SIM digest is printed.

Validate inputs without opening a serial port:

```sh
python3 scripts/provision-device.py --config firmware/.env.production.local --ca /path/to/trusted-root.pem --profile onomondo_production --dry-run
```

Actual serial provisioning is an explicit operation (`--port /dev/cu.usbmodemXXXX --start`) and requires pyserial plus firmware built with the separate provisioning mode enabled. The binary wire frame is ASCII `GLP1`, a four-byte unsigned big-endian JSON byte length, then the JSON bytes (maximum 12,288). The response is exactly `GLP1:OK` or `GLP1:ERR`. Only after `GLP1:OK`, the host sends `GLS1` to explicitly authorize LTE sends; the device replies `GLS1:OK` or rejects it. `PROVISION` binds the installed SIM with UICC-only activation and does not itself attach/register on LTE. The host scans status tokens amid other serial output and only displays allowlisted status names and integer error codes; it never prints arbitrary device output. Verify subsequent LTE registration, HTTPS response and exact record acknowledgements before relying on the device.

The local USB command is the operator confirmation. There is no physical button in this firmware. `--configure-only` provisions credentials and binds the installed SIM without enabling LTE sends; `--start-only` explicitly enables an already provisioned RAM or restored vault configuration. `onomondo_trial` START opens its separate bounded test session; `onomondo_production` START enables the regular LTE uplink.

For nRF Cloud device onboarding only, the optional `app_nrf_cloud_onboarding.conf` enables a fixed `GLA1` command before LTE is started. On macOS, `python3 scripts/provision-device.py --port /dev/cu.usbmodemXXXX --attestation-clipboard` (using the Nordic Python environment and the actual device port) copies the hardware identity attestation token directly to the clipboard. Paste it into your nRF Cloud Fleet / Add devices / nRF91 Series flow. The command does not print the token, modify modem credentials or contact nRF Cloud. Once onboarding is finished, remove this overlay from normal images. The cloud credential exchange requires its separate provisioning client.

With the optional HUK vault, SORACOM and Onomondo production configurations resume after reboot only if a prior explicit START was saved and the current SIM binding matches. Onomondo trial records always restore stopped and require a fresh explicit START. Use `python3 scripts/provision-device.py --port ... --start-only` for a restored configuration that is still stopped. Use `python3 scripts/provision-device.py --port ... --stop` to stop sends and clear active credentials from RAM. Both commands require the selected serial port and only transmit a fixed four-byte control token.

The firmware API validates credentials and writes only the CA chain to a dedicated modem credential tag. It refuses to overwrite a different existing certificate and does not attach to LTE during configuration. By default the bearer token and SIM binding stay in RAM and require provisioning after reboot. The experimental `app_autonomous_vault.conf` plus `pm_static_autonomous_vault.yml` build a TF-M HUK-derived AES-GCM vault. This alternate layout expands the secure image and reduces nonsecure app space while preserving primary/secondary image bounds and external partitions. The vault requires an already provisioned HUK and validated boot and recovery behavior. Use the standard-layout application for normal operation until these prerequisites are established. Raw ICCID and its digest are never returned over USB or logged.

For persistence across power cycles, see the separately configurable [modem-held device identity](device-identity.md). The optional vault build command (from the repository root) is:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" \
  -d "$PWD/firmware/build/thingy91x-autonomous-vault" -- \
  "-DEXTRA_CONF_FILE=$PWD/firmware/app/app_autonomous.conf;$PWD/firmware/app/app_autonomous_vault.conf" \
  "-DPM_STATIC_YML_FILE=$PWD/firmware/app/pm_static_autonomous_vault.yml"
```
