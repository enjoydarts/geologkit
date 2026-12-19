# GeoLogKit

Open-source GPS and environmental data logging.

GeoLogKit is a personal telemetry project for Nordic Thingy:91 X. The workspace contains a Cloudflare Workers API, shared telemetry contracts, a SvelteKit dashboard, a synthetic device simulator, and firmware development sources.

## Local development

Requires Node.js 22 or newer, pnpm 10, Python 3 and a C compiler for the host tests.

```sh
pnpm install --frozen-lockfile
pnpm setup:local
pnpm dev:api
```

In separate terminals:

```sh
pnpm simulate
pnpm dev:web
```

Open `http://localhost:5173`. The local simulator uses synthetic positions and creates randomly generated credentials in ignored local files. The local API database and export bucket are emulated by Wrangler.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:firmware
pnpm build
python3 scripts/simulator/benchmark.py
```

Regenerate the Telemetry v1 JSON Schema with `pnpm --filter @geologkit/contracts generate:schema` after modifying the shared contracts. Builds check that the published schema is current. Record IDs must also be unique within each batch.

The owner-only `POST /api/devices/:id/tokens/rotate` endpoint returns a new device token once. Provision it through the local device setup path. The previous token expires 24 hours after rotation. Token values must be stored securely, and only their hashes are kept in the API database.

The firmware application is an experimental SDK integration. Its host test suite runs independently of the Nordic SDK and the C telemetry fixture is compatible with the shared Telemetry v1 contract. See `firmware/west.yml` for the pinned SDK revision. Network transport and OTA are disabled pending hardware validation.

For Thingy:91 X, install the nRF Connect SDK v3.2.0 and its matching toolchain. From the workspace root, the intended board build is:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir /opt/nordic/ncs/v3.2.0 -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x"
```

The initial firmware samples the environmental sensor and emits Telemetry v1 batches over the serial diagnostic channel. The optional GNSS module requires the modem library and explicit modem initialization during hardware integration. Verify the stock firmware recovery path before replacing the application firmware.

## Deployment

The production and staging environments use separate Cloudflare Workers, D1 databases, and private R2 export buckets. Cloudflare Access protects both web applications. Device ingestion uses its own bearer authentication.

Remote environment configuration is kept in an ignored `wrangler.remote.local.jsonc` file in each application. Run `pnpm --filter @geologkit/api exec wrangler d1 migrations apply DB --config wrangler.remote.local.jsonc --env staging --remote` to apply staging migrations. Use `--env production` for production after verifying staging and taking any required backup. The web build must precede a Wrangler dry-run and deployment.

For the production device, credentials are generated locally and stored in ignored `firmware/.env.production.local`. Provision the device through the USB setup workflow after the hardware integration is validated.

## License

Original project code is MIT-licensed. Third-party software, firmware and mapping data retain their respective licenses. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
