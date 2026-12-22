<script lang="ts">
  import { onMount } from 'svelte';
  type Row = { observed_at_ms: number; data?: Record<string, number | null> };
  let {
    rows = [],
    metric = 'temperature_c',
    unit = '°C',
    series: seriesInput,
  }: {
    rows: Row[];
    metric: string;
    unit: string;
    series?: { metric: string; title: string; color?: string }[];
  } = $props();
  let host: HTMLDivElement;
  const palette: Record<string, string> = {
    temperature_c: '--glk-temp',
    humidity_pct: '--glk-humidity',
    pressure_hpa: '--glk-pressure',
    battery_pct: '--glk-battery',
    battery_v: '--glk-battery',
    battery_current_ma: '--glk-track',
    rsrp_dbm: '--glk-track',
  };
  const titles: Record<string, string> = {
    dynamic_rms: '動的RMS',
    norm_peak: '最大ノルム',
    accel_x: 'X軸平均',
    accel_y: 'Y軸平均',
    accel_z: 'Z軸平均',
    temperature_c: '気温',
    humidity_pct: '相対湿度',
    pressure_hpa: '気圧',
    battery_pct: '電池残量',
    battery_v: 'バッテリー電圧',
    battery_current_ma: 'バッテリー電流',
    rsrp_dbm: '受信電力',
  };
  const title = $derived(titles[metric] ?? metric);
  const seriesList = $derived(seriesInput ?? [{ metric, title }]);
  const chartTitle = $derived(
    seriesList.length > 1 ? seriesList.map((item) => item.title).join(' / ') : title,
  );
  const chartColor = () =>
    getComputedStyle(document.documentElement)
      .getPropertyValue(palette[metric] ?? '--glk-track')
      .trim();

  onMount(() => {
    let chart: import('echarts').ECharts | undefined;
    let cancelled = false;
    let observer: MutationObserver | undefined;
    const resize = () => {
      if (!chart) return;
      chart.resize();
      chart.setOption({
        grid: {
          left: host.clientWidth <= 360 ? 42 : 54,
          right: host.clientWidth <= 360 ? 10 : 20,
        },
      });
    };
    const formatTime = (value: number) =>
      new Date(value).toLocaleString('ja-JP', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    void (async () => {
      try {
        const echarts = await import('echarts');
        if (cancelled) return;
        chart = echarts.init(host);
        const colors = ['--glk-track', '--glk-temp', '--glk-humidity', '--glk-battery'];
        const seriesColor = (index: number, item: (typeof seriesList)[number]) => {
          const raw =
            item.color ??
            (index === 0
              ? chartColor()
              : getComputedStyle(document.documentElement)
                  .getPropertyValue(colors[index % colors.length])
                  .trim());
          const variable = raw.match(/^var\((--[^)]+)\)$/)?.[1];
          return variable
            ? getComputedStyle(document.documentElement).getPropertyValue(variable).trim()
            : raw;
        };
        chart.setOption({
          aria: {
            enabled: true,
            label: {
              description: `${chartTitle}の時系列グラフ。単位は${unit}。欠測値は線で接続していません。`,
            },
          },
          grid: {
            left: host.clientWidth <= 360 ? 42 : 54,
            right: host.clientWidth <= 360 ? 10 : 20,
            top: seriesList.length > 1 ? 46 : 24,
            bottom: 42,
            containLabel: true,
          },
          tooltip: {
            trigger: 'axis',
            valueFormatter: (value: unknown) => (value == null ? '欠測' : `${value} ${unit}`),
            axisPointer: { type: 'line' },
          },
          xAxis: {
            type: 'category',
            boundaryGap: false,
            data: rows.map((row) => formatTime(row.observed_at_ms)),
            axisLine: {
              lineStyle: {
                color: getComputedStyle(document.documentElement)
                  .getPropertyValue('--glk-border')
                  .trim(),
              },
            },
            axisLabel: {
              color: getComputedStyle(document.documentElement)
                .getPropertyValue('--glk-muted')
                .trim(),
              hideOverlap: true,
            },
          },
          yAxis: {
            type: 'value',
            name: unit,
            nameLocation: 'end',
            axisLine: { show: false },
            splitLine: {
              lineStyle: {
                color: getComputedStyle(document.documentElement)
                  .getPropertyValue('--glk-border')
                  .trim(),
                type: 'dashed',
              },
            },
            axisLabel: {
              color: getComputedStyle(document.documentElement)
                .getPropertyValue('--glk-muted')
                .trim(),
            },
          },
          legend:
            seriesList.length > 1
              ? {
                  top: 0,
                  textStyle: {
                    color: getComputedStyle(document.documentElement)
                      .getPropertyValue('--glk-muted')
                      .trim(),
                  },
                }
              : undefined,
          series: seriesList.map((item, index) => {
            const lineColor = seriesColor(index, item);
            return {
              name: item.title,
              type: 'line',
              connectNulls: false,
              smooth: false,
              data: rows.map((row) => row.data?.[item.metric] ?? null),
              showSymbol: rows.length <= 48,
              symbolSize: 6,
              lineStyle: { width: 2.5, color: lineColor },
              itemStyle: { color: lineColor },
              areaStyle: seriesList.length === 1 ? { color: lineColor, opacity: 0.08 } : undefined,
              emphasis: { focus: 'series' },
            };
          }),
        });
        observer = new MutationObserver(() => {
          if (!chart) return;
          const text = getComputedStyle(document.documentElement)
            .getPropertyValue('--glk-muted')
            .trim();
          const border = getComputedStyle(document.documentElement)
            .getPropertyValue('--glk-border')
            .trim();
          chart.setOption({
            xAxis: { axisLine: { lineStyle: { color: border } }, axisLabel: { color: text } },
            yAxis: { splitLine: { lineStyle: { color: border } }, axisLabel: { color: text } },
            legend: seriesList.length > 1 ? { textStyle: { color: text } } : undefined,
            series: seriesList.map((item, index) => {
              const nextColor = seriesColor(index, item);
              return {
                lineStyle: { color: nextColor },
                itemStyle: { color: nextColor },
                areaStyle: seriesList.length === 1 ? { color: nextColor } : undefined,
              };
            }),
          });
        });
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme'],
        });
      } catch {
        // The accessible table remains available if the chart library cannot initialize.
      }
    })();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);
    return () => {
      cancelled = true;
      observer?.disconnect();
      resizeObserver.disconnect();
      window.removeEventListener('resize', resize);
      chart?.dispose();
    };
  });
</script>

<div
  bind:this={host}
  class="chart"
  role="img"
  aria-label={`${chartTitle}の時系列グラフ。値は下の表で確認できます。`}
></div>
<details class="chart-data">
  <summary>グラフの数値を表で確認</summary>
  <div class="table-scroll">
    <table aria-label={`${chartTitle}の測定値`}>
      <thead>
        <tr>
          <th scope="col">測定時刻</th>{#each seriesList as item}<th scope="col">
              {item.title} ({unit})
            </th>{/each}
        </tr>
      </thead>
      <tbody>
        {#each rows as row, i (row.observed_at_ms + '-' + i)}
          <tr>
            <td>
              {new Date(row.observed_at_ms).toLocaleString('ja-JP')}
            </td>{#each seriesList as item}<td>
                {row.data?.[item.metric] ?? '—'}
              </td>{/each}
          </tr>
        {:else}
          <tr><td colspan={seriesList.length + 1}>データがありません</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
</details>

<style>
  .chart {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    height: 260px;
    color: var(--glk-text, #142e2b);
  }
  .chart-data {
    margin-top: 4px;
    min-width: 0;
    max-width: 100%;
    color: var(--glk-muted, #526760);
    font: 400 12px/18px var(--glk-font, sans-serif);
  }
  .chart-data summary {
    width: fit-content;
    max-width: 100%;
    min-height: 36px;
    display: flex;
    align-items: center;
    cursor: pointer;
  }
  .table-scroll {
    width: 100%;
    min-width: 0;
    max-width: 100%;
    max-height: 280px;
    overflow: auto;
    overscroll-behavior: contain;
  }
  table {
    width: 100%;
    min-width: max-content;
    border-collapse: collapse;
    color: var(--glk-text, #142e2b);
    font: 400 13px/20px var(--glk-font, sans-serif);
  }
  th,
  td {
    padding: 8px;
    border-bottom: 1px solid var(--glk-border, #d4e0da);
    text-align: left;
  }
  td:last-child {
    font-variant-numeric: tabular-nums;
    text-align: right;
  }
  @media (max-width: 767px) {
    .chart {
      height: 240px;
    }
  }
</style>
