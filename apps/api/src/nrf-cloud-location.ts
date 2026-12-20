import { z } from 'zod';

const coordinate = { lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) };
const responseSchema = z.object({
  ...coordinate,
  uncertainty: z.number().nonnegative(),
  formatted: z.string().min(1).max(2048),
  address: z.object({
    country: z.string().min(1).max(256),
    state: z.string().min(1).max(256),
    countryCode: z.string().max(8).optional(),
    stateCode: z.string().max(32).optional(),
    county: z.string().max(256).optional(),
    postalCode: z.string().max(64).optional(),
    city: z.string().max(256).optional(),
    suburb: z.string().max(256).optional(),
    street: z.string().max(256).optional(),
    streetNumber: z.string().max(64).optional(),
  }),
});

export type ReverseGeocodeAddress = z.infer<typeof responseSchema>;
export type ReverseGeocodeResult =
  | { status: 'ok'; address: ReverseGeocodeAddress }
  | { status: 'blocked' | 'not_found' | 'invalid_input' | 'unauthorized' }
  | {
      status: 'uncertain';
      reason:
        | 'provider_http_error'
        | 'provider_response_invalid'
        | 'provider_response_too_large'
        | 'provider_redirect'
        | 'timeout'
        | 'transport_error';
      http_status?: number;
      transport_kind?: 'invalid_header' | 'runtime' | 'tls' | 'network' | 'response_stream';
    };

const slug = /^[A-Za-z0-9_-]{1,128}$/;
const maxResponseBytes = 16_384;

/** Call only after a durable, owner-scoped ledger reservation. This adapter
 * neither retries a request nor writes provider coordinates to the ledger. */
export async function reverseGeocode(
  request: {
    organization: string;
    project: string;
    token: string;
    plan: 'unknown' | 'free' | 'pro' | 'enterprise';
    entitlementVerified: boolean;
    consent: boolean;
    reservationId: string | null;
    lat: number;
    lon: number;
    accuracy_m: number | null;
  },
  fetcher?: typeof fetch,
): Promise<ReverseGeocodeResult> {
  if (
    !request.entitlementVerified ||
    (request.plan !== 'pro' && request.plan !== 'enterprise') ||
    !request.consent ||
    !request.reservationId ||
    !request.token ||
    !slug.test(request.organization) ||
    !slug.test(request.project)
  ) {
    return { status: 'blocked' };
  }
  if (
    !z.object(coordinate).safeParse(request).success ||
    request.accuracy_m === null ||
    !Number.isFinite(request.accuracy_m) ||
    request.accuracy_m < 0 ||
    request.accuracy_m > 50
  ) {
    return { status: 'invalid_input' };
  }
  const url = new URL(
    `https://api.location.nrfcloud.com/v1/organizations/${request.organization}/projects/${request.project}/location/geo`,
  );
  url.searchParams.set('lat', String(request.lat));
  url.searchParams.set('lon', String(request.lon));
  const token = request.token.trim();
  if (!token || /\s/.test(token)) return { status: 'unauthorized' };
  const send = fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let reading = false;
  try {
    const options: RequestInit = {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      redirect: 'manual',
      signal: controller.signal,
    };
    let response = await send(url.toString(), options);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');
      let target: URL | null = null;
      try {
        if (location) target = new URL(location, url);
      } catch {
        /* Reject malformed redirects. */
      }
      const allowed =
        target &&
        ['api.nrfcloud.com', 'api.location.nrfcloud.com'].includes(target.hostname) &&
        target.protocol === 'https:' &&
        !target.username &&
        !target.password &&
        !target.port &&
        target.pathname === url.pathname &&
        target.searchParams.get('lat') === url.searchParams.get('lat') &&
        target.searchParams.get('lon') === url.searchParams.get('lon') &&
        Array.from(target.searchParams).length === 2;
      if (!allowed || !target || target.href === url.href)
        return { status: 'uncertain', reason: 'provider_redirect', http_status: response.status };
      await response.body?.cancel();
      response = await send(target.toString(), options);
    }
    if (response.status === 404) return { status: 'not_found' };
    if (response.status === 422) return { status: 'invalid_input' };
    if (response.status === 401 || response.status === 403) return { status: 'unauthorized' };
    if (!response.ok || !response.body)
      return { status: 'uncertain', reason: 'provider_http_error', http_status: response.status };
    reading = true;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxResponseBytes) {
          await reader.cancel();
          return {
            status: 'uncertain',
            reason: 'provider_response_too_large',
            http_status: response.status,
          };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      const parsed = responseSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (parsed.success) return { status: 'ok', address: parsed.data };
    } catch {
      // Response format failures are reported without retaining the provider body.
    }
    return {
      status: 'uncertain',
      reason: 'provider_response_invalid',
      http_status: response.status,
    };
  } catch (err) {
    // Never log the request URL, credentials, response, or exception details.
    const message = err instanceof Error ? err.message : '';
    return {
      status: 'uncertain',
      reason: controller.signal.aborted ? 'timeout' : 'transport_error',
      transport_kind: reading
        ? 'response_stream'
        : /illegal invocation/i.test(message)
          ? 'runtime'
          : /header|invalid character/i.test(message)
            ? 'invalid_header'
            : /tls|certificate|ssl/i.test(message)
              ? 'tls'
              : 'network',
    };
  } finally {
    clearTimeout(timer);
  }
}
