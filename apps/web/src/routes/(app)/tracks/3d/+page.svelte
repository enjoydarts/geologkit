<script lang="ts">
  import TrackGlobe from '$lib/TrackGlobe.svelte';
  let { data } = $props();
  const next = $derived(
    data.next_cursor
      ? `/tracks/3d?${new URLSearchParams({ device: data.device, date: data.date, start: data.startTime, end: data.endTime, cursor: data.next_cursor })}`
      : null,
  );
</script>

<section class="panel filter">
  <form method="GET">
    <label>
      デバイス
      <select name="device" value={data.device}>
        {#each data.devices as device}
          <option value={device.id}>{device.name}</option>
        {/each}
      </select>
    </label>
    <label>日付 <input name="date" type="date" value={data.date} /></label>
    <label>開始 (JST) <input name="start" type="time" value={data.startTime} /></label>
    <label>
      終了 (JST) <input
        name="end"
        type="text"
        pattern="([01][0-9]|2[0-3]):[0-5][0-9]|24:00"
        value={data.endTime}
      />
    </label>
    <button class="primary">表示</button>
  </form>
  {#if next}<p>表示上限に達しました。<a href={next}>次の記録を表示</a></p>{/if}
  {#if data.error}<p role="alert">{data.error}</p>{/if}
</section>
{#if data.device}
  {#key data.points}
    <TrackGlobe
      points={data.points}
      estimates={data.estimates}
      device={data.device}
      date={data.date}
    />
  {/key}
{:else}
  <p>表示できるデバイスがありません。</p>
{/if}

<style>
  .filter {
    min-width: 0;
    padding: 16px;
    margin-bottom: 16px;
  }
  form {
    display: flex;
    min-width: 0;
    width: 100%;
    gap: 12px;
    flex-wrap: wrap;
    align-items: flex-end;
  }
  .filter > form,
  .filter > p {
    flex: 1 1 100%;
  }
  label {
    display: grid;
    flex: 1 1 150px;
    min-width: 0;
    gap: 4px;
  }
  input,
  select {
    width: 100%;
    min-width: 0;
    max-width: 100%;
  }
  form button {
    flex: 0 0 auto;
  }
  @media (max-width: 420px) {
    .filter {
      padding: 12px;
    }
    form {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
