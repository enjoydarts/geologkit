<script lang="ts">
  import MetricChart from '$lib/MetricChart.svelte';
  let { data } = $props();
  const latest = $derived(data.latest?.data);
  const formatTime = (value: number | null | undefined) =>
    value == null
      ? '時刻未取得'
      : new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(value);
  const axis = (value: number | null | undefined, scale = 1) =>
    value == null || !Number.isFinite(value) ? '—' : (value * scale).toFixed(2);
  const summaryRows = $derived(
    data.summaries.map((record: any) => ({
      observed_at_ms: record.observed_at_ms,
      data: { dynamic_rms: record.data?.accel_mps2?.dynamic_rms ?? null },
    })),
  );
  const events = $derived([...data.events].reverse());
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
      <strong>{summary?.motion_state ?? 'unknown'}</strong>
      <p>{summary?.movement_mode ?? '移動手段は未判定'}</p>
      <small>{formatTime(data.latest?.observed_at_ms)}</small>
    </article>
    <article class="panel motion-state">
      <span class="metric-label">観測品質</span>
      <strong>{summary?.status ?? '観測なし'}</strong>
      <p>{summary?.quality_flags?.length ? summary.quality_flags.join(' · ') : '品質フラグなし'}</p>
      <small>
        アルゴリズム {summary?.algorithm_version ?? '—'} · frame {summary?.frame_id ?? '—'}
      </small>
    </article>
  </section>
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
        動的RMS <strong>{axis(summary?.accel_mps2?.dynamic_rms)}</strong> m/s² · 最大ノルム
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
      <div class="axis-values">
        <span>X <b>{axis(summary?.gyro_rad_s?.mean?.[0], 180 / Math.PI)}</b></span><span>
          Y <b>{axis(summary?.gyro_rad_s?.mean?.[1], 180 / Math.PI)}</b>
        </span><span>Z <b>{axis(summary?.gyro_rad_s?.mean?.[2], 180 / Math.PI)}</b></span>
      </div>
      <p class="sample-meta">
        {summary?.sample_counts?.gyro ?? '—'} samples · ODR {summary?.actual_odr_hz?.gyro ?? '—'} Hz
      </p>
      <p>最大ノルム <strong>{axis(summary?.gyro_rad_s?.norm_peak, 180 / Math.PI)}</strong> °/s</p>
    </article>
    <article class="panel">
      <div class="panel-head">
        <div>
          <h3>磁場</h3>
          <p>軸平均 · µT</p>
        </div>
      </div>
      <div class="axis-values">
        <span>X <b>{axis(summary?.mag_ut?.mean?.[0])}</b></span><span>
          Y <b>{axis(summary?.mag_ut?.mean?.[1])}</b>
        </span><span>Z <b>{axis(summary?.mag_ut?.mean?.[2])}</b></span>
      </div>
      <p class="sample-meta">
        {summary?.sample_counts?.mag ?? '—'} samples · ODR {summary?.actual_odr_hz?.mag ?? '—'} Hz
      </p>
      <p>平均ノルム <strong>{axis(summary?.mag_ut?.norm_mean)}</strong> µT</p>
    </article>
  </section>
  <section class="panel motion-history">
    <div class="panel-head">
      <div>
        <h3>動的加速度</h3>
        <p>{data.summaries.length} 観測窓 · m/s²</p>
      </div>
    </div>
    {#if summaryRows.length}<MetricChart
        rows={summaryRows}
        metric="dynamic_rms"
        unit="m/s²"
      />{:else}<p class="empty">モーション集計はまだありません。</p>{/if}
    {#if data.unsynced?.length}
      <h4>受信済み・観測時刻未同期</h4>
      <p>受信時刻順に表示します。観測時刻は不明のまま保持します。</p>
      <ol class="motion-events">
        {#each data.unsynced as record (record.id)}<li>
            <strong>{record.data?.motion_state ?? '集計記録'}</strong>
            <span>受信 {formatTime(record.received_at_ms)} · 観測時刻未同期</span>
            <small>
              frame {record.data?.frame_id ?? '—'} · {record.data?.sample_counts?.accel ?? '—'} samples
            </small>
          </li>{/each}
      </ol>
    {/if}
  </section>
  <section class="panel motion-history">
    <div class="panel-head">
      <div>
        <h3>イベント</h3>
        <p>{data.events.length} 件</p>
      </div>
    </div>
    {#if events.length}<ol class="motion-events">
        {#each events as record (record.id)}<li>
            <strong>{record.data?.event_type ?? '不明なイベント'}</strong><span>
              {formatTime(record.observed_at_ms)}
            </span><small>{record.data?.quality_flags?.join(' · ') ?? ''}</small>
          </li>{/each}
      </ol>{:else}<p class="empty">イベント記録はありません。</p>{/if}
  </section>
{/if}

<p class="motion-footnote">
  未取得値は — で表示します。別センサーの観測時刻を同期済みとして扱いません。
</p>

<style>
  .motion-notice {
    max-width: 720px;
  }
  .motion-notice p,
  .motion-state p,
  .motion-history .panel-head p {
    color: var(--glk-muted);
  }
  .motion-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    margin-bottom: 16px;
  }
  .motion-sensors {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .motion-state {
    display: grid;
    gap: 8px;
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
    grid-template-columns: 1fr auto;
    padding: 12px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .motion-events small {
    color: var(--glk-muted);
  }
  .motion-footnote {
    font-size: 12px;
  }
  @media (max-width: 900px) {
    .motion-sensors {
      grid-template-columns: 1fr;
    }
  }
  @media (max-width: 600px) {
    .motion-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
