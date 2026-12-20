import { Hono } from 'hono';
import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';
import type { Env, Vars } from './index';

export const readScope = 'geologkit:read';
export const locationScope = 'geologkit:location';
export const mcpScopes = [readScope, locationScope];
export const mcpOrigin = (env: Env) => env.MCP_PUBLIC_ORIGIN ?? 'https://api.geologkit.com';
export const mcpResource = (env: Env) => mcpOrigin(env) + '/mcp';
export const mcpAppOrigin = (env: Env) =>
  env.MCP_APP_ORIGIN ?? env.PASSKEY_ORIGIN ?? 'https://app.geologkit.com';

export function oauthEnabled(env: Env): boolean {
  return env.MCP_ENABLED === 'true' && Boolean(env.OAUTH_KV);
}

async function parse(env: Env, query: string): Promise<AuthRequest> {
  if (!env.OAUTH_PROVIDER || query.length > 8192) throw Error('Invalid request');
  const parsed = await env.OAUTH_PROVIDER.parseAuthRequest(
    new Request(mcpOrigin(env) + '/oauth/authorize?' + query),
  );
  if (
    parsed.responseType !== 'code' ||
    parsed.codeChallengeMethod !== 'S256' ||
    !parsed.codeChallenge ||
    !parsed.scope.every((scope) => mcpScopes.includes(scope))
  )
    throw Error('Invalid request');
  // Clients that omit scope receive only the basic read scope.
  if (parsed.scope.length === 0) parsed.scope = [readScope];
  if (!parsed.scope.includes(readScope)) throw Error('Read scope required');
  return parsed;
}

export const mcpAuthRoutes = new Hono<{ Bindings: Env; Variables: Vars }>();

mcpAuthRoutes.get('/oauth/authorize', async (c) => {
  if (!oauthEnabled(c.env)) return c.text('MCP unavailable', 503);
  const query = new URL(c.req.url).search.slice(1);
  try {
    await parse(c.env, query);
    return c.redirect(mcpAppOrigin(c.env) + '/mcp/authorize?' + query, 303);
  } catch {
    return c.text('Invalid OAuth authorization request', 400);
  }
});

mcpAuthRoutes.get('/api/mcp/consent', async (c) => {
  if (!oauthEnabled(c.env)) return c.json({ code: 'mcp_unavailable' }, 503);
  const query = new URL(c.req.url).search.slice(1);
  try {
    const request = await parse(c.env, query);
    const details = await (c.env.OAUTH_PROVIDER as OAuthHelpers).describeConsent(request);
    const owner = c.get('ownerId');
    const now = Date.now();
    const pending = await c.env.DB.prepare(
      'SELECT COUNT(*) AS count FROM mcp_consent_intents WHERE owner_id=? AND expires_at_ms>?',
    )
      .bind(owner, now)
      .first<{ count: number }>();
    if ((pending?.count ?? 0) >= 20) return c.json({ code: 'too_many_requests' }, 429);
    const id = crypto.randomUUID();
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM mcp_consent_intents WHERE expires_at_ms<=?').bind(now),
      c.env.DB.prepare(
        'INSERT INTO mcp_consent_intents(id,owner_id,request_query,expires_at_ms) VALUES(?,?,?,?)',
      ).bind(id, owner, query, now + 600000),
    ]);
    return c.json({
      intent: id,
      client_name: details.clientName,
      client_domain: details.clientDomain ?? null,
      redirect_host: details.redirectHost,
      redirect_uri: details.redirectUri,
      loopback: details.redirectIsLoopback,
      scopes: request.scope,
    });
  } catch {
    return c.json({ code: 'invalid_request' }, 400);
  }
});

const approval = z.strictObject({
  intent: z.uuid(),
  allow: z.boolean(),
  precise_location: z.boolean(),
});

mcpAuthRoutes.post('/api/mcp/consent', async (c) => {
  if (!oauthEnabled(c.env)) return c.json({ code: 'mcp_unavailable' }, 503);
  if (c.req.header('X-GeoLogKit-Origin') !== mcpAppOrigin(c.env))
    return c.json({ code: 'invalid_origin' }, 403);
  const data = approval.safeParse(await c.req.json().catch(() => null));
  if (!data.success) return c.json({ code: 'invalid_request' }, 400);
  const owner = c.get('ownerId');
  const row = await c.env.DB.prepare(
    'DELETE FROM mcp_consent_intents WHERE id=? AND owner_id=? AND expires_at_ms>? RETURNING request_query',
  )
    .bind(data.data.intent, owner, Date.now())
    .first<{ request_query: string }>();
  if (!row) return c.json({ code: 'invalid_request' }, 400);
  try {
    const request = await parse(c.env, row.request_query);
    if (!data.data.allow) {
      const target = new URL(request.redirectUri);
      target.searchParams.set('error', 'access_denied');
      if (request.state) target.searchParams.set('state', request.state);
      if (request.issuer) target.searchParams.set('iss', request.issuer);
      return c.json({ redirect: target.href });
    }
    const scope = [readScope];
    if (data.data.precise_location && request.scope.includes(locationScope))
      scope.push(locationScope);
    const { redirectTo } = await (c.env.OAUTH_PROVIDER as OAuthHelpers).completeAuthorization({
      request,
      userId: encodeURIComponent(owner),
      metadata: { scopes: scope },
      scope,
      props: { ownerId: owner },
    });
    return c.json({ redirect: redirectTo });
  } catch {
    return c.json({ code: 'invalid_request' }, 400);
  }
});
