# nRF Cloud integration plan (v1.4)

## Current device registration

Thingy:91 X uses the nRF9151 identity attestation token. The new nRF Cloud portal combines claiming and onboarding. Register an account at https://nrfcloud.com/, open Fleet / Devices / Add devices, select nRF91 Series and paste the token from the local USB provisioning tool. The device identity token must remain local until it is pasted into the owner's portal.

The current device returned a valid-format token over USB, and the owner reported successful portal registration on 2026-12-19. An optional firmware overlay `app_nrf_cloud_onboarding.conf` enables retrieval before LTE starts. On macOS, use `scripts/provision-device.py --port /dev/cu.usbmodem2102 --attestation-clipboard` with the Nordic toolchain Python. Stop the GeoLogKit LTE worker first if needed; resume its existing configuration through normal USB provisioning. The command prints only the retrieval status. The portal registration and subsequent device credential exchange are separate steps; the latter still requires hardware verification.

## Plan verification

- The official pricing page lists 10 non-production devices and 1,500 monthly location requests for the free development plan. The migration guide says the Developer plan is now named Free. Pro lists a $0.10 monthly management fee per active device plus usage.
- The v1.4 rate card is a provisional estimate based on the supplied specification's calculator observations. The actual organization's rate, minimum, meter definitions, billing boundaries, allowances, tax and external usage must be confirmed in Admin / Billing. A configured plan does not change the provider contract.
- Free is a development profile. C2C requires Pro or Enterprise according to the official Location Services documentation. Enabling or changing a paid subscription is an account-holder operation.
- The owner reported selecting Pro, confirmed the v1.4 rates for configuration, provided their organization and project references, and approved the proposed $5/month reference budget and request counts with warning-only enforcement. This is an explicit preference to allow eligible nRF Cloud requests to continue beyond those planning thresholds. Billing-period and metering reconciliation still need confirmation against actual provider statements. Unverified plans remain blocked.
- Unknown, stale or inconsistent entitlement means no new discretionary cloud request. Local GNSS, environmental readings, queue persistence and the existing GeoLogKit HTTPS uploads continue independently.

## Delivery stages

1. C0 — confirm plan, rate card, allowed meters, device identity, modem firmware and SDK dispatch behavior. Use only local fixtures until the account owner verifies billing.
2. C1 — owner-scoped usage ledger, atomic reservations, rate-card version and read-only usage dashboard. Add manual reconciliation data, then verified plan controls and grants.
3. C2 — activate D2C only after receiving an authenticated budget grant, durable reservation, successful credential provisioning and measured SDK request accounting. A/P-GNSS remains disabled until cache and meter behavior are verified.
4. C3 — C2C and reverse geocoding require a confirmed eligible plan, a Worker secret for the OAT, owner consent, atomic reservation and a verified response schema.
5. C4 — reconcile against provider statements, compare actual battery and cellular data usage, and evaluate FOTA only after update-signature and recovery tests.

References: [pricing](https://nrfcloud.nordicsemi.com/pricing/), [transition guide](https://docs.nrfcloud.com/docs/nrfcloud/transition-guide), [device onboarding](https://docs.nrfcloud.com/docs/nrfcloud/secure-device-onboarding), [location services](https://docs.nrfcloud.com/docs/platform/location-services).
