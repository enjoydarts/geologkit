# Persistent device identity

The optional `app_identity.conf` firmware profile uses an nRF9151 modem protected ES256 key slot for device authentication. The modem private key stays in the modem; GeoLogKit stores the corresponding public key and versioned device metadata in its dedicated nonvolatile storage area. This key slot is separate from the GeoLogKit HTTPS root CA and any provider credentials.

## Enrollment and recovery

Initial enrollment is an explicit USB provisioning operation. Firmware validates the selected SIM/profile binding, generates a modem key if the dedicated slot is empty, and persists the public key. It then sends the public key with a nonce-bound proof to the GeoLogKit API. The server verifies proof of possession and associates the key with the device. The device activates the binding only after a successful acknowledgement and explicit start.

On restart, firmware checks the versioned metadata, modem key, CA and installed SIM. A previously activated binding may resume without USB setup when all checks pass. Inactive or pending enrollment, invalid storage, missing credentials, or a mismatched SIM leaves observations local and blocks authenticated upload. For an intentional SIM/profile change, stop the device and follow [SIM switching](soracom-sim-switch.md); the existing binding remains inactive until the replacement is acknowledged.

## Request authentication

After LTE attachment and valid modem time, firmware can create a short-lived ES256 JWT per HTTPS request. The request-bound audience includes the HTTP method, API route suffix, body digest and a nonce. The API validates the signature, issuer, subject, audience, expiry, active device key and one-time nonce. Existing bearer authentication remains available for compatible firmware and enrollment flows.

## Build and hardware validation

The identity profile is opt-in. Build it with the pinned Nordic SDK and the relevant application configuration and partition map; see the repository's firmware build guidance. Before relying on it, validate enrollment, acknowledged requests after restart, explicit stop behavior, SIM mismatch handling, and interrupted-enrollment recovery on the target hardware. A missing or unrecoverable key must require explicit recovery rather than silently replacing an enrolled identity.

Physical possession of the device, modem state and the signed firmware update chain are part of the security boundary. Keep credentials out of source control and diagnostic logs.
