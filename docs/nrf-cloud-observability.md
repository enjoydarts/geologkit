# nRF Cloud observability

GeoLogKit's observability additions read existing GeoLogKit data in D1. They do not ask the device to perform extra measurements, wake, attach to LTE, or upload additional telemetry. Firmware profiles and payloads are unchanged.

## GeoLogKit diagnostics

Owner-only `GET /api/devices/:id/diagnostics` and `GET /api/devices/:id/incidents` read stored health, location, upload receipt, and metered request records. Queries are limited to seven days and at most 1,000 records per sampled telemetry or receipt source. Responses include source and period, observation and receipt times, sample counts, truncation, and fields marked missing when older firmware did not report them. Diagnostics return summarized GNSS and power metrics and do not return coordinates or raw provider payloads.

Incident summaries identify observed boot-ID transitions, low battery observations, same-boot queue growth and drop-counter increases, and observed config version changes. These are observed transitions, not claims about root cause. A gap in records does not prove a reboot or outage. Receipt freshness is compared with the last observed effective cadence for recent query windows; low-power, critical-reserve, unknown cadence and historical windows return unknown. An observed gap is not an outage determination.

MCP read tools `get_device_diagnostics` and `get_device_incidents` use owner-scoped device access, explicit UTC time ranges, the same seven-day bound, and a result limit. Existing `get_power_summary`, `get_network_quality`, `compare_device_firmware_metrics` (shared existing test-run comparison), and `get_sim_usage` cover the corresponding power, GNSS/network, and SIM views. SORACOM totals are whole-SIM traffic and are distinct from application payload bytes and nRF Cloud meter estimates.

## nRF Cloud device state

The owner-only `GET /api/devices/:id/nrf-cloud-shadow` reads the cached status. `POST /api/devices/:id/nrf-cloud-shadow/refresh` requests an explicit refresh. Provider access is disabled unless `NRF_CLOUD_SHADOW_READ_ENABLED=true` and a separate project-scoped `NRF_CLOUD_SHADOW_READ_OAT` with `device:read` permission is configured. Refreshes are limited to one per device every 15 minutes. Successful state is cached for up to an hour before it is labelled stale.

Provider organization, project, and device mappings must be entered through owner-approved operational D1 provisioning. There is no self-service mapping UI and no mapping is automatically enabled. The provider response is reduced to section-presence flags, selected typed control fields, metadata-presence and provider version. Raw shadow JSON, coordinates, credentials, and arbitrary metadata are not stored or returned. The shadow view is informational. GeoLogKit's own acknowledged configuration remains authoritative.

## Worker resource usage

The device detail panel makes requests on explicit interaction. Diagnostics read up to `limit + 1` health records, location records and receipt rows, with a separately grouped request-ledger query over the seven-day bound. Incidents alone read health records. Existing test-run comparisons share the original computation and MCP caps them at 5,000 samples per source. These requests run independently of device ingestion and do not extend the upload acknowledgement path. Production D1 row-read and Worker CPU costs have yet to be measured.

The shadow cache retains one normalized snapshot and one refresh timestamp per approved device mapping. Reads issue no provider request. A manual refresh uses a 15-minute per-device limit, an eight-second deadline and a 64 KiB response limit. A snapshot is labelled stale after an hour and is replaced only on a valid newer refresh. No scheduled refresh or event ingestion is enabled. The cached receipt time records the Worker fetch; provider metadata timestamps and device freshness remain unverified until an approved response is inspected.

No provider state refresh has been validated against the production account. The endpoint requires an OAT with the provider's appropriate project read permission. Confirm the actual account mapping, token scope, provider rate limits and charges before enabling it. The legacy nRF Cloud usage endpoint has no documented replacement, so billing reconciliation still uses Admin → Billing and imported provider invoices. Detailed unit rates and account-specific minimums remain unverified.

## Deferred integrations

The current incidents endpoint summarizes local observations only. Provider alert and webhook ingestion is deferred until the account's contract, available event types, and exact webhook signing and delivery behavior are confirmed. No provider alert or webhook has been configured.

Server-originated Memfault/nRF Cloud metrics are also deferred because an official server-ingestion path, identity semantics and billing meter have not been confirmed. The existing MCU SDK data path does not authorize Workers to fabricate device SDK chunks. Memfault device reporting would introduce firmware and radio behavior and is outside this firmware-free release. USB-only diagnostics require separate approval, power and RAM experiments, and verified cost. Battery-mode diagnostics are not enabled.

## References

- [nRF Cloud device state API](https://docs.nrfcloud.com/api/retrieve-long-range-device-state)
- [Device Shadow](https://docs.nrfcloud.com/docs/nrfcloud/device-shadow)
- [REST API transition guide](https://docs.nrfcloud.com/docs/nrfcloud/rest-api-transition)
- [Alerts](https://docs.nrfcloud.com/docs/platform/alerts)
- [Webhooks](https://docs.nrfcloud.com/docs/platform/webhooks)
- [MCU SDK](https://docs.nrfcloud.com/docs/mcu/introduction)
