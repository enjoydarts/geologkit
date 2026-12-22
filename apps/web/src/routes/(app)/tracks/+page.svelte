<script lang="ts">
  import MapView from '$lib/MapView.svelte';
  import { distanceKm, type LocationRecord } from '$lib/track';
  let { data } = $props();
  let method = $state('all');
  let recoveryGaps = $state<any[] | null>(null);
  let includeEstimates = $state(false);
  let recoveryBusy = $state(false);
  let recoveryStatus = $state('');
  let recoveryError = $state('');
  let recoveryMode = $state('road_vehicle');
  let selectedDatasetId = $state('auto');
  const compatibleDatasets = $derived(
    (data.datasets ?? []).filter((item: any) => item.mode === recoveryMode),
  );
  const selectedDataset = $derived(
    (data.datasets ?? []).find((item: any) => item.dataset_id === selectedDatasetId) ?? null,
  );
  const gaps = $derived(recoveryGaps ?? data.gaps ?? []);
  const estimatedRoutes = $derived(
    includeEstimates
      ? gaps.flatMap((gap: any) => {
          if (gap.reconstruction_state !== 'accepted' || !gap.geometry_json) return [];
          try {
            const geometry = JSON.parse(gap.geometry_json);
            return geometry.type === 'LineString' && Array.isArray(geometry.coordinates)
              ? [{ id: gap.id, coordinates: geometry.coordinates }]
              : [];
          } catch {
            return [];
          }
        })
      : [],
  );
  const estimatedDistance = $derived(
    gaps.reduce(
      (sum: number, gap: any) =>
        sum + (gap.reconstruction_state === 'accepted' ? (gap.estimated_distance_m ?? 0) : 0),
      0,
    ),
  );
  let rows = $derived(
    (data.locations as LocationRecord[]).map((r) =>
      method === 'all' || r.data.method === method
        ? r
        : { ...r, data: { ...r.data, status: 'no_fix' } },
    ),
  );
  async function evaluateRecovery(event: SubmitEvent) {
    event.preventDefault();
    if (!data.device) return;
    recoveryBusy = true;
    recoveryStatus = '';
    recoveryError = '';
    try {
      const response = await fetch(
        `/api/devices/${encodeURIComponent(data.device)}/route-recovery/jobs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from_ms: data.from,
            to_ms: data.to,
            mode: recoveryMode,
            ...(selectedDatasetId === 'auto'
              ? { automatic: true }
              : compatibleDatasets.some((item: any) => item.dataset_id === selectedDatasetId)
                ? { dataset_id: selectedDatasetId }
                : {}),
          }),
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? '復旧評価を開始できませんでした。');
      recoveryGaps = result.gaps ?? [];
      recoveryStatus = `評価完了 · 欠測区間 ${result.job?.gap_count ?? 0} 件 · 推定距離は計測距離に含めていません。`;
      if (String(result.job?.reason_codes ?? '').includes('automatic_search_limit')) {
        recoveryStatus += ' 一部の区間は自動検索の処理上限に達しました。';
      }
    } catch (error) {
      recoveryError = String(error).replace(/^Error: /, '');
    } finally {
      recoveryBusy = false;
    }
  }
  const reasonLabel = (raw: string | null | undefined) => {
    if (!raw) return '理由なし';
    try {
      const reasons = JSON.parse(raw) as string[];
      const names: Record<string, string> = {
        provider_unavailable: 'ローカル道路網が未指定',
        incomplete_candidate_search: '道路網の範囲が不完全',
        dataset_coverage_incomplete: '道路データの対象範囲外',
        dataset_graph_unavailable: '道路データを取得できませんでした',
        automatic_search_limit: '自動検索の処理上限',
        dataset_boundary_alternative: '道路データの範囲外に別経路の可能性があるため保留',
        no_candidates: '候補ルートなし',
        no_plausible_candidates: '妥当な候補なし',
        multiple_plausible_candidates: '候補が複数あり判定保留',
        gap_too_long: '欠測時間が上限を超過',
        invalid_anchor: '測位アンカーの品質不足',
      };
      return reasons.map((reason) => names[reason] ?? reason).join(' · ') || '候補を確定';
    } catch {
      return raw;
    }
  };
</script>

<section class="intro">
  <div>
    <p class="muted">GNSS・Wi-Fi・cell の測位記録</p>
    <h2>移動履歴</h2>
  </div>
  {#if data.device}
    <a
      class="globe-link"
      href={`/tracks/3d?device=${encodeURIComponent(data.device)}&date=${encodeURIComponent(data.date)}`}
    >
      3Dで表示
    </a>
  {/if}
</section>
<form class="filter" method="GET">
  <input type="hidden" name="device" value={data.device ?? ''} /><label>
    日付 <input name="date" type="date" value={data.date} />
  </label><button class="primary">表示</button><label>
    方式 <select bind:value={method}>
      <option value="all">すべて</option><option value="gnss">GNSS</option><option value="wifi">
        Wi-Fi
      </option><option value="cell">Cell</option><option value="groundfix">Ground fix</option>
    </select>
  </label>
</form>
<section class="panel">
  <div class="panel-head">
    <div>
      <h3>記録された軌跡</h3>
      <p>
        {data.locations.length} 件 · 推定距離 {distanceKm(rows).toFixed(2)} km（精度30m以内の連続GNSS）
      </p>
      {#if data.locationsLoadError}
        <p role="alert">位置記録の取得に失敗しました。取得済みの記録を表示しています。</p>
      {:else if data.truncated}
        <p>表示上限20,000件に達しました。</p>
      {/if}
    </div>
  </div>
  {#if gaps.some((gap: any) => gap.reconstruction_state === 'accepted')}
    <label class="estimated-toggle">
      <input type="checkbox" bind:checked={includeEstimates} />
      推定ルートを表示（実測距離には含めない · 推定 {distanceKm(rows).toFixed(2)} km + {(
        estimatedDistance / 1000
      ).toFixed(2)} km）
    </label>
  {/if}
  {#key `${rows.length}-${estimatedRoutes.length}-${estimatedRoutes.map((route: { id: string }) => route.id).join(',')}`}<MapView
      points={rows}
      estimatedTracks={estimatedRoutes}
      large
    />{/key}
</section>
<section class="panel recovery-panel">
  <h3>測位欠測ルートの復旧評価</h3>
  <p>
    評価は明示操作時だけ行います。失敗記録と同じ起動内の有効なGNSSアンカーがある区間のみ対象です。推定線は計測軌跡から分離され、距離集計に入りません。
  </p>
  {#if data.recoveryAvailable === false}
    <p class="muted">
      復旧APIを利用できません。データベースのroute recovery migration適用後に表示されます。
    </p>
  {:else}
    <form onsubmit={evaluateRecovery}>
      <label>
        移動モード<select bind:value={recoveryMode}>
          <option value="road_vehicle">道路車両</option><option value="walking">徒歩</option>
          <option value="rail">鉄道（補間禁止）</option><option value="unknown">不明</option>
        </select>
      </label>
      <label>
        ローカル道路データセット
        <select bind:value={selectedDatasetId}>
          <option value="auto">自動選択（登録済みの地域データ）</option>
          <option value="">道路データを使用しない</option>
          {#each compatibleDatasets as dataset (dataset.dataset_id)}
            <option value={dataset.dataset_id}>
              {dataset.dataset_id} · {dataset.provenance.dataset_version}
            </option>
          {/each}
        </select>
      </label>
      {#if selectedDataset}
        <p class="dataset-attribution">
          {selectedDataset.provenance.attribution} · {selectedDataset.provenance.license}
          · {selectedDataset.provenance.source_uri}
          {#if selectedDataset.incomplete_reasons?.length}
            · 検索範囲に制限あり
          {/if}
        </p>
      {:else if selectedDatasetId === 'auto'}
        <p class="muted">公開OSM道路データから欠測区間ごとに対象地域を選択します。</p>
      {:else if compatibleDatasets.length === 0}
        <p class="muted">
          このモードに対応するローカル道路データセットはありません。外部サービスには問い合わせません。
        </p>
      {/if}
      <button class="primary" type="submit" disabled={recoveryBusy || !data.device}>
        {recoveryBusy ? '欠測を評価中…' : 'この日の欠測を評価'}
      </button>
      <p role="status" class="muted">{recoveryStatus}</p>
      {#if recoveryError}<p class="recovery-error" role="alert">{recoveryError}</p>{/if}
    </form>
    {#if gaps.length}
      <h4>欠測区間と候補</h4>
      <ol class="recovery-gaps">
        {#each gaps as gap (gap.id)}<li>
            <strong>
              {gap.reconstruction_state === 'accepted'
                ? '推定候補あり'
                : gap.state === 'open'
                  ? '復旧待ち（後続アンカーなし）'
                  : gap.reconstruction_state === 'ambiguous'
                    ? '候補が複数・未解決'
                    : '未解決'}
            </strong>
            <small>
              {new Date(gap.start_ms).toLocaleString('ja-JP')} –
              {gap.end_ms == null ? '時刻未確定' : new Date(gap.end_ms).toLocaleString('ja-JP')}
              · {gap.cause_hint ?? 'GNSS欠測'}
            </small>
            {#if gap.reconstruction_state !== 'accepted'}<small>
                {reasonLabel(gap.reconstruction_reason_codes)}
              </small>{:else}<small>
                推定距離 {(gap.estimated_distance_m / 1000).toFixed(2)} km · 速度
                {(gap.mean_speed_mps ?? 0).toFixed(1)} m/s · 不確かさ ±{Math.round(
                  gap.uncertainty_m ?? 0,
                )} m · 推定値
              </small>{/if}
          </li>{/each}
      </ol>
    {:else if recoveryStatus}<p class="muted">対象となる明示的なGNSS失敗記録はありません。</p>{/if}
  {/if}
</section>

<style>
  .estimated-toggle {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 8px 0 16px;
    padding: 12px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .estimated-toggle input {
    width: auto;
    margin-top: 3px;
  }
  .recovery-panel {
    display: grid;
    gap: 14px;
    margin-top: 18px;
    min-width: 0;
  }
  .recovery-panel > *,
  .recovery-panel form > * {
    min-width: 0;
  }
  .recovery-panel > p,
  .recovery-panel form > p {
    margin: 0;
    color: var(--glk-muted);
  }
  .recovery-panel form {
    display: grid;
    gap: 14px;
  }
  .recovery-panel form > label {
    display: grid;
    gap: 6px;
  }
  .recovery-panel form select {
    width: 100%;
    max-width: 100%;
  }
  .dataset-attribution {
    overflow-wrap: anywhere;
  }
  .globe-link {
    flex: 0 0 auto;
    padding: 9px 12px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
    text-decoration: none;
  }
  .recovery-gaps {
    display: grid;
    gap: 10px;
    margin: 0;
    padding-left: 22px;
  }
  .recovery-gaps li {
    display: grid;
    gap: 5px;
    padding: 12px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .recovery-gaps small {
    color: var(--glk-muted);
  }
  .recovery-error {
    color: var(--glk-danger, #a12222) !important;
  }
  @media (max-width: 480px) {
    .estimated-toggle {
      padding: 10px;
    }
  }
</style>
