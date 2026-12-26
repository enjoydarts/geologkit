import {
  OAuthProvider,
  insufficientScope,
  type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { readBoundedJson } from './bounded-json';
import { refreshLocationDays } from './mcp-location-rollup';
import { syncSoracomUsage } from './soracom-sync';
import app, { type Env } from './index';
import {
  locationScope,
  mcpAppOrigin,
  mcpOrigin,
  mcpResource,
  mcpScopes,
  oauthEnabled,
  readScope,
} from './mcp-auth';
import {
  executeMcpTool,
  mcpToolSchemas,
  mcpToolOutputSchemas,
  mcpToolScopes,
  type McpToolName,
} from './mcp-tools';

type OwnerProps = { ownerId: string };
type AuthContext = OAuthResourceContext<OwnerProps>;
const descriptions: Record<McpToolName, string> = {
  list_devices: 'List the owner’s devices and last observation times.',
  get_device_status: 'Latest fix status, battery, radio and data freshness.',
  get_latest_location: 'Latest measured coordinates, timestamp, source and accuracy.',
  get_location_history:
    'Paged measured positions, elevation and missing fixes. Up to 30 days, at most 1,000 records per page.',
  get_trip_summary: 'Distance, movement, stops, speed and observation quality for a period.',
  get_elevation_profile: 'Measured altitude series, reference datum, ascent and descent.',
  get_environment_summary: 'Environmental sensor aggregates including temperature and humidity.',
  get_network_quality: 'Measured radio signal quality and available transmission evidence.',
  get_battery_estimate:
    'Current remaining runtime to 5% charge and observed discharge by motion state for one owned device. Check quality and reason codes before using estimates.',
  get_power_summary: 'Battery and charging observations and available consumption metrics.',
  get_visited_places: 'Estimated dwell places from measured positions.',
  get_movement_statistics: 'Movement statistics for a bounded period.',
  get_data_quality: 'Missing fixes, accuracy, duplicates, ingest latency and estimate quality.',
  get_sim_usage:
    'SORACOM Air monthly communication usage, allowance, forecast and optional daily totals. UTC billing month; defaults to current month.',
  get_device_diagnostics:
    'Bounded existing health, GNSS, upload receipts and request ledger diagnostics; up to 7 days. No device communication.',
  get_device_incidents:
    'Observed boot transitions, low battery and queue backlog evidence from stored health records; up to 7 days.',
  get_nrf_cloud_device_status:
    'Read cached nRF Cloud shadow summary and freshness; no external refresh.',
  compare_device_firmware_metrics:
    'Compare existing test run IDs using shared GNSS, power and SIM metrics; matched conditions are not verified.',
  get_location_usage:
    'Count recorded GNSS, Wi-Fi, SCELL and MCELL location methods and related nRF Cloud request ledger totals for one owned device; UTC range up to 31 days. It reads stored data only.',
  get_nrf_cloud_usage:
    'Current owner scoped nRF Cloud usage overview, budget, period-end forecast, planning cap projections, request success rates and hourly spikes. Pro caps are local planning targets. Reservations do not represent charges. Dollar values are GeoLogKit ledger and configured rate estimates; actual provider usage is not known here and no Cloud API is called. Private organization and project references are omitted.',
  get_nrf_cloud_daily_usage:
    'Paged owner scoped nRF Cloud daily usage ledger for a UTC range up to 366 days. Rows are UTC day buckets; requested bounds are rounded to UTC day boundaries by the service. Estimated dollars come from GeoLogKit ledger rates, not authoritative provider billing. No Cloud API is called.',
};

function validToolName(name: unknown): name is McpToolName {
  return typeof name === 'string' && Object.hasOwn(mcpToolSchemas, name);
}

async function audit(env: Env, ctx: AuthContext, tool: string, outcome: string, started: number) {
  await env.DB.prepare(
    'INSERT INTO mcp_audit(id,owner_id,client_id,tool,outcome,duration_ms,created_at_ms) VALUES (?,?,?,?,?,?,?)',
  )
    .bind(
      crypto.randomUUID(),
      ctx.props.ownerId,
      ctx.auth.clientId ?? null,
      tool,
      outcome,
      Math.max(0, Date.now() - started),
      started,
    )
    .run();
}

async function rateLimit(env: Env, owner: string) {
  const minute = Math.floor(Date.now() / 60000) * 60000;
  const result = await env.DB.prepare(
    'INSERT INTO mcp_rate_limits(owner_id,minute_ms,count) VALUES(?,?,1) ON CONFLICT(owner_id,minute_ms) DO UPDATE SET count=count+1 WHERE count<60 RETURNING count',
  )
    .bind(owner, minute)
    .first<{ count: number }>();
  // Remove expired counters without retaining request metadata.
  await env.DB.prepare('DELETE FROM mcp_rate_limits WHERE owner_id=? AND minute_ms<?')
    .bind(owner, minute - 600000)
    .run();
  return result !== null;
}

export async function serveMcp(request: Request, env: Env, ctx: AuthContext): Promise<Response> {
  if (
    !ctx.props?.ownerId ||
    ctx.auth.userId !== encodeURIComponent(ctx.props.ownerId) ||
    ctx.auth.audience !== mcpResource(env) ||
    !ctx.auth.expiresAt ||
    ctx.auth.expiresAt * 1000 <= Date.now()
  )
    return new Response('Unauthorized', { status: 401 });
  if (!ctx.auth.scope.includes(readScope)) return insufficientScope(ctx.auth, [readScope]);
  if (!(await rateLimit(env, ctx.props.ownerId)))
    return new Response('Rate limit exceeded', { status: 429, headers: { 'Retry-After': '60' } });

  if (request.method !== 'POST')
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  const body = await readBoundedJson(request, 32768);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return Response.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Invalid or oversized request' },
      },
      { status: 400 },
    );

  const envelope = body as { method?: string; params?: { name?: string } };
  if (envelope.method === 'tools/call' && validToolName(envelope.params?.name)) {
    const tool = envelope.params.name;
    if (mcpToolScopes[tool] === 'precise' && !ctx.auth.scope.includes(locationScope)) {
      await audit(env, ctx, tool, 'scope_denied', Date.now());
      return insufficientScope(ctx.auth, [readScope, locationScope]);
    }
  }

  const server = new McpServer({ name: 'GeoLogKit', version: '1.0.0' });
  for (const name of Object.keys(mcpToolSchemas) as McpToolName[]) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: mcpToolSchemas[name],
        outputSchema: mcpToolOutputSchemas[name],
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      async (input: unknown) => {
        const started = Date.now();
        try {
          const output = mcpToolOutputSchemas[name].parse(
            await executeMcpTool(env.DB, ctx.props.ownerId, name, input, env.EXPORTS, env),
          ) as Record<string, unknown>;
          const json = JSON.stringify(output);
          if (new TextEncoder().encode(json).length > 512000) {
            await audit(env, ctx, name, 'response_limit', started);
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text: 'Response too large. Reduce the requested range or limit.',
                },
              ],
            };
          }
          await audit(env, ctx, name, 'ok', started);
          return { structuredContent: output, content: [{ type: 'text' as const, text: json }] };
        } catch (e) {
          // Errors never include request arguments or underlying database messages.
          await audit(env, ctx, name, 'rejected', started);
          const code =
            e instanceof Error && /^[a-z_]{3,64}$/.test(e.message) ? e.message : 'request_failed';
          return { isError: true, content: [{ type: 'text' as const, text: code }] };
        }
      },
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody: body });
  } finally {
    await server.close();
  }
}

function provider(env: Env) {
  return new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: {
      fetch: (request, binding, ctx) => serveMcp(request, binding, ctx as unknown as AuthContext),
    },
    defaultHandler: { fetch: (request, binding, ctx) => app.fetch(request, binding, ctx) },
    authorizeEndpoint: mcpOrigin(env) + '/oauth/authorize',
    tokenEndpoint: mcpOrigin(env) + '/oauth/token',
    clientRegistrationEndpoint: mcpOrigin(env) + '/oauth/register',
    scopesSupported: mcpScopes,
    requiredScopes: [readScope],
    resourceMetadata: {
      resource: mcpResource(env),
      authorization_servers: [mcpOrigin(env)],
      resource_name: 'GeoLogKit',
    },
    accessTokenTTL: 3600,
    refreshTokenTTL: 30 * 86400,
    // Registered clients have exact redirect URI validation. Metadata documents
    // can be enabled after separately verifying the connector interoperability.
    clientIdMetadataDocumentEnabled: false,
  });
}

function mcpPath(path: string) {
  return (
    path === '/mcp' ||
    path.startsWith('/mcp/') ||
    path.startsWith('/oauth/') ||
    path.startsWith('/.well-known/oauth-')
  );
}

export default {
  async scheduled(event: ScheduledController, env: Env) {
    if (event.cron === '10 * * * *') await syncSoracomUsage(env);
    else {
      await refreshLocationDays(env.DB);
      if (event.cron === '*/15 * * * *') await syncSoracomUsage(env, { initialOnly: true });
    }
  },
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (!oauthEnabled(env))
      return mcpPath(url.pathname)
        ? new Response('MCP unavailable', { status: 503 })
        : app.fetch(request, env, ctx);
    if (url.pathname === '/mcp') {
      const origin = request.headers.get('Origin');
      if (
        url.origin !== mcpOrigin(env) ||
        (origin && ![mcpAppOrigin(env), 'https://chatgpt.com'].includes(origin))
      )
        return new Response('Forbidden', { status: 403 });
      if (origin && request.method === 'OPTIONS')
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers':
              'Authorization, Content-Type, MCP-Protocol-Version, Accept',
            'Access-Control-Max-Age': '600',
            Vary: 'Origin',
          },
        });
    } else if (url.pathname.startsWith('/mcp/')) {
      return new Response('Not found', { status: 404 });
    }
    const response = await provider(env).fetch(request, env, ctx);
    if (mcpPath(url.pathname)) {
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', 'private, no-store');
      headers.set('X-Content-Type-Options', 'nosniff');
      const origin = request.headers.get('Origin');
      if (
        url.pathname === '/mcp' &&
        origin &&
        [mcpAppOrigin(env), 'https://chatgpt.com'].includes(origin)
      ) {
        headers.set('Access-Control-Allow-Origin', origin);
        headers.set(
          'Access-Control-Expose-Headers',
          'WWW-Authenticate, MCP-Protocol-Version, Retry-After',
        );
        headers.append('Vary', 'Origin');
      }
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  },
};
