# Reverse geocoding (v1.4 C3)

Reverse geocoding is an explicit owner action on a previously stored, authorized location record. It requires verified Pro/Enterprise entitlement, confirmation of data transfer to nRF Cloud, a reserved request unit, and the provider credential in a Worker secret. The initial setting is disabled.

The official operation is `GET /v1/organizations/{orgSlug}/projects/{projectSlug}/location/geo?lat=...&lon=...` on `https://api.location.nrfcloud.com`. Resolve coordinates from the owned location ID on the server. Validate WGS84 ranges, timestamp, actual measurement and accuracy. A provisional 50-metre accuracy limit applies to exact-address retrieval. The provider may return only a region; uncertainty expresses distance to its returned address, distinct from GNSS accuracy. Treat 404 as unavailable and 422 as invalid input. Use a bounded timeout and response size, follow only exact matching redirects to a documented nRF Cloud host, and never include token, coordinates or returned address in logs or billing events.

No map load, pagination, SSR, polling or panning may trigger an address lookup. Protect requests with an idempotency key and single-flight reservation. Store derived address results only after confirming the applicable retention and redistribution conditions. The location record retains its original coordinates, method and timestamp. Exporting an address requires the same conditions and an explicit choice.

Official reference: [GetAddressDataFromCoordinates](https://docs.nrfcloud.com/api/location/get-address-data-from-coordinates).

On 2026-12-20 the owner enabled C2C and configured the token as Worker secrets. One explicit real lookup completed successfully; three prior unsuccessful or ambiguous attempts remain uncertain in the usage ledger. Derived address display is transient pending retention/redistribution verification.

## Japanese address lookup

The overview offers an explicit Japanese address lookup using [HeartRails Geo API](https://geoapi.heartrails.com/api.html) and a separate nRF Cloud action. HeartRails offers nearby Japanese town and building names from its coordinate lookup free of charge for commercial and non-commercial use. It requires attribution to the Ministry of Land, Infrastructure, Transport and Tourism's location reference information service. A manual lookup transfers only the selected eligible location's coordinates to HeartRails after confirmation, using a separate owner-scoped request path. This creates no nRF Cloud usage. The distance shown is to the returned representative coordinate; it is distinct from the device's reported positioning accuracy and does not establish a street number or building floor. The Japanese option is designed for Japan; the nRF Cloud option remains available for other regions and address formats.

The public Nominatim server supports Japanese language preference, but its [usage policy](https://operations.osmfoundation.org/policies/nominatim/) requires applications focused on tracking to operate their own service. GeoLogKit therefore uses HeartRails for this manual Japanese lookup.
