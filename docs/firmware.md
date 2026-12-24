# Firmware development

GeoLogKit includes an experimental nRF Connect SDK application for Nordic Thingy:91 X (`thingy91x/nrf9151/ns`). The application includes environmental measurements, GNSS, power observations and optional LTE-M transport with persistent telemetry queues. Review the [sensor capabilities](sensor-capabilities.md) and [power policy](power-management.md) before selecting a build profile. The default diagnostic build does not start autonomous LTE operation.

## Build the diagnostic application

Install nRF Connect SDK v3.2.0 and its matching toolchain, using the pinned revision in [`firmware/west.yml`](../firmware/west.yml). The following examples assume the SDK workspace is at `west-workspace/ncs-v3.2.0` relative to the repository root; use your actual SDK path if different.

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x"
```

The sysbuild output includes `firmware/build/thingy91x/app/zephyr/zephyr.signed.hex` and `firmware/build/thingy91x/dfu_application.zip`. Follow Nordic's [application firmware recovery instructions](https://docs.nordicsemi.com/r/bundle/nrfutil/page/nrfutil-device/nrfutil-device-program.html/programming-application-firmware-using-mcuboot-serial-recovery) and [Thingy:91 X downloads](https://www.nordicsemi.com/Products/Development-hardware/Nordic-Thingy-91-X/Download) for device-specific programming and recovery. Verify the target board, image compatibility, recovery path and partition layout before flashing.

## Autonomous LTE application

Use the dedicated configuration and fixed partition map to build the opt-in autonomous profile:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x-autonomous" -- \
  -DEXTRA_CONF_FILE="$PWD/firmware/app/app_autonomous.conf" \
  -DPM_STATIC_YML_FILE="$PWD/firmware/app/pm_static_autonomous.yml"
```

For a self-hosted API, set the LTE transport host in [`firmware/app/src/lte_transport.h`](../firmware/app/src/lte_transport.h) and validate the CA chain for that hostname. Then follow [USB provisioning](usb-provisioning.md) for your own device identity, token, SIM profile and an explicit START operation. [Persistent modem-held identity](device-identity.md) requires its separate build configuration. Firmware records are retired from the persistent queue only after the matching server record acknowledgement. Network failures retain outstanding records for retry.

The optional motion, GNSS and LTE preflight diagnostic configurations have isolated build directories. Enable motion or power telemetry in the backend only for the profiles you intend to test. Use [calibration](calibration.md) and [USB raw motion capture](motion-capture.md) to understand measurement limits. FOTA remains disabled by default; see [secure FOTA groundwork](secure-fota.md) for its prerequisites.

The optional nRF Cloud Ground Fix profile can record the service that fulfilled a successful location request as `fulfilled_with` (`wifi`, `scell`, or `mcell`). The location-usage dashboard uses that field to report actual successful fixes by service. Earlier records without this information remain classified as Ground Fix or cellular with an unknown service. Update the API before installing firmware that emits the new field, since older telemetry validators reject unfamiliar fields.

The optional [PMIC health sampling experiment](pmic-power-management.md) uses the same autonomous build and partition map. Use the experiment only with an updated local or test receiver and a recovery-capable device. [PMIC hardware test plan](pmic-hardware-test-plan.md)

## Tests

The host tests run independently of the Nordic SDK and cover telemetry, queues, power policy, cloud request budgets and firmware manifest validation.

```sh
pnpm test:firmware
```

For hardware acceptance, use a recovery-capable test device and independently verify GNSS fix quality, valid timestamps, LTE registration, exact acknowledgements, queue recovery, power source, explicit stop/start and configuration recovery. Use the [power measurement guide](power-benchmark.md) for comparable battery-only observations. Development build success alone does not guarantee hardware correctness or runtime.
