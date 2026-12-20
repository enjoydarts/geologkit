import type { RequestHandler } from './$types';
import { ownerApiFetch, originIsValid } from '$lib/server/api';
async function boundedBody(request: Request, max: number) {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > max) {
        await reader.cancel();
        throw new RangeError();
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}
const proxy: RequestHandler = async (event) => {
  const { request, params, url } = event;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !originIsValid(event))
    return new Response('Forbidden', { status: 403 });
  const path = `/api/${params.path}${url.search}`;
  let body: string | undefined;
  try {
    body = ['GET', 'HEAD'].includes(request.method)
      ? undefined
      : await boundedBody(request, /^(auth|owner)\/passkeys\//.test(params.path) ? 32768 : 1200000);
  } catch {
    return new Response('Request body invalid or too large', { status: 413 });
  }
  const upstream = await ownerApiFetch(event, path, {
    method: request.method,
    headers: request.headers,
    body,
  });
  if (
    params.path === 'owner/passkeys/logout' &&
    request.method === 'POST' &&
    upstream.status === 401
  ) {
    event.cookies.delete('__Host-geologkit_session', {
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'strict',
    });
  }
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.set('cache-control', 'private, no-store');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
};
export const GET = proxy;
export const HEAD = proxy;
export const POST = proxy;
export const PUT = proxy;
export const DELETE = proxy;
