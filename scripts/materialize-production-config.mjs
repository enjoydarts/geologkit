import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const configurations = [
  {
    app: 'api',
    secretName: 'GEOLOGKIT_API_PRODUCTION_CONFIG',
    workerName: 'geologkit-api-prod',
    route: 'api.geologkit.com',
    output: 'apps/api/wrangler.remote.local.jsonc',
  },
  {
    app: 'web',
    secretName: 'GEOLOGKIT_WEB_PRODUCTION_CONFIG',
    workerName: 'geologkit-web-prod',
    route: 'app.geologkit.com',
    output: 'apps/web/wrangler.remote.local.jsonc',
  },
];

function fail(message) {
  console.error(`Production configuration error: ${message}`);
  process.exit(1);
}

function parseSecret(name) {
  const raw = process.env[name];
  if (!raw) fail(`missing GitHub environment secret ${name}`);
  try {
    return JSON.parse(raw);
  } catch {
    fail(`${name} must contain a JSON object`);
  }
}

function mask(value) {
  if (typeof value !== 'string' || value.length === 0) return;
  const escaped = value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  process.stdout.write(`::add-mask::${escaped}\n`);
}

function required(condition, message) {
  if (!condition) fail(message);
}

function validate(app, config, expected) {
  required(config && typeof config === 'object' && !Array.isArray(config), `${expected.secretName} must be a JSON object`);
  required(config.name === expected.workerName, `${expected.secretName} has an unexpected worker name`);
  required(Array.isArray(config.routes) && config.routes.some((route) => route.pattern === expected.route && route.custom_domain === true), `${expected.secretName} must include the ${expected.route} custom domain`);

  if (app === 'api') {
    const db = config.d1_databases?.find((item) => item.binding === 'DB');
    required(db?.database_name === 'geologkit-prod', `${expected.secretName} must bind the geologkit-prod D1 database`);
    required(typeof db.database_id === 'string' && /^[0-9a-f-]{36}$/i.test(db.database_id) && !/^0{8}-/.test(db.database_id), `${expected.secretName} must include a production D1 database ID`);
    required(db.migrations_dir === 'migrations', `${expected.secretName} must set the D1 migrations directory`);
    required(config.r2_buckets?.some((item) => item.binding === 'EXPORTS' && item.bucket_name === 'geologkit-prod-exports'), `${expected.secretName} must bind the production export bucket`);
    required(config.send_email?.some((item) => item.name === 'EMAIL' && typeof item.destination_address === 'string' && item.destination_address.includes('@')), `${expected.secretName} must include the production email binding`);
    const requiredVars = ['POWER_TELEMETRY_ENABLED', 'ALERT_FROM', 'ALERT_TO', 'ALERT_THRESHOLDS', 'MOTION_TELEMETRY_ENABLED'];
    if (config.vars?.OWNER_AUTH_MODE === 'passkey') {
      required(config.vars.PASSKEY_ORIGIN === 'https://app.geologkit.com', 'production passkey authentication must use the production app origin');
    } else {
      requiredVars.push('ACCESS_ISSUER', 'ACCESS_JWKS', 'ACCESS_AUDIENCE');
    }
    required(requiredVars.every((key) => typeof config.vars?.[key] === 'string' && config.vars[key].length > 0), `${expected.secretName} is missing required production variables`);
    required(config.vars.POWER_TELEMETRY_ENABLED === 'true' && config.vars.MOTION_TELEMETRY_ENABLED === 'true', `${expected.secretName} must enable power and motion telemetry`);

    for (const [key, value] of Object.entries(config.vars)) {
      if (key !== 'POWER_TELEMETRY_ENABLED' && key !== 'MOTION_TELEMETRY_ENABLED') mask(value);
    }
    for (const binding of config.send_email) mask(binding.destination_address);
    mask(db.database_id);
  } else {
    required(config.assets?.binding === 'ASSETS' && config.assets.directory === '.svelte-kit/cloudflare', `${expected.secretName} must bind the built web assets`);
    required(config.services?.some((item) => item.binding === 'API' && item.service === 'geologkit-api-prod'), `${expected.secretName} must bind the production API service`);
  }
}

const results = [];
for (const item of configurations) {
  const basePath = resolve(`apps/${item.app}/wrangler.jsonc`);
  let base;
  try {
    base = JSON.parse(readFileSync(basePath, 'utf8'));
  } catch {
    fail(`could not read tracked base config for ${item.app}`);
  }
  const production = parseSecret(item.secretName);
  if (item.app === 'api') {
    const secretNames = ['SORACOM_AUTH_KEY_ID', 'SORACOM_AUTH_KEY', 'SORACOM_USAGE_CONFIG', 'PASSKEY_SETUP_CONFIG'];
    required(secretNames.every((key) => !Object.hasOwn(production.vars ?? {}, key)), 'SORACOM credentials, line mappings, and passkey setup configuration must use Worker Secrets');
    production.vars = { SORACOM_USAGE_ENABLED: 'false', ...production.vars };
    const authMode = process.env.GEOLOGKIT_OWNER_AUTH_MODE || 'access';
    required(['access', 'passkey'].includes(authMode), 'GEOLOGKIT_OWNER_AUTH_MODE must be access or passkey');
    production.vars.OWNER_AUTH_MODE = authMode;
    if (authMode === 'passkey') {
      production.vars.PASSKEY_ORIGIN = 'https://app.geologkit.com';
      delete production.vars.ACCESS_ISSUER;
      delete production.vars.ACCESS_JWKS;
      delete production.vars.ACCESS_AUDIENCE;
    }
    const soracomEnabled = process.env.GEOLOGKIT_SORACOM_USAGE_ENABLED;
    if (soracomEnabled) {
      required(['true', 'false'].includes(soracomEnabled), 'GEOLOGKIT_SORACOM_USAGE_ENABLED must be true or false');
      production.vars.SORACOM_USAGE_ENABLED = soracomEnabled;
    }
    production.triggers = {
      ...production.triggers,
      crons: [...new Set([...(production.triggers?.crons ?? []), ...base.triggers.crons])],
    };
  }
  if (item.app === 'api' && process.env.GEOLOGKIT_MCP_KV_ID) {
    const id = process.env.GEOLOGKIT_MCP_KV_ID;
    required(/^[0-9a-f]{32}$/i.test(id), 'GEOLOGKIT_MCP_KV_ID must contain a KV namespace ID');
    mask(id);
    production.kv_namespaces = [
      ...(production.kv_namespaces ?? []).filter((binding) => binding.binding !== 'OAUTH_KV'),
      { binding: 'OAUTH_KV', id },
    ];
    production.vars = {
      ...production.vars,
      MCP_ENABLED: 'true',
      MCP_PUBLIC_ORIGIN: 'https://api.geologkit.com',
      MCP_APP_ORIGIN: 'https://app.geologkit.com',
    };
  }
  validate(item.app, production, item);
  results.push({ ...item, config: { ...base, env: { production } } });
}

for (const item of results) {
  const destination = resolve(item.output);
  try {
    writeFileSync(destination, `${JSON.stringify(item.config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(destination, 0o600);
  } catch {
    fail(`could not safely create ${item.output}`);
  }
}

console.log('Validated and materialized production Worker configurations.');
