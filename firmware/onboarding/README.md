# Manual nRF Cloud device provisioning helper

This isolated NCS v3.2.0 application uses the Thingy:91 X standard factory sysbuild/MCUboot/TF-M partition layout. It does not use the GeoLogKit telemetry queue or modify the normal application configuration. LTE remains inactive at boot; the serial shell command `onboard start` is the only provisioning entry point and is accepted once per boot.

The client configures the `onomondo` APN, IPv4 and no PDP authentication before attaching, then uses Nordic's HTTP Provisioning Service over LTE-M. Automatic startup, scheduled checks and retries are disabled. The helper does not enable nRF Cloud MQTT or telemetry.

Provisioning uses the modem Device Identity private key at security tag `0` for the request JWT. The bundled provisioning-service root CA is installed at separate security tag `50`. SDK provisioning commands place the resulting nRF Cloud device identity at Nordic's target tag `16842753`; this is not the JWT input tag. The helper does not print attestation tokens, JWTs, private keys, certificates or service responses.

## Build

With NCS v3.2.0 at `west-workspace/ncs-v3.2.0`:

```sh
west build -b thingy91x/nrf9151/ns \
  -s "$PWD/firmware/onboarding" \
  -d "$PWD/firmware/build/onboarding"
```

The board sysbuild selects Nordic's factory static partition map, including MCUboot secondary storage and external-flash settings. The build emits `firmware/build/onboarding/dfu_application.zip` and a merged image. Building does not flash a device or contact nRF Cloud.

## Run once

Connect the device over its serial shell and enter:

```text
onboard start
```

The helper attaches LTE-M, initializes the Nordic client and triggers one request. After completion, manually reset the device before returning to the normal firmware. A failed attempt is not retried; inspect the stage error, resolve it and reset before another one-shot run.

The credential-write callback puts the modem in `LTE_LC_FUNC_MODE_OFFLINE` before allowing the SDK to write modem NV credentials, then restores normal LTE mode and waits for connectivity. GNSS is not enabled by this helper.
