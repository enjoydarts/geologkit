<script lang="ts">
  import { onMount } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import MapView from '$lib/MapView.svelte';
  import MetricChart from '$lib/MetricChart.svelte';
  let { data } = $props();
  const summary = $derived(data.summary as any);
  const lastGoodRecord = $derived(summary?.last_good_location);
  const lastGood = $derived(lastGoodRecord?.data);
  const environmentRecord = $derived(summary?.environment);
  const environment = $derived(environmentRecord?.data);
  const health = $derived(summary?.health?.data);
  const locations = $derived(data.locations as import('$lib/track').LocationRecord[]);
  const envRows = $derived(
    (data.environmentRows ?? []) as {
      observed_at_ms: number;
      data?: Record<string, number | null>;
    }[],
  );
  const observedAt = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value)
      ? new Intl.DateTimeFormat('ja-JP', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZoneName: 'short',
        }).format(value)
      : '時刻不明';
  let addressBusy = $state(false);
  let addressRecordId = $state('');
  let address = $state<{ formatted: string; uncertainty: number } | null>(null);
  let addressStatus = $state('');
  let addressRequery = $state(false);
  const addressEligible = $derived(
    lastGood?.status === 'ok' &&
      ['gnss', 'wifi', 'groundfix'].includes(lastGood.method) &&
      typeof lastGood.accuracy_m === 'number' &&
      lastGood.accuracy_m <= 50 &&
      lastGoodRecord?.observed_at_ms != null,
  );

  async function lookupAddress() {
    const deviceId = data.device?.id;
    const recordId = lastGoodRecord?.id;
    if (!deviceId || !recordId || !addressEligible || addressBusy) return;
    const requery = addressRecordId === recordId && addressRequery;
    if (
      !window.confirm(
        'この測位点の座標をnRF Cloudへ送信して、住所を取得します。リクエストが課金対象になる場合があります。続けますか？',
      )
    )
      return;
    addressBusy = true;
    addressRecordId = recordId;
    address = null;
    addressStatus = '';
    try {
      const response = await fetch(
        `/api/devices/${encodeURIComponent(deviceId)}/locations/${encodeURIComponent(recordId)}/reverse-geocode`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: crypto.randomUUID(), consent: true, requery }),
        },
      );
      const result = await response.json();
      if (response.ok && result.status === 'ok') {
        address = result.address;
        addressRequery = true;
      } else {
        const code = result.code ?? result.status;
        const messages: Record<string, string> = {
          c2c_not_configured: 'nRF CloudのOAT設定が必要です。',
          c2c_not_enabled: 'nRF Cloud連携設定で住所取得を許可してください。',
          requery_required: '取得履歴があります。再取得すると新しいリクエストになります。',
          request_pending:
            '前回の取得結果が確定していません。2分以上経過した場合は明示的に再取得できます。',
          not_found: '住所を特定できませんでした。',
          unauthorized: 'nRF Cloudへの認証を確認してください。',
          uncertain: '住所取得の結果が不明です。',
        };
        const reasons: Record<string, string> = {
          provider_http_error: `nRF CloudのHTTP応答に問題があります（${result.http_status ?? '不明'}）。`,
          provider_response_invalid: 'nRF Cloudの応答形式を確認できませんでした。',
          provider_response_too_large: 'nRF Cloudの応答が大きすぎました。',
          provider_redirect: 'nRF Cloudから未確認の接続先へのリダイレクトが返されました。',
          timeout: 'nRF Cloudからの応答が時間内に届きませんでした。',
          transport_error: 'nRF Cloudへの通信に失敗しました。',
        };
        const transportReasons: Record<string, string> = {
          runtime: 'WorkerのAPI接続処理に問題があります。',
          invalid_header: 'OATの入力形式を確認してください。',
          tls: 'nRF Cloudとの暗号化通信に失敗しました。',
          response_stream: 'nRF Cloudの応答の読み取りに失敗しました。',
        };
        addressStatus =
          transportReasons[result.transport_kind] ??
          reasons[result.reason] ??
          messages[code] ??
          '住所を取得できませんでした。';
        addressRequery = [
          'requery_required',
          'request_pending',
          'not_found',
          'uncertain',
          'unauthorized',
        ].includes(code);
      }
    } catch {
      addressStatus = '通信結果が不明です。利用履歴を確認してください。';
    } finally {
      addressBusy = false;
    }
  }

  onMount(() => {
    let refreshing = false;
    const refresh = async () => {
      if (refreshing || document.visibilityState !== 'visible') return;
      refreshing = true;
      try {
        await invalidateAll();
      } catch {
        // Keep the last rendered data when the API is temporarily unavailable.
      } finally {
        refreshing = false;
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = window.setInterval(() => void refresh(), 60_000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  });
</script>

<section class="intro overview-intro">
  <div>
    <p class="muted">{data.device?.name ?? 'デバイス'} · 今日の記録</p>
    <h2>概要</h2>
  </div>
  <span class="outline">過去24時間</span>
</section>

<div class="overview-grid">
  <section class="panel overview-map">
    <div class="panel-head">
      <div>
        <h3>位置と軌跡</h3>
        <p>記録された測位点 · 欠測区間は接続しません</p>
      </div>
      <a href="/tracks">履歴を見る ↗</a>
    </div>
    {#if data.locationsTruncated}<p class="muted">
        直近24時間から3,000件を表示しています。続きは「移動履歴」で確認できます。
      </p>{/if}
    {#key data.device?.id}<MapView
        points={locations}
        focusPoint={lastGoodRecord as import('$lib/track').LocationRecord | null}
      />{/key}
    <div class="fix-summary">
      <div>
        <span class="metric-label">最終測位</span>
        <strong>
          {lastGood?.status === 'ok' ? observedAt(lastGoodRecord.observed_at_ms) : '—'}
        </strong>
      </div>
      <div>
        <span class="metric-label">測位方式・精度</span>
        <strong>
          {lastGood?.status === 'ok'
            ? `${lastGood.method ?? '—'} · ${lastGood.accuracy_m == null ? '精度不明' : `±${lastGood.accuracy_m} m`}`
            : '位置データなし'}
        </strong>
      </div>
      {#if lastGood?.status === 'ok'}
        <div class="coordinates">
          <span class="metric-label">座標</span>
          <strong>{Number(lastGood.lat).toFixed(5)}, {Number(lastGood.lon).toFixed(5)}</strong>
        </div>
      {/if}
    </div>
    {#if lastGood?.status === 'ok'}
      <div class="address-lookup">
        <button class="outline" disabled={!addressEligible || addressBusy} onclick={lookupAddress}>
          {addressBusy
            ? '取得中…'
            : addressRecordId === lastGoodRecord?.id && addressRequery
              ? '住所を再取得'
              : '住所を取得'}
        </button>
        {#if !addressEligible}<small class="muted">精度50m以内の測位点が対象です。</small>{/if}
        {#if addressRecordId === lastGoodRecord?.id && address}
          <p>
            {address.formatted}
            <small class="muted">住所候補までの距離 {Math.round(address.uncertainty)}m</small>
          </p>
        {:else if addressRecordId === lastGoodRecord?.id && addressStatus}
          <p role="status" class="muted">{addressStatus}</p>
        {/if}
      </div>
    {/if}
  </section>

  <aside class="overview-side">
    <section class="panel observation-panel">
      <div class="panel-head">
        <div>
          <h3>最新の観測</h3>
          <p>
            {environmentRecord?.observed_at_ms != null
              ? observedAt(environmentRecord.observed_at_ms)
              : '測定時刻は未取得'}
          </p>
        </div>
        <a href="/environment">環境の履歴 ↗</a>
      </div>
      <div class="observation-grid">
        <div class="observation-value temperature">
          <span>気温</span><strong>
            {environment?.temperature_c == null ? '—' : environment.temperature_c}<small>°C</small>
          </strong>
        </div>
        <div class="observation-value humidity">
          <span>湿度</span><strong>
            {environment?.humidity_pct == null ? '—' : environment.humidity_pct}<small>%</small>
          </strong>
        </div>
        <div class="observation-value pressure">
          <span>気圧</span><strong>
            {environment?.pressure_hpa == null ? '—' : environment.pressure_hpa}<small>hPa</small>
          </strong>
        </div>
        <div class="observation-value battery">
          <span>バッテリー</span><strong>
            {(health?.power?.soc_pct ?? health?.battery_pct) == null
              ? '—'
              : (health?.power?.soc_pct ?? health.battery_pct)}<small>%</small>
          </strong>
          <small class="value-note">
            {health?.power?.charging_state === 'charging' || health?.charging === true
              ? '充電中'
              : health?.power?.charging_state === 'charged'
                ? '充電完了'
                : health?.power?.charging_state === 'not_charging' || health?.charging === false
                  ? '充電停止中'
                  : '充電状態不明'}
          </small>
          {#if health?.power?.power_source === 'usb'}
            <small class="value-note">USB給電</small>
          {/if}
          {#if health?.battery_mv != null}
            <small class="value-note">{(health.battery_mv / 1000).toFixed(2)} V</small>
          {/if}
          {#if health?.power?.battery_current_ma != null}
            <small class="value-note">{health.power.battery_current_ma.toFixed(2)} mA</small>
          {/if}
          <a
            class="power-card-link"
            href={data.device ? `/power?device=${encodeURIComponent(data.device.id)}` : '/power'}
          >
            電源の詳細 ↗
          </a>
        </div>
      </div>
      <p class="measurement-note">端末近傍の測定値です。気象観測値ではありません。</p>
    </section>

    <section class="panel status-panel">
      <div class="panel-head">
        <div>
          <h3>端末と通信</h3>
          <p>受信状態と測位状態を分けて表示</p>
        </div>
        <a href={data.device ? `/devices/${data.device.id}` : '/devices'}>端末詳細 ↗</a>
      </div>
      <dl class="status-list">
        <div>
          <dt>最終受信</dt>
          <dd>
            {summary?.last_seen_ms != null ? observedAt(summary.last_seen_ms) : '受信記録なし'}
          </dd>
        </div>
        <div>
          <dt>最終測位</dt>
          <dd>
            {lastGood?.status === 'ok' ? observedAt(lastGoodRecord.observed_at_ms) : '測位記録なし'}
          </dd>
        </div>
        <div>
          <dt>未送信キュー</dt>
          <dd>{health?.queue_pending == null ? '—' : `${health.queue_pending} 件`}</dd>
        </div>
        <div>
          <dt>送信プロファイル</dt>
          <dd>{summary?.uplink?.profile_id ?? '—'}</dd>
        </div>
      </dl>
    </section>
    <p class="privacy-note">🔒 記録はオーナーのみ閲覧できます</p>
  </aside>
</div>

<section class="panel history-panel">
  <div class="panel-head">
    <div>
      <h3>環境の推移</h3>
      <p>観測点 {envRows.length} 件 · 欠測値は線で補完しません</p>
    </div>
    <a href="/environment">詳細を見る ↗</a>
  </div>
  {#if envRows.length}
    <div class="overview-charts">
      <section>
        <h4>気温 <small>°C</small></h4>
        <MetricChart rows={envRows} metric="temperature_c" unit="°C" />
      </section>
      <section>
        <h4>湿度 <small>%</small></h4>
        <MetricChart rows={envRows} metric="humidity_pct" unit="%" />
      </section>
      <section>
        <h4>気圧 <small>hPa</small></h4>
        <MetricChart rows={envRows} metric="pressure_hpa" unit="hPa" />
      </section>
    </div>
  {:else}
    <p class="empty">環境記録はまだありません。</p>
  {/if}
</section>

<section class="cloud-usage-link" aria-label="クラウド使用量">
  <div>
    <p class="eyebrow">nRF CLOUD</p>
    <strong>契約と利用量を確認</strong>
    <span>未確認の契約や利用量は推定で補いません。</span>
  </div>
  <a class="outline" href="/usage">使用量を見る ↗</a>
</section>

<style>
  .overview-grid {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(300px, 1fr);
    gap: 16px;
    align-items: start;
  }
  .overview-map {
    min-width: 0;
  }
  .overview-map :global(.map-wrap) {
    height: clamp(360px, 48vh, 620px);
  }
  .overview-side {
    display: grid;
    gap: 14px;
    min-width: 0;
  }
  .fix-summary {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px 20px;
    padding: 16px 2px 0;
  }
  .fix-summary strong {
    display: block;
    margin-top: 5px;
    font-size: 13px;
    font-weight: 600;
    color: var(--glk-text, inherit);
    overflow-wrap: anywhere;
  }
  .coordinates {
    grid-column: 1/-1;
  }
  .metric-label {
    color: var(--glk-muted, #89948d);
    font-size: 12px;
  }
  .observation-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1px;
    border: 1px solid var(--glk-border, #e9ece7);
    border-radius: 10px;
    overflow: hidden;
  }
  .observation-value {
    background: var(--glk-sunken, #f7f8f5);
    padding: 15px;
    min-width: 0;
  }
  .observation-value > span {
    display: block;
    color: var(--glk-muted, #89948d);
    font-size: 12px;
  }
  .observation-value strong {
    display: block;
    margin-top: 7px;
    font-size: 24px;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }
  .observation-value strong small {
    margin-left: 4px;
    color: var(--glk-muted, #89948d);
    font-size: 12px;
    font-weight: 500;
  }
  .temperature strong {
    color: var(--glk-temp, inherit);
  }
  .humidity strong {
    color: var(--glk-humidity, inherit);
  }
  .pressure strong {
    color: var(--glk-pressure, inherit);
  }
  .battery strong {
    color: var(--glk-battery, inherit);
  }
  .value-note {
    display: block;
    margin-top: 4px;
    color: var(--glk-muted, #89948d);
    font-size: 11px;
  }
  .power-card-link {
    display: inline-block;
    margin-top: 8px;
    font-size: 12px;
    font-weight: 600;
  }
  .measurement-note {
    margin-top: 12px;
    color: var(--glk-muted, #89948d);
    font-size: 12px;
  }
  .status-list {
    margin: 0;
  }
  .status-list div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid var(--glk-border, #e9ece7);
    font-size: 13px;
  }
  .status-list div:last-child {
    border-bottom: 0;
  }
  .status-list dt {
    color: var(--glk-muted, #89948d);
  }
  .status-list dd {
    margin: 0;
    text-align: right;
    overflow-wrap: anywhere;
    font-weight: 550;
  }
  .privacy-note {
    color: var(--glk-muted, #89948d);
    font-size: 12px;
  }
  .history-panel {
    margin-top: 18px;
  }
  .overview-charts {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .overview-charts section {
    min-width: 0;
    padding: 12px;
    border: 1px solid var(--glk-border, #e9ece7);
    border-radius: 10px;
  }
  .overview-charts h4 {
    margin: 0;
    font-size: 13px;
  }
  .overview-charts h4 small {
    color: var(--glk-muted, #89948d);
    font-size: 11px;
    font-weight: 400;
  }
  .cloud-usage-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-top: 18px;
    padding: 16px 18px;
    border-top: 1px solid var(--glk-border);
    border-bottom: 1px solid var(--glk-border);
  }
  .cloud-usage-link div {
    display: grid;
    gap: 3px;
  }
  .cloud-usage-link strong {
    font-size: 15px;
  }
  .cloud-usage-link span {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .cloud-usage-link a {
    flex: 0 0 auto;
    text-decoration: none;
  }
  @media (max-width: 1100px) {
    .overview-grid {
      grid-template-columns: minmax(0, 1.4fr) minmax(260px, 1fr);
    }
  }
  @media (max-width: 850px) {
    .overview-grid {
      grid-template-columns: 1fr;
    }
    .overview-side {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .privacy-note {
      grid-column: 1/-1;
    }
    .overview-charts {
      grid-template-columns: 1fr;
    }
  }
  @media (max-width: 560px) {
    .overview-side {
      grid-template-columns: 1fr;
    }
    .overview-map :global(.map-wrap) {
      height: 340px;
    }
    .fix-summary {
      grid-template-columns: 1fr;
    }
    .coordinates {
      grid-column: auto;
    }
  }
</style>
