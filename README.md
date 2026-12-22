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

## Read-only device observability

Owner-only diagnostics and incident summaries reuse records already stored in D1. They expose bounded, seven-day summaries of health, GNSS, power, upload and recorded cloud-request activity without returning coordinates or raw provider payloads. MCP read tools provide the same owner-scoped summaries. Power estimates, GNSS comparisons and SIM usage reuse their existing data paths.

An optional nRF Cloud device-state cache supports an explicit owner refresh. It is disabled by default and needs a separately scoped project read OAT plus an owner-approved device mapping provisioned operationally. No mapping or provider request is enabled automatically. Account access, event coverage and contract-specific diagnostics costs need confirmation before use. Billing reconciliation continues through Admin → Billing and imported invoices. See [nRF Cloud observability](docs/nrf-cloud-observability.md), [device evaluation lab](docs/device-evaluation-lab.md), and [the Phase 0 investigation](docs/nrf-cloud-expansion-investigation.md).

The firmware application is an experimental SDK integration. Its host test suite runs independently of the Nordic SDK and the C telemetry fixture is compatible with the shared Telemetry v1 contract. See `firmware/west.yml` for the pinned SDK revision. The autonomous configuration is opt-in and OTA remains disabled.

For Thingy:91 X, install the nRF Connect SDK v3.2.0 and its matching toolchain. If you cloned the pinned SDK checkout into `west-workspace/ncs-v3.2.0`, build from the workspace root with:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x"
```

If SDK Manager installed the SDK under `/opt/nordic/ncs/v3.2.0`, use that directory for `--chdir` instead. The default build emits environmental and battery telemetry over the serial diagnostic channel every 60 seconds. The nPM1300 fuel gauge uses the LP803448 battery model, sampled once per second, to estimate remaining charge. Battery voltage and charging status are measured by the PMIC.

The sysbuild output contains `firmware/build/thingy91x/app/zephyr/zephyr.signed.hex` and `firmware/build/thingy91x/dfu_application.zip`. Before writing firmware, identify the Thingy:91 X serial number and follow Nordic's instructions for MCUboot serial recovery on the nRF91 SiP. See [Programming application firmware using MCUboot serial recovery](https://docs.nordicsemi.com/r/bundle/nrfutil/page/nrfutil-device/nrfutil-device-program.html/programming-application-firmware-using-mcuboot-serial-recovery). Factory application and modem firmware downloads are available from [Nordic Thingy:91 X Downloads](https://www.nordicsemi.com/Products/Development-hardware/Nordic-Thingy-91-X/Download). Check Nordic's package contents and recovery guidance before using factory images.

## Experimental sensor extension v1.2

Motion records and their owner-only API are gated by `MOTION_TELEMETRY_ENABLED=true`. Leave the variable unset in normal environments. For local simulator development, start the API with:

```sh
pnpm --filter @geologkit/api exec wrangler dev --var MOTION_TELEMETRY_ENABLED:true
```

The optional firmware configurations `app_motion_probe.conf`, `app_gnss_probe.conf` and `app_lte_transport.conf` have separate build directories. The GNSS probe uses GNSS-only modem mode and the LTE transport preflight compiles without initiating a connection. They are disabled in `prj.conf`. See [sensor capabilities](docs/sensor-capabilities.md), [calibration](docs/calibration.md), [field test results](docs/field-test-results.md), and [GNSS gap recovery](docs/tunnel-recovery.md).

## Autonomous LTE firmware

Build the opt-in application with the dedicated partition layout:

```sh
nrfutil sdk-manager toolchain launch --ncs-version v3.2.0 --chdir "$PWD/west-workspace/ncs-v3.2.0" -- \
  west build -b thingy91x/nrf9151/ns -s "$PWD/firmware/app" -d "$PWD/firmware/build/thingy91x-autonomous" -- \
  -DEXTRA_CONF_FILE="$PWD/firmware/app/app_autonomous.conf" \
  -DPM_STATIC_YML_FILE="$PWD/firmware/app/pm_static_autonomous.yml"
```

The application continuously tracks GNSS, samples environmental and battery telemetry, persists batches on external flash, and sends them over LTE-M HTTPS after local SIM binding and explicit START. Production profiles `soracom_air_jp` and `onomondo_production` upload from the normal queue in bounded aggregate requests at five-minute intervals, without the trial limit. With USB power confirmed and at least 30 pending batches, a production dispatch can use up to 12 HTTPS requests, starting additional requests within a bounded 120-second window after the normal burst. A successful dispatch with a remaining backlog of at least 30 batches can shorten the next USB-powered wait to 60 seconds while preserving the normal cloud positioning cadence. Batches are retired only after the server ACK contains every original record ID. Network errors retain unacknowledged batches for retry. The normal and Onomondo trial queues each reserve 1 MiB and support 256 batches; full queues preserve outstanding batches and report blocked writes. `onomondo_trial` stops at 30 minutes or six reserved dispatches (768 KiB estimated, actual network usage may differ). Prior-run and normal batches are kept out of a new trial's dispatches.

Use [USB device provisioning](docs/usb-provisioning.md) for the SIM profile, trusted CA and device credentials. Keep production device credentials in the ignored local provision file and out of published artifacts. The standard image requires fresh provisioning after reboot. The optional hardware-key vault image was compiled and flashed, but did not produce application UART output on the tested unit; the standard partition layout is used for field operation until the vault boot issue is resolved.

## Deployment

The production and staging environments use separate Cloudflare Workers, D1 databases, and private R2 export buckets. Production uses passkey-only owner authentication with Cloudflare Access enforcement disabled. Staging retains Cloudflare Access for initial enrollment. Device ingestion uses its own bearer authentication.

Pushes to `main` deploy to production after the `typescript` verification job succeeds. The GitHub Actions `production` environment serializes deployments and prevents an older queued revision from deploying after a newer `main` commit. The workflow builds the web assets, validates both Wrangler dry-runs, applies pending production D1 migrations with the pinned `cf` CLI, then deploys the API followed by the web app. Pull requests and other branches do not deploy production.

Create these GitHub **environment secrets** in the `production` environment:

- `CLOUDFLARE_API_TOKEN`: a Cloudflare API token scoped to the GeoLogKit account with the Workers Scripts, D1, and R2 permissions required by deployment and migrations.
- `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account ID.
- `GEOLOGKIT_API_PRODUCTION_CONFIG`: a JSON object for the API's `env.production` settings. It must define the `geologkit-api-prod` worker, `api.geologkit.com` custom domain, production D1 and R2 bindings, email binding, and required production variables (`POWER_TELEMETRY_ENABLED`, `ALERT_FROM`, `ALERT_TO`, `ALERT_THRESHOLDS`, and `MOTION_TELEMETRY_ENABLED`). The Access issuer, JWKS and audience are required when Access authentication is enabled.
- `GEOLOGKIT_WEB_PRODUCTION_CONFIG`: a JSON object for the web app's `env.production` settings. It must define the `geologkit-web-prod` worker, `app.geologkit.com` custom domain, built `ASSETS` binding, and service binding to `geologkit-api-prod`.

Set the production environment variable `GEOLOGKIT_OWNER_AUTH_MODE` to `passkey` to allow only passkey sessions for owner API authentication. The deployment sets the relying-party origin to `https://app.geologkit.com`. See [passkey authentication](docs/passkey-authentication.md) for enrollment and recovery.

The two configuration secrets contain the production environment objects. The workflow combines them with the tracked local base configuration, validates required production names and bindings, masks private values in logs, and writes ignored, permission-restricted `wrangler.remote.local.jsonc` files on the runner. Never put production credentials or Access values in tracked files.

Use Cloudflare CLI `cf` 1.0.0 for resource management and D1 operations. Discover commands with `cf cli search` and inspect parameters with `cf schema`. The existing SvelteKit adapter and Wrangler deployment configuration remain in use because `cf migrate --dry-run` reports SvelteKit migration as unsupported in this version. The current Hono API can be considered for a separate migration after staging parity verification.

For staging D1 migrations, obtain the staging database ID from the ignored config, inspect the unapplied migrations and validate the arguments first.

```sh
cf d1 migrations list "$GEOLOGKIT_STAGING_DB_ID" --dir apps/api/migrations
cf d1 migrations apply "$GEOLOGKIT_STAGING_DB_ID" --dir apps/api/migrations --dry-run
cf d1 migrations apply "$GEOLOGKIT_STAGING_DB_ID" --dir apps/api/migrations
```

For the production device, credentials are generated locally and stored in ignored `firmware/.env.production.local`. Provision the device through the USB setup workflow after the hardware integration is validated.

## License

Original project code is MIT-licensed. Third-party software, firmware and mapping data retain their respective licenses. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## SORACOM Air 通信量モニター

日本カバレッジのSORACOM Airで月間・日別の上下通信量、契約枠、残容量、月末予測、有効GNSS測位あたりの総通信量をWebの「SIM通信量」画面（`/sim-usage`）とMCPで参照できます。初期値 `SORACOM_USAGE_ENABLED=false`。利用時は対象SIMの `Stats:getAirStatsOfSim` のみを許可したSAMユーザーを作り、`SORACOM_AUTH_KEY_ID`、`SORACOM_AUTH_KEY`、有効期間付きの回線対応を含む `SORACOM_USAGE_CONFIG` をステージングのWorker Secretsへ登録します。契約容量、基本料、1MBのバイト換算を実契約とコンソールで確認してから月別設定を有効にしてください。

設定JSON、SAMパーミッション、ステージング有効化、同期・バックフィル、通知、障害確認と停止手順は [SORACOM通信量モニターの運用手順](docs/soracom-usage.md) に掲載しています。料金月・日別集計はUTC基準です。SORACOM側への取得は定期同期のみで、WebやMCPの呼び出し時には外部APIを呼び出しません。
