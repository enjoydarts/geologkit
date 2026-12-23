<script lang="ts">
  let { data } = $props();
  type MethodKey =
    | 'gnss'
    | 'wifi'
    | 'scell'
    | 'mcell'
    | 'cell_unknown'
    | 'groundfix_unknown'
    | 'other';
  type Method = {
    key: MethodKey;
    records: number;
    successful: number;
    accuracy_count: number;
    average_accuracy_m: number | null;
  };
  type Daily = { day_ms: number; key: MethodKey; successful: number };
  type CloudMeter = {
    attempted: number;
    succeeded: number;
    uncertain: number;
    failed: number;
    pending: number;
    reconciled: number;
  };
  type Result = {
    from: number;
    to: number;
    methods: Method[];
    daily: Daily[];
    cloud: { groundfix: CloudMeter; agnss_pgnss: CloudMeter };
  };
  const names: Record<MethodKey, string> = {
    gnss: 'GNSS',
    wifi: 'Wi-Fi',
    scell: 'SCELL',
    mcell: 'MCELL',
    cell_unknown: 'セル（方式未判別）',
    groundfix_unknown: 'Wi-Fi / Cell（方式未判別）',
    other: 'その他（方式未判別）',
  };
  const colors: Record<MethodKey, string> = {
    gnss: 'var(--glk-track)',
    wifi: 'var(--glk-wifi)',
    scell: '#9a6cc2',
    mcell: '#d18c42',
    cell_unknown: '#b17942',
    groundfix_unknown: '#7d8797',
    other: '#a3a8b2',
  };
  const keys: MethodKey[] = [
    'gnss',
    'wifi',
    'scell',
    'mcell',
    'cell_unknown',
    'groundfix_unknown',
    'other',
  ];
  const n = new Intl.NumberFormat('ja-JP');
  const period = $derived(data.period as '24h' | '7d' | '30d');
  const error = $derived(
    data.loadError
      ? '測位活用データを取得できませんでした。時間をおいて再読み込みしてください。'
      : '',
  );
  const shown = $derived(data.result as Result | null);
  const methods = $derived(
    keys.map(
      (key) =>
        shown?.methods?.find((method) => method.key === key) ?? {
          key,
          records: 0,
          successful: 0,
          accuracy_count: 0,
          average_accuracy_m: null,
        },
    ),
  );
  const successfulTotal = $derived(methods.reduce((sum, method) => sum + method.successful, 0));
  const gnss = $derived(methods.find((method) => method.key === 'gnss'));
  const dailyDays = $derived.by(() => {
    if (!shown) return [] as number[];
    const first = Math.floor(shown.from / 86400000) * 86400000;
    const last = Math.floor((shown.to - 1) / 86400000) * 86400000;
    const days: number[] = [];
    for (let day = first; day <= last; day += 86400000) days.push(day);
    return days;
  });
  const dailyMax = $derived(
    Math.max(
      1,
      ...dailyDays.map((day) =>
        (shown?.daily ?? [])
          .filter((item) => item.day_ms === day)
          .reduce((sum, item) => sum + item.successful, 0),
      ),
    ),
  );
  const dayFormat = (ms: number) =>
    new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', timeZone: 'UTC' }).format(
      ms,
    );
  const share = (count: number) =>
    successfulTotal ? `${Math.round((count / successfulTotal) * 100)}%` : '—';
  const fmt = (value: number) => n.format(value);
  function periodHref(next: '24h' | '7d' | '30d') {
    const params = new URLSearchParams({ period: next });
    if (data.deviceId) params.set('device', data.deviceId);
    return `/location-usage?${params}`;
  }
  function meterSummary(meter: CloudMeter | undefined) {
    if (!meter) return '—';
    return `${fmt(meter.succeeded)} 成功 / ${fmt(meter.attempted)} 要求`;
  }
</script>

<svelte:head><title>測位活用 | GeoLogKit</title></svelte:head>

<section class="intro">
  <div>
    <p class="muted">位置記録 · 測位プロバイダー · nRF Cloud</p>
    <h2>測位利用状況</h2>
  </div>
  <div class="period" role="group" aria-label="集計期間">
    <a
      class:chosen={period === '24h'}
      aria-current={period === '24h' ? 'page' : undefined}
      href={periodHref('24h')}
    >
      24時間
    </a>
    <a
      class:chosen={period === '7d'}
      aria-current={period === '7d' ? 'page' : undefined}
      href={periodHref('7d')}
    >
      7日
    </a>
    <a
      class:chosen={period === '30d'}
      aria-current={period === '30d' ? 'page' : undefined}
      href={periodHref('30d')}
    >
      30日
    </a>
  </div>
</section>

{#if !data.deviceId}
  <section class="panel empty">
    <strong>表示できるデバイスがありません</strong>
    <p class="muted">デバイスを登録すると測位の利用状況を確認できます。</p>
  </section>
{:else if error}
  <section class="panel notice" role="alert">{error}</section>
{:else if !shown || (!shown.methods?.some((method) => method.records > 0) && !shown.cloud?.groundfix?.attempted && !shown.cloud?.agnss_pgnss?.attempted)}
  <section class="panel empty">
    <strong>この期間の測位データはありません</strong>
    <p class="muted">端末から位置記録が届くと、方式別の利用状況を表示します。</p>
  </section>
{:else}
  <section class="metrics overview" aria-label="測位の概要">
    <article>
      <span class="metric-label">位置記録</span><strong>
        {fmt(shown.methods.reduce((sum, m) => sum + m.records, 0))}
      </strong><small>期間内</small>
    </article>
    <article>
      <span class="metric-label">成功した測位</span><strong>{fmt(successfulTotal)}</strong><small>
        方式別に集計
      </small>
    </article>
    <article>
      <span class="metric-label">GNSS成功率</span><strong>
        {gnss?.records ? `${Math.round((gnss.successful / gnss.records) * 100)}%` : '—'}
      </strong><small>{fmt(gnss?.successful ?? 0)} / {fmt(gnss?.records ?? 0)} 記録</small>
    </article>
  </section>

  <section class="panel">
    <div class="section-heading">
      <div>
        <h3>測位方式の利用状況</h3>
        <p class="muted">成功した位置記録の件数と全体に占める割合です。</p>
      </div>
    </div>
    <div class="method-list">
      {#each methods.filter((method) => method.records > 0 || ['gnss', 'wifi', 'scell', 'mcell'].includes(method.key)) as method (method.key)}
        <div class="method-row">
          <span class="method-name">
            <i style={`--method-color:${colors[method.key]}`}></i>{names[method.key]}
          </span>
          <strong>{fmt(method.successful)}</strong><span class="share">
            {share(method.successful)}
          </span>
          <span class="accuracy">
            {method.accuracy_count
              ? `平均精度 ${method.average_accuracy_m == null ? '—' : `${method.average_accuracy_m.toFixed(1)} m`}`
              : '精度データなし'}
          </span>
          <span class="method-records">{fmt(method.records)} 記録</span>
        </div>
      {/each}
    </div>
    <p class="footnote">
      過去の記録は、Wi-Fi・SCELL・MCELLの方式を個別に判定できない場合があります。方式未判別の記録はまとめて表示します。
    </p>
  </section>

  <section class="panel">
    <div class="section-heading">
      <div>
        <h3>日別の成功件数</h3>
        <p class="muted">UTC日付ごとに、方式別の成功数を積み上げています。</p>
      </div>
    </div>
    {#if successfulTotal > 0}
      <div class="chart-scroll">
        <div class="chart" role="img" aria-label="日別の測位成功件数を方式別に表示する棒グラフ">
          {#each dailyDays as day (day)}
            {@const values = keys.map(
              (key) =>
                shown.daily.find((item) => item.day_ms === day && item.key === key)?.successful ??
                0,
            )}
            {@const total = values.reduce((sum, value) => sum + value, 0)}
            <div
              class="chart-col"
              title={`${dayFormat(day)}: ${fmt(total)}件${keys.map((key, index) => (values[index] ? `\n${names[key]}: ${fmt(values[index])}件` : '')).join('')}`}
            >
              <strong>{total || ''}</strong>
              <div class="bar" aria-hidden="true">
                {#each keys as key, index (key)}{#if values[index]}<span
                      style={`height:${(values[index] / dailyMax) * 100}%;background:${colors[key]}`}
                    ></span>{/if}{/each}
              </div>
              <small>{dayFormat(day)}</small>
            </div>
          {/each}
        </div>
      </div>
      <div class="legend">
        {#each keys as key (key)}<span>
            <i style={`--method-color:${colors[key]}`}></i>{names[key]}
          </span>{/each}
      </div>
    {:else}<p class="muted">期間内に成功した測位はありません。</p>{/if}
  </section>

  <section class="panel">
    <div class="section-heading">
      <div>
        <h3>nRF Cloud要求の結果</h3>
        <p class="muted">端末で記録されたクラウド要求の集計です。</p>
      </div>
    </div>
    <div class="cloud-grid">
      {#each [{ key: 'groundfix', title: 'Wi-Fi / Cell位置要求', value: shown.cloud?.groundfix }, { key: 'agnss', title: 'A-GNSS / P-GNSS要求', value: shown.cloud?.agnss_pgnss }] as item (item.key)}
        <article class="cloud-card">
          <h4>{item.title}</h4>
          <strong>{meterSummary(item.value)}</strong>
          <dl>
            <div>
              <dt>未確定</dt>
              <dd>{fmt(item.value?.uncertain ?? 0)}</dd>
            </div>
            <div>
              <dt>失敗</dt>
              <dd>{fmt(item.value?.failed ?? 0)}</dd>
            </div>
            <div>
              <dt>処理中</dt>
              <dd>{fmt(item.value?.pending ?? 0)}</dd>
            </div>
            <div>
              <dt>照合済み</dt>
              <dd>{fmt(item.value?.reconciled ?? 0)}</dd>
            </div>
          </dl>
        </article>
      {/each}
    </div>
    <p class="footnote">
      A-GNSSの補助データ取得で使われるSCELLはA-GNSSの要求件数に含まれます。この表のSCELLは、測位結果として位置が得られた記録です。Wi-Fi・SCELL・MCELLの失敗率は、個別の試行数が確認できないため算出していません。
    </p>
  </section>
{/if}

<style>
  .period {
    display: flex;
    gap: 6px;
    align-self: center;
  }
  .period a {
    border: 1px solid var(--glk-border);
    background: var(--glk-surface);
    color: var(--glk-text);
    border-radius: 8px;
    padding: 9px 13px;
    text-decoration: none;
    text-align: center;
  }
  .period a.chosen {
    background: var(--glk-action);
    border-color: var(--glk-action);
    color: var(--glk-on-action);
  }
  .overview {
    margin-bottom: 16px;
  }
  .panel {
    margin-bottom: 16px;
  }
  .section-heading {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    align-items: start;
  }
  .section-heading h3 {
    margin: 0;
  }
  .section-heading p {
    margin: 6px 0 0;
  }
  .method-list {
    display: grid;
    gap: 0;
  }
  .method-row {
    display: grid;
    grid-template-columns: minmax(150px, 1.2fr) 70px 54px minmax(140px, 1fr) auto;
    align-items: center;
    gap: 12px;
    padding: 13px 0;
    border-top: 1px solid var(--glk-border);
  }
  .method-name,
  .legend span {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  .method-name i,
  .legend i {
    width: 10px;
    height: 10px;
    border-radius: 3px;
    background: var(--method-color);
    flex: none;
  }
  .method-row strong {
    font-size: 1.12rem;
  }
  .share,
  .method-records,
  .accuracy {
    color: var(--glk-muted);
    font-size: 0.88rem;
  }
  .footnote {
    color: var(--glk-muted);
    font-size: 0.85rem;
    line-height: 1.55;
    margin: 14px 0 0;
  }
  .chart-scroll {
    overflow-x: auto;
  }
  .chart {
    min-width: 480px;
    height: 190px;
    display: flex;
    align-items: stretch;
    gap: 8px;
    padding: 12px 2px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .chart-col {
    flex: 1;
    min-width: 34px;
    display: grid;
    grid-template-rows: 20px 1fr 22px;
    text-align: center;
    align-items: end;
  }
  .chart-col strong {
    font-size: 0.75rem;
    color: var(--glk-muted);
    align-self: center;
  }
  .chart-col small {
    font-size: 0.75rem;
    color: var(--glk-muted);
    align-self: center;
  }
  .bar {
    height: 100%;
    display: flex;
    flex-direction: column-reverse;
    justify-content: flex-start;
    align-items: center;
  }
  .bar span {
    width: min(62%, 30px);
    flex-shrink: 0;
  }
  .legend {
    display: flex;
    gap: 10px 18px;
    flex-wrap: wrap;
    margin-top: 13px;
  }
  .legend span {
    font-size: 0.8rem;
    color: var(--glk-muted);
  }
  .cloud-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .cloud-card {
    border: 1px solid var(--glk-border);
    border-radius: 10px;
    padding: 16px;
  }
  .cloud-card h4 {
    margin: 0 0 10px;
    font-size: 0.95rem;
  }
  .cloud-card > strong {
    font-size: 1.12rem;
  }
  .cloud-card dl {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
    margin: 16px 0 0;
  }
  .cloud-card dl div {
    min-width: 0;
  }
  .cloud-card dt {
    font-size: 0.75rem;
    color: var(--glk-muted);
  }
  .cloud-card dd {
    margin: 4px 0 0;
    font-weight: 600;
  }
  .empty {
    padding: 28px;
  }
  .empty p {
    margin: 8px 0 0;
  }
  .notice {
    color: var(--glk-danger);
  }
  @media (max-width: 700px) {
    .intro {
      align-items: flex-start;
      flex-direction: column;
    }
    .period {
      align-self: stretch;
    }
    .period a {
      flex: 1;
    }
    .method-row {
      grid-template-columns: minmax(0, 1fr) auto auto;
      gap: 6px 10px;
    }
    .method-name {
      grid-column: 1;
    }
    .method-row strong {
      grid-column: 2;
    }
    .share {
      grid-column: 3;
      text-align: right;
    }
    .accuracy {
      grid-column: 1 / span 2;
    }
    .method-records {
      grid-column: 3;
      text-align: right;
    }
    .cloud-grid {
      grid-template-columns: 1fr;
    }
    .cloud-card dl {
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 5px;
    }
    .cloud-card dd {
      font-size: 0.9rem;
    }
  }
</style>
