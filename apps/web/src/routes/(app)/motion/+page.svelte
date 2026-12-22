<script lang="ts">
  import MetricChart from '$lib/MetricChart.svelte';
  import { dynamicRms, motionChartRows } from '$lib/motion';
  import { powerModeLabel } from '$lib/power-mode';
  let { data } = $props();
  const latest = $derived(data.latest?.data);
  const latestPowerMode = $derived(data.latestHealth?.data?.power?.effective_mode);
  const formatTime = (value: number | null | undefined) =>
    value == null
      ? '時刻未取得'
      : new Intl.DateTimeFormat('ja-JP', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'Asia/Tokyo',
        }).format(value) + ' JST';
  const axis = (value: number | null | undefined, scale = 1) =>
    value == null || !Number.isFinite(value) ? '—' : (value * scale).toFixed(2);
  const summaryRows = $derived(motionChartRows(data.summaries));
  const latestRms = $derived(data.latest ? dynamicRms(data.latest) : null);
  let extraEvents = $state<any[]>([]);
  let eventCursor = $state<string | null>(null);
  let eventLoading = $state(false);
  let eventError = $state('');
  let eventRangeKey = $state('');
  const events = $derived([...(data.events ?? []), ...extraEvents]);
  const unsyncedEvents = $derived(data.unsyncedEvents ?? []);
  const recentTimed = $derived(
    data.summaries.filter((record: any) => typeof record.observed_at_ms === 'number').slice(0, 20),
  );
  const timeQuality: Record<string, string> = {
    gnss: 'GNSS',
    network: 'ネットワーク',
    estimated: '推定',
    unknown: '未同期',
  };
  const motionStates: Record<string, string> = {
    moving: '移動中',
    stationary: '静止中',
    unknown: '未判定',
  };
  const movementModes: Record<string, string> = {
    stationary: '静止',
    walking: '徒歩',
    road_vehicle: '車両',
    rail: '鉄道',
    other: 'その他',
    unknown: '未判定',
  };
  const qualityStates: Record<string, string> = {
    ok: '正常',
    partial: '一部欠測',
    unsupported: '非対応',
    error: 'エラー',
  };
  const eventNames: Record<string, string> = {
    motion_started: '移動開始候補',
    stationary_candidate: '静止候補',
    high_accel: '高加速度候補',
  };
  const eventDescriptions: Record<string, string> = {
    motion_started:
      'センサーの有効な5秒窓で動的RMSがしきい値以上、または新しいGNSS速度が条件を満たしました。',
    stationary_candidate:
      '静かなセンサー窓が60秒以上続き、新しいGNSS速度も静止条件を満たしました。',
    high_accel:
      '5秒のサンプル窓で加速度ピークが2 g以上でした。連続監視による衝撃検出ではありません。',
  };
  const eventWindow = (record: any) => {
    const start = record.data?.start_monotonic_ms;
    const end = record.data?.end_monotonic_ms;
    return typeof start === 'number' && typeof end === 'number' && end >= start
      ? `${Math.round((end - start) / 100) / 10}秒窓 · 起動後 ${Math.floor(start / 1000)}–${Math.floor(end / 1000)}秒`
      : '';
  };
  $effect(() => {
    const key = `${data.device?.id ?? ''}:${data.eventRange?.from ?? ''}:${data.eventRange?.to ?? ''}`;
    if (eventRangeKey === key) return;
    eventRangeKey = key;
    extraEvents = [];
    eventCursor = data.eventsNextCursor ?? null;
    eventError = '';
  });
  async function loadMoreEvents() {
    if (!eventCursor || eventLoading || !data.device || !data.eventRange) return;
    eventLoading = true;
    eventError = '';
    try {
      const query = new URLSearchParams({
        from: String(data.eventRange.from),
        to: String(data.eventRange.to),
        limit: '1000',
        order: 'desc',
        cursor: eventCursor,
      });
      const response = await fetch(
        `/api/devices/${encodeURIComponent(data.device.id)}/motion/events?${query}`,
      );
      if (!response.ok) throw new Error('イベント履歴を読み込めませんでした。');
      const page = await response.json();
      extraEvents = [...extraEvents, ...(page.records ?? [])];
      eventCursor = page.next_cursor ?? null;
    } catch (error) {
      eventError = String(error).replace(/^Error: /, '');
    } finally {
      eventLoading = false;
    }
  }
</script>

<section class="intro">
  <div>
    <p class="muted">{data.device?.name ?? 'デバイス'} · Motion Data</p>
    <h2>モーション</h2>
  </div>
  <span class="outline">センサーの観測</span>
</section>

{#if !data.enabled}
  <section class="panel motion-notice" role="status">
    <h3>モーション記録はまだ有効ではありません</h3>
    <p>端末の対応状況は未確認です。観測データを受信するまで、値や移動状態は表示しません。</p>
  </section>
{:else}
  {@const summary = latest}
  <section class="motion-grid">
    <article class="panel motion-state">
      <span class="metric-label">動作状態</span>
      {#if latestPowerMode}
        <strong>{powerModeLabel(latestPowerMode)}</strong>
        <small>省電力制御 · {formatTime(data.latestHealth?.observed_at_ms)}</small>
        <p>センサー・GNSS判定: {motionStates[summary?.motion_state ?? 'unknown'] ?? '未判定'}</p>
      {:else}
        <strong>{motionStates[summary?.motion_state ?? 'unknown'] ?? '未判定'}</strong>
        <p>センサー・GNSS判定</p>
      {/if}
      <small>モーション観測 · {formatTime(data.latest?.observed_at_ms)}</small>
      {#if summary?.motion_state === 'unknown'}
        <small>静止の確定判定には静かなセンサー観測と新しいGNSS速度が必要です。</small>
      {/if}
      {#if summary?.movement_mode && summary.movement_mode !== 'unknown'}
        <p>移動手段: {movementModes[summary.movement_mode] ?? '未判定'}</p>
      {/if}
    </article>
    <article class="panel motion-state">
      <span class="metric-label">観測品質</span>
      <strong>{qualityStates[summary?.status] ?? '観測なし'}</strong>
      <p>{summary?.quality_flags?.length ? summary.quality_flags.join(' · ') : '品質フラグなし'}</p>
      <small>
        アルゴリズム {summary?.algorithm_version ?? '—'} · frame {summary?.frame_id ?? '—'}
      </small>
    </article>
  </section>
  {#if data.movementEstimate}
    <section class="panel movement-estimate" aria-live="polite">
      <div>
        <span class="metric-label">移動手段（参考推定）</span>
        <strong>{movementModes[data.movementEstimate.mode] ?? '未判定'}</strong>
        <p>{data.movementEstimate.reason}</p>
        {#if data.movementEstimate.evidence?.length}
          <small>{data.movementEstimate.evidence.join(' · ')}</small>
        {/if}
      </div>
      <small>判定基準時刻: {formatTime(data.movementEstimate.as_of_ms)}</small>
      <p class="muted">
        GNSS速度と端末モーション窓からの暫定ヒューリスティックです。道路車両と鉄道は識別しません。
      </p>
    </section>
  {/if}
  <section class="motion-grid motion-sensors">
    <article class="panel">
      <div class="panel-head">
        <div>
          <h3>加速度</h3>
          <p>軸平均 · m/s²</p>
        </div>
      </div>
      <div class="axis-values">
        <span>X <b>{axis(summary?.accel_mps2?.mean?.[0])}</b></span><span>
          Y <b>{axis(summary?.accel_mps2?.mean?.[1])}</b>
        </span><span>Z <b>{axis(summary?.accel_mps2?.mean?.[2])}</b></span>
      </div>
      <p class="sample-meta">
        {summary?.sample_counts?.accel ?? '—'} samples · ODR {summary?.actual_odr_hz?.accel ?? '—'} Hz
      </p>
      <p>
        動的RMS <strong>{axis(latestRms)}</strong> m/s² · 最大ノルム
        <strong>{axis(summary?.accel_mps2?.norm_peak)}</strong> m/s²
      </p>
    </article>
    <article class="panel">
      <div class="panel-head">
        <div>
          <h3>角速度</h3>
          <p>軸平均 · °/s</p>
        </div>
      </div>
      {#if summary?.sensor_ids?.gyro === 'unsupported'}
        <p class="muted">現行ファームウェアでは未計測です。</p>
      {:else}
        <div class="axis-values">
          <span>X <b>{axis(summary?.gyro_rad_s?.mean?.[0], 180 / Math.PI)}</b></span><span>
            Y <b>{axis(summary?.gyro_rad_s?.mean?.[1], 180 / Math.PI)}</b>
          </span><span>Z <b>{axis(summary?.gyro_rad_s?.mean?.[2], 180 / Math.PI)}</b></span>
        </div>
        <p class="sample-meta">
          {summary?.sample_counts?.gyro ?? '—'} samples · ODR {summary?.actual_odr_hz?.gyro ?? '—'} Hz
        </p>
        <p>最大ノルム <strong>{axis(summary?.gyro_rad_s?.norm_peak, 180 / Math.PI)}</strong> °/s</p>
      {/if}
    </article>
    <article class="panel">
      <div class="panel-head">
        <div>
          <h3>磁場</h3>
          <p>軸平均 · µT</p>
        </div>
      </div>
      {#if summary?.sensor_ids?.mag === 'unsupported'}
        <p class="muted">現行ファームウェアでは未計測です。</p>
      {:else}
        <div class="axis-values">
          <span>X <b>{axis(summary?.mag_ut?.mean?.[0])}</b></span><span>
            Y <b>{axis(summary?.mag_ut?.mean?.[1])}</b>
          </span><span>Z <b>{axis(summary?.mag_ut?.mean?.[2])}</b></span>
        </div>
        <p class="sample-meta">
          {summary?.sample_counts?.mag ?? '—'} samples · ODR {summary?.actual_odr_hz?.mag ?? '—'} Hz
        </p>
        <p>平均ノルム <strong>{axis(summary?.mag_ut?.norm_mean)}</strong> µT</p>
      {/if}
    </article>
  </section>
  <section class="panel motion-history">
    <div class="period-control">
      <span>表示期間</span>
      <a
        href={`?device=${encodeURIComponent(data.device?.id ?? '')}&days=7`}
        aria-current={data.days === 7 ? 'page' : undefined}
      >
        7日
      </a>
      <a
        href={`?device=${encodeURIComponent(data.device?.id ?? '')}&days=30`}
        aria-current={data.days === 30 ? 'page' : undefined}
      >
        30日
      </a>
      <small>{data.summaries.length}件</small>
    </div>
    <div class="time-counts" aria-label="記録時刻の内訳">
      <span>
        <strong>{data.motionHistoryAvailable ? summaryRows.length : '—'}</strong>件
        観測時刻あり（選択期間・最大1,000件）
      </span>
      <span>
        <strong>{data.unknownTimeAvailable ? (data.unsynced?.length ?? 0) : '—'}</strong>件
        観測時刻なし（全期間・最大500件）
      </span>
    </div>
    <p class="chart-note">
      観測時刻ありの記録はグラフと履歴表で確認できます。未同期の記録は受信時刻と起動後の経過時間を表示します。
    </p>
    <div class="panel-head">
      <div>
        <h3>加速度・振動の推移</h3>
        <p>記録時刻順 · 最大1,000件 · m/s²</p>
      </div>
    </div>
    {#if summaryRows.length}
      {#key `${data.device?.id}-${data.days}-${summaryRows.length}-${summaryRows[0]?.observed_at_ms}-${summaryRows.at(-1)?.observed_at_ms}`}
        <h4>動的RMS</h4>
        {#if summaryRows.some((row) => row.data.dynamic_rms != null)}
          <MetricChart rows={summaryRows} metric="dynamic_rms" unit="m/s²" />
        {:else}<p class="empty">動的RMSの測定値はありません。</p>{/if}
        <div class="secondary-charts">
          <div>
            <h4>軸平均加速度</h4>
            {#if summaryRows.some((row) => row.data.accel_x != null || row.data.accel_y != null || row.data.accel_z != null)}<MetricChart
                rows={summaryRows}
                metric="accel_x"
                unit="m/s²"
                series={[
                  { metric: 'accel_x', title: 'X', color: 'var(--glk-track)' },
                  { metric: 'accel_y', title: 'Y', color: 'var(--glk-temp)' },
                  { metric: 'accel_z', title: 'Z', color: 'var(--glk-humidity)' },
                ]}
              />{:else}<p class="empty">軸平均の測定値はありません。</p>{/if}
          </div>
          <div>
            <h4>最大加速度ノルム</h4>
            {#if summaryRows.some((row) => row.data.norm_peak != null)}<MetricChart
                rows={summaryRows}
                metric="norm_peak"
                unit="m/s²"
              />{:else}<p class="empty">最大ノルムの測定値はありません。</p>{/if}
          </div>
        </div>
      {/key}
      <p class="chart-note">
        動的RMSの端末記録がない場合は各軸の実測分散から算出しています（√(X分散 + Y分散 + Z分散)）。
      </p>
      <h4>最近のモーション記録（最大20件）</h4>
      <div class="table-wrap">
        <table class="recent-records">
          <thead>
            <tr>
              <th>端末観測時刻</th><th>時刻品質</th><th>X / Y / Z 平均 (m/s²)</th><th>
                動的RMS
              </th><th> 最大ノルム </th><th>サンプル</th>
            </tr>
          </thead>
          <tbody>
            {#each recentTimed as record (record.id)}
              <tr>
                <td>{formatTime(record.observed_at_ms)}</td>
                <td>{timeQuality[record.time_quality] ?? '未取得'}</td>
                <td>
                  {axis(record.data?.accel_mps2?.mean?.[0])} / {axis(
                    record.data?.accel_mps2?.mean?.[1],
                  )} / {axis(record.data?.accel_mps2?.mean?.[2])}
                </td>
                <td>{axis(dynamicRms(record))}</td>
                <td>{axis(record.data?.accel_mps2?.norm_peak)}</td>
                <td>
                  {record.data?.sample_counts?.accel ?? '—'}
                </td>
              </tr>
            {:else}<tr><td colspan="6">観測時刻つきの記録はありません。</td></tr>{/each}
          </tbody>
        </table>
      </div>
    {:else}<p class="empty">
        {data.motionHistoryAvailable
          ? 'モーション集計はまだありません。'
          : 'モーション履歴を取得できませんでした。'}
      </p>{/if}
    {#if data.unsynced?.length}
      <details class="unsynced-details">
        <summary>観測時刻なしの記録 {data.unsynced.length}件（受信時刻順・最大500件取得）</summary>
        <p>これらは受信時刻のみ分かっています。記録時刻を推定してグラフや表には混ぜていません。</p>
        <ol class="motion-events">
          {#each data.unsynced as record (record.id)}<li>
              <strong>{record.data?.motion_state ?? '集計記録'}</strong>
              <span>受信 {formatTime(record.received_at_ms)}</span>
              <small>
                frame {record.data?.frame_id ?? '—'} · 起動後 {typeof record.monotonic_ms ===
                'number'
                  ? `${Math.floor(record.monotonic_ms / 1000)}秒`
                  : '—'} · {record.data?.sample_counts?.accel ?? '—'} samples
              </small>
            </li>{/each}
        </ol>
      </details>
    {:else}
      <p class="chart-note">
        {data.unknownTimeAvailable
          ? '観測時刻なしの記録はありません。'
          : '観測時刻なしの記録を取得できませんでした。'}
      </p>
    {/if}
  </section>
  <section class="panel motion-history">
    <div class="panel-head">
      <div>
        <h3>イベント</h3>
        <p>観測時刻あり：直近7日間 · {events.length} 件を表示</p>
      </div>
    </div>
    <p class="chart-note">
      イベントはセンサー観測窓から得た候補です。高加速度はサンプル窓のピークで、連続衝撃検出を意味しません。
    </p>
    {#if events.length}<ol class="motion-events">
        {#each events as record (record.id)}<li>
            <strong>
              {eventNames[record.data?.event_type] ?? record.data?.event_type ?? '不明なイベント'}
            </strong><span>
              {formatTime(record.observed_at_ms)}
            </span><small>
              {eventDescriptions[record.data?.event_type] ?? ''}
              {#if eventWindow(record)}<br />{eventWindow(record)}{/if}
              {#if record.data?.peak_accel_mps2 != null}<br />ピーク {axis(
                  record.data.peak_accel_mps2,
                )} m/s²{/if}
              {#if record.data?.threshold_mps2 != null}
                · しきい値 {axis(record.data.threshold_mps2)} m/s²{/if}
              {#if record.data?.quality_flags?.length}<br />品質：{record.data.quality_flags.join(
                  ' · ',
                )}{/if}
              · {record.data?.algorithm_version ?? 'アルゴリズム不明'}
            </small>
          </li>{/each}
      </ol>{:else}<p class="empty">観測時刻つきのイベント記録はありません。</p>{/if}
    {#if eventCursor}
      <button class="outline" type="button" onclick={loadMoreEvents} disabled={eventLoading}>
        {eventLoading ? '読み込み中…' : 'さらにイベントを読み込む'}
      </button>
    {/if}
    {#if eventError}<p class="chart-note" role="status">{eventError}</p>{/if}
    {#if unsyncedEvents.length}
      <details class="unsynced-details">
        <summary>観測時刻なしのイベント {unsyncedEvents.length}件（受信時刻順）</summary>
        <p>観測時刻を推定していません。受信時刻と起動後の相対時間を分けて表示します。</p>
        <ol class="motion-events">
          {#each unsyncedEvents as record (record.id)}<li>
              <strong>
                {eventNames[record.data?.event_type] ?? record.data?.event_type ?? '不明なイベント'}
              </strong>
              <span>受信 {formatTime(record.received_at_ms)}</span>
              <small>
                {eventDescriptions[record.data?.event_type] ?? ''}
                {#if eventWindow(record)}<br />{eventWindow(record)}{/if}
                {#if record.data?.peak_accel_mps2 != null}<br />ピーク {axis(
                    record.data.peak_accel_mps2,
                  )} m/s²{/if}
                {#if record.data?.quality_flags?.length}<br />品質：{record.data.quality_flags.join(
                    ' · ',
                  )}{/if}
                · {record.data?.algorithm_version ?? 'アルゴリズム不明'}
              </small>
            </li>{/each}
        </ol>
      </details>
    {:else if data.unsyncedEventsAvailable === false}
      <p class="chart-note">観測時刻なしのイベントを取得できませんでした。</p>
    {:else}
      <p class="chart-note">観測時刻なしのイベントはありません。</p>
    {/if}
  </section>
{/if}

<p class="motion-footnote">
  未取得値は — で表示します。別センサーの観測時刻を同期済みとして扱いません。
</p>

<style>
  .motion-notice {
    max-width: 720px;
  }
  .period-control {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    min-width: 0;
    gap: 12px;
    margin-bottom: 10px;
    color: var(--glk-muted);
    font-size: 13px;
  }
  .period-control a {
    padding: 5px 10px;
    border: 1px solid var(--glk-border);
    border-radius: 999px;
    color: var(--glk-text);
    text-decoration: none;
  }
  .period-control a[aria-current='page'] {
    color: white;
    background: var(--glk-track);
    border-color: var(--glk-track);
  }
  .period-control small {
    margin-left: auto;
  }
  .secondary-charts {
    display: grid;
    min-width: 0;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px;
    margin-top: 12px;
  }
  .secondary-charts h4 {
    margin: 8px 0;
  }
  .secondary-charts > div {
    min-width: 0;
  }
  .time-counts {
    display: flex;
    gap: 20px;
    flex-wrap: wrap;
    margin: 8px 0;
  }
  .time-counts span {
    padding: 8px 12px;
    border-radius: 10px;
    background: var(--glk-sunken);
    color: var(--glk-muted);
    font-size: 13px;
  }
  .time-counts strong {
    color: var(--glk-text);
    font-size: 18px;
    margin-right: 4px;
  }
  .chart-note {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .unsynced-details {
    margin-top: 18px;
    border-top: 1px solid var(--glk-border);
    padding-top: 12px;
  }
  .unsynced-details summary {
    cursor: pointer;
    font-weight: 600;
  }
  .unsynced-details > p {
    color: var(--glk-muted);
    font-size: 13px;
  }
  .recent-records td:nth-child(n + 3) {
    font-variant-numeric: tabular-nums;
  }
  .motion-notice p,
  .motion-state p,
  .motion-history .panel-head p {
    color: var(--glk-muted);
  }
  .motion-grid {
    display: grid;
    min-width: 0;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    margin-bottom: 16px;
  }
  .motion-history + .motion-history {
    margin-top: 16px;
  }
  .motion-sensors {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .motion-state {
    display: grid;
    min-width: 0;
    gap: 8px;
  }
  .motion-state p,
  .motion-state small {
    overflow-wrap: anywhere;
  }
  .motion-state strong {
    font-size: 28px;
  }
  .motion-state p,
  .motion-state small {
    margin: 0;
  }
  .motion-state small,
  .sample-meta,
  .motion-footnote {
    color: var(--glk-muted);
  }
  .movement-estimate {
    display: grid;
    gap: 8px;
    margin-bottom: 16px;
  }
  .movement-estimate strong {
    display: block;
    font-size: 24px;
    margin-top: 4px;
  }
  .movement-estimate p,
  .movement-estimate small {
    margin: 4px 0 0;
  }
  .movement-estimate small {
    color: var(--glk-muted);
  }
  .axis-values {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-variant-numeric: tabular-nums;
  }
  .axis-values b {
    display: block;
  }
  .motion-events {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .motion-events li {
    display: grid;
    min-width: 0;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 6px 16px;
    padding: 16px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .motion-events li:last-child {
    border-bottom: 0;
  }
  .motion-events small {
    grid-column: 1 / -1;
    color: var(--glk-muted);
  }
  .motion-footnote {
    font-size: 12px;
    margin-top: 12px;
  }
  @media (max-width: 900px) {
    .motion-sensors {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 600px) {
    .motion-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .secondary-charts {
      grid-template-columns: minmax(0, 1fr);
    }
    .motion-events li {
      grid-template-columns: minmax(0, 1fr);
    }
    .period-control small {
      flex: 1 1 100%;
      margin-left: 0;
    }
  }
</style>
