import type { Handle, HandleFetch } from '@sveltejs/kit';
export const handle: Handle = async ({ event, resolve }) => {
  const res = await resolve(event);
  const headers = new Headers(res.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

export const handleFetch: HandleFetch = async ({ event, request, fetch }) => {
  const target = new URL(request.url);
  const jwt = event.request.headers.get('Cf-Access-Jwt-Assertion');
  if (jwt && target.origin === event.url.origin && target.pathname.startsWith('/api/')) {
    const headers = new Headers(request.headers);
    headers.set('Cf-Access-Jwt-Assertion', jwt);
    request = new Request(request, { headers });
  }
  return fetch(request);
};
