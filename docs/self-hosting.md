# Self-hosting GeoLogKit

GeoLogKit's supported backend uses Cloudflare Workers, D1 and R2. The Web Worker talks to the API Worker through a service binding. Local development uses emulated storage and synthetic telemetry; start with the [README quickstart](../README.md) to try the system without a device or hosted account.

## Prepare your own deployment

- Install the workspace dependencies and confirm `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` succeed.
- Create a D1 database and a private R2 bucket in your Cloudflare account. Keep the API and Web Workers in the same intended account. Select your own HTTPS API and dashboard domains.
- Create separate, git-ignored remote Wrangler configurations based on `apps/api/wrangler.jsonc` and `apps/web/wrangler.jsonc`. The tracked files are for local development and contain placeholder resource IDs. Replace the names and identifiers with resources you control; disable local authentication in hosted environments. The repository's maintainer deployment workflow validates its own environment, so adapt it before using CI/CD for a fork.
- Use a least-privilege deployment credential. Store provider tokens, initial enrollment secrets and credentials with Worker Secrets. Keep all telemetry storage private and keep optional external integrations disabled until configured.

For example, add an `env.production` block to your private API config (replace every example value before use):

```json
{
  "name": "my-geologkit-api",
  "routes": [{ "pattern": "api.example.com", "custom_domain": true }],
  "vars": {
    "OWNER_AUTH_MODE": "passkey",
    "PASSKEY_ORIGIN": "https://app.example.com",
    "POWER_TELEMETRY_ENABLED": "true",
    "MOTION_TELEMETRY_ENABLED": "false",
    "SORACOM_USAGE_ENABLED": "false"
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "my-geologkit-db",
      "database_id": "YOUR_D1_DATABASE_ID",
      "migrations_dir": "migrations"
    }
  ],
  "r2_buckets": [{ "binding": "EXPORTS", "bucket_name": "my-geologkit-exports" }]
}
```

In your private Web config, add a corresponding `env.production` block:

```json
{
  "name": "my-geologkit-web",
  "routes": [{ "pattern": "app.example.com", "custom_domain": true }],
  "assets": { "binding": "ASSETS", "directory": ".svelte-kit/cloudflare" },
  "services": [{ "binding": "API", "service": "my-geologkit-api" }]
}
```

Preserve the base Workers entry points, compatibility settings and necessary bindings in the files. Configure a separate `OAUTH_KV` binding and your own MCP origins only if you enable [MCP](3d-mcp.md). Email delivery is an optional integration and requires its own authorized sender, recipient and binding.

## Build, migrate and deploy

The following commands assume your ignored remote configurations are named `wrangler.remote.local.jsonc` in each application directory. Check that the authenticated Cloudflare account and targets match your own resources before deploying. Substitute your database ID for `YOUR_D1_DATABASE_ID`.

```sh
pnpm --filter @geologkit/web build
pnpm --filter @geologkit/api exec wrangler deploy --config wrangler.remote.local.jsonc --env production --dry-run
pnpm --filter @geologkit/web exec wrangler deploy --config wrangler.remote.local.jsonc --env production --dry-run
cf d1 migrations list YOUR_D1_DATABASE_ID --dir apps/api/migrations
cf d1 migrations apply YOUR_D1_DATABASE_ID --dir apps/api/migrations --dry-run
```

After verifying the dry runs and approving the resource changes, apply the migrations, deploy the API, and deploy the Web Worker. Back up existing data and test updates in an isolated environment first.

```sh
cf d1 migrations apply YOUR_D1_DATABASE_ID --dir apps/api/migrations
pnpm --filter @geologkit/api exec wrangler deploy --config wrangler.remote.local.jsonc --env production
pnpm --filter @geologkit/web exec wrangler deploy --config wrangler.remote.local.jsonc --env production
```

See Cloudflare's official [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/) and [D1 migrations guide](https://developers.cloudflare.com/d1/reference/migrations/) for credential management and version-specific syntax.

## Register your owner and device

Use [passkey authentication](passkey-authentication.md) to enroll the first owner, supplying an owner UUID at enrollment if you intend to provision a hardware device. Device ingestion uses a separate device ID and an independent random token whose hash is stored in the `devices` table. The repository's [local simulator setup](../scripts/simulator/setup-local.mjs) demonstrates the schema and token generation; it targets local D1 only. Hosted device registration requires an authorized administrator to create the device record in their own database.

For example, set `GEOLOGKIT_OWNER_ID` to the UUID of your enrolled owner, then run the following from the repository root on a trusted local machine. This creates a new private provisioning file and a temporary registration SQL file with the token hash. It refuses to overwrite an existing provisioning file.

```sh
node --input-type=module <<'JS'
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ownerId = process.env.GEOLOGKIT_OWNER_ID;
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ownerId ?? '')) {
  throw new Error('Set GEOLOGKIT_OWNER_ID to your enrolled owner UUID');
}
const deviceId = randomUUID();
const deviceToken = randomBytes(32).toString('base64url');
const tokenHash = createHash('sha256').update(deviceToken).digest('hex');
writeFileSync('firmware/.env.production.local', JSON.stringify({ deviceId, deviceToken }), { mode: 0o600, flag: 'wx' });
const sqlFile = join(mkdtempSync(join(tmpdir(), 'geologkit-registration-')), 'register.sql');
writeFileSync(sqlFile, `INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES ('${deviceId}','${ownerId}','My device','${tokenHash}',${Date.now()});\n`, { mode: 0o600, flag: 'wx' });
console.log('Review the registration SQL at:', sqlFile);
JS
```

Review the target and generated SQL, then execute it against the intended remote D1 database using your private API config. Substitute the actual generated SQL file path. Delete that temporary SQL file after successful registration.

```sh
pnpm --filter @geologkit/api exec wrangler d1 execute DB \
  --config wrangler.remote.local.jsonc --env production --remote \
  --file /path/to/register.sql
```

Use [USB provisioning](usb-provisioning.md) and [device identity](device-identity.md) for compatible firmware. Keep the plaintext device token in your local provisioning file, out of Git and logs.

The embedded LTE transport currently specifies its API host in [`firmware/app/src/lte_transport.h`](../firmware/app/src/lte_transport.h). For your own device build, review and set that value to your API hostname, use a trusted matching CA, and validate TLS connectivity and record acknowledgements. The local simulator can be used independently of this hardware configuration.

## Optional services

- [Power and sensor telemetry](power-management.md)
- [nRF Cloud positioning](location-api.md), [budget controls](cloud-usage-budget.md) and [read-only cloud status](nrf-cloud-observability.md)
- [SORACOM Air usage monitoring](soracom-usage.md)
- [Local route reconstruction and road datasets](osm-road-data.md)
- [Private archives and recovery](archive-recovery.md)

Test features with synthetic data first. GeoLogKit stores sensitive time and location data; configure access controls and review external map, location-provider and data-retention policies for your own deployment. The optional integrations can incur charges under the service contracts you select.
