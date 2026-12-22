# nRF Cloud expansion investigation

Checked against GeoLogKit main at `10f7444` (following the brief's baseline `8107d3d2a21a87510680bd788765139731e1f547`) on 2026-12-22. Scope is a firmware-free first release. No provider account calls, cloud configuration changes, device commands, firmware edits, or deployments were made for this expansion.

## Existing baseline

GeoLogKit already stores owner-scoped location and health telemetry, battery/power observations, GNSS assistance outcomes, upload receipts and queue evidence, device configuration acknowledgements, and SORACOM daily SIM totals. The API already serves power summaries, mode counts, energy estimates, GNSS comparison windows, location history and SORACOM usage. Existing owner-scoped MCP tools expose device status, power, network, location, movement, data quality and environmental summaries. These are the preferred inputs for a battery-free evaluation lab.

Health fields are firmware-version dependent. The `gnss_assistance` object and newer power fields can be absent on older records. Missing evidence must remain unknown. Location and health histories have bounded query periods and result limits in existing routes. Existing summaries already calculate sample counts and quality reasons, but source timestamps and battery-only qualification should be preserved when presenting derived values.

The latest documented physical observations use firmware v0.1.19 and NCS 3.2.0 on Thingy:91 X. The A-GNSS-only build used 202,120 of 227,992 RAM bytes and the matching P-GPS build used 213,144 bytes with the same partition map. The P-GPS cache fill and two applied injections were observed on December 21; a matched outdoor comparison remains incomplete. Policy 6 introduces bounded vehicle cadence retention after the documented v0.1.19 outing. Actual latest installed firmware, SIM, active mode and schedule should be read from current device and health records when evaluating a run. The documented vehicle outing used a 5-second GNSS target intermittently, with SOC decreasing from 99.37% to 96.75% and 7,073 seconds of battery-only coverage. These gauge readings are historical observations under mixed conditions, not a calibrated consumption baseline. No new SDK build or hardware power measurement is required for this firmware-free change. See [nRF Cloud cost validation](nrf-cloud-cost-validation.md) and [power test results](power-test-results.md).

Repo docs report an approved Pro planning budget of $5/month, existing location-service meters, one active device, provisional cost card, uncertain request outcomes, and no imported invoice for the current period. These values are GeoLogKit configuration and estimates. Provider-side current usage and contract-specific rates remain unverified without the nRF Cloud Billing portal or invoice.

## Provider API evidence and limits

The current nRF Cloud REST documentation describes retrieving Long Range device state from `GET https://api.nrfcloud.com/v1/organizations/{orgSlug}/projects/{projectSlug}/long-range/devices/{deviceId}/state`. The route requires a project-scoped organization auth token with `device:read` permission (Device Data access Read). Its response fields are `reported`, `desired`, `delta`, `metadata`, and `version`. Before enabling the integration, the owner must map the GeoLogKit device to the provider device UUID and confirm actual token scopes and pricing in the account. The default-off Worker integration caches only typed control values and section presence and does not poll on page views.

The endpoint can support a provider-device state view. The public material reviewed here does not establish that it returns a complete GeoLogKit config, a current device heartbeat, or a complete billing ledger. Reported, desired and delta fields may be missing or stale. They cannot replace GeoLogKit's acknowledged configuration as authority. No provider GET was issued in this investigation.

The older `GET /v1/account/usage` usage route has no replacement in the current REST transition guide. Provider billing usage and invoices are available in portal **Admin → Billing**. Thus direct API-based billed-usage sync is not presently documented. Manual invoice import remains the current reconciliation path. Location history is not a complete billing feed.

The public pricing page lists a $0.10 Pro active-device monthly management fee and usage-based service charges. The Nordic Developer allowance includes up to 100 traces, 20 MB of crash logs, 100 reboots, 5,500 reports, 3,000 stored/routed messages (one destination), and 14-day retention. These are Developer allowances and cannot be assumed for this Pro account. The interactive calculator and the provider account's contract-specific rates, monthly minimum, included meters, rounding, billing period, retention, Shadow GET pricing, and treatment of uncertain calls were not independently verified here. The repository's detailed rate card remains a local billing estimate. Do not use a new diagnostics meter or send new provider traffic until its specific price and account entitlement are confirmed.

## Alerts, webhooks and ingestion

nRF Cloud documentation describes device and fleet metric threshold alerts, device-offline alerts, and reboot alerts. Device alerts are evaluated when reports arrive. Fleet threshold checks are periodic. Notifications can be routed to supported targets including webhooks. Those features depend on device reports, configured alerts and account capabilities. They do not supply missing telemetry automatically, and an offline alert must account for GeoLogKit's selected upload cadence and power modes.

Provider webhooks can be considered only after confirming account access, event type, documented signature format and retry/deduplication behavior. Any receiver should verify the documented signature over the raw request body, enforce body and rate limits, map provider project/device to one owner, deduplicate delivery, and retain only normalized minimum event fields. Unknown event schemas must be safely ignored. No webhook was configured or activated.

The nRF Cloud MCU/Memfault documentation describes device-originated chunks and metrics. It does not establish an approved server-side ingestion API for GeoLogKit to impersonate a device SDK. Workers must not fabricate MCU chunks. P4 server metrics therefore remains deferred until Nordic confirms an official server ingestion path, identity mapping and account pricing. Existing GeoLogKit summaries can be exposed read-only without forwarding them.

## Power and implementation decision

P0–P4 work can be limited to existing D1 data and Worker reads. It must not require firmware changes, a new device request, an additional LTE attach, wake timer, sensor/GNSS activity, payload field or radio session. Cache provider reads and return stale/unknown when the cache is unavailable. Backend query load and retention should be measured separately from device power.

The official NCS v3.2.0 west manifest pins Memfault Firmware SDK 1.32.0. This expansion does not upgrade the SDK. Current production firmware profiles already have tight RAM headroom, particularly the P-GPS build. No Memfault integration is present in the ordinary application profile. Memfault heartbeat, logs, metrics or crash data would require extra device processing and upload unless proven to reuse existing traffic without increasing payload or session time. The prescribed USB-only opt-in is a separate future experiment requiring explicit approval, a matching symbol/build identity, cost verification and power/RAM measurements. Coredumps, battery-mode diagnostics, new partitions and FOTA remain outside this investigation.

## Recommended first release

1. Extend existing server-side evaluation summaries and MCP read tools from stored telemetry and usage ledgers. Include source, observation/receipt times, period, denominator, sample count, missing-data quality and uncertainty. Reuse current owner authorization and bounds.
2. Add a default-off, cached provider state read only after device mapping, token scope, rate limit, access and cost are verified. Show provider state beside GeoLogKit's effective config and ACK with independent timestamps.
3. Add server-side incident summaries from existing observations using cadence-aware freshness. Treat expected low-power silence and missing reset evidence as unknown. Consider provider webhooks only after account capability and signature details are verified.
4. Keep all server-side outbound diagnostic forwarding off until Nordic confirms a supported ingestion route, billing meter and identity semantics.

## Official references

- [Retrieve Long Range device state](https://docs.nrfcloud.com/api/retrieve-long-range-device-state)
- [Device Shadow](https://docs.nrfcloud.com/docs/nrfcloud/device-shadow)
- [REST API transition guide](https://docs.nrfcloud.com/docs/nrfcloud/rest-api-transition)
- [nRF Cloud transition guide](https://docs.nrfcloud.com/docs/nrfcloud/transition-guide)
- [Pricing](https://nrfcloud.nordicsemi.com/pricing/)
- [Alerts](https://docs.nrfcloud.com/docs/platform/alerts)
- [Webhooks](https://docs.nrfcloud.com/docs/platform/webhooks)
- [MCU SDK](https://docs.nrfcloud.com/docs/mcu/introduction)
- [MCU metrics](https://docs.nrfcloud.com/docs/mcu/metrics-api)
- [NCS 3.2.0 west manifest](https://github.com/nrfconnect/sdk-nrf/blob/v3.2.0/west.yml)
