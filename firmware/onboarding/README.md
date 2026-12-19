# Manual nRF Cloud Device Provisioning helper

This isolated NCS v3.2.0 application leaves the Thingy:91 X in its standard
factory sysbuild/MCUboot/TF-M partition layout. It does not use GeoLogKit's
telemetry queue or change its application configuration. It keeps LTE inactive
at boot; the only radio/provisioning entry point is the serial shell command
`onboard start`. That command is accepted once per boot.

The client configures the APN `onomondo`, IPv4, and no PDP authentication before
it attaches. It uses Nordic's HTTP Provisioning Service over LTE-M. Automatic
startup, scheduled checks, and scheduled retries are disabled. It never prints
the attestation token, JWT, private key, certificates, or service response.
Provisioning uses the modem Device Identity private key at security tag `0` for
the request JWT, while the bundled provisioning-service root CA is installed
at separate security tag `50`. The SDK's provisioning commands place the
resulting nRF Cloud device identity at Nordic's target tag `16842753`; that is
not the JWT input tag. The helper does not enable nRF Cloud MQTT or telemetry.

## Build

With the NCS v3.2.0 workspace at `west-workspace/ncs-v3.2.0`:

```sh
west build -b thingy91x/nrf9151/ns \
  -s "$PWD/firmware/onboarding" \
  -d "$PWD/firmware/build/onboarding"
```

The board's sysbuild selects Nordic's factory static partition map, including
MCUboot secondary storage and external-flash settings. The build emits
`firmware/build/onboarding/dfu_application.zip` and a merged image. Building
does not flash the device or contact nRF Cloud.

## One manual run

Open the helper's serial shell and enter:

```text
onboard start
```

The helper attaches LTE-M, initializes the Nordic client, then triggers one
request. On completion, manually reset the device before returning to the
normal firmware. A failed attempt is not retried; inspect the stage error,
resolve it, and reset before starting another one-shot run.

The credential-write callback puts the modem in `LTE_LC_FUNC_MODE_OFFLINE`
before allowing the SDK to write modem NV credentials, then restores normal
LTE mode and waits for LTE connectivity. GNSS is not enabled by this helper.
