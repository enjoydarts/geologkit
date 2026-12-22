<script lang="ts">
  import MetricChart from '$lib/MetricChart.svelte';
  let { data } = $props();
</script>

<section class="intro">
  <div>
    <p class="muted">端末近傍の測定値 · 気象計ではありません</p>
    <h2>環境</h2>
  </div>
</section>
<p class="panel environment-note">
  温度・湿度・気圧・電池は端末が記録した値です。端末の給電や日射などの影響を受けるため、気象計としての値ではありません。
</p>
<div class="chart-grid">
  {#each [['temperature_c', '気温', '°C'], ['humidity_pct', '相対湿度', '%'], ['pressure_hpa', '気圧', 'hPa']] as [key, title, unit]}<section
      class="panel"
    >
      <div class="panel-head">
        <div>
          <h3>{title}</h3>
          <p>記録された時刻 · {data.rows.length} 件</p>
        </div>
      </div>
      <MetricChart rows={data.rows} metric={key} {unit} />
    </section>{/each}
</div>
{#if !data.rows.length}<p class="empty">環境データがまだありません。</p>{/if}

<style>
  .environment-note {
    margin-bottom: 16px;
    color: var(--glk-muted, #89948d);
    font-size: 13px;
    line-height: 1.6;
  }
  .chart-grid {
    align-items: start;
  }
  .chart-grid > .panel {
    min-width: 0;
  }
  @media (max-width: 700px) {
    .chart-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
