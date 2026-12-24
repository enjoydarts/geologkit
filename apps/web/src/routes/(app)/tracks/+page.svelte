<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import MapView from '$lib/MapView.svelte';
  import { distanceKm, type LocationRecord } from '$lib/track';
  let { data } = $props();
  let method = $state('all');
  let includeEstimates = $state<boolean | undefined>();
  const preferenceKey = 'geologkit:automatic-road-recovery';
  let automaticDevices = $state<string[]>([]);
  let preferencesReady = $state(false);
  const automaticViews = new Set<string>();
  let requestSequence = 0;
  let recovery = $state<{
    key: string;
    busy: boolean;
    status: string;
    error: string;
    gaps?: any[];
  } | null>(null);
  const view = $derived(
    data.device && typeof data.from === 'number' && typeof data.to === 'number'
      ? {
          device: data.device,
          from: data.from,
          to: data.to,
          key: JSON.stringify([data.device, data.from, data.to]),
        }
      : null,
  );
  const activeRecovery = $derived(recovery?.key === view?.key ? recovery : null);
  const automaticEnabled = $derived(data.device ? automaticDevices.includes(data.device) : false);
  const showEstimates = $derived(includeEstimates ?? automaticEnabled);
  onMount(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(preferenceKey) ?? '[]');
      if (Array.isArray(saved)) automaticDevices = saved.filter((id) => typeof id === 'string');
    } catch {
      // Keep the controls usable without browser storage.
    }
    preferencesReady = true;
  });
  const gaps = $derived(activeRecovery?.gaps ?? data.gaps ?? []);
  const estimatedRoutes = $derived(
    showEstimates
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
  function setAutomatic(enabled: boolean) {
    if (!data.device) return;
    automaticDevices = enabled
      ? [...new Set([...automaticDevices, data.device])]
      : automaticDevices.filter((id) => id !== data.device);
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(automaticDevices));
    } catch {
      // Keep the preference for this session.
    }
  }
  $effect(() => {
    const current = view;
    if (
      !current ||
      !automaticEnabled ||
      !data.automaticRecoveryEligible ||
      automaticViews.has(current.key)
    )
      return;
    untrack(() => {
      if (activeRecovery?.busy) return;
      automaticViews.add(current.key);
      void requestRecovery(current);
    });
  });
  async function requestRecovery(current: NonNullable<typeof view>) {
    const request = ++requestSequence;
    recovery = { key: current.key, busy: true, status: '', error: '', gaps: activeRecovery?.gaps };
    try {
      const response = await fetch(
        `/api/devices/${encodeURIComponent(current.device)}/route-recovery/jobs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from_ms: current.from,
            to_ms: current.to,
            mode: 'road_vehicle',
            automatic: true,
            unattended: true,
          }),
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? '復旧評価を開始できませんでした。');
      if (request !== requestSequence) return;
      const gaps = result.gaps ?? [];
      let status = `自動評価完了 · 欠測区間 ${gaps.length} 件`;
      if (String(result.job?.reason_codes ?? '').includes('automatic_search_limit')) {
        status += ' · 一部の区間は道路検索の処理上限に達しました。';
      }
      recovery = { key: current.key, busy: false, status, error: '', gaps };
    } catch (error) {
      if (request !== requestSequence) return;
      recovery = {
        key: current.key,
        busy: false,
        status: '',
        error: String(error).replace(/^Error: /, ''),
        gaps: recovery?.gaps,
      };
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
      <input
        type="checkbox"
        checked={showEstimates}
        onchange={(event) => (includeEstimates = event.currentTarget.checked)}
      />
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
    道路車両で使う端末は、設定をオンにすると移動履歴を開いた際に評価します。推定ルートは実測距離に含めません。
  </p>
  {#if data.recoveryAvailable === false}
    <p class="muted">
      復旧APIを利用できません。データベースのroute recovery migration適用後に表示されます。
    </p>
  {:else}
    <label class="estimated-toggle">
      <input
        type="checkbox"
        checked={automaticEnabled}
        disabled={!data.device || !preferencesReady}
        onchange={(event) => setAutomatic(event.currentTarget.checked)}
      />
      この端末の道路車両ルートを、移動履歴を開いたときに自動評価する
    </label>
    <p class="muted">
      設定はこのブラウザに端末ごとに保存されます。徒歩や鉄道の履歴を見るときはオフにしてください。道路データは日本各地のOSM地域データから区間ごとに自動選択します。
    </p>
    <p role="status" class="muted">
      {activeRecovery?.busy ? '欠測を自動評価中…' : (activeRecovery?.status ?? '')}
    </p>
    {#if activeRecovery?.error}<p class="recovery-error" role="alert">
        {activeRecovery.error}
      </p>{/if}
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
    {:else if activeRecovery?.status}<p class="muted">評価対象の欠測区間はありません。</p>{/if}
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
  .recovery-panel > * {
    min-width: 0;
  }
  .recovery-panel > p {
    margin: 0;
    color: var(--glk-muted);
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
