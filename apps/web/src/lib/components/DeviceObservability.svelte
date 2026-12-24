<script lang="ts">
  let {
    deviceId,
    config,
  }: {
    deviceId: string;
    config?: {
      version?: number;
      applied_version?: number | null;
      ack_status?: string | null;
    } | null;
  } = $props();
  let diagnostics = $state<any>(null);
  let shadow = $state<any>(null);
  let busy = $state(false);
  let refreshing = $state(false);
  let message = $state('');
  const base = $derived(`/api/devices/${encodeURIComponent(deviceId)}`);
  const formatTime = (value: unknown) =>
    typeof value === 'number' ? new Date(value).toLocaleString('ja-JP') : '未取得';
  const format = (value: unknown, suffix = '') =>
    typeof value === 'number'
      ? `${value.toLocaleString('ja-JP', { maximumFractionDigits: 3 })}${suffix}`
      : '未取得';
  const incidentNames: Record<string, string> = {
    boot_transition: 'Boot IDの変化',
    low_battery_observed: '低バッテリーの観測',
    queue_backlog_increased: '未送信ログの増加',
    config_version_changed: '実効設定バージョンの変化',
    queue_drops_increased: '欠落カウンタの増加',
  };
  const shadowNames: Record<string, string> = {
    fresh: 'キャッシュ取得済み',
    stale: 'キャッシュ期限切れ',
    unknown: '未取得',
  };
  async function load() {
    busy = true;
    message = '';
    const to = Date.now();
    try {
      const [d, s] = await Promise.all([
        fetch(`${base}/diagnostics?from=${to - 86400000}&to=${to}&limit=500`),
        fetch(`${base}/nrf-cloud-shadow`),
      ]);
      diagnostics = d.ok ? await d.json() : null;
      shadow = s.ok ? await s.json() : null;
      if (!d.ok || !s.ok) message = '一部の診断情報を取得できませんでした。';
    } catch {
      message = '診断情報を取得できませんでした。';
    } finally {
      busy = false;
    }
  }
  async function refreshShadow() {
    refreshing = true;
    message = '';
    try {
      const r = await fetch(`${base}/nrf-cloud-shadow/refresh`, { method: 'POST' });
      if (r.ok) {
        shadow = { ...(await r.json()), refresh_enabled: true };
        message = 'クラウド側の状態を取得しました。';
      } else
        message =
          r.status === 429
            ? '更新は15分間隔で実行できます。'
            : 'クラウド側の状態を更新できませんでした。';
    } catch {
      message = '更新できませんでした。';
    } finally {
      refreshing = false;
    }
  }
</script>

<section class="panel observability">
  <div class="observability-header">
    <div>
      <h3>端末診断・評価</h3>
      <p class="muted">保存済みの直近24時間のデータを集計します。</p>
    </div>
    <button type="button" class="outline" onclick={load} disabled={busy || refreshing}>
      {busy ? '集計中…' : diagnostics ? '再集計' : '診断を表示'}
    </button>
  </div>
  <div class="links">
    <a href={`/power?device=${encodeURIComponent(deviceId)}`}>電力・稼働時間</a><a
      href={`/comparison?device=${encodeURIComponent(deviceId)}`}
    >
      GNSS比較
    </a><a href={`/sim-usage?device=${encodeURIComponent(deviceId)}`}>SIM通信量</a>
  </div>
  {#if message}<p role="status" class="muted">{message}</p>{/if}
  {#if diagnostics}
    <p class="muted">
      {formatTime(diagnostics.period.from)} – {formatTime(diagnostics.period.to)} · GeoLogKit D1
    </p>
    {#if Object.values(diagnostics.samples).some((s: any) => s.truncated)}<p class="muted">
        サンプル上限に達しました。各項目は取得した範囲の集計です。
      </p>{/if}
    <p class="muted">
      Health {diagnostics.samples.health.count}件 · 位置 {diagnostics.samples.location.count}件 ·
      受領記録 {diagnostics.samples.uploads.count}件（D1の現行データ）
    </p>
    <div class="diag-grid">
      <div>
        <span>GNSS成功 / GNSS試行</span><strong>
          {diagnostics.gnss.successful_fixes} / {diagnostics.gnss.gnss_attempts}
        </strong>
      </div>
      <div>
        <span>TTFF 中央値 / p95（{diagnostics.gnss.ttff_samples}件）</span><strong>
          {format(diagnostics.gnss.ttff_median_ms, ' ms')} / {format(
            diagnostics.gnss.ttff_p95_ms,
            ' ms',
          )}
        </strong>
      </div>
      <div>
        <span>バッテリー電流（{diagnostics.power.battery_current_ma.count}件）</span><strong>
          {format(diagnostics.power.battery_current_ma.average, ' mA')}
        </strong>
      </div>
      <div>
        <span>PMIC低頻度電流推定</span><strong>
          {format(diagnostics.power.pmic_sampling.estimated_current_ma, ' mA')}
        </strong><small class="muted">
          {diagnostics.power.pmic_sampling.windows}窓 ·
          {diagnostics.power.pmic_sampling.covered_ms} / {diagnostics.power.pmic_sampling.window_ms} ms
          ·
          {diagnostics.power.pmic_sampling.samples}標本
        </small>
      </div>
      <div>
        <span>受領済みアップロード</span><strong>
          {diagnostics.uploads.acknowledged_batches}回 / {diagnostics.uploads.accepted_records}件
        </strong>
      </div>
      <div>
        <span>最終Health観測</span><strong>
          {formatTime(diagnostics.latest_health?.observed_at_ms)}
        </strong>
      </div>
      <div>
        <span>Health受信日時</span><strong>
          {formatTime(diagnostics.latest_health?.received_at_ms)}
        </strong>
      </div>
      <div>
        <span>受信間隔の目安</span><strong>
          {diagnostics.freshness.status === 'unknown'
            ? '判定不能'
            : diagnostics.freshness.status === 'observed_gap'
              ? '想定間隔を経過'
              : '想定間隔内'}
          {format(diagnostics.freshness.receipt_age_s, '秒')} / {format(
            diagnostics.freshness.expected_window_s,
            '秒',
          )}
        </strong>
      </div>
    </div>
    <h4>記録されたクラウド要求</h4>
    {#each diagnostics.cloud_requests as meter}
      <div class="status-row">
        <span>{meter.meter_key}</span><b>
          {meter.attempted}試行 · {meter.succeeded}成功 · {meter.failed}失敗 · {meter.uncertain}未確定
          · ${meter.estimated_usd.toFixed(3)}
        </b>
      </div>
    {:else}<p class="muted">対象期間に台帳記録がありません。</p>{/each}
    <h4>観測タイムライン</h4>
    {#each diagnostics.incidents.slice(0, 20) as incident}
      <div class="status-row">
        <span>
          {formatTime(incident.observed_at_ms)} · {incidentNames[incident.kind] ?? incident.kind}
        </span><b>{incident.value ?? '—'}</b>
      </div>
    {:else}<p class="muted">取得したサンプルから該当する観測はありません。</p>{/each}
    <p class="muted">
      Boot IDの変化や未送信ログの増加は観測事実です。障害や再起動理由の確定情報はありません。
    </p>
    {#if diagnostics.incidents.length > 20}<p class="muted">直近20件を表示しています。</p>{/if}
  {/if}
  {#if shadow}
    <h4>nRF Cloud Device Shadow</h4>
    <div class="status-row"><span>状態</span><b>{shadowNames[shadow.status] ?? '未取得'}</b></div>
    <div class="status-row">
      <span>Provider version / キャッシュ時刻</span><b>
        {shadow.provider_version ?? '—'} / {formatTime(shadow.fetched_at_ms)}
      </b>
    </div>
    <div class="status-row">
      <span>GeoLogKit設定 revision / 端末ACK</span><b>
        {config?.version ?? '—'} / {config?.applied_version ?? '—'}
      </b>
    </div>
    {#if shadow.state}
      <div class="status-row">
        <span>Provider更新メタデータ</span><b>
          {shadow.state.metadata_present ? 'データあり・更新時刻は未確認' : '未取得'}
        </b>
      </div>
      {#each ['reported', 'desired', 'delta'] as part}
        <div class="status-row">
          <span>{part}</span><b>
            {shadow.state[part].present ? 'データあり' : 'データなし'} · alerts {shadow.state[part]
              .alerts_enabled ?? '未取得'} · log level {shadow.state[part].log_level ?? '未取得'}
          </b>
        </div>
      {/each}
    {/if}
    {#if shadow.refresh_enabled && shadow.mapped}<button
        class="outline"
        type="button"
        onclick={refreshShadow}
        disabled={refreshing}
      >
        {refreshing ? '更新中…' : 'クラウドキャッシュを更新'}
      </button>{:else}<p class="muted">
        {shadow.mapped ? 'クラウド参照は無効です。' : '端末のクラウド対応付けは未確認です。'}
      </p>{/if}
  {/if}
</section>

<style>
  .observability {
    margin-top: 1rem;
  }
  .observability-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .observability-header h3 {
    margin: 0 0 0.35rem;
  }
  .links {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
    margin: 0.75rem 0;
  }
  .diag-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 165px), 1fr));
    gap: 0.9rem;
    margin: 1rem 0;
  }
  .diag-grid div {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .diag-grid span {
    font-size: 0.85rem;
  }
  .status-row {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.5rem 0;
  }
  h4 {
    margin: 1rem 0 0.5rem;
  }
  .observability,
  .observability-header > div {
    min-width: 0;
  }
  @media (max-width: 420px) {
    .observability-header > button {
      width: 100%;
    }
    .diag-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
