import type { RequestEvent } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';
export function localApi(event: RequestEvent) {
  if (!dev || !['localhost', '127.0.0.1'].includes(event.url.hostname)) return null;
  const url = env.LOCAL_API_URL ?? event.platform?.env?.LOCAL_API_URL;
  const token = env.LOCAL_OWNER_TOKEN ?? event.platform?.env?.LOCAL_OWNER_TOKEN;
  if (!url || !token) return null;
  const address = new URL(url);
  if (address.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(address.hostname))
    return null;
  return { url, token };
}
export function apiHeaders(event: RequestEvent, source?: Headers) {
  const headers = new Headers();
  for (const name of ['content-type', 'if-match', 'if-none-match', 'accept']) {
    const value = source?.get(name);
    if (value) headers.set(name, value);
  }
  const jwt = event.request.headers.get('Cf-Access-Jwt-Assertion');
  if (jwt) headers.set('Cf-Access-Jwt-Assertion', jwt);
  const session = event.cookies.get('__Host-geologkit_session');
  if (session && /^[A-Za-z0-9_-]{43}$/.test(session))
    headers.set('authorization', `Passkey ${session}`);
  if (originIsValid(event)) headers.set('X-GeoLogKit-Origin', event.url.origin);
  const local = localApi(event);
  if (local) headers.set('authorization', `Bearer ${local.token}`);
  return headers;
}
export function originIsValid(event: RequestEvent) {
  const origin = event.request.headers.get('origin');
  return origin === null || origin === event.url.origin;
}

// Call the owner API with the original browser request context. Server actions
// use this directly so the Access assertion, Passkey cookie and verified origin
// survive the Cloudflare service-binding boundary.
export async function ownerApiFetch(event: RequestEvent, path: string, init: RequestInit = {}) {
  if (!path.startsWith('/api/')) throw Error('Invalid owner API path');
  const method = init.method ?? 'GET';
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !originIsValid(event))
    return Response.json({ code: 'invalid_origin' }, { status: 403 });
  const headers = apiHeaders(event, new Headers(init.headers));
  const local = localApi(event);
  const binding = event.platform?.env?.API as { fetch: typeof fetch } | undefined;
  if (local) return event.fetch(new URL(path, local.url), { ...init, method, headers });
  if (binding)
    return binding.fetch(new Request(`https://geologkit-api${path}`, { ...init, method, headers }));
  return Response.json(
    { error: { code: 'API_UNAVAILABLE', message: 'API binding is not configured' } },
    { status: 503, headers: { 'cache-control': 'private, no-store' } },
  );
}
