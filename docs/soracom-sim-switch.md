# Switching a Thingy:91 X SIM profile

This guide describes a SIM/profile change for a GeoLogKit LTE-M device. Confirm that the target operator, SIM plan, radio bands, coverage and data service are suitable for the deployment before changing profiles.

For SORACOM Air Japan, the documented APN is `soracom.io`, with CHAP authentication, username `sora` and password `sora`. The firmware profile applies these settings and clears the PAP/CHAP settings used by the other profile. Check current operator guidance before use: [SORACOM CHAP authentication](https://developers.soracom.io/en/docs/air/chap-authentication/) and [connection diagnostics](https://developers.soracom.io/en/docs/air/diagnostics/).

## Before replacing a SIM

1. With USB connected, verify that the device has finished any current upload.
2. Stop the device and confirm the serial response `GLT1:OK` before powering off or replacing the SIM:

   ```sh
   python3 scripts/provision-device.py --port /dev/cu.usbmodemXXXX --stop
   ```

   STOP records a stopped state while retaining the current SIM binding.

3. Replace the SIM and check that it is active and that LTE-M service is available under the plan and coverage in use.

## Provision the new profile

Reconnect USB and identify the current serial port. Use a local ignored configuration file and trusted CA path; never put credentials or SIM identifiers in source control. First validate the proposed profile:

```sh
python3 scripts/provision-device.py \
  --config firmware/.env.local \
  --ca /path/to/trusted-root.pem \
  --profile soracom_air_jp \
  --dry-run
```

If validation succeeds, apply the configuration and explicitly start the device:

```sh
python3 scripts/provision-device.py \
  --config firmware/.env.local \
  --ca /path/to/trusted-root.pem \
  --profile soracom_air_jp \
  --port /dev/cu.usbmodemXXXX \
  --start
```

A `GLP1:OK` response means the profile was applied; it does not by itself mean authenticated upload has resumed. Firmware with persistent device identity keeps the prior binding until the new SIM binding has been acknowledged by the API. Verify LTE-M attachment, HTTPS success and record acknowledgement before considering the switch complete. A failure should leave the device stopped; collect the stage and error code before retrying rather than repeatedly changing SIM or credentials.

The SIM switch changes device connectivity settings and does not require changing the API database. Check data usage and service state with the selected provider.
