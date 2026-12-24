<script lang="ts">
  import { goto } from '$app/navigation';
  import MetricChart from '$lib/MetricChart.svelte';
  import { simulateBatteryRuntime } from '$lib/power-simulation';
  import { powerModeLabel } from '$lib/power-mode';
  import type { LocationRecord } from '$lib/track';

  type Rollup = {
    bucket_ms: number;
    soc_pct?: { count: number; min: number; max: number; average: number } | null;
    battery_pct?: { count: number; min: number; max: number; average: number } | null;
    battery_mv?: { count: number; min: number; max: number; average: number } | null;
    battery_current_ma?: { count: number; min: number; max: number; average: number } | null;
  };
  type HealthRecord = LocationRecord & {
    received_at_ms?: number;
    data: LocationRecord['data'] & {
      battery_pct?: number | null;
      battery_mv?: number | null;
      charging?: boolean;
      power?: Record<string, any>;
    };
  };

  let { data } = $props();
  let movingHours = $state('8');
  let stationaryHours = $state('16');
  let movingCurrent = $state('');
  let stationaryCurrent = $state('');
  let capacityRate = $state('90');
  const periods = [
    { id: '24h', label: '24時間', step: 60 * 60_000 },
    { id: '7d', label: '7日', step: 60 * 60_000 },
    { id: '30d', label: '30日', step: 24 * 60 * 60_000 },
  ] as const;
  const period = $derived(periods.find((item) => item.id === data.period) ?? periods[0]);
  const rollups = $derived((data.records ?? []) as Rollup[]);
  const modeHistory = $derived.by(() => {
    const bucketMs = data.modeBucketMs;
    if (typeof bucketMs !== 'number' || bucketMs <= 0) return [];
    const counts = new Map((data.modeRecords ?? []).map((item) => [item.bucket_ms, item]));
    const buckets = [];
    for (let time = data.from ?? 0; time < (data.to ?? 0); time += bucketMs) {
      const row = counts.get(time);
      buckets.push({
        from: time,
        to: time + bucketMs,
        counts: row?.mode_counts ?? null,
        samples: row?.sample_count ?? 0,
      });
    }
    return buckets;
  });
  let selectedModeBucket = $state<number | null>(null);
  const selectedModeIndex = $derived.by(() => {
    const index = modeHistory.findIndex((item) => item.from === selectedModeBucket);
    return index < 0 ? modeHistory.findLastIndex((item) => item.samples > 0) : index;
  });
  const selectedMode = $derived(modeHistory[selectedModeIndex]);
  const modeLegend = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const segment of modeHistory)
      for (const [mode, count] of Object.entries(segment.counts ?? {}))
        counts.set(mode, (counts.get(mode) ?? 0) + count);
    const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
    return [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([mode, count]) => ({ mode, count, share: total ? count / total : 0 }));
  });
  const chartRows = $derived.by(() => {
    const byTime = new Map(rollups.map((row) => [row.bucket_ms, row]));
    const rows = [];
    for (let time = data.from ?? 0; time < (data.to ?? 0); time += period.step) {
      const row = byTime.get(time);
      rows.push({
        observed_at_ms: time,
        data: {
          battery_pct: row?.soc_pct?.average ?? row?.battery_pct?.average ?? null,
          battery_v: row?.battery_mv?.average == null ? null : row.battery_mv.average / 1000,
          battery_current_ma: row?.battery_current_ma?.average ?? null,
        },
      });
    }
    return rows;
  });
  const recentRecords = $derived((data.recentRecords ?? []) as HealthRecord[]);
  const latestRecord = $derived(recentRecords.at(-1));
  const latestHealth = $derived(data.summary?.health?.data ?? latestRecord?.data ?? {});
  const latestPower = $derived(latestHealth.power ?? {});
  const current = $derived(data.estimate?.current ?? null);
  const estimate = $derived(data.estimate?.estimate ?? null);
  const soc = $derived(current?.soc_pct ?? latestPower.soc_pct ?? latestHealth.battery_pct ?? null);
  const voltageMv = $derived(latestHealth.battery_mv ?? null);
  const pmicSampling = $derived(latestPower.pmic_sampling ?? null);
  const currentMa = $derived(
    latestPower.battery_current_ma ??
      (pmicSampling?.method === 'battery_trapezoidal_v1'
        ? pmicSampling.estimated_current_ma
        : null),
  );
  const batteryTemp = $derived(latestPower.battery_temp_c ?? null);
  const source = $derived(current?.power_source ?? latestPower.power_source ?? 'unknown');
  const charging = $derived(
    current?.charging_state ??
      latestPower.charging_state ??
      (latestHealth.charging === true
        ? 'charging'
        : latestHealth.charging === false
          ? 'not_charging'
          : 'unknown'),
  );
  const observedAt = $derived(
    current?.observed_at_ms ??
      data.summary?.health?.observed_at_ms ??
      latestRecord?.observed_at_ms ??
      null,
  );
  const fresh = $derived(
    current?.fresh ?? (typeof observedAt === 'number' && Date.now() - observedAt <= 15 * 60_000),
  );
  const events = $derived(
    (data.events ?? []) as Array<{
      observed_at_ms?: number | null;
      data?: {
        event_type?: string;
        before?: string | null;
        after?: string | null;
        reason?: string;
      };
    }>,
  );
  const observedStateSamples = $derived(recentRecords.slice(-12).reverse());
  const hoursValid = $derived(Number(movingHours) + Number(stationaryHours) === 24);
  const simulation = $derived(
    simulateBatteryRuntime({
      movingHours: Number(movingHours),
      stationaryHours: Number(stationaryHours),
      movingCurrentMa: Number(movingCurrent),
      stationaryCurrentMa: Number(stationaryCurrent),
      availableCapacityPct: Number(capacityRate),
    }),
  );
  const avgScenarioMa = $derived(simulation?.averageCurrentMa ?? null);
  const simulatorHours = $derived(simulation?.runtimeHours ?? null);

  const formatTime = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value)
      ? new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(value)
      : '時刻不明';
  const formatDuration = (hours: number) =>
    hours >= 720
      ? '30日以上'
      : hours >= 24
        ? `${(hours / 24).toFixed(1)}日`
        : `${hours.toFixed(1)}時間`;
  const reasonLabels: Record<string, string> = {
    stale: '最新データが古い',
    usb_powered: 'USB給電中',
    power_source_unknown: '給電元が不明',
    charging: '充電中または充電完了',
    charging_state_unknown: '充電状態が不明',
    soc_unusable: '残量データの品質不足',
    mode_unknown: '動作モードが不明',
    reboot_boundary: '再起動をまたいだため除外',
    mode_changed: '動作モード変更をまたいだため除外',
    time_unknown: '時刻が不明',
    time_order: '時刻順に並ばない記録',
    power_missing: '電力データが不足',
    invalid_record: '無効な記録を除外',
    insufficient_samples: 'サンプル数が不足',
    insufficient_duration: '6時間以上の観測が必要',
    insufficient_soc_drop: '残量低下がまだ小さい',
    coverage_unknown: '稼働時間の収集率が不明',
    insufficient_coverage: '有効データの収集率が不足',
    discharge_rate_unavailable: '放電率を計算できない',
  };
  const eventLabels: Record<string, string> = {
    source_changed: '給電元の変更',
    charging_changed: '充電状態の変更',
    low_battery: '残量低下',
    critical_battery: '保護残量に到達',
    power_mode_changed: '電力モードの変更',
    capture_power_limited: '電力保護で計測を制限',
    psm_grant_changed: 'PSM付与状態の変更',
    battery_gauge_error: '燃料計エラー',
  };

  async function selectPeriod(next: (typeof periods)[number]['id']) {
    const target = new URL(window.location.href);
    target.searchParams.set('range', next);
    await goto(`${target.pathname}${target.search}`);
  }

  function reasonText(code: string) {
    return reasonLabels[code] ?? '推定に使える観測が不足しています';
  }
</script>

<section class="intro power-intro">
  <div>
    <p class="muted">{data.device?.name ?? 'デバイス'} · 記録された電源情報</p>
    <h2>電源</h2>
  </div>
  <span class="outline">読み取り専用</span>
</section>

{#if !data.device}
  <section class="panel power-empty">
    <h3>デバイスがありません</h3>
    <p>端末を登録すると電源状態を確認できます。</p>
  </section>
{:else}
  {#if !data.supported}
    <section class="panel power-empty">
      <h3>電源テレメトリーは未対応です</h3>
      <p>この端末は現在、SOCや電流の電源記録を送信していません。未計測値は0として扱いません。</p>
    </section>
  {:else}
    <section class="power-summary-grid">
      <article class="panel power-stat">
        <span class="metric-label">残量</span>
        <strong class="power-soc">
          {typeof soc === 'number' ? `${soc.toFixed(1)}%` : '未計測'}
        </strong>
        <span class="power-quality">
          {current?.soc_quality ?? latestPower.soc_quality ?? '残量品質不明'}
        </span>
        <span class="muted">
          {formatTime(observedAt)}{fresh ? ' · 最新' : observedAt ? ' · 最終既知' : ''}
        </span>
      </article>
      <article class="panel power-stat">
        <span class="metric-label">電源・充電</span>
        <strong>
          {source === 'usb' ? 'USB給電' : source === 'battery' ? 'バッテリー' : '給電元不明'}
        </strong>
        <span>
          {charging === 'charging'
            ? '充電中'
            : charging === 'charged'
              ? '充電完了'
              : charging === 'not_charging'
                ? '充電していません'
                : '充電状態不明'}
        </span>
        <span class="muted">
          電圧 {typeof voltageMv === 'number' ? `${(voltageMv / 1000).toFixed(2)} V` : '未計測'} · 電流
          {typeof currentMa === 'number' ? `${currentMa.toFixed(2)} mA` : '未計測'} · 温度
          {typeof batteryTemp === 'number' ? `${batteryTemp.toFixed(1)} °C` : '未計測'}
        </span>
        {#if pmicSampling?.method === 'battery_trapezoidal_v1'}<small class="muted">
            電池のみの区間推定 · 有効 {pmicSampling.covered_ms} / {pmicSampling.window_ms} ms ·
            {pmicSampling.sample_count} 標本（低頻度 {pmicSampling.slow_sample_count}）
          </small>{/if}
        <small class="muted">バッテリー健康度（SOH）は現行ファームウェア未対応です。</small>
      </article>
      <article class="panel power-stat runtime-stat">
        <span class="metric-label">5%保護残量までの推定</span>
        {#if source === 'usb' || charging === 'charging' || charging === 'charged'}
          <strong>—</strong><span>給電・充電中は残り時間を推定しません</span>
        {:else if typeof estimate?.remaining_hours === 'number'}
          <strong>
            約{formatDuration(estimate.remaining_hours)}
          </strong>
          <span>観測SOC傾向 · 品質 {estimate.quality === 'medium' ? '中' : '低'}</span>
          {#if estimate.window?.mode === 'mixed'}
            <span class="muted">観測期間と同程度のモード構成が続く場合の推定</span>
          {/if}
          {#if typeof estimate.range_low_hours === 'number' && typeof estimate.range_high_hours === 'number'}
            <span class="muted">
              推定幅 {formatDuration(estimate.range_low_hours)} 〜 {formatDuration(
                estimate.range_high_hours,
              )}
            </span>
          {/if}
        {:else}
          <strong>学習中</strong><span>
            {(estimate?.reason_codes ?? []).length
              ? reasonText(estimate.reason_codes[0])
              : '有効な放電記録が不足しています'}
          </span>
        {/if}
        <span class="muted">実測残量の傾向から算出。計測条件やモード変更で変わります。</span>
        {#if estimate?.window}
          <details class="estimate-basis">
            <summary>推定の根拠</summary>
            <span>
              方式: {estimate.method === 'observed_mixed_profile'
                ? '混合モードの実測SOC減少率'
                : estimate.method === 'observed_soc_slope'
                  ? '実測SOC減少率'
                  : '算出不可'} · 保護残量
              {estimate.reserve_soc_pct ?? 5}%
            </span>
            <span>
              観測窓: {formatTime(estimate.window.from_ms)} 〜 {formatTime(estimate.window.to_ms)}
            </span>
            <span>
              サンプル {estimate.window.sample_count ?? '—'} 件 · 収集率 {typeof estimate.window
                .coverage_ratio === 'number'
                ? `${(estimate.window.coverage_ratio * 100).toFixed(0)}%`
                : '不明'}
            </span>
            {#if estimate.window?.mode === 'mixed' && Array.isArray(estimate.mode_breakdown)}
              <span>モード別の観測（同じモードが連続した観測間隔）</span>
              {#each estimate.mode_breakdown as item (item.mode)}
                <span>
                  {powerModeLabel(item.mode)} · {item.sample_count}件 · {formatDuration(
                    item.duration_s / 3600,
                  )}
                  {#if typeof item.soc_drop_pct === 'number'}
                    · SOC減少 {item.soc_drop_pct.toFixed(2)}ポイント
                  {/if}
                  {#if typeof item.discharge_pct_per_hour === 'number'}
                    · {item.discharge_pct_per_hour.toFixed(2)}%/時
                  {/if}
                </span>
              {/each}
              {#if estimate.transition_duration_s > 0}
                <span>
                  モード切替を含む区間 {formatDuration(estimate.transition_duration_s / 3600)}
                </span>
              {/if}
            {/if}
            {#if (estimate.reason_codes ?? []).length}
              <span>除外理由: {estimate.reason_codes.slice(0, 3).map(reasonText).join('、')}</span>
            {/if}
            <span>更新: {formatTime(data.estimate?.as_of_ms)}</span>
          </details>
        {/if}
      </article>
      <article class="panel power-stat">
        <span class="metric-label">実効モード</span>
        <strong>{powerModeLabel(current?.effective_mode ?? latestPower.effective_mode)}</strong>
        <span>要求: {powerModeLabel(current?.requested_mode ?? latestPower.requested_mode)}</span>
        <span class="muted">
          理由: {current?.mode_reason ?? latestPower.mode_reason ?? '記録なし'}
        </span>
        {#if typeof latestPower.config_version === 'number'}
          <span>端末設定 v{latestPower.config_version}</span>
        {/if}
        {#if typeof latestPower.stationary_quiet_confirmed === 'boolean'}
          <span class="muted">
            静止確認 {latestPower.stationary_quiet_confirmed
              ? `${Math.round((latestPower.stationary_quiet_duration_s ?? 0) / 60)}分`
              : latestPower.motion_fresh
                ? '判定中'
                : 'センサー観測待ち'}
            · 活動割り込み {latestPower.motion_irq_available ? '有効' : '未確認'}
          </span>
        {/if}
        {#if typeof latestPower.gps_interval_s === 'number' && typeof latestPower.env_interval_s === 'number' && typeof latestPower.upload_interval_s === 'number'}
          <span class="muted">
            測位 {latestPower.gps_interval_s === 0 ? '停止' : `${latestPower.gps_interval_s}秒`} · 環境
            {latestPower.env_interval_s}秒 · 送信 {latestPower.upload_interval_s === 0
              ? '停止'
              : `${latestPower.upload_interval_s}秒`}
          </span>
        {/if}
      </article>
    </section>

    <section class="panel power-history">
      <div class="panel-head">
        <div>
          <h3>バッテリー推移</h3>
          <p>欠測は空白のまま表示します。集計点数: {rollups.length}</p>
        </div>
        <div class="period-tabs" role="group" aria-label="表示期間">
          {#each periods as item}
            <button
              type="button"
              aria-pressed={item.id === period.id}
              class:active={item.id === period.id}
              onclick={() => selectPeriod(item.id)}
            >
              {item.label}
            </button>
          {/each}
        </div>
      </div>
      <div class="power-charts">
        {#each [['battery_pct', '残量', '%'], ['battery_v', '電圧', 'V'], ['battery_current_ma', 'バッテリー電流', 'mA']] as [metric, title, unit] (metric)}
          <section class="power-chart-panel">
            <h4>{title}</h4>
            {#key `${data.period}-${metric}`}<MetricChart rows={chartRows} {metric} {unit} />{/key}
          </section>
        {/each}
      </div>
      <section class="mode-history" aria-label="省電力モード履歴">
        <div class="mode-history-heading">
          <h4>省電力モード履歴</h4>
          <p>
            {data.period === '24h'
              ? '5分'
              : data.period === '7d'
                ? '1時間'
                : '1日'}ごとの観測件数の割合
          </p>
        </div>
        {#if !data.modeHistoryAvailable}
          <p class="empty">モード履歴を取得できませんでした。</p>
        {:else if !modeHistory.some((segment) => segment.counts)}
          <p class="empty">この期間のモード観測がありません。</p>
        {:else if modeHistory.length}
          <div class="mode-timeline" aria-label="選択期間中の省電力モード観測">
            {#each modeHistory as segment (`${segment.from}-${segment.to}`)}
              <button
                type="button"
                class="mode-bucket"
                class:missing={!segment.samples}
                title={`${formatTime(segment.from)} · ${segment.samples}件`}
                aria-label={`${formatTime(segment.from)} · ${segment.samples}件のモード観測`}
                tabindex="-1"
                aria-pressed={selectedMode?.from === segment.from}
                onclick={() => (selectedModeBucket = segment.from)}
              >
                {#if segment.counts && segment.samples > 0}
                  {#each Object.entries(segment.counts) as [mode, count] (mode)}
                    <span
                      class={`mode-segment ${mode}`}
                      style:height={`${(count / segment.samples) * 100}%`}
                    ></span>
                  {/each}
                {/if}
              </button>
            {/each}
          </div>
          <div class="mode-timeline-axis">
            <span>{formatTime(data.from)}</span><span>{formatTime(data.to)}</span>
          </div>
          {#if selectedMode}
            <label class="mode-selector">
              <span>観測時間帯を選択</span>
              <input
                type="range"
                min="0"
                max={modeHistory.length - 1}
                step="1"
                value={selectedModeIndex}
                aria-valuetext={`${formatTime(selectedMode.from)} 〜 ${formatTime(selectedMode.to)}`}
                oninput={(event) => {
                  selectedModeBucket = modeHistory[event.currentTarget.valueAsNumber]?.from ?? null;
                }}
              />
            </label>
            <div class="selected-mode-detail" aria-live="polite">
              <strong>{formatTime(selectedMode.from)} 〜 {formatTime(selectedMode.to)}</strong>
              {#if selectedMode.counts && selectedMode.samples > 0}
                <span>{selectedMode.samples}件の観測</span>
                {#each Object.entries(selectedMode.counts) as [mode, count] (mode)}
                  <span><i class={`mode-swatch ${mode}`}></i>{powerModeLabel(mode)} {count}件</span>
                {/each}
              {:else}
                <span>観測なし</span>
              {/if}
            </div>
          {/if}
          <ul class="mode-legend">
            {#each modeLegend as item (item.mode)}
              <li>
                <i class={`mode-swatch ${item.mode}`}></i>{powerModeLabel(item.mode)} · {item.count}件
                ({Math.round(item.share * 100)}%)
              </li>
            {/each}
            <li><i class="mode-swatch missing"></i>観測なし</li>
          </ul>
          <p class="measurement-note">
            各色の割合は観測件数に基づきます。モードごとの実際の滞在時間は未確定です。
          </p>
        {/if}
      </section>
      {#if !rollups.some((row) => row.soc_pct || row.battery_pct || row.battery_mv || row.battery_current_ma)}
        <p class="empty">この期間に表示できる電源サンプルがありません。</p>
      {/if}
      <p class="measurement-note">
        時間単位または日単位の集計値です。currentは実測サンプルのみ。集計のない区間は補間しません。
      </p>
    </section>

    <div class="power-detail-grid">
      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>給電・充電の記録</h3>
            <p>最新24時間のサンプル。観測値は記録時点のみで、区間を補間しません。</p>
          </div>
        </div>
        {#if observedStateSamples.length}
          <div class="table-scroll">
            <table>
              <thead><tr><th>観測時刻</th><th>給電元</th><th>充電</th><th>電流</th></tr></thead>
              <tbody>
                {#each observedStateSamples as record (record.id)}
                  <tr>
                    <td>{formatTime(record.observed_at_ms)}</td>
                    <td>{record.data.power?.power_source ?? '不明'}</td>
                    <td>
                      {record.data.power?.charging_state ??
                        (record.data.charging == null
                          ? '不明'
                          : record.data.charging
                            ? '充電中'
                            : '停止')}
                    </td>
                    <td>
                      {record.data.power?.pmic_sampling?.method === 'battery_trapezoidal_v1'
                        ? record.data.power.pmic_sampling.estimated_current_ma == null
                          ? `推定不可 · 有効 ${record.data.power.pmic_sampling.covered_ms} / ${record.data.power.pmic_sampling.window_ms} ms · ${record.data.power.pmic_sampling.sample_count} 標本（低頻度 ${record.data.power.pmic_sampling.slow_sample_count}）`
                          : `${record.data.power.pmic_sampling.estimated_current_ma.toFixed(2)} mA（電池のみ推定） · 有効 ${record.data.power.pmic_sampling.covered_ms}/${record.data.power.pmic_sampling.window_ms} ms · ${record.data.power.pmic_sampling.sample_count} 標本（低頻度 ${record.data.power.pmic_sampling.slow_sample_count}）`
                        : typeof record.data.power?.battery_current_ma === 'number'
                          ? `${record.data.power.battery_current_ma.toFixed(2)} mA（瞬時サンプル平均）`
                          : '未計測'}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
          {#if data.recentTruncated}<p class="muted">状態サンプルは表示上限に達しています。</p>{/if}
        {:else}
          <p class="empty">状態サンプルがまだありません。</p>
        {/if}
        <h4 class="subsection-title">電源イベント</h4>
        {#if events.length}
          <ul class="power-events">
            {#each events.slice(-12).reverse() as event, index (`${event.observed_at_ms}-${index}`)}
              <li>
                <time>{formatTime(event.observed_at_ms)}</time><strong>
                  {eventLabels[event.data?.event_type ?? ''] ?? '電源状態の変化'}
                </strong><span>{event.data?.before ?? '—'} → {event.data?.after ?? '—'}</span>
              </li>
            {/each}
          </ul>
          {#if data.eventTruncated}<p class="muted">イベントは表示上限に達しています。</p>{/if}
        {:else}
          <p class="empty">この期間の電源イベントはありません。</p>
        {/if}
      </section>
    </div>
  {/if}

  <section class="panel simulator">
    <div class="panel-head">
      <div>
        <h3>7日間の仮定シミュレーション</h3>
        <p>端末設定は変更しません。</p>
      </div>
      <span class="outline">実測予測とは別</span>
    </div>
    <p class="simulation-note">
      実測済みモード別電流モデルはまだありません。下の電流値は利用者が入力する仮定で、実測値ではありません。
    </p>
    <div class="simulation-fields">
      <label>
        移動時間 (h/日)<input type="number" min="0" max="24" step="0.5" bind:value={movingHours} />
      </label>
      <label>
        移動時の仮定電流 (mA)<input
          type="number"
          min="0.01"
          step="0.01"
          placeholder="入力してください"
          bind:value={movingCurrent}
        />
      </label>
      <label>
        静止時間 (h/日)<input
          type="number"
          min="0"
          max="24"
          step="0.5"
          bind:value={stationaryHours}
        />
      </label>
      <label>
        静止時の仮定電流 (mA)<input
          type="number"
          min="0.01"
          step="0.01"
          placeholder="入力してください"
          bind:value={stationaryCurrent}
        />
      </label>
      <label>
        利用可能容量率 (%)<input
          type="number"
          min="1"
          max="100"
          step="1"
          bind:value={capacityRate}
        />
      </label>
    </div>
    {#if !hoursValid}<p class="field-error" role="status">
        移動時間と静止時間の合計を24時間にしてください。
      </p>{/if}
    {#if simulatorHours != null}
      <div class="simulation-result">
        <span>仮定平均電流 {avgScenarioMa!.toFixed(2)} mA · 100%から5%まで</span><strong>
          約{formatDuration(simulatorHours)}
        </strong><b class:goal-met={simulatorHours >= 168}>
          {simulatorHours >= 168 ? '7日目標に届く仮定' : '7日目標に届かない仮定'}
        </b>
      </div>
    {:else}
      <p class="empty">移動時・静止時の仮定電流を入力すると計算します。</p>
    {/if}
    <p class="measurement-note">
      式: 1,350mAh × 利用可能容量率 × (100% − 5%) ÷
      時間加重平均電流。温度、劣化、ピーク負荷はモデル化していません。
    </p>
  </section>
{/if}

<style>
  .power-intro {
    align-items: center;
  }
  .power-summary-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
    margin-bottom: 16px;
  }
  .power-stat {
    display: grid;
    align-content: start;
    gap: 6px;
    min-width: 0;
  }
  .power-stat strong {
    font-size: clamp(20px, 2.5vw, 30px);
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }
  .power-stat .power-soc {
    color: var(--glk-battery);
    font-size: clamp(34px, 4vw, 48px);
  }
  .power-quality {
    width: fit-content;
    border-radius: 99px;
    background: var(--glk-sunken);
    padding: 2px 8px;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .power-stat > span {
    overflow-wrap: anywhere;
  }
  .estimate-basis {
    display: grid;
    gap: 4px;
    color: var(--glk-muted);
    font-size: 11px;
    line-height: 1.5;
  }
  .estimate-basis summary {
    width: fit-content;
    min-height: 28px;
    color: var(--glk-action);
    cursor: pointer;
  }
  .power-history {
    min-width: 0;
    margin-bottom: 16px;
  }
  .period-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 3px;
    border: 1px solid var(--glk-border);
    border-radius: 10px;
    background: var(--glk-sunken);
  }
  .period-tabs button {
    min-height: 36px;
    padding: 0 12px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--glk-muted);
    cursor: pointer;
  }
  .period-tabs button.active {
    background: var(--glk-surface);
    color: var(--glk-text);
    box-shadow: var(--glk-shadow);
  }
  .power-charts {
    display: grid;
    min-width: 0;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .power-chart-panel {
    min-width: 0;
  }
  .power-chart-panel h4,
  .subsection-title {
    margin: 8px 0;
    font-size: 14px;
  }
  .power-chart-panel :global(.chart) {
    height: 220px;
  }
  .mode-history {
    min-width: 0;
    margin-top: 18px;
    padding-top: 14px;
    border-top: 1px solid var(--glk-border);
  }
  .mode-history-heading h4,
  .mode-history-heading p {
    margin: 0 0 6px;
  }
  .mode-history-heading p,
  .mode-timeline-axis {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .mode-timeline {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(3px, 1fr);
    height: 58px;
    margin-top: 12px;
    overflow-x: auto;
    overflow-y: hidden;
    overscroll-behavior-inline: contain;
    border-radius: 7px;
    background: var(--glk-sunken);
    border: 1px solid var(--glk-border);
  }
  .mode-bucket {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: hidden;
    background: var(--glk-sunken);
    padding: 0;
    border: 0;
    border-radius: 0;
    cursor: pointer;
  }
  .mode-bucket[aria-pressed='true'] {
    outline: 2px solid var(--glk-text);
    outline-offset: -2px;
    z-index: 1;
  }
  .mode-bucket.missing,
  .mode-swatch.missing {
    background: repeating-linear-gradient(
      135deg,
      var(--glk-sunken),
      var(--glk-sunken) 4px,
      var(--glk-border) 4px,
      var(--glk-border) 6px
    );
  }
  .mode-segment,
  .mode-swatch {
    background: #9099a8;
  }
  .mode-segment.normal_moving,
  .mode-swatch.normal_moving {
    background: #4779c5;
  }
  .mode-segment.walking,
  .mode-swatch.walking {
    background: #17a8b1;
  }
  .mode-segment.stationary,
  .mode-swatch.stationary {
    background: #7eab62;
  }
  .mode-segment.long_stationary,
  .mode-swatch.long_stationary {
    background: #286a4c;
  }
  .mode-segment.cycling,
  .mode-swatch.cycling {
    background: #d29a35;
  }
  .mode-segment.vehicle,
  .mode-swatch.vehicle {
    background: #925cc4;
  }
  .mode-segment.high_accuracy,
  .mode-swatch.high_accuracy {
    background: #dc6a8b;
  }
  .mode-segment.eco_moving,
  .mode-swatch.eco_moving {
    background: #b0a534;
  }
  .mode-segment.low_power,
  .mode-swatch.low_power {
    background: #59a9d2;
  }
  .mode-segment.usb_power,
  .mode-swatch.usb_power {
    background: #53667c;
  }
  .mode-segment.critical_reserve,
  .mode-swatch.critical_reserve {
    background: #ae3849;
  }
  .mode-timeline-axis,
  .mode-legend {
    display: flex;
    justify-content: space-between;
    gap: 10px;
    margin-top: 6px;
  }
  .mode-legend {
    flex-wrap: wrap;
    justify-content: flex-start;
    padding: 0;
    list-style: none;
  }
  .mode-legend li {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
  }
  .mode-swatch {
    display: inline-block;
    width: 9px;
    height: 9px;
    border-radius: 2px;
    flex-shrink: 0;
  }
  .mode-selector {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 12px;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .mode-selector input {
    width: 100%;
    margin: 0;
    accent-color: var(--glk-track);
  }
  .selected-mode-detail {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
    padding: 10px 12px;
    margin: 8px 0 12px;
    border: 1px solid var(--glk-border);
    border-radius: 6px;
    font-size: 12px;
  }
  .selected-mode-detail span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .power-detail-grid {
    display: grid;
    min-width: 0;
    grid-template-columns: minmax(0, 1.2fr) minmax(320px, 0.8fr);
    align-items: start;
    gap: 16px;
  }
  .power-detail-grid .panel {
    min-width: 0;
  }
  .table-scroll {
    max-width: 100%;
    max-height: 360px;
    overflow: auto;
    overscroll-behavior: contain;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th,
  td {
    padding: 8px;
    border-bottom: 1px solid var(--glk-border);
    text-align: left;
  }
  td:last-child {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .power-events {
    display: grid;
    gap: 8px;
    list-style: none;
    padding: 0;
    margin: 0;
  }
  .power-events li {
    display: grid;
    grid-template-columns: minmax(130px, 0.8fr) minmax(120px, 1fr) minmax(100px, 1fr);
    gap: 8px;
    align-items: center;
    min-width: 0;
    padding: 8px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .power-events time,
  .muted,
  .measurement-note,
  .simulation-note {
    color: var(--glk-muted);
  }
  .simulator {
    display: grid;
    min-width: 0;
    gap: 12px;
    margin-top: 16px;
  }
  .simulation-fields {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .simulation-fields label {
    display: grid;
    gap: 6px;
    font-size: 13px;
  }
  .simulation-fields input {
    min-width: 0;
    min-height: 42px;
    padding: 8px 10px;
    border: 1px solid var(--glk-control-border);
    border-radius: 8px;
    background: var(--glk-surface);
    color: var(--glk-text);
  }
  .field-error {
    color: var(--glk-danger);
  }
  .simulation-result {
    display: grid;
    gap: 4px;
    padding: 14px;
    border-radius: 12px;
    background: var(--glk-sunken);
  }
  .simulation-result strong {
    font-size: 28px;
    font-variant-numeric: tabular-nums;
  }
  .simulation-result b {
    color: var(--glk-warning);
  }
  .simulation-result b.goal-met {
    color: var(--glk-success);
  }
  .power-empty {
    margin-bottom: 16px;
  }
  .power-empty p,
  .measurement-note,
  .simulation-note {
    line-height: 1.6;
  }
  .measurement-note {
    margin: 10px 0 0;
    font-size: 12px;
  }
  .empty {
    color: var(--glk-muted);
  }
  @media (max-width: 950px) {
    .power-summary-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .power-charts {
      grid-template-columns: 1fr;
    }
  }
  @media (max-width: 700px) {
    .power-detail-grid {
      grid-template-columns: 1fr;
    }
    .power-events li {
      grid-template-columns: 1fr;
      gap: 2px;
    }
    .power-summary-grid {
      gap: 10px;
    }
    .period-tabs button {
      padding: 0 8px;
    }
    .selected-mode-detail {
      align-items: flex-start;
    }
  }
  @media (max-width: 380px) {
    .simulation-fields {
      grid-template-columns: 1fr;
    }
  }
</style>
