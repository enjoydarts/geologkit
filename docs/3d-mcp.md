# 3D tracks and read-only MCP

The 3D track page opens from the existing 2D history. It loads Cesium Engine on demand, uses public GSI tiles and a locally retained PLATEAU LOD1 catalogue, and has no Cesium ion token dependency. Building children are selected by Cesium visibility and bounding volume, with a fixed maximum tileset cache. Public tile URLs expose the viewed area to providers. The application does not send individual position coordinates to an external routing or geoid API.

- GSI DEM source and RGB rules: https://maps.gsi.go.jp/development/demtile.html. The terrain meshes are processed from GSI tiles; missing grid values use an explicitly marked geometric fallback only.
- PLATEAU composite LOD1 catalogue, https://api.plateauview.mlit.go.jp/datacatalog/3dtiles/all-bldg-lod1-latest/tileset.json. Child links contain dataset version and municipality; each child has a region bounding volume. Source and conditions: https://www.mlit.go.jp/plateau/site-policy/.
- Approximate height conversion: GSI research JGEOID2024 version 1.0 (2025-07-01), https://research-opendata.gsi.go.jp/tech_data/2025-003-S/2025-003-S-lp.html. Converted locally from netCDF to a signed centimetre grid by `scripts/geoid/convert-jgeoid2024.py`; source SHA-256 is checked. The original grid is GRS80; it is a research gravimetric approximation for visual height alignment. GSI height H plus geoid height N gives approximate ellipsoidal height h. Official JPGEO2024 and island height-reference correction files require separate download/use procedures. The application labels this approximation, preserves the raw WGS84 device altitude and does not infer a datum for historical records.
- 3D requests are bounded to a day or a shorter trip interval, 1,000 measured observations per page. Missing fixes, time gaps and source changes break measured lines. Accepted local road estimates can be displayed separately. Temperature and RSRP colors refer to measurements within five minutes. No estimated height is stored as a measured device value.

## MCP client connection

Endpoint: `https://<your-api-host>/mcp` (Streamable HTTP, stateless JSON responses, OAuth authorization-code PKCE S256). Discovery endpoints are under `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`.

The API Worker uses the official MCP SDK and Cloudflare OAuth provider. Set `MCP_ENABLED=true`, bind a dedicated `OAUTH_KV` namespace, and configure `MCP_PUBLIC_ORIGIN` and `MCP_APP_ORIGIN` for your deployment. Keep separate bindings for each environment. The owner must approve the request in the authenticated application. Tokens are scoped to the MCP resource, expire after one hour, and have 30-day refresh lifetime. `geologkit:read` authorizes device status, aggregates and nRF Cloud usage and budget; `geologkit:location` additionally enables exact coordinates, histories, elevation profiles and estimated dwell places.

The MCP tools use owner-filtered D1 reads and explicit input/output schemas. Location history accepts UTC intervals up to 30 days, with at most 1,000 records per page and a cursor for the next page. Aggregate-specific time limits apply up to 366 days; hourly series have a 31-day limit. Trip totals, movement statistics and location data quality use versioned, coordinate-free UTC-day summaries with exact raw edge intervals. History, elevation profiles and dwell estimates still use bounded raw input sets. Environmental and power metrics use existing hourly rollups. Scope failures, invalid inputs and unavailable data remain explicit. Per-owner request rate is 60 per minute; audit rows contain tool name, owner/client ID, outcome and duration, without coordinates or credentials. MCP elevation profiles sample cached public GSI DEM10B terrain independently of raw device altitude. Points outside cached coverage or missing source cells retain null terrain elevations. See [device observability](nrf-cloud-observability.md) for the seven-day diagnostics and cache-only provider status tools.

The unit/integration suite executes the actual OAuth provider and MCP SDK with isolated test D1/KV adapters, including DCR, PKCE, consent, token exchange, expiry, owner isolation, scope checks, malformed requests and every registered tool. For browser verification, run `pnpm --filter @geologkit/web exec node scripts/copy-cesium-assets.mjs` and `pnpm --filter @geologkit/web exec node scripts/3d-browser.test.mjs` using a local Chromium/Chrome executable (`GEOLOGKIT_CHROME` can override the path). The browser test uses synthetic records only.

### Location and cloud usage analysis

The following tools use the same stored data as the owner's dashboard and require `geologkit:read`.

| Tool                        | Scope and data                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_location_usage`        | Per device and UTC interval up to 31 days. Successful fixes, accuracy, daily totals and cloud request success rates. Older records can lack a resolved Wi-Fi, SCELL or MCELL method. |
| `get_nrf_cloud_usage`       | Organisation-wide overview for the configured billing period, including meter success rates, budget, cost forecast, planning cap projections and hourly spikes.                      |
| `get_battery_estimate`      | One device, last 12 hours. Returns estimated hours to 5% charge, quality, reason codes and observed moving and stationary discharge rates in percentage points per hour.             |
| `get_nrf_cloud_daily_usage` | Organisation-wide request counts and estimated costs for UTC days overlapping the requested interval, up to 366 days, with optional meter filtering and pagination.                  |

Cloud metrics are from GeoLogKit's request ledger and configured rates. Billing estimates and forecasts are separate from provider-confirmed invoice charges. Use the device-level location tool when comparing individual devices, and the owner-wide cloud tools when analysing the shared budget.

After deploying these tools, refresh the existing custom MCP connection in ChatGPT Plugins and start a new conversation with GeoLogKit enabled. For example, ask it to compare GNSS, Wi-Fi, SCELL and MCELL over the last seven days and explain how those fixes relate to nRF Cloud requests. See [OpenAI's connection and refresh guide](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata).

## Verification

Run the project test suite and browser verification with synthetic records before deploying changes. Check OAuth discovery metadata and authorization flow in your own deployment.

### Location-derived aggregate maintenance

Migration 0025 maintains the generation of each affected UTC day when new location observations arrive. A point in the last two minutes of a day can also invalidate the next day. The Worker refreshes up to four historical dirty days every fifteen minutes. Requests can synchronously refresh up to three full dirty days; larger backlogs return `location_rollup_pending` until the scheduled work catches up. Partial-day edges read up to 10,000 raw observations per interval. The first segment is excluded when its predecessor lies outside the requested time interval. Cached full-day summaries survive verified archival pruning. If an exact daily rebuild or partial interval needs raw records already pruned, `location_archive_restore_required` is returned until those records are restored. The daily cache stores counts, extrema, sums and movement totals without point coordinates. A whole-day aggregate that exceeds the raw scan bound fails explicitly.

The regression suite covers token exchange, cross-midnight trip totals, materialized data-quality counts, generation invalidation, clipped date ranges, and archive pruning/restoration.

### Private terrain elevation lookup

The server uses pre-acquired public DEM10B tiles at zoom 14, each sampled to a 65 × 65 grid of signed centimetres. The application checks the source URI, snapshot retrieval time, source PNG digest, grid digest and tile indices. Samples are in the GSI orthometric height reference, and the tool labels the locally resampled source. Each request checks at most sixteen cached tiles; no logger point or view location is sent to a public elevation service. The original measured altitude and reference datum remain separate. No-data cells or uncached regions return null.

Download public bounds independently of observation data using `scripts/terrain/cache-public-gsi.py` (install `pypng==0.20220715.0` in the local processing environment). Run with `--plan` first to count required, verified local, missing and invalid tiles without network access or writes. For example, use a publicly chosen sample extent with `--bbox 138.71,35.35,138.74,35.38 --output .geologkit-osm/terrain-cache --plan`. Remove `--plan` to stage the public extent, subject to the configured tile limit. Verify the original PNG and sample-grid SHA-256, then upload through your configured object-storage workflow and read back the exact JSON at `terrain/gsi/v1/dem10b/14/<x>/<y>.json`. Source and processing attribution: GSI, [DEM tile specification](https://maps.gsi.go.jp/development/demtile.html), resampled by GeoLogKit. Additional public regions require acquisition before use.

The optional read-scoped `get_sim_usage` tool reads the same stored UTC-month SORACOM data as the owner API. Its disabled default, credentials, quota verification and synchronization procedure are described in [the SORACOM usage runbook](soracom-usage.md).
