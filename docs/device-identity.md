# Power-cycle-persistent GeoLogKit device identity

## Enrollment and automatic recovery

The original standard-layout firmware kept the GeoLogKit bearer credential in RAM. A trial hardware-unique-key vault image compiled but failed to boot on the tested device. The new opt-in `app_identity.conf` uses the nRF9151 modem's protected ES256 private-key slot at dedicated security tag `0x474C4B02`, independent of GeoLogKit's HTTPS root CA (`0x474C4B01`) and Nordic's cloud credentials. It requires no hardware-unique-key provisioning or OTP changes.

During one explicit initial USB setup, the existing device bearer authenticates enrollment. Firmware validates the selected non-trial SIM binding, saves pending metadata, generates a modem key when the dedicated slot is empty, and persists its public SPKI DER while radio functionality is inactive. A matching pending enrollment reuses the persisted SPKI and checks that the modem key exists. Firmware sends the public SPKI with a nonce-bound proof JWT to the existing GeoLogKit HTTPS API. The private key remains inside the modem. The server checks ES256 proof of possession and binds the public key to the device. Only after a successful enrollment acknowledgement and prior explicit START does the firmware persist the active state, retain the SIM/profile binding, and clear the RAM bearer.

On later power cycles, the standard-layout firmware reads the versioned and CRC-checked metadata from its dedicated NVS partition, checks the modem key and CA, and verifies the installed SIM. A previously started active binding restores the device ID and LTE profile without USB. Inactive or pending enrollment, invalid storage, missing key/CA or mismatched SIM leaves the device collecting locally. An explicit STOP persists a stopped state. For an intentional SIM/profile change, STOP followed by power-off, SIM replacement and explicit USB setup creates a separate pending binding using the existing modem key and SPKI. The prior active binding is retained until the server acknowledges enrollment and the operator's explicit START has been verified. See [SORACOM SIM switch](soracom-sim-switch.md).

## Authentication

After LTE attachment and valid modem time, the firmware generates a short-lived (120-second) ES256 JWT for each HTTPS request. The audience includes the HTTP method, exact API route suffix, SHA-256 hash of the raw request body, and a random nonce. The server validates signature, issuer, subject, audience, expiry, active key, device ownership and one-time nonce. The existing bearer transport remains compatible with previous firmware and the bootstrap enrollment endpoint. The API supports owner-scoped key revocation. No public or private credential, JWT, raw SIM identifier or raw request body is printed in analysis logs.

## Hardware acceptance

1. Compile the fixed NCS v3.2.0 image with `app_autonomous.conf`, `app_power.conf`, `app_identity.conf` and `app_led.conf` using `pm_static_autonomous.yml`. For Wi-Fi add the documented scan-only overlay and sysbuild flags.
2. Perform initial USB provisioning, confirm the enrollment API succeeds and obtain a subsequent request authenticated by the modem key.
3. Power the device fully off and on, with USB disconnected. Verify uninterrupted local queue persistence, valid SIM binding, auto-start, HTTPS record ACK, and no fresh USB configuration.
4. Repeat with intentional credential revocation, explicit STOP and a mismatching SIM. These states must block new authenticated sends while local observation continues.
5. Simulate an interrupted pending enrollment. Reuse the same pending key and public binding on retry; a missing or nonrecoverable key must require explicit recovery rather than silently replace an enrolled key.

The current implementation remains gated until these actual hardware outcomes are confirmed. Storage contains public SPKI and configuration metadata, including a local SIM digest, but no cloud bearer or modem private key. Physical possession of the device, its modem state and the signed update chain remain part of the security boundary.

## Build verification (2026-12-19 JST)

- NCS v3.2.0 standard-layout LED/identity firmware linked successfully with 191,848 bytes of application flash and 171,288 bytes of RAM. The app-only signed image is `firmware/build/thingy91x-autonomous/0.1.5-led-identity.signed.hex`.
- The combined Wi-Fi scan/ground-fix, LED and identity firmware linked with 372,508 bytes of application flash and 220,168 bytes of RAM. The later motion and queue-optimization build adds ADXL367 summary recording and limits combined upload envelopes to 8 KiB and 10 batches, using at most three HTTPS requests per LTE session. Its response buffer is 8 KiB, sized for the bounded acknowledgement. The app-only signed image is `firmware/build/thingy91x-groundfix-verify/0.1.5-motion-cloud-queue.signed.hex` and the combined RAM usage is approximately 93.3%.
- The 2026-12-19 production USB test established a modem-held active ES256 identity and two subsequent request-bound JWT-authenticated HTTPS requests. The LED default-mode ACK also reached the production API. The firmware uploaded and acknowledged previously queued observations over Onomondo LTE-M.
- Host firmware tests, all 46 API tests, Web typechecking and production-bundle dry runs passed. Actual credential enrollment, battery-powered restart, and LED modes remain subject to the hardware acceptance steps above.
