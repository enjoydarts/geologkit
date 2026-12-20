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
  let localGraphJson = $state('');
  const graphPlaceholder =
    '{"complete_search":true,"provenance":{"dataset_id":"...","dataset_version":"...","source_uri":"https://...","license":"...","attribution":"..."},"nodes":[{"id":"a","coordinate":[139.7,35.6]}],"edges":[{"id":"e1","from":"a","to":"b","distance_m":100,"direction":"both"}]}';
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
      let graph: unknown;
      if (localGraphJson.trim()) graph = JSON.parse(localGraphJson);
      const response = await fetch(
        `/api/devices/${encodeURIComponent(data.device)}/route-recovery/jobs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from_ms: data.from,
            to_ms: data.to,
            mode: recoveryMode,
            ...(graph ? { graph } : {}),
          }),
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? '復旧評価を開始できませんでした。');
      recoveryGaps = result.gaps ?? [];
      recoveryStatus = `評価完了 · 欠測区間 ${result.job?.gap_count ?? 0} 件 · 推定距離は計測距離に含めていません。`;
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
      {#if data.truncated}<p>表示上限1,000件</p>{/if}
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
      <details>
        <summary>ローカル道路グラフ（任意・所有者が明示指定）</summary>
        <p>
          source_uri、dataset_id/version、ライセンス、帰属と完全検索の宣言が必要です。このデータは当サービス内でのみ処理し、外部ルート提供者へ送信しません。未指定・不足・曖昧な場合は未解決のままにします。
        </p>
        <label>
          道路グラフJSON<textarea
            bind:value={localGraphJson}
            rows="8"
            placeholder={graphPlaceholder}></textarea>
        </label>
      </details>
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
  .recovery-panel textarea {
    min-height: 140px;
    font:
      12px/1.5 ui-monospace,
      SFMono-Regular,
      Menlo,
      monospace;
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
</style>
