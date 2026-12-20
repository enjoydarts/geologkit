# nRF Cloud cost validation

As of 2026-12-19, the public pricing page confirms the Free allowance and the Pro per-device management charge. The interactive pricing calculator has no readable static rate breakdown, so the provisional detailed rates below are transcribed from the user's v1.4 specification and require organization-specific confirmation. Do not treat the figures as a bill.

| Meter                   | Pro estimate, USD per unit |
| ----------------------- | -------------------------: |
| Wi-Fi/cell              |                      0.002 |
| A/P-GNSS                |                      0.001 |
| Reverse geocoding       |                      0.001 |
| Message routed          |                    0.00005 |
| Message stored          |                     0.0001 |
| Trace                   |                      0.002 |
| Reboot                  |                     0.0001 |
| Log MB                  |                      0.001 |
| Report                  |                     0.0003 |
| Active device-month     |                       0.10 |
| Assumed monthly minimum |                       1.99 |

Example for one device and 1,200 ground-fix, 300 assistance and 100 reverse-geocoding requests: $2.90 before tax and other meters, applying the assumed $1.99 minimum once. At the illustrative ¥160/USD exchange rate, this is ¥464. Free allowances are not assumed to apply to Pro. These estimates exclude cellular and Cloudflare charges.

Provider-reported units, actual invoices, currency, tax, minimum fee, use by other devices, retry accounting and billing-period boundaries remain to be verified in Admin / Billing. Record the confirmation date and source, and reconcile periodically. Treat invoice data and GeoLogKit estimates separately. Contract-specific allowances, tariff rounding and retention may differ from the public examples. Use a confirmed rate card and active budget grant before enabling any requests.

On 2026-12-19 the owner confirmed Pro, the rate card, a UTC calendar-month period and $5/month warning-only planning limit. Production D1 records the approved configuration and a corresponding audit event. Cloudflare Email Sending accepted the notification setup test message for the owner's verified address. On 2026-12-20 the device completed nRF Cloud provisioning and its portal status became `Successful fully operational`. With GNSS unavailable and normal LTE delivery active, the restored production firmware acquired a ground-fix grant, reserved its first real request and obtained a location result. The device reported a successful result and ledger acknowledgement; production D1 independently showed one grant and one `succeeded` attempt. Firmware was corrected so over-threshold daily/monthly counters remain valid after reboot and a renewed grant receives its own per-grant allocation. No invoice has been imported at that point.

Later on 2026-12-20, the owner installed a dedicated OAT and explicitly enabled C2C reverse geocoding. The application uses the location-specific nRF Cloud API host, only follows a matching redirect within the documented provider hosts, and reserves each explicit lookup in the same owner ledger. Production D1 showed 27 successful ground-fix requests, one uncertain ground-fix request, one successful reverse-geocoding request, and three uncertain reverse-geocoding requests. Provider billing for uncertain outcomes remains unconfirmed. The returned address is displayed for the current interaction and is not persisted in the billing ledger. The invoice import and comparison UI accepts confirmed closed-month provider amounts separately from estimated attempts. There were no threshold email notifications to reconcile at the time of this check.

References: [nRF Cloud pricing](https://nrfcloud.nordicsemi.com/pricing/), [calculator](https://nrfcloud.nordicsemi.com/pricing/calculator/), [transition guide](https://docs.nrfcloud.com/docs/nrfcloud/transition-guide).

A separate production-capable A-GNSS profile is implemented with shared telemetry scratch space, modem JWT preflight, durable metered reservation and explicit completion reporting. The combined A-GNSS, ADXL367 IRQ, BMI270, GNSS, ground-fix, LED, power and device-identity NCS 3.2.0 build uses 203,848 / 227,992 bytes of RAM (89.41%); the P-GPS-enabled profile requires approximately 215,376 bytes (94.47%) and remains opt-in. The A-GNSS-only application was programmed successfully and normal SORACOM LTE-M delivery and persistent remote configuration version 3 were verified afterward. Provider assistance success has not yet been observed in a real modem request. FOTA remains separately gated.

The unflashed candidate `firmware/build/thingy91x-agnss-health-observability` is firmware 0.1.9 and reports build-time A-GNSS/P-GPS capability plus modem assistance request statistics and boot-lifetime provider-started, applied-successfully and uncertain counts in optional strict health field `gnss_assistance`. The current candidate has A-GNSS enabled and P-GPS disabled; a missing field from the running v0.1.8 remains unknown. After an explicitly approved flash and the next health upload, confirm the capability flags, observe a modem assistance request, then compare provider attempt kind/count and latest timestamp in production D1 with the health counters; do not infer provider success from an event/queue count alone.
