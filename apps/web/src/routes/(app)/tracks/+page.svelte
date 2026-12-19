<script lang="ts">
  import MapView from '$lib/MapView.svelte';
  import { distanceKm, type LocationRecord } from '$lib/track';
  let { data } = $props();
  let method = $state('all');
  let rows = $derived(
    (data.locations as LocationRecord[]).map((r) =>
      method === 'all' || r.data.method === method
        ? r
        : { ...r, data: { ...r.data, status: 'no_fix' } },
    ),
  );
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
  {#key rows}<MapView points={rows} large />{/key}
</section>
