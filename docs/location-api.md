# nRF Cloud location integration

The Thingy:91 X has an nRF7002 Wi-Fi companion. Its Wi-Fi scanning and LTE cell measurements can help obtain a rough position indoors through nRF Cloud Ground Fix. The application continues to use the nRF9151 LTE connection, and does not need a Wi-Fi association or network password for scanning. Direct GNSS observations remain the preferred position method.

The pinned NCS v3.2.0 location library supports combined Wi-Fi and cellular collection. Its REST transport uses device-specific modem authentication. The optional `app_location_fallback.conf` is a separate SDK build overlay. Keep the ordinary GNSS tracker as sole owner of the GNSS modem handler; the SDK ground-fix library must have its GNSS method disabled. Ground-fix requests are eligible only after GNSS failure, with LTE already attached, after verified cloud budget admission. Wi-Fi access point identifiers and cell scan inputs go directly to the location provider and are not included in GeoLogKit telemetry or its usage ledger. The existing `groundfix` method preserves the provider's reported uncertainty separately from GNSS.

Build the optional Wi-Fi scan-only image with the pinned NCS version and the appropriate board overlays. Review RAM and flash use for your selected feature set; keep scan and request buffers bounded and avoid unbounded retries.

The on-device provisioning client required for the new nRF Cloud identity credential exchange is separate from the GeoLogKit HTTPS bearer. NCS `nrf_provisioning` must be controlled by a single modem owner, with explicit manual triggering and no scheduled poll. Modem writes require LTE and GNSS inactivity. Confirm the two independent credential security tags and measure memory usage before enabling it. The USB attestation command does not perform the provisioning exchange.

The standalone `firmware/onboarding` helper implements an explicit serial command, with automatic polling disabled. Provisioning requires an active LTE connection and may involve multiple command rounds. Keep modem credential writes and location requests under a single modem owner, and verify the provider response and GeoLogKit acknowledgement in your own environment.

For each test, compare the provider-reported method and uncertainty with the stored GeoLogKit observation and usage record. Do not treat provider-reported accuracy as a calibrated ground-truth measurement.

A cell-only diagnostic build can be used to compare methods separately from combined Wi-Fi/cell positioning. Keep the partition map and credential lifecycle consistent between builds, and record method, response, uncertainty, and ledger outcome in local test notes.

Keep the combined image as the normal configuration unless a cell-only diagnostic is explicitly selected. Test both modes with synthetic or authorized device data.

For C2C, use the fixed official organization/project-scoped REST API host, with the Worker-held OAT, eligible plan and reserved budget. Do not duplicate a device's D2C location lookup.

References: [Location Services](https://docs.nrfcloud.com/docs/platform/location-services), [Ground Fix API](https://docs.nrfcloud.com/api/location/get-location-from-cells-or-wifi-networks), [SDK location sample](https://nrfconnectdocs.nordicsemi.com/ncs/latest/nrf/samples/cellular/location/README.html).
