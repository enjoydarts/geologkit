# Secure FOTA groundwork

The module is behind a disabled-by-default build gate. The current generated
image uses tracked NCS/board signing keys; until unique production boot keys
and a tested boot self-test/confirmation path are present, FOTA must fail
closed. No image has been published or offered by this code.

## Offer service contract

The application sends an authenticated `POST /v1/devices/:id/firmware-offer`
with `{}` using its existing device JWT. A `404` means no offer. A successful
response is exactly 236 bytes. The API hostname is pinned by the existing TLS
transport. The image URL is derived locally as
`/firmware/<lowercase-hex-sha256>.bin`; no URL or host comes from the response.
That artifact can be public only after an owner-protected release activation,
because it contains no device credentials.

On a verified FOTA-enabled build, the device checks for an offer during an existing authenticated LTE session at most once every 15 minutes while USB power and the normal boot-confirmation gates are satisfied. A no-offer response permits later polling without a device reboot. An unconfirmed MCUboot candidate cannot begin another update. The owner firmware page displays the last reported device version, the current offer, manifest response timestamp and activation/revocation history, including while FOTA is disabled. A manifest response timestamp establishes that the server sent the offer; device-side signature verification, installation and rollback confirmation require separate device evidence.

All integers are unsigned big endian. The first 172 bytes are signed; the final
64 bytes are the raw fixed-width ECDSA P-256 `r || s` signature over those exact
172 bytes, verified with SHA-256. The release public key is a separately
provisioned 64-byte P-256 `X || Y` value. The firmware signing key and B0/NSIB
key are not reused for this manifest key.

The signed application image must contain a valid MCUboot image header and the
manifest version must equal its packed `major[31:24], minor[23:16], revision[15:0]`
version. The offline release signer and server reject header/version mismatches
before publication; MCUboot itself remains responsible for verifying its image
signature under the device's trusted boot key.
Set `CONFIG_MCUBOOT_IMGTOOL_SIGN_VERSION` to the intended release version in the
FOTA build, and advance it for each release. A FOTA-enabled application's
telemetry version follows the signed image version.

| Offset | Size | Field                                                       |
| -----: | ---: | ----------------------------------------------------------- | --- | --- |
|      0 |    4 | ASCII `GLFM`                                                |
|      4 |    2 | Format version, `1`                                         |
|      6 |    2 | Target, `0x9151` for Thingy:91 X nRF9151                    |
|      8 |    4 | Image version                                               |
|     12 |    4 | Minimum currently eligible version                          |
|     16 |    4 | Exact image byte count                                      |
|     20 |    8 | Expiration Unix seconds (exclusive)                         |
|     28 |   16 | Unique offer ID                                             |
|     44 |   32 | SHA-256 of the complete signed MCUboot application image    |
|     76 |    2 | Flags; bit 0 requires USB power, every other bit is invalid |
|     78 |   94 | Reserved and required to be zero                            |
|    172 |   64 | ECDSA P-256 signature `r                                    |     | s`  |

## Device verification gates

Before downloading, reject unless all gates pass: trusted production boot chain
is established; independent release key exists; signature is valid; target
matches; clock is valid and offer is not expired; image version is strictly
newer than the running version and minimum eligible version is not above the
running version; image size is nonzero and fits the secondary slot; only known
flags are set; USB power is present when requested. There is no fallback if a
key, clock, trust check, or signature check is unavailable.

After download, call `dfu_target_done(true)`, hash exactly the manifest image
size by reading MCUboot's secondary slot (`gl_fota_secondary_image_sha256`),
constant-time compare to the manifest digest, then schedule `BOOT_UPGRADE_TEST`
through the NCS MCUboot DFU target. A failed transfer or hash must never
schedule an update. A manifest/offer ID and expected digest must be durably
bound to the resumable stream so power-loss resume cannot mix offers.

Use the NCS `fota_download`/`dfu_target` implementation for HTTPS transfer,
slot writing and update scheduling. Enable NCS persisted stream progress only
with Settings backed by the reserved external `settings_storage` partition;
use `thingy91x_nrf9151_ns_secure_fota.overlay` so Zephyr does not write Settings
to the default internal `storage_partition`, which overlaps the Thingy:91 X
application region in this Partition Manager layout. The module stores
the complete exact signed manifest beside the stream offset; a changed offer
resets the secondary slot before writing. Same-offer reconnect can resume while
the process remains alive.

The pinned NCS v3.2.0 `fota_download` implementation keeps its host and file
identity hashes only in RAM. After a reboot it treats the same URL as a new URI
and resets the persisted DFU offset. Therefore this `fota_download` path is
restart-safe but does not resume a partial image across power loss. Do not
advertise power-loss resume until the transfer path is replaced with a direct
downloader/`dfu_target` implementation or Nordic changes the library to persist
URI identity. The persisted exact-offer record still prevents mismatched offers
from reusing partial bytes.

Before each transfer, `gl_fota_stream_decide` uses the validated stored-offer
state, the actual `dfu_target_offset_get()` result, and the signed image size.
Only a matching binding with an offset strictly between zero and image size is
eligible to continue; NCS may still restart it after reboot because its URI
identity is not persistent. A missing binding with offset zero starts normally;
a missing binding with a nonzero offset resets first. Different, corrupt, or
unknown bindings reset at any offset. An offset equal to or greater than image
size also resets and starts from zero, avoiding a Range request at EOF and ensuring
the final image is checked through the normal finished callback. The manifest
validator independently rejects zero-sized images and signed sizes larger than
the secondary slot before this decision runs.

On first boot of a candidate image, the autonomous worker allows at most ten
minutes for persistent queue init, local non-trial provisioning, battery and
charger health sampling, and one authenticated production telemetry ACK. Only
after all checks pass does it call `boot_write_img_confirmed()`. Failed or
timed-out checks persist that exact signed offer as rejected and reboot once;
after MCUboot rollback the old confirmed image clears the pending record and
will not retry the same failed offer. Rejected candidate versions also become
a durable floor, preventing a lower version from being accepted later.

## Implementation files

- `firmware/app/src/secure_fota.c`: authenticated offer processing, transfer
  gates, exact size and secondary-slot hash verification, update scheduling,
  current MCUboot version lookup and guarded candidate confirmation.
- `firmware/app/src/secure_fota_store.c`: exact signed offer binding,
  reboot-pending state and rejected-offer/version suppression through Settings.
- `firmware/app/src/secure_fota_manifest.c`: fixed wire parser and policy gates,
  artifact path derivation, digest comparison and explicit state transitions.
- `firmware/app/src/secure_fota_psa.c`: manifest signature verification using
  PSA Crypto ECDSA P-256/SHA-256; no custom signature code.
- `firmware/app/src/secure_fota_image.c`: exact-size secondary-slot SHA-256
  readback with PSA Crypto.
- `firmware/tests/secure_fota_manifest_test.c`: host coverage for format,
  policy, digest, path and state-machine decisions. Signature callbacks are
  deliberately stubbed in this host test.
- `firmware/tests/secure_fota_psa_test.c`: RFC 6979 Appendix A.2.5 P-256
  SHA-256 known-answer verification and rejection tests against the actual
  PSA implementation from the NCS-pinned Mbed TLS source. This test checks
  raw `X || Y` configuration keys converted to the SEC1 uncompressed point
  required by PSA and raw `r || s` signatures. Run `make -C firmware
  test-fota-psa` with NCS v3.2.0 sources available and host CMake on PATH
  (or pass `CMAKE=/path/to/cmake`). The host software backend passed the
  positive vector, modified messages and signatures, and invalid-key cases.
  Target hardware PSA integration remains to be verified before enablement.

Use `thingy91x_nrf9151_ns_secure_fota.overlay` alongside the normal production
overlay so Zephyr Settings/NVS uses the reserved external `settings_storage`
partition. The default internal `storage_partition` overlaps the application
region in this layout. `app_secure_fota.conf` is a template with API host and
release key blank and boot-chain audit disabled. The signing preflight script
requires explicit audit acknowledgement and rejects tracked development keys.
An isolated NCS 3.2.0 sysbuild using ephemeral test-only keys linked the gated FOTA profile (165,072 / 227,992 bytes of RAM). Hardware signature verification, rollback and power-loss recovery remain unverified. A trusted production boot chain and independent production release key are required before enabling FOTA on a device.
