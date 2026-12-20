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
