<script lang="ts">
  import MetricChart from '$lib/MetricChart.svelte';
  let { data } = $props();
  let s = $derived(data.summary);
  let health = $derived(s?.health?.data);
  let profile = $state('all');
  let selectedRuns = $state('');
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
  async function compare() {
    const ids = selectedRuns
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    if (!data.deviceId || ids.length < 2 || ids.length > 8) {
      compareStatus = '比較する試験IDを2〜8件入力してください。';
      return;
    }
    comparison = [];
    try {
      const response = await fetch(
        `/api/devices/${data.deviceId}/network/compare?test_run_ids=${encodeURIComponent(ids.join(','))}`,
      );
      if (!response.ok) {
        compareStatus =
          response.status === 422
            ? '試験IDを確認してください。比較の件数上限を超えている可能性もあります。'
            : '試験結果を取得できませんでした。';
        return;
      }
      comparison = (await response.json()).comparisons;
      compareStatus = comparison.length ? '' : '指定した試験IDの記録がありません。';
    } catch {
      compareStatus = '試験結果を取得できませんでした。';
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
  <h3>回線試験の比較</h3>
  <label>
    試験IDをカンマ区切りで入力<input bind:value={selectedRuns} placeholder="test-a,test-b" />
  </label>
  {#if runIds.length}<p class="muted">取得済みID {runIds.join(' · ')}</p>{/if}
  <button type="button" class="primary" onclick={compare}>比較</button>
  <p role="status" class="muted">{compareStatus}</p>
  {#if comparison.length}<div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>試験ID</th><th>回線</th><th>送信試行</th><th>受理</th><th>Health件数</th><th>
              Attach中央値 / p95 (ms)
            </th><th>Attach標本</th><th>RSRP範囲 (dBm)</th><th>GNSS fix率 / 標本</th><th>
              推定通信量差分 (bytes)
            </th><th>差分標本</th>
          </tr>
        </thead><tbody>
          {#each comparison as item}<tr>
              <td>{item.test_run_id}</td><td>{profileLabel(item.profile_id)}</td><td>
                {item.upload_attempts}
              </td><td>{item.accepted_count}</td><td>{item.health_records}</td><td>
                {item.attach_ms_median ?? '—'} / {item.attach_ms_p95 ?? '—'}
              </td><td>{item.attach_sample_count ?? 0}</td><td>
                {item.rsrp_min_dbm ?? '—'} – {item.rsrp_max_dbm ?? '—'}
              </td><td>
                {item.gnss_fix_rate == null ? '—' : `${(item.gnss_fix_rate * 100).toFixed(1)}%`} / {item.gnss_fix_sample_count ??
                  0}
              </td><td>{item.byte_delta_sample_count ? item.byte_delta_sum : '—'}</td><td>
                {item.byte_delta_sample_count ?? 0}
              </td>
            </tr>{/each}
        </tbody>
      </table>
    </div>
    <p class="muted">
      通信量は隣接する端末送受信カウンタの差分を合算した推定値です。カウンタの欠落、再起動、減少がある区間は除外します。通信事業者の計量値ではありません。測定値がない指標は「—」で表示します。
    </p>{/if}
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
