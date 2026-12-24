<script lang="ts">
  let { data } = $props();
  let override = $state<any>(null);
  const result = $derived(override ?? data.automatic);
  const comparison = $derived((result?.comparisons ?? []) as any[]);
  const autoSelection = $derived(result?.auto_selection ?? null);
  let loading = $state(false);
  let status = $state('');
  let mode = $state<'windows' | 'test_runs'>('windows');
  let selectedRuns = $state('');
  let windows = $state([
    { label: 'A-GNSS', from: '', to: '' },
    { label: 'A-GNSS + P-GPS', from: '', to: '' },
  ]);
  const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
  const metric = (value: number | null | undefined, suffix = '') =>
    value == null ? '—' : number.format(value) + suffix;
  const flag = (enabled: boolean | null, mixed: boolean) =>
    mixed ? '混在' : enabled == null ? '不明' : enabled ? '有効' : '無効';
  const dateTime = (ms: number | null | undefined) =>
    ms == null ? '—' : new Date(ms).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
  const dayLabel = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const simState = (state: string) =>
    ({ complete: '確定', provisional: '暫定', missing: '欠測', unassigned: '割当なし' })[state] ??
    state;
  let requestId = 0;

  async function compare(automatic = false) {
    if (!data.deviceId || loading) return;
    const current = ++requestId;
    const params = new URLSearchParams({ sample_limit: '20000' });
    if (automatic) params.set('auto', 'true');
    else if (mode === 'test_runs') {
      const ids = [
        ...new Set(
          selectedRuns
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ];
      if (ids.length < 2 || ids.length > 8) {
        status = '比較する試験IDを2〜8件入力してください。';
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
        status = '各比較期間に異なる名称と開始・終了日時（最大30日間）を入力してください。';
        return;
      }
      params.set('windows', JSON.stringify(ranges));
    }
    loading = true;
    status = automatic ? '直近の試験を検索中…' : '比較データを取得中…';
    try {
      const response = await fetch(
        `/api/devices/${encodeURIComponent(data.deviceId)}/network/compare?${params}`,
      );
      const result = response.ok ? await response.json() : null;
      if (current !== requestId) return;
      if (!response.ok) {
        status =
          response.status === 422
            ? '比較条件を確認してください。'
            : '試験結果を取得できませんでした。';
        return;
      }
      override = result;
      status = result?.comparisons?.length
        ? ''
        : (result?.auto_selection?.empty_reason ??
          '比較できる試験記録がありません。記録が届くと自動表示します。');
    } catch {
      if (current === requestId) {
        status = '試験結果を取得できませんでした。';
      }
    } finally {
      if (current === requestId) loading = false;
    }
  }
</script>

<section class="intro">
  <div>
    <p class="muted">GNSS試験の常時比較</p>
    <h2>測位比較</h2>
  </div>
</section>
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
  <p class="muted">同じ端末のA-GNSS単独とP-GPS有効の記録を自動で選びます。</p>
  <button type="button" disabled={loading} onclick={() => compare(true)}>自動比較を更新</button>
  {#if autoSelection}
    <p class="muted">
      自動選択: {autoSelection.rule ?? '直近の適格な試験'} · 比較対象 {autoSelection.selected_modes?.join(
        ' / ',
      ) ?? '—'}
      {#if autoSelection.missing_modes?.length}
        · 未取得 {autoSelection.missing_modes.join(' / ')}{/if}
    </p>
  {/if}
  {#if loading || status}
    <p role="status" class="muted">{status}</p>
  {:else if data.loadError && !result}
    <p role="alert" class="muted">比較データを取得できませんでした。自動比較を更新してください。</p>
  {:else if !comparison.length}
    <p class="muted">
      {result?.auto_selection?.empty_reason ?? '比較対象となる記録がありません。'}
    </p>
  {/if}
  {#if comparison.length}
    <div class="table-wrap">
      <table class="comparison-table">
        <thead>
          <tr>
            <th>指標</th>{#each comparison as item}<th>
                {item.test_run_id ?? item.label ?? '比較期間'}
              </th>{/each}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>観測期間（JST）</th>{#each comparison as item}<td>
                {dateTime(item.observation_from_ms)}<br />～ {dateTime(item.observation_to_ms)}
              </td>{/each}
          </tr>
          <tr>
            <th>A-GNSS / P-GPS</th>{#each comparison as item}<td>
                {flag(item.agnss_enabled, item.agnss_mixed)} / {flag(
                  item.pgps_enabled,
                  item.pgps_mixed,
                )}
              </td>{/each}
          </tr>
          <tr>
            <th>測位時間 · TTFF中央値 / p95</th>{#each comparison as item}<td>
                <strong>{metric(item.ttff_ms_median, ' ms')}</strong> / {metric(
                  item.ttff_ms_p95,
                  ' ms',
                )}<br /><span class="muted">
                  {item.ttff_sample_count ?? 0} 標本{#if !item.ttff_sample_count}・測位時間の標本なし{/if}
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>GNSS fix率</th>{#each comparison as item}<td>
                {metric(item.gnss_fix_rate == null ? null : item.gnss_fix_rate * 100, '%')}<br
                /><span class="muted">{item.gnss_fix_sample_count ?? 0} 標本</span>
              </td>{/each}
          </tr>
          <tr>
            <th>バッテリー消費推計</th>{#each comparison as item}<td>
                <strong>{metric(item.battery_discharge_mah_estimate, ' mAh')}</strong><br /><span
                  class="muted"
                >
                  {metric(
                    item.battery_discharge_seconds == null
                      ? null
                      : item.battery_discharge_seconds / 3600,
                    ' 時間',
                  )}・{item.battery_discharge_windows ?? 0} 窓
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>PMIC電流推定（低頻度）</th>{#each comparison as item}<td>
                <strong>{metric(item.pmic_estimated_current_ma_avg, ' mA')}</strong><br /><span
                  class="muted"
                >
                  {item.pmic_sampling_windows ?? 0} 窓 · {item.pmic_sampling_samples ?? 0} 標本 · 有効
                  {item.pmic_sampling_covered_ms ?? 0} / {item.pmic_sampling_window_ms ?? 0} ms （低頻度
                  {item.pmic_slow_sample_count ?? 0}）
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>SORACOM通信量 · 確定した全日分</th>{#each comparison as item}<td>
                <strong>{metric(item.sim_usage_complete_day_bytes, ' bytes')}</strong><br /><span
                  class="muted"
                >
                  {item.sim_usage_complete_day_count ?? 0} 日
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>P-GPS取得・キャッシュ</th>{#each comparison as item}<td>
                取得開始 {metric(item.pgps_fill_started_max)} · 保存 {metric(
                  item.pgps_fill_stored_max,
                )} · 失敗 {metric(item.pgps_fill_failed_max)}<br /><span class="muted">
                  {item.pgps_cache_ready_observed == null
                    ? 'キャッシュ不明'
                    : item.pgps_cache_ready_observed
                      ? 'キャッシュ利用可能'
                      : '未取得'}
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>P-GPS適用</th>{#each comparison as item}<td>
                適用 {metric(item.pgps_inject_applied_max)} · 失敗 {metric(
                  item.pgps_inject_failed_max,
                )}{#if item.pgps_cache_ready_observed && !item.pgps_inject_applied_max}<br /><span
                    class="muted"
                  >
                    キャッシュ済み・適用記録なし
                  </span>{/if}
              </td>{/each}
          </tr>
          <tr>
            <th>A-GNSS適用 / 不確定</th>{#each comparison as item}<td>
                {metric(item.agnss_assistance_applied_max)} / {metric(
                  item.agnss_provider_uncertain_max,
                )}<br /><span class="muted">
                  取得開始 {metric(item.agnss_provider_started_max)}
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>電流平均 / 観測カバー率</th>{#each comparison as item}<td>
                {metric(item.battery_current_ma_avg, ' mA')} / {metric(
                  item.current_coverage_avg == null ? null : item.current_coverage_avg * 100,
                  '%',
                )}<br /><span class="muted">
                  {item.battery_current_sample_count ?? 0} 標本 · 充電 {item.charging_sample_count ??
                    0}
                </span>
              </td>{/each}
          </tr>
          <tr>
            <th>SOC開始 → 終了 / 差</th>{#each comparison as item}<td>
                {metric(item.soc_start_pct, '%')} → {metric(item.soc_end_pct, '%')} / {metric(
                  item.soc_delta_pct,
                  ' pt',
                )}
              </td>{/each}
          </tr>
          <tr>
            <th>Attach中央値 / p95</th>{#each comparison as item}<td>
                {metric(item.attach_ms_median, ' ms')} / {metric(item.attach_ms_p95, ' ms')}<br
                /><span class="muted">{item.attach_sample_count ?? 0} 標本</span>
              </td>{/each}
          </tr>
          <tr>
            <th>RSRP範囲</th>{#each comparison as item}<td>
                {metric(item.rsrp_min_dbm, ' dBm')} ～ {metric(item.rsrp_max_dbm, ' dBm')}<br
                /><span class="muted">{item.rsrp_sample_count ?? 0} 標本</span>
              </td>{/each}
          </tr>
          <tr>
            <th>端末推定通信量（HTTP本文）</th>{#each comparison as item}<td>
                {metric(item.byte_delta_sample_count ? item.byte_delta_sum : null, ' bytes')}<br
                /><span class="muted">{item.byte_delta_sample_count ?? 0} 差分標本</span>
              </td>{/each}
          </tr>
        </tbody>
      </table>
    </div>
    <p class="muted">
      消費推計は電流観測率90%以上の連続したバッテリー稼働窓です。A-GNSS/P-GPSの回数は起動後累計の観測最大値です。SORACOMはUTC日次・SIM全体の実績で、期間全体を含む確定日だけを合計します。端末推定通信量はHTTP本文の差分です。<a
        href={`/sim-usage?device=${encodeURIComponent(data.deviceId ?? '')}`}
      >
        SIM通信量の詳細
      </a>
    </p>
    <h3>SORACOM Air 日次実績</h3>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>試験</th><th>UTC日</th><th>回線</th><th>Upload</th><th>Download</th><th>
              合計
            </th><th>状態</th>
          </tr>
        </thead><tbody>
          {#each comparison as item}{#if !item.sim_usage_days?.length}<tr>
                <td>{item.test_run_id ?? item.label ?? '—'}</td><td colspan="6">
                  対象となる日次実績がありません
                </td>
              </tr>{:else}{#each item.sim_usage_days as day}<tr>
                  <td>{item.test_run_id ?? item.label ?? '—'}</td><td>
                    {dayLabel(day.day_ms)}
                  </td><td>{day.display_name ?? '—'}</td><td>
                    {metric(day.upload_bytes, ' B')}
                  </td><td>{metric(day.download_bytes, ' B')}</td><td>
                    {metric(
                      day.upload_bytes == null || day.download_bytes == null
                        ? null
                        : day.upload_bytes + day.download_bytes,
                      ' B',
                    )}
                  </td><td>
                    {simState(
                      day.state,
                    )}{#if day.state !== 'unassigned' && !day.whole_day_in_window}・一部期間{/if}
                  </td>
                </tr>{/each}{/if}{/each}
        </tbody>
      </table>
    </div>
  {/if}
  <details>
    <summary>期間・試験IDを指定して比較</summary>
    <label>
      比較方法<select bind:value={mode}>
        <option value="windows">観測期間</option><option value="test_runs">試験ID</option>
      </select>
    </label>
    {#if mode === 'windows'}<div class="comparison-periods">
        {#each windows as window, index}<div class="comparison-period">
            <label>名称<input bind:value={window.label} maxlength="128" /></label><label>
              開始日時<input type="datetime-local" bind:value={window.from} />
            </label><label>
              終了日時<input type="datetime-local" bind:value={window.to} />
            </label>{#if windows.length > 2}<button
                type="button"
                onclick={() => windows.splice(index, 1)}
              >
                削除
              </button>{/if}
          </div>{/each}
      </div>
      {#if windows.length < 8}<button
          type="button"
          onclick={() => windows.push({ label: `試験 ${windows.length + 1}`, from: '', to: '' })}
        >
          比較期間を追加
        </button>{/if}
      <p class="muted">日時はブラウザーのローカル時刻で入力します。各期間は最大30日間です。</p>
    {:else}<label>
        試験IDをカンマ区切りで入力<input bind:value={selectedRuns} placeholder="test-a,test-b" />
      </label>{/if}
    <button type="button" class="primary" disabled={loading} onclick={() => compare(false)}>
      指定条件で比較
    </button>
  </details>
</section>

<style>
  .comparison-periods {
    display: grid;
    gap: 12px;
    margin: 12px 0;
  }
  .comparison-periods,
  .comparison-periods > * {
    min-width: 0;
  }
  .comparison-period {
    display: grid;
    grid-template-columns: minmax(120px, 1fr) repeat(2, minmax(180px, 1fr)) auto;
    gap: 12px;
    align-items: end;
  }
  .comparison-table th:first-child {
    min-width: 210px;
  }
  .comparison-table td {
    min-width: 185px;
  }
  .table-wrap {
    min-width: 0;
    max-width: 100%;
    overflow-x: auto;
    overscroll-behavior-x: contain;
  }
  .comparison-table {
    min-width: max-content;
  }
  details {
    margin-top: 24px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
  }
  summary {
    cursor: pointer;
    font-weight: 600;
    margin-bottom: 12px;
  }
  @media (max-width: 850px) {
    .comparison-period {
      grid-template-columns: minmax(0, 1fr);
      gap: 4px;
    }
    .comparison-table th:first-child {
      min-width: 170px;
    }
    .comparison-table td {
      min-width: 160px;
    }
  }
</style>
