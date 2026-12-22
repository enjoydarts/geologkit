# Device evaluation lab

The evaluation lab reuses GeoLogKit's existing D1 telemetry, usage ledger, power summaries, GNSS comparison and SORACOM daily totals. Analysis runs on Workers and does not require device-side instrumentation or additional device communication.

## Read-only evidence

The owner-only diagnostics and incidents APIs cover at most seven days and cap each sampled telemetry or receipt source to 1,000 records. Responses identify source, time range, sample count, truncation and missing fields. Health and location records may be sampled at different cadence. Older firmware can lack newer GNSS-assistance or power fields, which remain unknown.

Diagnostics include firmware version, recent effective/requested power mode, cadence, battery and queue observations, upload receipt summaries, recorded cloud request outcomes and GNSS fix/TTFF summaries when present. Data is aggregated without returning coordinates. Incident observations cover boot ID transitions, observed low battery, queue growth, drop-counter increases and actual config version changes. They do not infer root cause from gaps.

Use the existing power estimate only when its continuous battery-only quality requirements are met. Use GNSS comparison for available TTFF samples, fix outcomes and power windows. Conditions across different boots or periods can differ, so period comparisons do not establish causality. Use only complete UTC days for SORACOM totals. SIM totals include all SIM traffic, unlike application payload bytes or provider-meter estimates.

MCP exposes owner-read tools `get_device_diagnostics`, `get_device_incidents`, `get_nrf_cloud_device_status`, and `compare_device_firmware_metrics`. The comparison tool uses the shared existing test-run calculation and reports missing run IDs and unverified matched conditions. Existing `get_power_summary`, `get_network_quality`, and `get_sim_usage` remain the source for established views. These calls query stored data or cache and do not command the device.

## Provider state cache

A provider state refresh requires the explicit owner API refresh request, a default-off feature flag, a separately scoped read OAT and a confirmed owner mapping from GeoLogKit device to nRF Cloud organization, project and provider device ID. Mapping is an operational D1 provisioning action. No provider mapping or refresh is enabled automatically. The device detail page queries the diagnostics and cache only when the owner selects the diagnostics button. Refreshes are explicit and never originate from the device. Refresh is rate limited and the cached state is marked stale after one hour. The response exposes a small typed summary and does not include raw shadow JSON or coordinates.

No provider refresh has been validated for the production account. Verify token permissions, actual device mapping, endpoint response and rate limits before enabling. nRF Cloud's old account usage API has no documented replacement. Admin → Billing and provider invoices remain the sources for billing reconciliation. GeoLogKit's detailed rate card is an estimate until checked against the account's contract and statements.

## Scope limits

Provider alert/webhook integration is deferred pending confirmation of the contract, event availability, signature format and delivery semantics. Current incident summaries use only existing GeoLogKit observations. Server-side diagnostics forwarding is deferred pending confirmation of an official ingestion API, device identity mapping and meter cost. Device-side Memfault diagnostics are deferred and are not part of the battery-powered profiles. No FOTA, bootloader, partition, signing-key, OTP or HUK behavior is changed.

## Acceptance evidence

- Firmware source and build configurations have no changes for this firmware-free observability feature.
- No new device-originated request, wake, sensor operation or radio session is introduced.
- Missing fields, stale cache, unavailable provider data and incomplete comparison windows remain explicit.
- Provider contract charges, API access and account mappings are unverified until confirmed in the provider account.

Local verification passed: workspace lint and typecheck, 142 API tests, 21 Web tests, the motion-capture script test, 26 OSM/terrain Python tests, existing firmware host tests, and the workspace build including Wrangler dry-run. The tests cover owner scope, bounded diagnostics, comparison reuse, cache-only MCP reads, disabled provider access, malformed/oversized responses, refresh rate limits and stale cache. No actual provider state, cloud costs, production performance or battery changes have been measured for this branch.
