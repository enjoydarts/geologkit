<script lang="ts">
  import SimUsage from '$lib/SimUsage.svelte';

  let { data } = $props();
</script>

<svelte:head>
  <title>SIM通信量 · GeoLogKit</title>
</svelte:head>

{#if !data.deviceId}
  <section class="panel"><p class="empty-state">登録済みの端末がありません。</p></section>
{:else if !data.simUsage}
  <section class="panel"><p class="empty-state">SIM通信量を取得できません。</p></section>
{:else if data.simUsage.status === 'disabled'}
  <section class="panel"><p class="empty-state">SIM通信量の同期は無効です。</p></section>
{:else}
  <SimUsage usage={data.simUsage} currentMonth={data.currentMonth} />
{/if}
