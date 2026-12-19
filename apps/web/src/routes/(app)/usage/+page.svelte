<script lang="ts">
  let { data } = $props();
  const overview = $derived(data.overview);
  const plan = $derived(overview?.plan);
  const estimate = $derived(overview?.estimate);
  const meters = $derived(overview?.meters ?? []);
  const alerts = $derived(overview?.alerts ?? []);
  const records = $derived(data.daily?.records ?? []);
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
  const alertNames: Record<string, string> = {
    plan_unknown: '契約プランを確認してください',
    period_invalid: '請求期間が確認できません',
    confirmation_expired: '契約確認が古くなっています。Billingで再確認してください',
    org_scope_unknown: '組織・プロジェクトを確認してください',
    rate_card_unconfirmed: '料金表は未確認のため、金額を見積として表示できません',
    overage_consent_required: '予算超過ポリシーの同意が必要です',
    budget_50_percent: '予算の50%に到達',
    budget_80_percent: '予算の80%に到達',
    budget_95_percent: '予算の95%に到達',
    budget_100_percent: '予算の100%に到達または超過',
  };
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
</script>

<svelte:head>
  <title>クラウド使用量 | GeoLogKit</title>
</svelte:head>

<section class="intro usage-intro">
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

<section class="usage-overview" aria-label="使用量の概要">
  <div class="usage-plan">
    <span class="eyebrow">契約状態</span>
    <strong>{planNames[plan?.plan ?? 'unknown'] ?? '未確認'}</strong>
    <small>
      {plan?.source === 'provider_verified'
        ? 'Providerで確認'
        : plan?.source === 'manual_verified'
          ? '手動確認'
          : '確認が必要'}
    </small>
  </div>
  <dl class="usage-stats">
    <div>
      <dt>今月の推定額</dt>
      <dd>{formatMoney(estimate?.estimated_usd)}</dd>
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
      <dt>月末予測</dt>
      <dd>{formatMoney(estimate?.forecast_usd)}</dd>
    </div>
  </dl>
</section>

<section class="usage-context" aria-label="請求期間と更新情報">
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
    推定額はGeoLogKitの記録・予約・未確定分から算出しています。nRF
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

<section class="usage-section">
  <div class="usage-section-heading">
    <div>
      <p class="eyebrow">METER BREAKDOWN</p>
      <h3>メーター別利用量</h3>
    </div>
    <span class:unknown={!usageKnown} class="usage-freshness">
      {usageKnown
        ? 'Provider利用量を取得済み'
        : estimateKnown
          ? 'GeoLogKit推定 · Provider請求利用量は未取得'
          : '推定利用量は未取得'}
      · 料金表 {overview.rates_confirmed ? '確認済み' : '未確認'}
    </span>
  </div>
  {#if meters.length}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>メーター</th><th>経路</th><th>試行</th><th>成功</th><th>失敗</th><th>不確定</th><th>
              上限
            </th><th>GeoLogKit推定額</th>
          </tr>
        </thead>
        <tbody>
          {#each meters as meter (meter.key)}
            <tr>
              <td>{meterNames[meter.key] ?? meter.key}</td>
              <td>経路内訳は未提供</td>
              <td>{meter.attempted ?? '—'}</td><td>{meter.succeeded ?? '—'}</td>
              <td>{meter.failed ?? '—'}</td><td>{meter.uncertain ?? '—'}</td>
              <td>{meter.cap == null ? '—' : meter.cap}</td>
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

<section class="usage-section">
  <div class="usage-section-heading">
    <div>
      <p class="eyebrow">DAILY ACTIVITY</p>
      <h3>日別の利用状況</h3>
    </div>
    <span class="usage-freshness">JST</span>
  </div>
  {#if records.length}
    <div class="usage-daily" role="list" aria-label="日別利用量">
      {#each records as row, i (`${row.day_ms}-${row.meter_key}-${i}`)}
        <div class="usage-day" role="listitem">
          <time datetime={new Date(row.day_ms).toISOString()}>
            {new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric' }).format(
              row.day_ms,
            )}
          </time>
          <span>{meterNames[row.meter_key] ?? row.meter_key}</span>
          <strong>{row.attempted ?? '—'} 回</strong>
          <small>
            {overview.rates_confirmed && estimateKnown ? formatMoney(row.estimated_usd) : '未取得'}
          </small>
        </div>
      {/each}
    </div>
  {:else}
    <p class="usage-empty">
      日別台帳は未取得です。データがない状態と利用量ゼロを区別して表示します。
    </p>
  {/if}
</section>

<section class="usage-budget" aria-label="予算状態">
  <div>
    <p class="eyebrow">BUDGET CONTROL</p>
    <h3>予算と予約</h3>
  </div>
  <dl>
    <div>
      <dt>月間予算</dt>
      <dd>{formatMoney(plan?.budget_usd)}</dd>
    </div>
    <div>
      <dt>残り予算</dt>
      <dd>{formatMoney(estimate?.remaining_usd)}</dd>
    </div>
    <div>
      <dt>予約済み</dt>
      <dd>{formatMoney(estimate?.reserved_usd)}</dd>
    </div>
    <div>
      <dt>不確定分</dt>
      <dd>{formatMoney(estimate?.uncertain_usd)}</dd>
    </div>
  </dl>
  <p>
    表示する金額は契約・料金表の確認状態に依存します。GeoLogKitの予算設定はnRF
    Cloudの契約や請求額を変更せず、請求の上限も保証しません。
  </p>
</section>

<style>
  .usage-intro {
    align-items: center;
  }
  .usage-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .usage-intro h2 {
    margin: 2px 0 0;
    font-size: clamp(28px, 4vw, 38px);
    letter-spacing: -0.04em;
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
    margin-bottom: 16px;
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
  .usage-overview {
    display: grid;
    grid-template-columns: minmax(150px, 0.7fr) 3fr;
    border-top: 1px solid var(--glk-border);
    border-bottom: 1px solid var(--glk-border);
  }
  .usage-plan {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    padding: 20px 24px 20px 0;
    border-right: 1px solid var(--glk-border);
  }
  .usage-plan strong {
    font-size: 24px;
    letter-spacing: -0.03em;
  }
  .usage-plan small {
    color: var(--glk-muted);
  }
  .usage-stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    margin: 0;
  }
  .usage-stats div {
    padding: 20px 16px;
    border-right: 1px solid var(--glk-border);
  }
  .usage-stats div:last-child {
    border-right: 0;
  }
  .usage-stats dt,
  .usage-budget dt {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-stats dd,
  .usage-budget dd {
    margin: 7px 0 0;
    font-size: 21px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }
  .usage-context {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 26px;
    padding: 12px 0 24px;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .usage-method-note {
    margin: -10px 0 22px;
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
    margin-bottom: 18px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .usage-alerts p {
    margin: 12px 0;
  }
  .usage-section {
    margin: 24px 0;
  }
  .usage-section-heading {
    display: flex;
    align-items: end;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 10px;
  }
  .usage-section-heading h3,
  .usage-budget h3 {
    margin: 2px 0 0;
    font-size: 18px;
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
  .usage-daily {
    border-top: 1px solid var(--glk-border);
  }
  .usage-day {
    display: grid;
    grid-template-columns: 90px minmax(150px, 1fr) 100px 100px;
    gap: 16px;
    align-items: center;
    padding: 11px 4px;
    border-bottom: 1px solid var(--glk-border);
    font-size: 13px;
  }
  .usage-day time,
  .usage-day small {
    color: var(--glk-muted);
  }
  .usage-day strong {
    font-variant-numeric: tabular-nums;
  }
  .usage-budget {
    display: grid;
    grid-template-columns: minmax(180px, 0.8fr) 3fr;
    gap: 18px;
    padding: 18px 0;
    border-top: 1px solid var(--glk-border);
    border-bottom: 1px solid var(--glk-border);
  }
  .usage-budget dl {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
    margin: 0;
  }
  .usage-budget p {
    grid-column: 1 / -1;
    margin: 0;
    color: var(--glk-muted);
    font-size: 12px;
  }
  @media (max-width: 760px) {
    .usage-overview {
      grid-template-columns: 1fr;
    }
    .usage-plan {
      padding: 16px 0;
      border-right: 0;
      border-bottom: 1px solid var(--glk-border);
    }
    .usage-stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .usage-stats div:nth-child(2) {
      border-right: 0;
    }
    .usage-stats div:nth-child(-n + 2) {
      border-bottom: 1px solid var(--glk-border);
    }
    .usage-budget {
      grid-template-columns: 1fr;
    }
    .usage-budget dl {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .usage-day {
      grid-template-columns: 64px 1fr auto;
      gap: 8px;
    }
    .usage-day small {
      grid-column: 2;
    }
  }
  @media (max-width: 420px) {
    .usage-intro {
      align-items: flex-start;
      flex-direction: column;
    }
    .usage-day {
      grid-template-columns: 60px 1fr;
    }
    .usage-day strong,
    .usage-day small {
      grid-column: 2;
    }
  }
</style>
