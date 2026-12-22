<p align="center">
  <img src="apps/web/static/brand/wordmark.svg" width="260" alt="GeoLogKit" />
</p>

# GeoLogKit

**An open-source, self-hosted GPS and environmental logger for the Nordic Thingy:91 X.**

Explore your journeys, understand your device's battery and connectivity, and keep control of your telemetry. GeoLogKit combines embedded logging firmware with a map-based dashboard, a Cloudflare Workers API, and a local simulator for development without hardware.

[Quickstart](#run-locally) · [Firmware](docs/firmware.md) · [Self-hosting](docs/self-hosting.md) · [Documentation](#documentation) · [MIT license](LICENSE)

![GeoLogKit overview showing a synthetic GNSS track, environmental readings, battery level, and device status](docs/images/overview-demo.png)

_Actual GeoLogKit dashboard with synthetic demo telemetry. Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)._

## Why GeoLogKit?

- **See the journey.** Explore recorded GNSS positions in a 2D map or a 3D track with public terrain and building data. Keep estimated route recovery visibly separate from measured positions.
- **Understand the device.** View temperature, humidity, pressure, motion, battery, and network observations. Compare GNSS assistance modes and investigate device events using the telemetry already collected.
- **Designed around battery operation.** Periodic sensing, adaptive schedules and batched LTE-M uploads help limit radio activity. Persistent queues preserve observations through connectivity interruptions and retire records after matching acknowledgements. Actual battery runtime depends on hardware, coverage and workload.
- **Control your telemetry.** Deploy your own Workers, D1 database and private R2 storage. Owner authentication, device identities, exports and verifiable archive recovery are built into the stack. The read-only MCP server offers scoped access to device data and aggregates.
- **Use optional cloud services when needed.** nRF Cloud location assistance and read-only Shadow caching, plus SORACOM Air usage monitoring, can be configured independently with their own credentials and budget or usage controls.
- **Start without hardware.** Run the local dashboard, API and synthetic device simulator with emulated storage.

### Track and power views

| Recorded track history                                                                                                                                                           | Battery and power analysis                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a href="docs/images/tracks-demo.png"><img src="docs/images/tracks-demo.png" width="500" alt="Synthetic GPS track history with OpenStreetMap and route recovery controls" /></a> | <a href="docs/images/power-demo.png"><img src="docs/images/power-demo.png" width="500" alt="Synthetic battery and current history, power modes, and runtime scenario" /></a> |

_Screenshots use synthetic positions and sensor readings for demonstration. They do not represent measured hardware performance._

## Run locally

### Prerequisites

- Node.js 22.12 or newer
- pnpm 10
- Python 3 and a C compiler for firmware host tests

Clone this repository and install the dependencies:

```sh
pnpm install --frozen-lockfile
pnpm setup:local
```

In separate terminals, start the API, simulator and dashboard:

```sh
pnpm dev:api
```

```sh
pnpm simulate
```

```sh
pnpm dev:web
```

Open **[http://localhost:5173](http://localhost:5173)**. The simulator sends synthetic telemetry, using generated local credentials stored in ignored files. Wrangler emulates the local database and export bucket. No physical device or cloud account is required for this flow.

### Development checks

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:firmware
pnpm build
```

Regenerate the versioned telemetry schema after editing the shared contract:

```sh
pnpm --filter @geologkit/contracts generate:schema
```

## Firmware and deployment

The firmware is an experimental nRF Connect SDK v3.2.0 integration for Thingy:91 X (`thingy91x/nrf9151/ns`). See the [firmware build guide](docs/firmware.md) and [USB provisioning guide](docs/usb-provisioning.md) for opt-in autonomous operation and compatible build profiles.

To use your own Cloudflare account, follow the [self-hosting guide](docs/self-hosting.md). The guide covers storage, Worker bindings, authentication, migration, and how to point a device build at your own API hostname. Optional cloud services have separate prerequisites and may incur provider charges.

## Architecture

```mermaid
flowchart LR
    Device[Thingy:91 X] -->|LTE-M HTTPS| API[Hono / Cloudflare Worker]
    Simulator -->|Synthetic telemetry| API
    API --> D1[(D1)]
    API --> R2[(Private R2)]
    Web[SvelteKit dashboard] -->|Service binding| API
    MCP[MCP client] -->|Scoped OAuth| API
```

- `firmware` — embedded application, sensor profiles and host tests
- `apps/api` — authentication, telemetry ingestion, analysis and MCP
- `apps/web` — maps, charts and device management
- `packages/contracts` — shared Telemetry v1 schema and types
- `scripts/simulator` — synthetic device and local setup
- `docs` — public project guides

## Documentation

| Topic                                 | Guides                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Getting started                       | [Self-hosting](docs/self-hosting.md), [firmware](docs/firmware.md), [USB provisioning](docs/usb-provisioning.md), [telemetry schema](packages/contracts/telemetry-v1.schema.json)                                                                                                          |
| Maps, privacy and data                | [3D tracks and MCP](docs/3d-mcp.md), [GNSS gap recovery](docs/tunnel-recovery.md), [OSM datasets](docs/osm-road-data.md), [archive and recovery](docs/archive-recovery.md)                                                                                                                 |
| Sensors and power                     | [Sensor capabilities](docs/sensor-capabilities.md), [calibration](docs/calibration.md), [motion capture](docs/motion-capture.md), [adaptive power](docs/power-management.md), [battery model](docs/battery-model.md), [power evaluation](docs/power-benchmark.md)                          |
| Diagnostics and provider integrations | [Device evaluation](docs/device-evaluation-lab.md), [nRF Cloud location](docs/location-api.md), [budget controls](docs/cloud-usage-budget.md), [device observability](docs/nrf-cloud-observability.md), [reverse geocoding](docs/reverse-geocoding.md), [SIM usage](docs/soracom-usage.md) |
| Authentication and firmware security  | [Passkeys](docs/passkey-authentication.md), [device identity](docs/device-identity.md), [secure FOTA groundwork](docs/secure-fota.md)                                                                                                                                                      |

GeoLogKit is an evolving project. Hardware support, experimental capabilities and runtime estimates have explicit limits documented in the guides. Public map tiles can reveal the viewed region to map providers; optional location services send the selected positioning inputs as documented.

## Contributing

Issues and pull requests are welcome. Include reproducible steps, SDK or application versions, and synthetic sample data when possible. Keep personal telemetry, credentials, private deployment settings, and device or account identifiers out of public issues and patches.

## License

Original GeoLogKit code is available under the [MIT License](LICENSE). Third-party SDKs, firmware components, software and map data retain their respective license terms; see [NOTICE](NOTICE).
