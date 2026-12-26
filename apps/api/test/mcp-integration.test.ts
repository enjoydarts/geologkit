import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mcpToolSchemas, type McpToolName } from '../src/mcp-tools';

import mcpWorker from '../src/mcp-worker';
import { monthBounds, parseSoracomConfig, registerSoracomLines } from '../src/soracom-usage';

const ownerDevice = '00000000-0000-4000-8000-000000000101';
const foreignDevice = '00000000-0000-4000-8000-000000000102';
const apiOrigin = 'https://api.test';
const appOrigin = 'https://app.test';
const callback = 'https://client.test/callback';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('other-owner',0)");
  const device = sqlite.prepare(
    'INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES(?,?,?,?,?)',
  );
  device.run(ownerDevice, 'owner', 'owned logger', 'secret-hash', 0);
  device.run(foreignDevice, 'other-owner', 'foreign logger', 'other-hash', 0);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          const statement = sqlite.prepare(sql);
          const execute = () => ({ meta: { changes: Number(statement.run(...values).changes) } });
          return {
            first: async () => statement.get(...values) ?? null,
            all: async () => ({ results: statement.all(...values) }),
            run: async () => execute(),
            execute: () =>
              statement.columns().length
                ? { results: statement.all(...values), meta: { changes: 0 } }
                : execute(),
          };
        },
      };
    },
    async batch(statements: Array<{ execute(): unknown }>) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { sqlite, DB: db as unknown as D1Database };
}

function fixture() {
  const { sqlite, DB } = database();
  const kvValues = new Map<string, { value: string; expiresAt: number | null }>();
  const OAUTH_KV = {
    async get(key: string, options?: { type?: string }) {
      const item = kvValues.get(key);
      if (!item || (item.expiresAt !== null && item.expiresAt <= Date.now())) {
        kvValues.delete(key);
        return null;
      }
      return options?.type === 'json' ? JSON.parse(item.value) : item.value;
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      kvValues.set(key, {
        value,
        expiresAt: options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null,
      });
    },
    async delete(key: string) {
      kvValues.delete(key);
    },
    async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
      const prefix = options.prefix ?? '';
      const names = [...kvValues.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = options.cursor
        ? Math.max(0, names.findIndex((name) => name === options.cursor) + 1)
        : 0;
      const page = names.slice(start, start + (options.limit ?? 1000));
      return {
        keys: page.map((name) => ({ name })),
        list_complete: start + page.length >= names.length,
        cursor: start + page.length < names.length ? page.at(-1) : undefined,
      };
    },
  } as unknown as KVNamespace;
  const env = {
    DB,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-test-token',
    PASSKEY_ORIGIN: appOrigin,
    MCP_ENABLED: 'true',
    MCP_PUBLIC_ORIGIN: apiOrigin,
    MCP_APP_ORIGIN: appOrigin,
    OAUTH_KV,
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const request = (path: string, init: RequestInit = {}) =>
    mcpWorker.fetch(new Request(apiOrigin + path, init), env as any, ctx);
  const ownerRequest = (path: string, init: RequestInit = {}) =>
    mcpWorker.fetch(new Request('https://geologkit-api' + path, init), env as any, ctx);
  return { sqlite, env, request, ownerRequest, kvValues };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function authorize(f: ReturnType<typeof fixture>, precise = true) {
  const clientResponse = await f.request('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'GeoLogKit integration test',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(clientResponse.status).toBe(201);
  const client = (await clientResponse.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: precise ? 'geologkit:read geologkit:location' : 'geologkit:read',
    resource: apiOrigin + '/mcp',
    state: 'state-test',
  });
  const authorization = await f.request('/oauth/authorize?' + params.toString());
  expect(authorization.status).toBe(303);
  const consent = await f.ownerRequest('/api/mcp/consent?' + params.toString(), {
    headers: { Authorization: 'Bearer owner-test-token' },
  });
  expect(consent.status).toBe(200);
  const pending = (await consent.json()) as { intent: string; scopes: string[] };
  expect(pending.scopes).toContain('geologkit:read');
  const approval = await f.ownerRequest('/api/mcp/consent', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer owner-test-token',
      'Content-Type': 'application/json',
      'X-GeoLogKit-Origin': appOrigin,
    },
    body: JSON.stringify({ intent: pending.intent, allow: true, precise_location: precise }),
  });
  expect(approval.status).toBe(200);
  const redirect = new URL(((await approval.json()) as { redirect: string }).redirect);
  expect(redirect.searchParams.get('state')).toBe('state-test');
  const code = redirect.searchParams.get('code')!;
  const tokenResponse = await f.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: callback,
      code_verifier: verifier,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const tokenBody = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
  return {
    token: tokenBody.access_token,
    refreshToken: tokenBody.refresh_token,
    clientId: client.client_id,
  };
}

async function rpc(
  f: ReturnType<typeof fixture>,
  token: string,
  body: unknown,
  origin = appOrigin,
) {
  return f.request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: origin,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('MCP OAuth and Streamable HTTP integration', () => {
  it('runs DCR, PKCE consent and token exchange, then initializes and calls every registered tool', async () => {
    const f = fixture();
    const discovery = await f.request('/.well-known/oauth-authorization-server');
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({
      registration_endpoint: apiOrigin + '/oauth/register',
      token_endpoint: apiOrigin + '/oauth/token',
    });
    const protectedResource = await f.request('/.well-known/oauth-protected-resource/mcp');
    expect(protectedResource.status).toBe(200);
    expect(await protectedResource.json()).toMatchObject({
      resource: apiOrigin + '/mcp',
      authorization_servers: [apiOrigin],
    });
    const { token } = await authorize(f);
    const init = await rpc(f, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'integration-test', version: '1.0' },
      },
    });
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ result: { serverInfo: { name: 'GeoLogKit' } } });
    const listed = await rpc(f, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(listed.status).toBe(200);
    const tools = ((await listed.json()) as { result: { tools: Array<{ name: string }> } }).result
      .tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(mcpToolSchemas).sort());

    const start = new Date(Date.now() - 60_000).toISOString();
    const end = new Date(Date.now() + 60_000).toISOString();
    const args: Record<McpToolName, Record<string, unknown>> = {
      list_devices: { limit: 20 },
      get_device_status: { device_id: ownerDevice },
      get_latest_location: { device_id: ownerDevice },
      get_location_history: { device_id: ownerDevice, from: start, to: end, limit: 20 },
      get_trip_summary: { device_id: ownerDevice, from: start, to: end },
      get_elevation_profile: { device_id: ownerDevice, from: start, to: end },
      get_environment_summary: { device_id: ownerDevice, from: start, to: end, bucket: 'hour' },
      get_network_quality: { device_id: ownerDevice, from: start, to: end, bucket: 'hour' },
      get_battery_estimate: { device_id: ownerDevice },
      get_power_summary: { device_id: ownerDevice, from: start, to: end, bucket: 'hour' },
      get_visited_places: { device_id: ownerDevice, from: start, to: end },
      get_movement_statistics: { device_id: ownerDevice, from: start, to: end, bucket: 'hour' },
      get_data_quality: { device_id: ownerDevice, from: start, to: end },
      get_sim_usage: { device_id: ownerDevice },
      get_device_diagnostics: { device_id: ownerDevice, from: start, to: end },
      get_device_incidents: { device_id: ownerDevice, from: start, to: end },
      get_nrf_cloud_device_status: { device_id: ownerDevice },
      compare_device_firmware_metrics: { device_id: ownerDevice, run_ids: ['run-1', 'run-2'] },
      get_location_usage: { device_id: ownerDevice, from: start, to: end },
      get_nrf_cloud_usage: {},
      get_nrf_cloud_daily_usage: {
        from: start,
        to: end,
        meter: 'wifi_cell_request',
        limit: 20,
      },
    };
    let id = 3;
    for (const name of Object.keys(args) as McpToolName[]) {
      const response = await rpc(f, token, {
        jsonrpc: '2.0',
        id: id++,
        method: 'tools/call',
        params: { name, arguments: args[name] },
      });
      expect(response.status, name).toBe(200);
      const result = (await response.json()) as {
        result?: { isError?: boolean; structuredContent?: unknown };
      };
      expect(result.result?.isError, name).not.toBe(true);
      expect(result.result?.structuredContent, name).toBeDefined();
    }
  });

  it('allows usage and battery tools with read scope and rejects foreign device usage', async () => {
    const f = fixture();
    const { token } = await authorize(f, false);
    const from = new Date(Date.now() - 60_000).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();
    for (const [name, args] of [
      ['get_location_usage', { device_id: ownerDevice, from, to }],
      ['get_battery_estimate', { device_id: ownerDevice }],
      ['get_nrf_cloud_usage', {}],
      ['get_nrf_cloud_daily_usage', { from, to, meter: 'agnss_pgnss_request', limit: 5 }],
    ] as const) {
      const response = await rpc(f, token, {
        jsonrpc: '2.0',
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      expect(response.status, name).toBe(200);
      const body = (await response.json()) as any;
      expect(body.result?.isError, name).not.toBe(true);
      expect(body.result?.structuredContent, name).toBeDefined();
    }
    const foreign = await rpc(f, token, {
      jsonrpc: '2.0',
      id: 'foreign-usage',
      method: 'tools/call',
      params: {
        name: 'get_location_usage',
        arguments: { device_id: foreignDevice, from, to },
      },
    });
    expect(((await foreign.json()) as any).result.isError).toBe(true);
  });

  it('serves identical SIM usage through OAuth read scope and owner HTTP, with no external identifiers', async () => {
    const f = fixture(),
      now = Date.now(),
      current = monthBounds(undefined, now);
    const mapping = {
      lines: [
        {
          line_key: 'fixture-line',
          sim_id: 'synthetic-soracom-sim',
          binding_nonce: 'b'.repeat(64),
          display_name: 'Fixture line',
          assignments: [{ device_id: ownerDevice, from_ms: current.from, to_ms: null }],
          plans: [
            {
              month: current.month,
              quota_mb: 500,
              bytes_per_mb: 1000000,
              basic_fee_jpy: 385,
              verified: true,
            },
          ],
        },
      ],
    };
    Object.assign(f.env, {
      SORACOM_USAGE_ENABLED: 'true',
      SORACOM_USAGE_CONFIG: JSON.stringify(mapping),
    });
    await registerSoracomLines(f.env.DB, parseSoracomConfig(f.env).lines);
    f.sqlite
      .prepare("INSERT INTO soracom_usage_daily VALUES('fixture-line',?,?,?,?,?,?)")
      .run(
        current.from,
        240000,
        60000,
        now,
        now >= current.from + 86400000 ? current.from + 86400000 : null,
        now >= current.from + 86400000 ? 'complete' : 'provisional',
      );
    f.sqlite
      .prepare(
        "INSERT INTO soracom_sync_state(line_key,last_attempt_ms,last_success_ms) VALUES('fixture-line',?,?)",
      )
      .run(now, now);
    const { token } = await authorize(f, false);
    const rpcResponse = await rpc(f, token, {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'get_sim_usage',
        arguments: { device_id: ownerDevice, month: current.month, include_daily: true },
      },
    });
    const result = (await rpcResponse.json()) as any;
    expect(result.result?.isError).not.toBe(true);
    expect(result.result.structuredContent.lines[0]).toMatchObject({
      total_bytes: 300000,
      cap_bytes: 500000000,
    });
    const http = await f.ownerRequest(
      `/api/devices/${ownerDevice}/sim-usage?month=${current.month}&include_daily=true`,
      { headers: { Authorization: 'Bearer owner-test-token' } },
    );
    expect(http.status).toBe(200);
    const data = (await http.json()) as any;
    expect(data.lines[0].daily).toEqual(result.result.structuredContent.lines[0].daily);
    expect(JSON.stringify(result)).not.toContain('synthetic-soracom-sim');
    expect(JSON.stringify(result)).not.toContain('b'.repeat(64));
    const forbidden = await rpc(f, token, {
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: { name: 'get_sim_usage', arguments: { device_id: foreignDevice } },
    });
    expect(((await forbidden.json()) as any).result.isError).toBe(true);
  });

  it('protects owner diagnostics and keeps Shadow refresh disabled without touching provider state', async () => {
    const f = fixture();
    const headers = { Authorization: 'Bearer owner-test-token' };
    const base = `/api/devices/${ownerDevice}`;
    expect((await f.ownerRequest(`${base}/diagnostics`)).status).toBe(401);
    expect(
      (await f.ownerRequest(`/api/devices/${foreignDevice}/diagnostics`, { headers })).status,
    ).toBe(404);
    expect(
      (await f.ownerRequest(`${base}/diagnostics?from=1&to=9999999999`, { headers })).status,
    ).toBe(422);
    const diagnostics = await f.ownerRequest(`${base}/diagnostics`, { headers });
    expect(diagnostics.status).toBe(200);
    expect(await diagnostics.json()).toMatchObject({
      device_id: ownerDevice,
      source: 'geologkit_d1',
    });
    const cache = await f.ownerRequest(`${base}/nrf-cloud-shadow`, { headers });
    expect(await cache.json()).toMatchObject({
      status: 'unknown',
      mapped: false,
      refresh_enabled: false,
    });
    const refresh = await f.ownerRequest(`${base}/nrf-cloud-shadow/refresh`, {
      method: 'POST',
      headers,
    });
    expect(refresh.status).toBe(503);
    expect(await refresh.json()).toMatchObject({ code: 'feature_disabled' });
  });

  it('rejects missing, expired, wrong-origin, oversized, and insufficient-scope calls', async () => {
    const f = fixture();
    expect((await f.request('/mcp', { method: 'POST', body: '{}' })).status).toBe(401);
    const f2 = fixture();
    const { token, refreshToken } = await authorize(f2, false);
    expect(
      (
        await rpc(
          f2,
          token,
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'test', version: '1' },
            },
          },
          'https://attacker.test',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await rpc(f2, token, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_latest_location', arguments: { device_id: ownerDevice } },
        })
      ).status,
    ).toBe(403);
    expect((await rpc(f2, token, 'x'.repeat(33000))).status).toBe(400);
    const [userId, grantId] = refreshToken.split(':');
    const accessTokenId = createHash('sha256').update(token).digest('hex');
    const storageKey = `token:${userId}:${grantId}:${accessTokenId}`;
    const stored = f2.kvValues.get(storageKey);
    expect(stored).toBeDefined();
    const storedToken = JSON.parse(stored!.value) as { expiresAt: number };
    storedToken.expiresAt = Math.floor(Date.now() / 1000) - 1;
    f2.kvValues.set(storageKey, { ...stored!, value: JSON.stringify(storedToken) });
    expect(
      (await rpc(f2, token, { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} })).status,
    ).toBe(401);
  });

  it('does not reveal another owner device data and rejects invalid token grants', async () => {
    const f = fixture();
    const { token, clientId } = await authorize(f, true);
    const foreign = await rpc(f, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_latest_location', arguments: { device_id: foreignDevice } },
    });
    expect(foreign.status).toBe(200);
    const foreignBody = await foreign.text();
    expect(foreignBody).not.toContain('other-hash');
    expect(foreignBody).not.toContain('foreign logger');
    const invalidGrant = await f.request('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'unknown-code',
        client_id: clientId,
        redirect_uri: callback,
        code_verifier: 'invalid-verifier',
      }),
    });
    expect(invalidGrant.status).toBe(400);
  });
});
