import type { RequestHandler } from './$types';
import { apiHeaders, localApi, originIsValid } from '$lib/server/api';
const proxy: RequestHandler = async (event) => {
  const { request, params, platform, fetch, url } = event;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !originIsValid(event))
    return new Response('Forbidden', { status: 403 });
  const path = `/api/${params.path}${url.search}`;
  const headers = apiHeaders(event, request.headers);
  const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.text();
  const local = localApi(event);
  const binding = platform?.env?.API as { fetch: typeof fetch } | undefined;
  let upstream: Response;
  if (binding)
    upstream = await binding.fetch(
      new Request(`https://geologkit-api${path}`, { method: request.method, headers, body }),
    );
  else if (local)
    upstream = await fetch(new URL(path, local.url), { method: request.method, headers, body });
  else
    return new Response(
      JSON.stringify({
        error: { code: 'API_UNAVAILABLE', message: 'API binding is not configured' },
      }),
      {
        status: 503,
        headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
      },
    );
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.set('cache-control', 'private, no-store');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
};
export const GET = proxy;
export const HEAD = proxy;
export const POST = proxy;
export const PUT = proxy;
export const DELETE = proxy;
