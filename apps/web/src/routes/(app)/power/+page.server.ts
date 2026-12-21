import type { PageServerLoad } from './$types';

const rangeHours = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30 } as const;

export const load: PageServerLoad = async ({ fetch, url }) => {
  const selectedRange = url.searchParams.get('range');
  const period =
    selectedRange && Object.hasOwn(rangeHours, selectedRange)
      ? (selectedRange as keyof typeof rangeHours)
      : '24h';
  const now = Date.now();
  const resolution = period === '30d' ? 'day' : 'hour';
  const bucketMs = resolution === 'day' ? 24 * 60 * 60_000 : 60 * 60_000;
  const to = Math.floor(now / bucketMs) * bucketMs;
  const from = to - rangeHours[period] * 60 * 60_000;
  try {
    const devicesResponse = await fetch('/api/devices');
    if (!devicesResponse.ok)
      return {
        device: null,
        records: [],
        recentRecords: [],
        events: [],
        estimate: null,
        supported: false,
        period,
        recentTruncated: false,
        eventTruncated: false,
      };
    const { devices = [] } = (await devicesResponse.json()) as {
      devices: Array<{ id: string; name?: string }>;
    };
    const device =
      devices.find((item) => item.id === url.searchParams.get('device')) ?? devices[0] ?? null;
    if (!device)
      return {
        device: null,
        records: [],
        recentRecords: [],
        events: [],
        estimate: null,
        supported: false,
        period,
        recentTruncated: false,
        eventTruncated: false,
      };

    const base = `/api/devices/${encodeURIComponent(device.id)}`;
    const [summaryResponse, capabilitiesResponse] = await Promise.all([
      fetch(`${base}/summary`),
      fetch(`${base}/capabilities`),
    ]);
    const summary = summaryResponse.ok ? await summaryResponse.json() : null;
    const capabilities = capabilitiesResponse.ok ? await capabilitiesResponse.json() : null;
    const supported = capabilities?.power_telemetry_enabled === true;
    if (!supported)
      return {
        device,
        summary,
        records: [],
        recentRecords: [],
        events: [],
        estimate: null,
        supported,
        period,
        recentTruncated: false,
        eventTruncated: false,
      };

    const query = `from=${from}&to=${to}&limit=1000`;
    const recentFrom = now - 24 * 60 * 60_000;
    const modeResolution = period === '24h' ? '5min' : resolution;
    const [historyResponse, modeResponse, recentResponse, eventResponse, estimateResponse] =
      await Promise.all([
        fetch(`${base}/power?resolution=${resolution}&${query}`),
        fetch(`${base}/power/modes?resolution=${modeResolution}&from=${from}&to=${to}`).catch(
          () => null,
        ),
        fetch(`${base}/power?resolution=raw&from=${recentFrom}&to=${now}&limit=1000`),
        fetch(`${base}/power/events?${query}`),
        fetch(`${base}/power/estimate?from=${now - 12 * 60 * 60_000}&to=${now}&reserve_soc_pct=5`),
      ]);
    const history = historyResponse.ok
      ? ((await historyResponse.json()) as { records?: unknown[] })
      : null;
    const modeHistory = modeResponse?.ok
      ? ((await modeResponse.json().catch(() => null)) as {
          records?: Array<{
            bucket_ms: number;
            mode_counts: Record<string, number>;
            sample_count: number;
          }>;
          bucket_ms?: number;
        } | null)
      : null;
    const recent = recentResponse.ok
      ? ((await recentResponse.json()) as { records?: unknown[]; next_cursor?: string | null })
      : null;
    const eventPage = eventResponse.ok
      ? ((await eventResponse.json()) as { records?: unknown[]; next_cursor?: string | null })
      : null;
    const recentRecords = [...(recent?.records ?? [])];
    let recentCursor = recent?.next_cursor ?? null;
    let recentPages = 1;
    while (recentCursor && recentPages < 5) {
      const response = await fetch(
        `${base}/power?resolution=raw&from=${recentFrom}&to=${now}&limit=1000&cursor=${encodeURIComponent(recentCursor)}`,
      );
      if (!response.ok) break;
      const page = (await response.json()) as {
        records?: unknown[];
        next_cursor?: string | null;
      };
      recentRecords.push(...(page.records ?? []));
      recentCursor = page.next_cursor ?? null;
      recentPages += 1;
    }
    return {
      device,
      summary,
      records: history?.records ?? [],
      modeRecords: modeHistory?.records ?? [],
      modeBucketMs: modeHistory?.bucket_ms ?? (period === '24h' ? 5 * 60_000 : bucketMs),
      modeHistoryAvailable: modeHistory !== null,
      recentRecords,
      events: eventPage?.records ?? [],
      estimate: estimateResponse.ok ? await estimateResponse.json() : null,
      supported,
      period,
      recentTruncated: Boolean(recentCursor),
      eventTruncated: Boolean(eventPage?.next_cursor),
      from,
      to,
    };
  } catch {
    return {
      device: null,
      records: [],
      recentRecords: [],
      events: [],
      estimate: null,
      supported: false,
      period,
      recentTruncated: false,
      eventTruncated: false,
    };
  }
};
