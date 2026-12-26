<script lang="ts">
  let { data } = $props();
  const overview = $derived(data.overview);
  const plan = $derived(overview?.plan);
  const estimate = $derived(overview?.estimate);
  const meters = $derived(overview?.meters ?? []);
  const topMeter = $derived.by(() => {
    let top: { key: string; attempted: number } | null = null;
    for (const meter of meters) {
      if (meter.attempted > (top?.attempted ?? 0)) top = meter;
    }
    return top;
  });
  const alerts = $derived(
    (overview?.alerts ?? []).filter((alert: unknown) => alert !== 'usage_spike'),
  );
  const usageBasedBudget = $derived(plan?.enforcement === 'warn_only');
  const records = $derived(data.daily?.records ?? []);
  const analytics = $derived(overview?.analytics);
  const capForecasts = $derived(analytics?.cap_forecasts ?? []);
  const spikes = $derived(analytics?.spikes ?? []);
  const groundfix = $derived(data.locationUsage?.cloud?.groundfix);
  const agnss = $derived(data.locationUsage?.cloud?.agnss_pgnss);
  const groundfixRate = $derived(
    groundfix?.attempted ? Math.round((groundfix.succeeded / groundfix.attempted) * 100) : null,
  );
  const batteryEstimate = $derived(data.batteryEstimate?.estimate);
  const movementBreakdown = $derived(batteryEstimate?.movement_breakdown ?? []);
  const dailySeries = $derived.by(() => {
    const byDay = new Map<number, { wifiCell: number; agnss: number }>();
    for (const row of records) {
      const day = Number(row.day_ms);
      if (!Number.isFinite(day)) continue;
      const point = byDay.get(day) ?? { wifiCell: 0, agnss: 0 };
      if (row.meter_key === 'wifi_cell_request') point.wifiCell += Number(row.attempted) || 0;
      if (row.meter_key === 'agnss_pgnss_request') point.agnss += Number(row.attempted) || 0;
      byDay.set(day, point);
    }
    return [...byDay.entries()]
      .map(([day_ms, point]) => ({ day_ms, ...point, count: point.wifiCell + point.agnss }))
      .sort((a, b) => a.day_ms - b.day_ms);
  });
  const dailyMax = $derived(Math.max(1, ...dailySeries.map((point) => point.count)));
  const planNames: Record<string, string> = {
    unknown: '未確認',
    free: 'Free',
    pro: 'Pro',
    enterprise: 'Enterprise',
  };
  const meterNames: Record<string, string> = {
    wifi_cell_request: 'Wi-Fi / Cell / Ground Fix',
    agnss_pgnss_request: 'A-GNSS / P-GNSS',
    reverse_geocoding_request: '住所の取得',
    message_routed: 'ルーティング',
    message_stored: '保存メッセージ',
    trace: 'Trace',
    reboot: '再起動',
    log_mb: 'ログ',
    report: 'レポート',
    active_device_month: '有効デバイス',
  };
  const alertNames: Record<string, string> = $derived({
    plan_unknown: '契約プランを確認してください',
    period_invalid: '請求期間が確認できません',
    confirmation_expired: '契約確認が古くなっています。Billingで再確認してください',
    org_scope_unknown: '組織・プロジェクトを確認してください',
    rate_card_unconfirmed: '料金表は未確認のため、金額を見積として表示できません',
    overage_consent_required: '予算超過ポリシーの同意が必要です',
    budget_50_percent: `${usageBasedBudget ? '推定利用額' : '予約を含む予算判定額'}が予算の50%に到達`,
    budget_80_percent: `${usageBasedBudget ? '推定利用額' : '予約を含む予算判定額'}が予算の80%に到達`,
    budget_95_percent: `${usageBasedBudget ? '推定利用額' : '予約を含む予算判定額'}が予算の95%に到達`,
    budget_100_percent: `${usageBasedBudget ? '推定利用額' : '予約を含む予算判定額'}が予算に到達または超過`,
  });
  const formatMoney = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value)
      ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value)
      : '未取得';
  const formatDate = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value)
      ? new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium' }).format(value)
      : '未確認';
  const meterEstimate = (meter: Record<string, any>) => {
    if (
      !overview?.rates_confirmed ||
      !overview?.status?.estimate_known ||
      typeof meter.rate_usd !== 'number' ||
      typeof meter.attempted !== 'number'
    )
      return null;
    return meter.rate_usd * meter.attempted;
  };
  const usageKnown = $derived(overview?.status?.usage_known === true);
  const estimateKnown = $derived(overview?.status?.estimate_known === true);
  const updatedAt = $derived(overview?.updated_at_ms);
  let invoiceList = $state<any[] | null>(null);
  const invoices = $derived(invoiceList ?? data.invoices ?? []);
  let invoiceMonth = $state('');
  let invoiceRef = $state('');
  let invoiceTotal = $state<number | undefined>();
  let invoiceTax = $state<number | undefined>();
  let invoiceConfirmed = $state(false);
  let invoiceBusy = $state(false);
  let invoiceStatus = $state('');
  let invoiceMeters = $state<Record<string, { units?: number; cost?: number }>>({});
  async function importInvoice(event: SubmitEvent) {
    event.preventDefault();
    if (!invoiceMonth || !invoiceRef || invoiceTotal === undefined || !invoiceConfirmed) return;
    const [year, month] = invoiceMonth.split('-').map(Number);
    const items = Object.entries(invoiceMeters).filter(
      ([, item]) => item.units !== undefined || item.cost !== undefined,
    );
    if (items.some(([, item]) => item.units === undefined || item.cost === undefined)) {
      invoiceStatus = 'メーター別の件数と金額を両方入力してください。';
      return;
    }
    invoiceBusy = true;
    invoiceStatus = '';
    try {
      const r = await fetch('/api/usage/nrf-cloud/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          period_start_ms: Date.UTC(year, month - 1, 1),
          period_end_ms: Date.UTC(year, month, 1),
          invoice_ref: invoiceRef,
          currency: 'USD',
          total_usd: invoiceTotal,
          tax_usd: invoiceTax ?? null,
          meters: items.map(([meter, item]) => ({ meter, units: item.units, cost_usd: item.cost })),
          source: 'manual',
          confirmed: true,
        }),
      });
      const result = await r.json();
      if (!r.ok)
        throw new Error(
          result.code === 'invoice_reference_exists'
            ? 'この請求参照番号は登録済みです。'
            : '請求期間または金額を確認してください。',
        );
      invoiceList = result.invoices;
      invoiceStatus = '請求額を登録しました。';
      invoiceConfirmed = false;
    } catch (e) {
      invoiceStatus = e instanceof Error ? e.message : '登録できませんでした。';
    } finally {
      invoiceBusy = false;
    }
  }
</script>

<svelte:head>
  <title>クラウド使用量 | GeoLogKit</title>
</svelte:head>

<section class="intro">
  <div>
    <p class="muted">nRF Cloud · 契約と利用量</p>
    <h2>クラウド使用量</h2>
  </div>
  <div class="usage-actions">
    <a class="outline usage-billing-link" href="/settings/integrations/nrf-cloud">契約確認</a>
    <a class="outline usage-billing-link" href={data.billingUrl} target="_blank" rel="noreferrer">
      nRF Cloud Billing ↗
    </a>
  </div>
</section>

<div class="usage-stack">
  {#if !overview}
    <section class="usage-status" role="status">
      <span class="usage-status-mark" aria-hidden="true">!</span>
      <div>
        <strong>利用状況を取得できません</strong>
        <p>
          APIが利用可能になった後に、確認済みの契約情報と台帳を表示します。未取得値を0として扱いません。
        </p>
      </div>
    </section>
  {:else if plan?.plan === 'unknown' || plan?.source === 'unknown'}
    <section class="usage-status" role="status">
      <span class="usage-status-mark" aria-hidden="true">!</span>
      <div>
        <strong>nRF Cloudの契約が未確認です</strong>
        <p>
          管理画面のBillingで契約・請求期間を確認してください。確認が終わるまで、プランと利用可能枠は確定しません。
        </p>
      </div>
    </section>
  {/if}

  <section class="metrics usage-overview" aria-label="使用量の概要">
    <article>
      <span class="metric-label">今月の推定額</span><strong>
        {formatMoney(estimate?.estimated_usd)}
      </strong>
    </article>
    <article>
      <span class="metric-label">月末予測</span><strong>
        {formatMoney(estimate?.forecast_usd)}
      </strong>
    </article>
    <article>
      <span class="metric-label">最多のリクエスト</span>
      <strong>{topMeter ? `${topMeter.attempted}回` : '記録なし'}</strong>
      <small>{topMeter ? (meterNames[topMeter.key] ?? topMeter.key) : '—'}</small>
    </article>
    <article>
      <span class="metric-label">バッテリー残り</span><strong>
        {typeof batteryEstimate?.remaining_hours === 'number'
          ? `${(batteryEstimate.remaining_hours / 24).toFixed(1)}日`
          : '未推定'}
      </strong><small>
        {batteryEstimate?.quality === 'unavailable'
          ? '電池のみの実測が不足'
          : batteryEstimate
            ? '直近12時間から推定'
            : 'データ未取得'}
      </small>
    </article>
  </section>

  {#if capForecasts.length}
    <section class="panel usage-section" aria-label="月間の利用予測">
      <div class="panel-head">
        <h3>{plan?.plan === 'free' ? '無料枠の到達予測' : '月間目安の到達予測'}</h3>
        <span class="usage-freshness">期間中の平均ペースで計算</span>
      </div>
      <div class="forecast-list">
        {#each capForecasts as forecast (forecast.meter_key)}
          <div class="status-row">
            <span>{meterNames[forecast.meter_key] ?? forecast.meter_key}</span>
            <strong>
              {forecast.current_count >= forecast.monthly_cap
                ? '到達済み'
                : forecast.estimated_exhaustion_at_ms
                  ? formatDate(forecast.estimated_exhaustion_at_ms)
                  : typeof forecast.average_daily_usage === 'number'
                    ? '期間内の到達見込みなし'
                    : '利用データ不足'}
            </strong>
            <small>
              {forecast.current_count} / {forecast.monthly_cap}件
            </small>
          </div>
        {/each}
      </div>
    </section>
  {/if}
  {#if plan?.plan === 'pro'}
    <p class="usage-method-note">Proの回数はGeoLogKitで設定した管理用の目安です。</p>
  {/if}

  {#if spikes.length}
    <section class="usage-alerts" aria-label="利用量の急増">
      {#each spikes as spike, i (i)}
        <p>
          {meterNames[spike.meter_key] ??
            spike.meter_key}の利用が直近1時間で増加しています。{spike.count}件（過去7日平均 {spike.baseline_count.toFixed(
            2,
          )}件/時{typeof spike.ratio === 'number'
            ? `、${spike.ratio.toFixed(1)}倍`
            : '、比較基準データなし'}）
        </p>
      {/each}
    </section>
  {/if}

  <section class="panel usage-section" aria-label="測位効率">
    <div class="panel-head">
      <h3>測位効率</h3>
      <a
        href={data.device
          ? `/location-usage?device=${encodeURIComponent(data.device.id)}`
          : '/location-usage'}
      >
        方式別の詳細 ↗
      </a>
    </div>
    <p class="usage-method-note">
      今月の選択端末の成功数 ÷ 試行数。補助データの取得成功とGNSSの測位成功は別に集計しています。
    </p>
    <div class="metrics efficiency-metrics">
      <article>
        <span class="metric-label">Wi-Fi / Cell測位成功率</span><strong>
          {groundfixRate === null ? '未取得' : `${groundfixRate}%`}
        </strong><small>
          {groundfix ? `${groundfix.succeeded} / ${groundfix.attempted}件` : '測位要求の記録待ち'}
        </small>
      </article>
      <article>
        <span class="metric-label">A-GNSS / P-GNSS取得成功率</span><strong>
          {agnss?.attempted
            ? `${Math.round((agnss.succeeded / agnss.attempted) * 100)}%`
            : '未取得'}
        </strong><small>
          {agnss ? `${agnss.succeeded} / ${agnss.attempted}件` : '測位要求の記録待ち'}
        </small>
      </article>
    </div>
  </section>

  <section class="panel usage-section" aria-label="バッテリー消費分析">
    <div class="panel-head">
      <h3>バッテリー消費</h3>
      <span class="usage-freshness">{data.device?.name ?? 'デバイス未選択'}</span>
    </div>
    <p class="usage-method-note">
      直近12時間の電池駆動時を集計。残り日数は同じ使い方で残量5%になるまでの推定です。
    </p>
    {#if movementBreakdown.length}
      <div class="table-wrap">
        <table>
          <thead><tr><th>状態</th><th>観測時間</th><th>消費率</th><th>記録数</th></tr></thead>
          <tbody>
            {#each movementBreakdown as mode (mode.state)}
              <tr>
                <td>
                  {mode.state === 'moving'
                    ? '移動中'
                    : mode.state === 'stationary'
                      ? '静止中'
                      : mode.state}
                </td>
                <td>{Math.round(mode.duration_s / 60)}分</td>
                <td>
                  {typeof mode.discharge_pct_per_hour === 'number'
                    ? `${mode.discharge_pct_per_hour.toFixed(2)}% / 時間`
                    : '未推定'}
                </td>
                <td>{mode.sample_count ?? 0}件</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="usage-empty">移動中・静止中の電池のみの観測が揃うと消費率を表示します。</p>
    {/if}
  </section>

  <section class="panel usage-context" aria-label="請求期間と更新情報">
    <span>
      契約 <strong>
        {planNames[plan?.plan ?? 'unknown'] ?? '未確認'} · {plan?.source === 'provider_verified'
          ? 'Providerで確認'
          : plan?.source === 'manual_verified'
            ? '手動確認'
            : '確認が必要'}
      </strong>
    </span>
    <span>
      請求期間 <strong>
        {formatDate(plan?.period_start_ms)} – {formatDate(plan?.period_end_ms)}
      </strong>
    </span>
    <span>確認日 <strong>{formatDate(plan?.confirmed_at_ms)}</strong></span>
    <span>
      有効デバイス <strong>
        {typeof plan?.active_device_count === 'number' ? plan.active_device_count : '未取得'}
      </strong>
    </span>
    <span>最終更新 <strong>{formatDate(updatedAt)}</strong></span>
  </section>

  {#if estimateKnown && !usageKnown}
    <p class="usage-method-note">
      推定額はGeoLogKitが記録したリクエストと料金表から算出しています。nRF
      Cloud側の請求利用量と確定請求額はまだ照合されていません。
    </p>
  {/if}

  {#if alerts.length}
    <section class="usage-alerts" aria-label="利用上の注意">
      {#each alerts as alert, i (i)}
        <p>
          {typeof alert === 'string'
            ? (alertNames[alert] ?? '利用上の確認があります')
            : (alert.message ?? alert.code ?? '利用上の確認があります')}
        </p>
      {/each}
    </section>
  {/if}

  <section class="panel usage-section">
    <div class="panel-head">
      <h3>メーター別利用量</h3>
      <span class:unknown={!usageKnown} class="usage-freshness">
        {usageKnown
          ? 'Provider利用量を取得済み'
          : estimateKnown
            ? 'GeoLogKit推定 · Provider請求利用量は未取得'
            : '推定利用量は未取得'}
        · 料金表 {overview?.rates_confirmed ? '確認済み' : '未確認'}
      </span>
    </div>
    {#if meters.length}
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>メーター</th><th>試行</th><th>成功</th><th>失敗</th><th> 不確定 </th><th>
                月間目安
              </th><th>GeoLogKit推定額</th>
            </tr>
          </thead>
          <tbody>
            {#each meters as meter (meter.key)}
              <tr>
                <td>{meterNames[meter.key] ?? meter.key}</td>
                <td>{meter.attempted ?? '—'}</td><td>{meter.succeeded ?? '—'}</td>
                <td>{meter.failed ?? '—'}</td><td>{meter.uncertain ?? '—'}</td>
                <td>{meter.cap > 0 ? meter.cap : '—'}</td>
                <td>{formatMoney(meterEstimate(meter))}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="usage-empty">
        メーター別の利用量はまだありません。契約確認後に、推定・確定・不確定の値を分けて表示します。単価×試行数は参考推定で、請求額ではありません。
      </p>
    {/if}
  </section>

  <section class="panel usage-section">
    <div class="panel-head">
      <h3>日別の利用状況</h3>
      <span class="usage-freshness">UTC</span>
    </div>
    {#if dailySeries.length}
      <div class="daily-chart" aria-label="日ごとのクラウド利用試行数">
        {#each dailySeries as point (point.day_ms)}
          <div
            class="daily-column"
            title={`${formatDate(point.day_ms)} Wi-Fi / Cell ${point.wifiCell}件、A-GNSS / P-GNSS ${point.agnss}件`}
          >
            <span
              class="daily-bar-stack"
              style={`height:${Math.max(3, (point.count / dailyMax) * 100)}%`}
            >
              <span class="daily-bar agnss-bar" style={`flex:${point.agnss}`}></span>
              <span class="daily-bar wifi-bar" style={`flex:${point.wifiCell}`}></span>
            </span>
            <small>
              {new Intl.DateTimeFormat('ja-JP', { day: 'numeric', timeZone: 'UTC' }).format(
                point.day_ms,
              )}
            </small>
          </div>
        {/each}
      </div>
      <p class="chart-caption">
        <span class="agnss-key">■</span> A-GNSS / P-GNSS　<span class="wifi-key">■</span> Wi-Fi / Cell
        · 日ごとの試行数
      </p>
    {/if}
    {#if records.length}
      <div class="table-wrap">
        <table>
          <thead><tr><th>日付</th><th>メーター</th><th>試行</th><th>推定額</th></tr></thead>
          <tbody>
            {#each records as row, i (`${row.day_ms}-${row.meter_key}-${i}`)}
              <tr>
                <td>
                  <time datetime={new Date(row.day_ms).toISOString()}>
                    {new Intl.DateTimeFormat('ja-JP', {
                      month: 'numeric',
                      day: 'numeric',
                      timeZone: 'UTC',
                    }).format(row.day_ms)}
                  </time>
                </td>
                <td>{meterNames[row.meter_key] ?? row.meter_key}</td><td>
                  {row.attempted ?? '—'} 回
                </td>
                <td>
                  {overview?.rates_confirmed && estimateKnown
                    ? formatMoney(row.estimated_usd)
                    : '未取得'}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="usage-empty">
        日別台帳は未取得です。データがない状態と利用量ゼロを区別して表示します。
      </p>
    {/if}
  </section>

  <section class="panel usage-budget" aria-label="予算状態">
    <div class="panel-head">
      <h3>予算と料金</h3>
    </div>
    <dl>
      <div>
        <dt>月間予算</dt>
        <dd>{formatMoney(plan?.budget_usd)}</dd>
      </div>
      <div>
        <dt>{usageBasedBudget ? '推定利用額ベースの残り' : '予約を含む残り予算'}</dt>
        <dd>{formatMoney(estimate?.remaining_usd)}</dd>
      </div>
      <div>
        <dt>最低料金</dt>
        <dd>{formatMoney(estimate?.minimum_usd)}</dd>
      </div>
      <div>
        <dt>Provider確定請求</dt>
        <dd>{formatMoney(estimate?.actual_usd)}</dd>
      </div>
      <div>
        <dt>結果未確定のリクエスト額</dt>
        <dd>{formatMoney(estimate?.uncertain_usd)}</dd>
      </div>
    </dl>
    <p>
      {usageBasedBudget
        ? '予算は記録されたリクエスト、デバイス料金、最低料金から算出した推定利用額で判定します。'
        : '予算の停止判定では、端末向けの予約枠も考慮します。'}
      表示する金額は契約・料金表の確認状態に依存します。GeoLogKitの予算設定はnRF Cloudの契約や請求額を変更せず、請求の上限も保証しません。
    </p>
  </section>

  {#if overview?.plan?.org_scope}
    <section class="panel invoice-panel">
      <div class="panel-head">
        <div>
          <h3>確定請求の照合</h3>
          <p>Billingで確認した終了済みの月の請求を登録できます。</p>
        </div>
      </div>
      {#each invoices as invoice}
        <div class="status-row">
          <span>{formatDate(invoice.period_start_ms)} · {invoice.invoice_ref}</span><strong>
            {formatMoney(invoice.total_usd)}
          </strong>
        </div>
        <p class="muted">
          記録されたリクエストの推定 {formatMoney(invoice.local_request_estimate_usd)} · 税 {formatMoney(
            invoice.tax_usd,
          )}
        </p>
        {#each invoice.meters as item}<div class="status-row">
            <span>{meterNames[item.meter] ?? item.meter}</span><span>
              請求 {item.units}件 / 台帳 {item.local_attempted}件 · {formatMoney(item.cost_usd)}
            </span>
          </div>{/each}
      {/each}
      <details class="invoice-register">
        <summary>請求を登録</summary>
        <form class="export-form invoice-form" onsubmit={importInvoice}>
          <label>請求月<input type="month" bind:value={invoiceMonth} required /></label>
          <label>請求参照番号<input bind:value={invoiceRef} maxlength="128" required /></label>
          <label>
            確定請求額 (USD)<input
              type="number"
              min="0"
              step="0.000001"
              bind:value={invoiceTotal}
              required
            />
          </label>
          <label>
            税額 (USD、任意)<input type="number" min="0" step="0.000001" bind:value={invoiceTax} />
          </label>
          <details class="invoice-breakdown">
            <summary>サービス別の請求内訳（任意）</summary>
            {#each Object.entries(meterNames) as [key, label]}
              <div class="invoice-meter-row">
                <span>{label}</span><label>
                  件数<input
                    type="number"
                    min="0"
                    step="1"
                    value={invoiceMeters[key]?.units}
                    oninput={(e) => {
                      invoiceMeters[key] = {
                        ...invoiceMeters[key],
                        units:
                          e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value),
                      };
                    }}
                  />
                </label><label>
                  USD<input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={invoiceMeters[key]?.cost}
                    oninput={(e) => {
                      invoiceMeters[key] = {
                        ...invoiceMeters[key],
                        cost:
                          e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value),
                      };
                    }}
                  />
                </label>
              </div>
            {/each}
          </details>
          <label class="invoice-confirm">
            <input type="checkbox" bind:checked={invoiceConfirmed} /> nRF Cloudの確定請求と一致する内容です
          </label>
          <button class="primary" disabled={!invoiceConfirmed || invoiceBusy}>
            {invoiceBusy ? '登録中…' : '登録'}
          </button>
          <p role="status">{invoiceStatus}</p>
        </form>
      </details>
    </section>
  {/if}
</div>

<style>
  .usage-stack {
    display: grid;
    gap: 24px;
    min-width: 0;
  }
  .usage-section,
  .usage-budget,
  .invoice-panel,
  .invoice-breakdown {
    min-width: 0;
  }
  .usage-section .table-wrap {
    min-width: 0;
    max-width: 100%;
    overflow-x: auto;
    overscroll-behavior-x: contain;
  }
  .usage-context > span,
  .usage-context strong {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .invoice-panel {
    display: grid;
    gap: 16px;
  }
  .invoice-panel .panel-head {
    margin-bottom: 0;
  }
  .invoice-register {
    border-top: 1px solid var(--glk-border);
    padding-top: 16px;
  }
  .invoice-register summary,
  .invoice-breakdown summary {
    cursor: pointer;
    font-weight: 600;
  }
  .invoice-form {
    margin-top: 20px;
  }
  .invoice-breakdown,
  .invoice-confirm,
  .invoice-form p {
    grid-column: 1 / -1;
  }
  .invoice-breakdown {
    padding: 16px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .invoice-meter-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 112px) minmax(0, 112px);
    align-items: end;
    gap: 12px;
    padding: 12px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .invoice-meter-row > * {
    min-width: 0;
  }
  .invoice-form .invoice-confirm {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .invoice-confirm input {
    min-height: auto;
    padding: 0;
  }
  .usage-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .usage-billing-link {
    text-decoration: none;
    font-size: 13px;
    white-space: nowrap;
  }
  .usage-status {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    padding: 18px 20px;
    border-left: 3px solid var(--glk-warning, #d5a43b);
    background: var(--glk-surface);
  }
  .usage-status-mark {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border: 1px solid var(--glk-border);
    border-radius: 50%;
    font-weight: 700;
  }
  .usage-status strong {
    display: block;
  }
  .usage-status p {
    margin: 4px 0 0;
    color: var(--glk-muted);
    font-size: 13px;
  }
  .usage-context {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 26px;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-method-note {
    margin: 0;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-context strong {
    margin-left: 5px;
    color: var(--glk-text);
    font-weight: 550;
  }
  .usage-alerts {
    padding: 2px 16px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .usage-alerts p {
    margin: 12px 0;
  }
  .usage-overview {
    margin: 0;
    grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  }
  .usage-freshness {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-freshness.unknown {
    color: var(--glk-warning, #a87910);
  }
  .usage-empty {
    padding: 18px 0;
    border-top: 1px solid var(--glk-border);
    color: var(--glk-muted);
    font-size: 13px;
  }
  .usage-overview article,
  .usage-freshness,
  .status-row > * {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .forecast-list {
    display: grid;
    gap: 12px;
  }
  .forecast-list .status-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 12px;
  }
  .forecast-list small {
    color: var(--glk-muted);
    white-space: nowrap;
  }
  .efficiency-metrics {
    margin: 0;
    grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr));
  }
  .daily-chart {
    display: flex;
    align-items: stretch;
    gap: 5px;
    height: 150px;
    overflow-x: auto;
    padding: 12px 2px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .daily-column {
    display: flex;
    flex: 1 0 18px;
    min-width: 18px;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 5px;
    color: var(--glk-muted);
  }
  .daily-bar-stack {
    display: flex;
    width: min(100%, 24px);
    min-height: 3px;
    flex-direction: column;
  }
  .daily-bar {
    min-height: 0;
  }
  .agnss-bar,
  .agnss-key {
    background: var(--glk-track);
    color: var(--glk-track);
  }
  .wifi-bar,
  .wifi-key {
    background: var(--glk-wifi);
    color: var(--glk-wifi);
  }
  .daily-column small {
    font-size: 10px;
  }
  .chart-caption {
    margin: 10px 0 0;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-budget {
    display: grid;
    grid-template-columns: 1fr;
    gap: 18px;
  }
  .usage-budget dl {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 12px;
    margin: 0;
  }
  .usage-budget dt {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-budget dd {
    margin: 7px 0 0;
    font-size: 20px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .usage-budget p {
    grid-column: 1 / -1;
    margin: 0;
    color: var(--glk-muted);
    font-size: 12px;
  }
  @media (max-width: 760px) {
    .usage-stack {
      gap: 16px;
    }
    .invoice-form {
      grid-template-columns: 1fr;
    }
    .invoice-meter-row {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    }
    .invoice-meter-row > span {
      grid-column: 1 / -1;
    }
    .usage-overview {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .usage-budget dl {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .forecast-list .status-row {
      gap: 4px;
      grid-template-columns: minmax(0, 1fr);
    }
    .forecast-list small {
      grid-column: 1 / -1;
    }
  }
  @media (max-width: 359px) {
    .usage-overview {
      grid-template-columns: 1fr;
    }
    .invoice-breakdown {
      padding: 10px;
    }
    .invoice-meter-row {
      gap: 8px;
    }
    .usage-actions {
      width: 100%;
    }
    .usage-billing-link {
      white-space: normal;
      overflow-wrap: anywhere;
    }
  }
</style>
