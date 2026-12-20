import { readBoundedJson } from './bounded-json';

const BASES = ['https://jp.api.soracom.io/v1', 'https://api.soracom.io/v1'] as const;
const DAY = 86_400_000;
const TOKEN_TTL = 86_400;
const MAX_BODY = 2_000_000;
export type SoracomDailyRow = {
  day_ms: number;
  upload_bytes: number | null;
  download_bytes: number | null;
  period_end_ms: number | null;
  state: 'complete' | 'provisional' | 'missing';
};
export type SoracomErrorCode =
  | 'missing_credentials'
  | 'invalid_range'
  | 'authentication_failed'
  | 'permission_denied'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'invalid_response';
export class SoracomProviderError extends Error {
  constructor(
    readonly code: SoracomErrorCode,
    readonly retryDelayMs = 0,
    readonly detail?: string,
  ) {
    super(code);
  }
}
export type SoracomProviderOptions = {
  authKeyId: string;
  authKey: string;
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};
export type SoracomDailyProvider = {
  getDaily(simId: string, fromMs: number, toMs: number): Promise<SoracomDailyRow[]>;
};
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const bytes = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const invalid = () => new SoracomProviderError('invalid_response');

function traffic(value: unknown) {
  if (!object(value)) throw invalid();
  let upload = 0,
    download = 0,
    count = 0;
  let total: { upload: number; download: number } | null = null;
  for (const [key, entry] of Object.entries(value)) {
    if (!object(entry) || !bytes(entry.uploadByteSizeTotal) || !bytes(entry.downloadByteSizeTotal))
      throw invalid();
    const u = entry.uploadByteSizeTotal,
      d = entry.downloadByteSizeTotal;
    if (['total', 'all', 'sum'].includes(key.toLowerCase())) {
      if (total) throw invalid();
      total = { upload: u, download: d };
    } else {
      upload += u;
      download += d;
      count++;
    }
    if (!bytes(upload) || !bytes(download) || !bytes(upload + download)) throw invalid();
  }
  if (total) {
    if (count && (total.upload !== upload || total.download !== download)) throw invalid();
    if (!bytes(total.upload + total.download)) throw invalid();
    return total;
  }
  // Empty maps have no documented zero-usage semantics.
  return count ? { upload, download } : null;
}

export class SoracomProvider implements SoracomDailyProvider {
  private credentials: { apiKey: string; token: string; expiresAt: number } | null = null;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  constructor(private readonly options: SoracomProviderOptions) {
    // Keep the Workers runtime receiver when calling its native fetch. Some
    // runtimes reject `const f = fetch; f(...)` with Illegal invocation.
    this.fetcher = options.fetcher
      ? (input, init) => options.fetcher!(input, init)
      : (input, init) => globalThis.fetch(input, init);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
  }

  async getDaily(simId: string, fromMs: number, toMs: number): Promise<SoracomDailyRow[]> {
    if (
      !simId ||
      simId.length > 128 ||
      !Number.isSafeInteger(fromMs) ||
      !Number.isSafeInteger(toMs) ||
      fromMs % DAY !== 0 ||
      toMs <= fromMs ||
      toMs > this.now() ||
      toMs - fromMs > 366 * DAY
    )
      throw new SoracomProviderError('invalid_range');
    const end = Math.ceil(toMs / DAY) * DAY;
    // The official API includes the UTC day containing `to`. The internal
    // interval is half-open, so send the last included Unix second instead.
    const query = new URLSearchParams({
      from: String(Math.floor(fromMs / 1000)),
      to: String(Math.floor((toMs - 1) / 1000)),
      period: 'day',
    });
    const data = await this.request(`/stats/air/sims/${encodeURIComponent(simId)}?${query}`);
    if (!Array.isArray(data) || data.length > Math.ceil((toMs - fromMs) / DAY)) throw invalid();
    const rows = new Map<number, SoracomDailyRow>();
    for (const item of data) {
      if (!object(item) || !bytes(item.unixtime) || typeof item.date !== 'string') throw invalid();
      const day = item.unixtime * 1000;
      if (
        !Number.isSafeInteger(day) ||
        day % DAY !== 0 ||
        day < fromMs ||
        day >= end ||
        rows.has(day)
      )
        throw invalid();
      const label = new Date(day).toISOString().slice(0, 10);
      if (item.date !== label && item.date !== label.replaceAll('-', '')) throw invalid();
      const stats = traffic(item.dataTrafficStatsMap);
      const complete = day + DAY <= toMs;
      rows.set(day, {
        day_ms: day,
        upload_bytes: stats?.upload ?? null,
        download_bytes: stats?.download ?? null,
        period_end_ms: stats && complete ? day + DAY : null,
        state: stats ? (complete ? 'complete' : 'provisional') : 'missing',
      });
    }
    const result: SoracomDailyRow[] = [];
    for (let day = fromMs; day < end; day += DAY)
      result.push(
        rows.get(day) ?? {
          day_ms: day,
          upload_bytes: null,
          download_bytes: null,
          period_end_ms: null,
          state: 'missing',
        },
      );
    return result;
  }

  private async call(path: string, init: RequestInit, stage: 'auth' | 'stats'): Promise<Response> {
    let endpoint = 0;
    for (let attempt = 0; attempt <= 2; attempt++) {
      let response: Response | null = null;
      let transportDetail: string | null = null;
      try {
        response = await this.fetcher(`${BASES[endpoint]}${path}`, {
          ...init,
          // Workers before compatibility date 2026-12-22 reject "error"
          // before sending the request. Manual mode prevents credential
          // forwarding and the callers reject non-successful responses.
          redirect: 'manual',
          signal: AbortSignal.timeout(15000),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const message = error instanceof Error ? error.message : '';
        transportDetail = `${stage}_${name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : /illegal invocation/i.test(message) ? 'illegal_invocation' : 'network_error'}`;
        endpoint = (endpoint + 1) % BASES.length;
      }
      if (response && response.status !== 429 && response.status < 500) return response;
      if (response && response.status >= 500) endpoint = (endpoint + 1) % BASES.length;
      const code = response?.status === 429 ? 'rate_limited' : 'provider_unavailable';
      const raw = response?.headers.get('Retry-After');
      const retry =
        raw === null || raw === undefined
          ? 0
          : /^\d+(\.\d+)?$/.test(raw)
            ? Number(raw) * 1000
            : Math.max(0, Date.parse(raw) - this.now());
      // A long Retry-After is honored by deferring until the next scheduled sync.
      const retryDelay = Number.isSafeInteger(Math.ceil(retry)) ? Math.ceil(retry) : 0;
      if (attempt === 2 || retryDelay > 30000) {
        await response?.body?.cancel().catch(() => undefined);
        throw new SoracomProviderError(
          code,
          retryDelay,
          transportDetail ?? `${stage}_http_${response?.status ?? 0}`,
        );
      }
      await response?.body?.cancel().catch(() => undefined);
      await this.sleep(
        Math.max(Number.isFinite(retry) ? retry : 0, 250 * 2 ** attempt) +
          Math.floor(this.random() * 250),
      );
    }
    throw new SoracomProviderError('provider_unavailable');
  }
  private async authenticate() {
    if (!this.options.authKeyId || !this.options.authKey)
      throw new SoracomProviderError('missing_credentials');
    const response = await this.call(
      '/auth',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authKeyId: this.options.authKeyId,
          authKey: this.options.authKey,
          tokenTimeoutSeconds: TOKEN_TTL,
        }),
      },
      'auth',
    );
    if (!response.ok)
      throw new SoracomProviderError(
        response.status === 403 ? 'permission_denied' : 'authentication_failed',
        0,
        await diagnostic('auth', response),
      );
    const body = await readBoundedJson(response, MAX_BODY);
    if (
      !object(body) ||
      typeof body.apiKey !== 'string' ||
      !body.apiKey ||
      body.apiKey.length > 4096 ||
      typeof body.token !== 'string' ||
      !body.token ||
      body.token.length > 8192
    )
      throw invalid();
    this.credentials = {
      apiKey: body.apiKey,
      token: body.token,
      expiresAt: this.now() + TOKEN_TTL * 1000,
    };
  }
  private async request(path: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.credentials || this.credentials.expiresAt <= this.now() + 30000)
        await this.authenticate();
      const auth = this.credentials!;
      const response = await this.call(
        path,
        {
          headers: { 'X-Soracom-API-Key': auth.apiKey, 'X-Soracom-Token': auth.token },
        },
        'stats',
      );
      if (response.status === 401) {
        this.credentials = null;
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      if (response.status === 403)
        throw new SoracomProviderError('permission_denied', 0, await diagnostic('stats', response));
      if (!response.ok)
        throw new SoracomProviderError(
          'provider_unavailable',
          0,
          await diagnostic('stats', response),
        );
      // The pinned stats OpenAPI operation has no pagination parameters.
      if (response.headers.get('X-Soracom-Next-Key')) throw invalid();
      const data = await readBoundedJson(response, MAX_BODY);
      if (data === null) throw invalid();
      return data;
    }
    throw new SoracomProviderError('authentication_failed');
  }
}

async function diagnostic(stage: 'auth' | 'stats', response: Response) {
  const base = `${stage}_http_${response.status}`;
  const body = await readBoundedJson(response, 2048);
  if (!object(body)) return base;
  const candidate = body.code;
  return typeof candidate === 'string' &&
    candidate.length <= 12 &&
    /^[A-Z]{3,8}[0-9]{4}$/.test(candidate)
    ? `${base}_${candidate}`
    : base;
}
export function createSoracomProvider(options: SoracomProviderOptions): SoracomProvider {
  return new SoracomProvider(options);
}
