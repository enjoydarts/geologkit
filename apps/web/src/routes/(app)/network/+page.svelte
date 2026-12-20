<script lang="ts">
  import MetricChart from '$lib/MetricChart.svelte';
  let { data } = $props();
  let s = $derived(data.summary);
  let health = $derived(s?.health?.data);
  let profile = $state('all');
  let selectedRuns = $state('');
  let comparisonMode = $state<'windows' | 'test_runs'>('windows');
  let windows = $state([
    { label: 'A-GNSS', from: '', to: '' },
    { label: 'A-GNSS + P-GPS', from: '', to: '' },
  ]);
  let comparing = $state(false);
  let resultMode = $state<'windows' | 'test_runs'>('windows');
  let comparison = $state<any[]>([]);
  let compareStatus = $state('');
  let pageRows = $derived(data.rows);
  const field = (row: any, key: string) => row.data?.[key] ?? row[key] ?? null;
  const display = (value: unknown, suffix = '') =>
    value === null || value === undefined || value === '' || value === 'unknown'
      ? '—'
      : `${value}${suffix}`;
  function goToCursor(cursor: string, previous = false) {
    const history = previous
      ? data.previousCursors.slice(0, -1)
      : [...data.previousCursors, data.cursor];
    const params = new URLSearchParams({
      device: data.deviceId ?? '',
      from: String(data.from),
      to: String(data.to),
    });
    if (cursor) params.set('cursor', cursor);
    for (const prior of history) params.append('prev', prior);
    location.href = `?${params}`;
  }
  const profileLabel = (value: string | null | undefined) =>
    value === 'soracom_air_jp'
      ? 'SORACOM'
      : value === 'onomondo_trial'
        ? 'Onomondo trial'
        : value === 'onomondo_production'
          ? 'Onomondo production'
          : display(value);
  let rows = $derived(
    pageRows.filter(
      (r: any) =>
        profile === 'all' || (r.cellular_profile_id ?? r.data?.cellular_profile_id) === profile,
    ),
  );
  let runIds = $derived([
    ...new Set(rows.map((r: any) => r.test_run_id ?? r.data?.test_run_id).filter(Boolean)),
  ]);
  let chartRows = $derived([...rows].reverse());
  const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
  const metric = (value: number | null | undefined, suffix = '') =>
    value == null ? '—' : number.format(value) + suffix;
  const flag = (enabled: boolean | null, mixed: boolean) =>
    mixed ? '混在' : enabled == null ? '不明' : enabled ? '有効' : '無効';
  const dateTime = (ms: number | null | undefined) =>
    ms == null ? '—' : new Date(ms).toLocaleString('ja-JP');
  const dayLabel = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const simState = (state: string) =>
    ({ complete: '確定', provisional: '暫定', missing: '欠測', unassigned: '割当なし' })[state] ??
    state;
  async function compare() {
    if (!data.deviceId || comparing) return;
    const params = new URLSearchParams({ sample_limit: '20000' });
    if (comparisonMode === 'test_runs') {
      const ids = [
        ...new Set(
          selectedRuns
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ];
      if (ids.length < 2 || ids.length > 8) {
        compareStatus = '比較する試験IDを2〜8件入力してください。';
        return;
      }
      params.set('test_run_ids', ids.join(','));
    } else {
      const ranges = windows.map((window) => ({
        label: window.label.trim(),
        from_ms: new Date(window.from).getTime(),
        to_ms: new Date(window.to).getTime(),
      }));
      if (
        new Set(ranges.map((range) => range.label)).size !== ranges.length ||
        ranges.some(
          (range) =>
            !range.label ||
            !Number.isFinite(range.from_ms) ||
            !Number.isFinite(range.to_ms) ||
            range.to_ms <= range.from_ms ||
            range.to_ms - range.from_ms > 30 * 86400000,
        )
      ) {
        compareStatus = '各比較期間に異なる名称と開始・終了日時（最大30日間）を入力してください。';
        return;
      }
      params.set('windows', JSON.stringify(ranges));
    }
    comparing = true;
    comparison = [];
    compareStatus = '比較データを取得中…';
    try {
      const response = await fetch(`/api/devices/${data.deviceId}/network/compare?${params}`);
      if (!response.ok) {
        compareStatus =
          response.status === 422
            ? '比較条件を確認してください。件数上限を超えている場合は期間を短くしてください。'
            : '試験結果を取得できませんでした。';
        return;
      }
      const result = await response.json();
      comparison = result.comparisons;
      resultMode = result.comparison_mode;
      compareStatus = comparison.length ? '' : '指定した試験IDの記録がありません。';
    } catch {
      compareStatus = '試験結果を取得できませんでした。';
    } finally {
      comparing = false;
    }
  }
</script>

<section class="intro">
  <div>
    <p class="muted">実測された通信情報</p>
    <h2>ネットワーク</h2>
  </div>
</section>
<div class="metrics">
  <article>
    <span class="metric-label">観測時プロファイル</span><strong class="small-value">
      {profileLabel(s?.health?.cellular_profile_id ?? health?.cellular_profile_id ?? '情報なし')}
    </strong><small>最終記録時点</small>
  </article>
  <article>
    <span class="metric-label">最終アップロード</span><strong class="small-value">
      {profileLabel(s?.uplink?.profile_id ?? '情報なし')}
    </strong><small>{display(s?.uplink?.serving_plmn)} · {display(s?.uplink?.rat)}</small>
  </article>
  <article>
    <span class="metric-label">未送信キュー</span><strong>
      {health?.queue_pending ?? '—'}
    </strong><small>件</small>
  </article>
  <article>
    <span class="metric-label">最終受信</span><strong class="small-value">
      {s?.last_seen_ms ? new Date(s.last_seen_ms).toLocaleString('ja-JP') : '—'}
    </strong><small>端末通信の記録</small>
  </article>
</div>
<section class="panel">
  <label>
    端末<select
      value={data.deviceId ?? ''}
      onchange={(event) =>
        (location.href = `?device=${encodeURIComponent(event.currentTarget.value)}`)}
    >
      {#each data.devices as device}<option value={device.id}>{device.name}</option>{/each}
    </select>
  </label>
  <label>
    このページのプロファイル <select bind:value={profile}>
      <option value="all">すべて</option><option value="soracom_air_jp">SORACOM</option><option
        value="onomondo_trial"
      >
        Onomondo trial
      </option><option value="onomondo_production">Onomondo production</option>
    </select>
  </label>
  <p class="muted">
    RSRP/RSRQ/SNRは取得できた測定値だけを表示します。通信量は端末推定値であり、事業者の計量と異なる場合があります。
  </p>
  {#if chartRows.some((row) => field(row, 'rsrp_dbm') != null)}
    {#key profile}<MetricChart rows={chartRows} metric="rsrp_dbm" unit="dBm" />{/key}
  {:else}
    <p class="muted">このページに受信電力の測定値はありません。</p>
  {/if}
  <h3>測位・バッテリー・通信量の比較</h3>
  <label>
    比較方法
    <select bind:value={comparisonMode}>
      <option value="windows">観測期間</option>
      <option value="test_runs">試験ID</option>
    </select>
  </label>
  {#if comparisonMode === 'windows'}
    <div class="comparison-periods">
      {#each windows as window, index}
        <div class="comparison-period">
          <label>名称<input bind:value={window.label} maxlength="128" /></label>
          <label>開始日時<input type="datetime-local" bind:value={window.from} /></label>
          <label>終了日時<input type="datetime-local" bind:value={window.to} /></label>
          {#if windows.length > 2}
            <button type="button" onclick={() => windows.splice(index, 1)}>削除</button>
          {/if}
        </div>
      {/each}
    </div>
    {#if windows.length < 8}
      <button
        type="button"
        onclick={() => windows.push({ label: `試験 ${windows.length + 1}`, from: '', to: '' })}
      >
        比較期間を追加
      </button>
    {/if}
    <p class="muted">日時はブラウザーのローカル時刻で入力します。各期間は最大30日間です。</p>
  {:else}
    <label>
      試験IDをカンマ区切りで入力<input bind:value={selectedRuns} placeholder="test-a,test-b" />
    </label>
    {#if runIds.length}<p class="muted">取得済みID {runIds.join(' · ')}</p>{/if}
  {/if}
  <button type="button" class="primary" disabled={comparing} onclick={compare}>比較</button>
  <p role="status" class="muted">{compareStatus}</p>
  {#if comparison.length}
    <div class="table-wrap">
      <table class="comparison-table">
        <thead>
          <tr>
            <th>測定指標</th>{#each comparison as item}<th>{item.test_run_id}</th>{/each}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>観測期間</th>{#each comparison as item}
              <td>
                {dateTime(item.observation_from_ms)}<br />～ {dateTime(item.observation_to_ms)}
              </td>
            {/each}
          </tr>
          <tr>
            <th>A-GNSS / P-GPS</th>{#each comparison as item}
              <td>
                {flag(item.agnss_enabled, item.agnss_mixed)} / {flag(
                  item.pgps_enabled,
                  item.pgps_mixed,
                )}
              </td>
            {/each}
          </tr>
          <tr>
            <th>A-GNSS 適用 / 不確定</th>{#each comparison as item}
              <td>
                {metric(item.agnss_assistance_applied_max)} / {metric(
                  item.agnss_provider_uncertain_max,
                )}
                <br /><span class="muted">取得開始 {metric(item.agnss_provider_started_max)}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>TTFF 中央値 / p95</th>{#each comparison as item}
              <td>
                <strong>{metric(item.ttff_ms_median, ' ms')}</strong> / {metric(
                  item.ttff_ms_p95,
                  ' ms',
                )}
                <br /><span class="muted">{item.ttff_sample_count ?? 0} 標本</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>GNSS fix率</th>{#each comparison as item}
              <td>
                {metric(item.gnss_fix_rate == null ? null : item.gnss_fix_rate * 100, '%')}
                <br /><span class="muted">{item.gnss_fix_sample_count ?? 0} 標本</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>バッテリー消費推計</th>{#each comparison as item}
              <td>
                <strong>{metric(item.battery_discharge_mah_estimate, ' mAh')}</strong>
                <br /><span class="muted">
                  {metric(
                    item.battery_discharge_seconds / 3600,
                    ' 時間',
                  )}・{item.battery_discharge_windows} 窓
                </span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>電流平均 / 観測カバー率</th>{#each comparison as item}
              <td>
                {metric(item.battery_current_ma_avg, ' mA')} / {metric(
                  item.current_coverage_avg == null ? null : item.current_coverage_avg * 100,
                  '%',
                )}
                <br /><span class="muted">
                  {item.battery_current_sample_count ?? 0} 標本・充電 {item.charging_sample_count ??
                    0}
                </span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>SOC 開始 → 終了 / 差</th>{#each comparison as item}
              <td>
                {metric(item.soc_start_pct, '%')} → {metric(item.soc_end_pct, '%')} / {metric(
                  item.soc_delta_pct,
                  ' pt',
                )}
              </td>
            {/each}
          </tr>
          <tr>
            <th>P-GPS 保存 / 失敗</th>{#each comparison as item}
              <td>
                {metric(item.pgps_fill_stored_max)} / {metric(item.pgps_fill_failed_max)}
                <br /><span class="muted">
                  取得開始 {metric(item.pgps_fill_started_max)}・キャッシュ {flag(
                    item.pgps_cache_ready_observed,
                    false,
                  )}
                </span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>P-GPS 適用 / 失敗</th>{#each comparison as item}
              <td>
                {metric(item.pgps_inject_applied_max)} / {metric(item.pgps_inject_failed_max)}
              </td>
            {/each}
          </tr>
          <tr>
            <th>端末推定通信量（HTTP本文）</th>{#each comparison as item}
              <td>
                {metric(item.byte_delta_sample_count ? item.byte_delta_sum : null, ' bytes')}
                <br /><span class="muted">{item.byte_delta_sample_count ?? 0} 差分標本</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>SORACOM 確定した全日分の合計</th>{#each comparison as item}
              <td>
                <strong>{metric(item.sim_usage_complete_day_bytes, ' bytes')}</strong>
                <br /><span class="muted">{item.sim_usage_complete_day_count} 日</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>回線</th>{#each comparison as item}<td>{profileLabel(item.profile_id)}</td>{/each}
          </tr>
          <tr>
            <th>Attach 中央値 / p95</th>{#each comparison as item}
              <td>
                {metric(item.attach_ms_median, ' ms')} / {metric(item.attach_ms_p95, ' ms')}
                <br /><span class="muted">{item.attach_sample_count} 標本</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>RSRP 範囲</th>{#each comparison as item}
              <td>
                {metric(item.rsrp_min_dbm, ' dBm')} ～ {metric(item.rsrp_max_dbm, ' dBm')}<br />
                <span class="muted">{item.rsrp_sample_count} 標本</span>
              </td>
            {/each}
          </tr>
          <tr>
            <th>送信試行 / 受理 / Health</th>{#each comparison as item}
              <td>{item.upload_attempts} / {item.accepted_count} / {item.health_records}</td>
            {/each}
          </tr>
        </tbody>
      </table>
    </div>
    <p class="muted">
      TTFFは有効な測位の標本です。消費推計はバッテリーのみで稼働し、電流観測率90%以上の連続Health窓に限定します。
      A-GNSS/P-GPS回数は期間内に観測した起動後累計の最大値です。端末通信量は同じ起動内のカウンター差分で、通信プロトコルや補助データ取得量は含みません。
      {#if resultMode === 'windows'}送信試行はサーバー受信時刻、測位とHealthは観測時刻で集計します。{/if}
    </p>
    <h4>SORACOM Air 実績（UTC日次・SIM全体）</h4>
    <p class="muted">
      試験に含まれる日付のSIM全体の実績です。同じ日を含む試験では同じ通信量が表示されます。全日分の合計は比較期間と端末へのSIM割当がUTCの1日全体を含む確定データのみです。<a
        href={`/sim-usage?device=${encodeURIComponent(data.deviceId ?? '')}`}
      >
        SIM通信量の詳細
      </a>
    </p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>比較期間</th><th>UTC日</th><th>回線</th><th>Upload</th><th>Download</th><th>
              合計
            </th><th>状態</th>
          </tr>
        </thead>
        <tbody>
          {#each comparison as item}
            {#if !item.sim_usage_days?.length}
              <tr>
                <td>{item.test_run_id}</td><td colspan="6">対象となる日次実績がありません</td>
              </tr>
            {:else}
              {#each item.sim_usage_days as day}
                <tr>
                  <td>{item.test_run_id}</td><td>{dayLabel(day.day_ms)}</td><td>
                    {day.display_name ?? '—'}
                  </td>
                  <td>{metric(day.upload_bytes, ' B')}</td><td>
                    {metric(day.download_bytes, ' B')}
                  </td>
                  <td>
                    {metric(
                      day.upload_bytes == null || day.download_bytes == null
                        ? null
                        : day.upload_bytes + day.download_bytes,
                      ' B',
                    )}
                  </td>
                  <td>
                    {simState(
                      day.state,
                    )}{#if day.state !== 'unassigned' && !day.whole_day_in_window}・一部期間{/if}
                  </td>
                </tr>
              {/each}
            {/if}
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>観測時刻</th><th>プロファイル</th><th>PLMN</th><th>RAT</th><th>RSRP</th><th>
            RSRQ
          </th><th>SNR</th><th>Attach</th><th>ローミング</th><th>キュー</th><th>欠落</th><th>
            セッション失敗
          </th><th>累計送受信量</th><th>試験ID</th>
        </tr>
      </thead><tbody>
        {#each rows as row (row.id)}<tr>
            <td>
              {row.observed_at_ms
                ? new Date(row.observed_at_ms).toLocaleString('ja-JP')
                : '時刻不明'}
            </td><td>
              {profileLabel(field(row, 'cellular_profile_id'))}
            </td><td>
              {display(field(row, 'serving_plmn') ?? field(row, 'operator_plmn'))}
            </td><td>{display(field(row, 'rat'))}</td><td>
              {display(field(row, 'rsrp_dbm'), ' dBm')}
            </td><td>{display(field(row, 'rsrq_db'), ' dB')}</td><td>
              {display(field(row, 'snr_db'), ' dB')}
            </td><td>{display(field(row, 'attach_ms'), ' ms')}</td><td>
              {field(row, 'roaming') == null ? '—' : field(row, 'roaming') ? 'はい' : 'いいえ'}
            </td><td>
              {field(row, 'queue_pending') == null ? '—' : `${field(row, 'queue_pending')}件`}
            </td><td>{display(field(row, 'queue_dropped_total'))}</td><td>
              {display(field(row, 'session_failures_total'))}
            </td><td>
              {field(row, 'uplink_tx_bytes_total') == null &&
              field(row, 'uplink_rx_bytes_total') == null
                ? '—'
                : `↑${display(field(row, 'uplink_tx_bytes_total'))} / ↓${display(field(row, 'uplink_rx_bytes_total'))} B`}
            </td><td>
              {row.test_run_id ?? row.data?.test_run_id ?? '—'}
            </td>
          </tr>{/each}
      </tbody>
    </table>
  </div>
  <div class="pagination">
    <button
      type="button"
      disabled={!data.cursor}
      onclick={() => goToCursor(data.previousCursors.at(-1) ?? '', true)}
    >
      新しい記録
    </button>
    <span>
      {data.previousCursors.length + 1}ページ目 · {rows.length}件表示 · 最大{data.pageSize}件
    </span>
    <button type="button" disabled={!data.nextCursor} onclick={() => goToCursor(data.nextCursor)}>
      過去の記録
    </button>
  </div>
  <p class="muted">
    直近7日間のHealth記録です。取得されていない項目は「—」で表示します。通信品質は直近のLTE通信時の測定値です。累計送受信量は起動後の完了したテレメトリHTTP本文の合計です。
  </p>
  {#if data.loadError}<p role="alert" class="empty">
      通信記録を取得できませんでした。<a href={`?device=${data.deviceId ?? ''}`}>
        最新の記録を表示
      </a>
    </p>{:else if !rows.length}<p class="empty">通信記録がありません。</p>{/if}
</section>

<style>
  .comparison-periods {
    display: grid;
    gap: 12px;
    margin: 12px 0;
  }
  .comparison-period {
    display: grid;
    grid-template-columns: minmax(120px, 1fr) repeat(2, minmax(180px, 1fr)) auto;
    gap: 12px;
    align-items: end;
  }
  .comparison-table th:first-child {
    min-width: 180px;
  }
  .comparison-table td {
    min-width: 185px;
  }
  @media (max-width: 760px) {
    .comparison-period {
      grid-template-columns: 1fr;
      gap: 4px;
    }
  }
  .pagination {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin: 16px 0;
  }
  .pagination button {
    min-height: 40px;
  }
  @media (max-width: 600px) {
    .pagination {
      flex-wrap: wrap;
    }
    .pagination span {
      order: 3;
      width: 100%;
      text-align: center;
    }
  }
</style>
