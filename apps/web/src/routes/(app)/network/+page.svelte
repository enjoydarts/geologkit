<script lang="ts">
  import MetricChart from '$lib/MetricChart.svelte';
  let { data } = $props();
  let s = $derived(data.summary);
  let health = $derived(s?.health?.data);
  let profile = $state('all');
  let selectedRuns = $state('');
  let comparison = $state<any[]>([]);
  let compareStatus = $state('');
  const profileLabel = (value: string | null | undefined) =>
    value === 'soracom_air_jp'
      ? 'SORACOM'
      : value === 'onomondo_trial'
        ? 'Onomondo trial'
        : value === 'onomondo_production'
          ? 'Onomondo production'
          : (value ?? 'unknown');
  let rows = $derived(
    data.rows.filter(
      (r: any) =>
        profile === 'all' || (r.cellular_profile_id ?? r.data?.cellular_profile_id) === profile,
    ),
  );
  let runIds = $derived([
    ...new Set(rows.map((r: any) => r.test_run_id ?? r.data?.test_run_id).filter(Boolean)),
  ]);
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
      {profileLabel(s?.health?.cellular_profile_id ?? health?.cellular_profile_id)}
    </strong><small>最終記録時点</small>
  </article>
  <article>
    <span class="metric-label">最終アップロード</span><strong class="small-value">
      {profileLabel(s?.uplink?.profile_id)}
    </strong><small>{s?.uplink?.serving_plmn ?? '—'} · {s?.uplink?.rat ?? '—'}</small>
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
      onchange={(event) => (location.href = `?device=${event.currentTarget.value}`)}
    >
      {#each data.devices as device}<option value={device.id}>{device.name}</option>{/each}
    </select>
  </label>
  <label>
    プロファイル <select bind:value={profile}>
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
  {#key profile}<MetricChart {rows} metric="rsrp_dbm" unit="dBm" />{/key}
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
          <th>観測時刻</th><th>プロファイル</th><th>PLMN</th><th>RSRP (dBm)</th><th>RAT</th><th>
            試験ID
          </th>
        </tr>
      </thead><tbody>
        {#each rows as row (row.id)}<tr>
            <td>
              {row.observed_at_ms
                ? new Date(row.observed_at_ms).toLocaleString('ja-JP')
                : '時刻不明'}
            </td><td>
              {profileLabel(row.cellular_profile_id ?? row.data?.cellular_profile_id)}
            </td><td>
              {row.serving_plmn ?? row.data?.serving_plmn ?? '—'}
            </td><td>{row.data?.rsrp_dbm ?? '—'}</td><td>{row.rat ?? row.data?.rat ?? '—'}</td><td>
              {row.test_run_id ?? row.data?.test_run_id ?? '—'}
            </td>
          </tr>{/each}
      </tbody>
    </table>
  </div>
  {#if !rows.length}<p class="empty">通信記録がありません。</p>{/if}
</section>
