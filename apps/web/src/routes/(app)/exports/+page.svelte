<script lang="ts">
  let { data } = $props();
  let format = $state('geojson');
  let kind = $state('location');
  let from = $state(new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  let to = $state(new Date().toISOString().slice(0, 10));
  let device = $state('');
  let result = $state('');
  let download = $state('');
  let busy = $state(false);
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    result = '';
    download = '';
    try {
      const id = device || data.devices?.[0]?.id;
      if (!id) throw Error('端末を選択してください');
      const r = await fetch(`/api/devices/${id}/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format,
          kind,
          from: Date.parse(from + 'T00:00:00+09:00'),
          to: Date.parse(to + 'T00:00:00+09:00') + 86400000,
        }),
      });
      const job = await r.json();
      if (!r.ok) throw Error('作成できませんでした。期間・形式を確認してください');
      download = `/api/exports/${job.id}/download`;
      result = `${job.record_count} 件 · 24時間有効`;
    } catch (e) {
      result = String(e).replace(/^Error: /, '');
    } finally {
      busy = false;
    }
  }
</script>

<section class="intro">
  <div>
    <p class="muted">オーナー専用のダウンロード</p>
    <h2>エクスポート</h2>
  </div>
</section>
<form class="panel export-form" onsubmit={submit}>
  <label>
    端末<select bind:value={device}>
      <option value="">最初の端末</option>{#each data.devices ?? [] as d}<option value={d.id}>
          {d.name}
        </option>{/each}
    </select>
  </label><label>
    データ<select
      bind:value={kind}
      onchange={() => {
        if (kind !== 'location') format = 'csv';
      }}
    >
      <option value="location">位置</option><option value="environment">環境</option><option
        value="health"
      >
        端末状態
      </option>
    </select>
  </label><label>開始日<input type="date" bind:value={from} required /></label><label>
    終了日<input type="date" bind:value={to} required />
  </label><label>
    形式<select bind:value={format}>
      {#if kind === 'location'}<option value="geojson">GeoJSON</option><option value="gpx">
          GPX
        </option>{/if}<option value="csv">CSV</option>
    </select>
  </label><button class="primary" type="submit" disabled={busy || !data.devices?.length}>
    エクスポートを作成
  </button>
  <p class="muted" role="status">
    {result || 'ダウンロードへのアクセスには認証が必要です。1回最大10,000件。'}
  </p>
  {#if download}<a href={download} class="primary">ダウンロード</a>{/if}
</form>
