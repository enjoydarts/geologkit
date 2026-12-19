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

On 2026-12-19 the owner confirmed Pro, the rate card, a UTC calendar-month period and $5/month warning-only planning limit. Production D1 records the approved configuration and a corresponding audit event. Cloudflare Email Sending accepted the notification setup test message for the owner's verified address. On 2026-12-20 the device completed nRF Cloud provisioning and its portal status became `Successful fully operational`. With GNSS unavailable and normal LTE delivery active, the restored production firmware acquired a ground-fix grant, reserved its first real request and obtained a location result. The device reported a successful result and ledger acknowledgement; production D1 independently showed one grant and one `succeeded` attempt. Firmware was corrected so over-threshold daily/monthly counters remain valid after reboot and a renewed grant receives its own per-grant allocation. No invoice has been imported. Reverse geocoding remains disabled pending the separate OAT, consent and retention gate.

References: [nRF Cloud pricing](https://nrfcloud.nordicsemi.com/pricing/), [calculator](https://nrfcloud.nordicsemi.com/pricing/calculator/), [transition guide](https://docs.nrfcloud.com/docs/nrfcloud/transition-guide).
