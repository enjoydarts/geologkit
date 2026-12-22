<script lang="ts">
  import { onMount, tick } from 'svelte';
  import 'maplibre-gl/dist/maplibre-gl.css';
  import { segmentsByMethod, type LocationRecord } from '$lib/track';
  import { isValidLocation, latestValidLocation, shouldApplyInitialFocus } from '$lib/map-focus';

  let {
    points = [],
    estimatedTracks = [],
    large = false,
    focusPoint = null,
  }: {
    points: LocationRecord[];
    estimatedTracks?: Array<{ id: string; coordinates: [number, number][] }>;
    large?: boolean;
    focusPoint?: LocationRecord | null;
  } = $props();
  let host: HTMLDivElement;
  let shell: HTMLDivElement;
  let failed = $state(false);
  let mapError = $state(false);
  let expanded = $state(false);
  let nativeFullscreen = $state(false);
  let mapInstance: import('maplibre-gl').Map | undefined;
  let mapLoaded = $state(false);
  let initialFixHandled = false;
  let initialTrackHandled = false;
  let userInteracted = false;
  let expandButton: HTMLButtonElement;
  let mapLib: typeof import('maplibre-gl') | undefined;
  let fixMarker: import('maplibre-gl').Marker | undefined;
  let fixMarkerElement: HTMLDivElement | undefined;
  const latestValidPoint = $derived(latestValidLocation(points, focusPoint));
  let countByMethod = $derived(
    points.reduce<Record<string, number>>((counts, point) => {
      if (
        point.data.status === 'ok' &&
        Number.isFinite(point.data.lat) &&
        Number.isFinite(point.data.lon)
      ) {
        counts[point.data.method] = (counts[point.data.method] ?? 0) + 1;
      }
      return counts;
    }, {}),
  );
  const hasTrajectory = $derived(points.filter(isValidLocation).length > 1);
  const recordedPaths = $derived(segmentsByMethod(points));
  const connectedIntervals = $derived(
    Object.values(recordedPaths)
      .flat()
      .reduce((total, path) => total + path.length - 1, 0),
  );

  async function resizeMap() {
    await tick();
    requestAnimationFrame(() => mapInstance?.resize());
  }

  function fitTrajectory(userInitiated = true) {
    const map = mapInstance;
    if (!map || !mapLib) return;
    const coordinates = points
      .filter(isValidLocation)
      .map((point) => [point.data.lon!, point.data.lat!] as [number, number]);
    if (!coordinates.length) return;
    if (userInitiated) userInteracted = true;
    initialFixHandled = true;
    initialTrackHandled = true;
    if (coordinates.length === 1) {
      map.easeTo({ center: coordinates[0], zoom: 14 });
      return;
    }
    const bounds = coordinates.reduce(
      (current, coordinate) => current.extend(coordinate),
      new mapLib.LngLatBounds(coordinates[0], coordinates[0]),
    );
    map.fitBounds(bounds, { padding: expanded ? 72 : 56, maxZoom: 14, duration: 0 });
  }

  function focusLatest() {
    const map = mapInstance;
    const point = latestValidPoint;
    if (!map || !point) return;
    userInteracted = true;
    initialFixHandled = true;
    map.easeTo({ center: [point.data.lon!, point.data.lat!], zoom: 14, duration: 300 });
  }

  async function toggleExpanded() {
    if (expanded) {
      if (document.fullscreenElement === shell) {
        try {
          await document.exitFullscreen();
        } catch {
          return;
        }
      }
      expanded = false;
      nativeFullscreen = false;
      await resizeMap();
      return;
    }
    expanded = true;
    await resizeMap();
    if (shell.requestFullscreen) {
      try {
        await shell.requestFullscreen();
        nativeFullscreen = document.fullscreenElement === shell;
      } catch {
        nativeFullscreen = false;
      }
    }
    await resizeMap();
  }

  const methods = [
    { id: 'gnss', label: 'GNSS', color: '--glk-map-track', dash: [] },
    { id: 'wifi', label: 'Wi-Fi', color: '--glk-wifi', dash: [1.5, 1] },
    { id: 'cell', label: 'Cell', color: '--glk-cell', dash: [0.5, 1.5] },
    { id: 'groundfix', label: 'Ground fix', color: '--glk-pressure', dash: [3, 1] },
  ] as const;

  function themeColor(token: string) {
    return getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  }

  function fixPointColor(): import('maplibre-gl').ExpressionSpecification {
    return [
      'match',
      ['get', 'method'],
      'wifi',
      themeColor('--glk-wifi'),
      'cell',
      themeColor('--glk-cell'),
      'groundfix',
      themeColor('--glk-pressure'),
      themeColor('--glk-map-track'),
    ];
  }

  function updateTrackSources(map: import('maplibre-gl').Map, records: LocationRecord[]) {
    const byMethod = recordedPaths;
    for (const method of methods) {
      const id = `track-${method.id}`;
      const coordinates = byMethod[method.id];
      const data = {
        type: 'FeatureCollection' as const,
        features: coordinates.map((line) => ({
          type: 'Feature' as const,
          geometry: { type: 'LineString' as const, coordinates: line },
          properties: {},
        })),
      };
      const source = map.getSource(id) as import('maplibre-gl').GeoJSONSource | undefined;
      if (source) {
        source.setData(data);
      } else if (coordinates.length) {
        map.addSource(id, { type: 'geojson', data });
        map.addLayer(
          {
            id: `${id}-outline`,
            type: 'line',
            source: id,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': '#ffffff',
              'line-width': 9,
              ...(method.dash.length ? { 'line-dasharray': [...method.dash] } : {}),
            },
          },
          map.getLayer('recorded-fix-points') ? 'recorded-fix-points' : undefined,
        );
        map.addLayer(
          {
            id,
            type: 'line',
            source: id,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': themeColor(method.color),
              'line-width': 5.5,
              ...(method.dash.length ? { 'line-dasharray': [...method.dash] } : {}),
            },
          },
          map.getLayer('recorded-fix-points') ? 'recorded-fix-points' : undefined,
        );
      }
    }

    const fixes = records.filter(isValidLocation).map((point) => ({
      type: 'Feature' as const,
      geometry: {
        type: 'Point' as const,
        coordinates: [point.data.lon!, point.data.lat!] as [number, number],
      },
      properties: { method: point.data.method },
    }));
    const pointData = { type: 'FeatureCollection' as const, features: fixes };
    const pointSource = map.getSource('recorded-fixes') as
      | import('maplibre-gl').GeoJSONSource
      | undefined;
    if (pointSource) {
      pointSource.setData(pointData);
    } else if (fixes.length) {
      map.addSource('recorded-fixes', { type: 'geojson', data: pointData });
      map.addLayer({
        id: 'recorded-fix-points',
        type: 'circle',
        source: 'recorded-fixes',
        paint: {
          'circle-radius': 2,
          'circle-color': fixPointColor(),
          'circle-stroke-color': '#fff',
          'circle-stroke-width': 0.5,
        },
      });
    }
  }

  function updateEstimatedSource(
    map: import('maplibre-gl').Map,
    tracks: Array<{ id: string; coordinates: [number, number][] }>,
  ) {
    const data = {
      type: 'FeatureCollection' as const,
      features: tracks.map((track) => ({
        type: 'Feature' as const,
        geometry: { type: 'LineString' as const, coordinates: track.coordinates },
        properties: { id: track.id, estimated: true },
      })),
    };
    const source = map.getSource('derived-estimated-routes') as
      | import('maplibre-gl').GeoJSONSource
      | undefined;
    if (source) {
      source.setData(data);
    } else if (tracks.length) {
      map.addSource('derived-estimated-routes', { type: 'geojson', data });
      map.addLayer(
        {
          id: 'derived-estimated-routes-outline',
          type: 'line',
          source: 'derived-estimated-routes',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.95 },
        },
        map.getLayer('recorded-fix-points') ? 'recorded-fix-points' : undefined,
      );
      map.addLayer(
        {
          id: 'derived-estimated-routes-line',
          type: 'line',
          source: 'derived-estimated-routes',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#7c3aed',
            'line-width': 5,
            'line-dasharray': [2, 1],
          },
        },
        map.getLayer('recorded-fix-points') ? 'recorded-fix-points' : undefined,
      );
    }
  }

  function accuracyCircle(point: LocationRecord) {
    const radius = point.data.accuracy_m;
    if (!radius || !Number.isFinite(radius) || radius <= 0) return null;
    const lat = point.data.lat!;
    const lon = point.data.lon!;
    const circle = Array.from({ length: 65 }, (_, i) => {
      const bearing = (i / 64) * Math.PI * 2;
      const angular = radius / 6371008.8;
      const lat1 = (lat * Math.PI) / 180;
      const lon1 = (lon * Math.PI) / 180;
      const lat2 = Math.asin(
        Math.sin(lat1) * Math.cos(angular) + Math.cos(lat1) * Math.sin(angular) * Math.cos(bearing),
      );
      const lon2 =
        lon1 +
        Math.atan2(
          Math.sin(bearing) * Math.sin(angular) * Math.cos(lat1),
          Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2),
        );
      return [(lon2 * 180) / Math.PI, (lat2 * 180) / Math.PI] as [number, number];
    });
    return {
      type: 'Feature' as const,
      geometry: { type: 'Polygon' as const, coordinates: [circle] },
      properties: {},
    };
  }

  function updateFixOverlay(map: import('maplibre-gl').Map, point: LocationRecord | undefined) {
    if (!point || !mapLib) return;
    const style = methods.find((method) => method.id === point.data.method);
    if (!fixMarker) {
      fixMarkerElement = document.createElement('div');
      fixMarkerElement.className = 'map-fix-marker';
      fixMarker = new mapLib.Marker({ element: fixMarkerElement, anchor: 'center' })
        .setLngLat([point.data.lon!, point.data.lat!])
        .addTo(map);
    }
    fixMarkerElement!.style.setProperty('--fix-color', `var(${style?.color ?? '--glk-map-track'})`);
    fixMarkerElement!.setAttribute('aria-label', `最終測位 ${point.data.method}`);
    fixMarker!.setLngLat([point.data.lon!, point.data.lat!]);

    const data = accuracyCircle(point);
    const source = map.getSource('fix-accuracy') as import('maplibre-gl').GeoJSONSource | undefined;
    if (!data) {
      source?.setData({ type: 'FeatureCollection', features: [] });
      return;
    }
    if (source) source.setData(data);
    else {
      const color = themeColor(style?.color ?? '--glk-map-track');
      map.addSource('fix-accuracy', { type: 'geojson', data });
      map.addLayer({
        id: 'fix-accuracy-fill',
        type: 'fill',
        source: 'fix-accuracy',
        paint: { 'fill-color': color, 'fill-opacity': 0.16 },
      });
      map.addLayer({
        id: 'fix-accuracy-outline',
        type: 'line',
        source: 'fix-accuracy',
        paint: { 'line-color': color, 'line-width': 1.5, 'line-opacity': 0.75 },
      });
    }
    const color = themeColor(style?.color ?? '--glk-map-track');
    if (map.getLayer('fix-accuracy-fill'))
      map.setPaintProperty('fix-accuracy-fill', 'fill-color', color);
    if (map.getLayer('fix-accuracy-outline'))
      map.setPaintProperty('fix-accuracy-outline', 'line-color', color);
  }

  onMount(() => {
    let map: import('maplibre-gl').Map | undefined;
    let cancelled = false;
    let themeObserver: MutationObserver | undefined;
    void (async () => {
      try {
        const lib = await import('maplibre-gl');
        if (cancelled) return;
        mapLib = lib;
        const valid = points.filter(
          (p) =>
            p.data.status === 'ok' && Number.isFinite(p.data.lat) && Number.isFinite(p.data.lon),
        );
        const last = latestValidPoint;
        const coordinates = [
          ...valid.map((r) => [r.data.lon!, r.data.lat!] as [number, number]),
          ...estimatedTracks.flatMap((track) => track.coordinates),
        ];
        const initialBounds =
          coordinates.length > 1
            ? coordinates.reduce(
                (bounds, coordinate) => bounds.extend(coordinate),
                new lib.LngLatBounds(coordinates[0], coordinates[0]),
              )
            : undefined;
        const style = import.meta.env.VITE_MAP_STYLE || {
          version: 8 as const,
          sources: {
            osm: {
              type: 'raster' as const,
              tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
              tileSize: 256,
              attribution: '© OpenStreetMap contributors',
            },
          },
          layers: [{ id: 'osm', type: 'raster' as const, source: 'osm' }],
        };
        map = new lib.Map({
          container: host,
          style,
          center: last ? [last.data.lon!, last.data.lat!] : [0, 0],
          zoom: last ? 14 : 2,
          bounds: initialBounds,
          fitBoundsOptions: { padding: 56, maxZoom: 14 },
        });
        mapInstance = map;
        const rememberMapInteraction = () => {
          userInteracted = true;
          initialFixHandled = true;
        };
        map.getCanvasContainer().addEventListener('pointerdown', rememberMapInteraction);
        map.getCanvasContainer().addEventListener('wheel', rememberMapInteraction, {
          passive: true,
        });
        map.getCanvasContainer().addEventListener('keydown', rememberMapInteraction);
        map.on('error', () => (mapError = true));
        const renderInitialTrack = () => {
          if (!map || mapLoaded) return;
          mapLoaded = true;
          mapError = false;
          updateTrackSources(map, points);
          updateEstimatedSource(map, estimatedTracks);
          updateFixOverlay(map, latestValidPoint);
          if (!userInteracted && hasTrajectory) fitTrajectory(false);
        };
        // Render recorded paths as soon as the style accepts sources, independently of tile loading.
        map.once('style.load', renderInitialTrack);
        map.once('load', renderInitialTrack);
        themeObserver = new MutationObserver(() => {
          if (!map?.isStyleLoaded()) return;
          for (const method of methods) {
            if (map.getLayer(`track-${method.id}`))
              map.setPaintProperty(`track-${method.id}`, 'line-color', themeColor(method.color));
          }
          if (map.getLayer('recorded-fix-points'))
            map.setPaintProperty('recorded-fix-points', 'circle-color', fixPointColor());
          if (latestValidPoint) updateFixOverlay(map, latestValidPoint);
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme'],
        });
      } catch {
        failed = true;
      }
    })();
    return () => {
      cancelled = true;
      themeObserver?.disconnect();
      map?.remove();
      mapInstance = undefined;
    };
  });

  // Fit the first full route even if an isolated latest fix was available before the history.
  $effect(() => {
    const fix = latestValidPoint;
    const map = mapInstance;
    if (!mapLoaded || !map) return;
    updateTrackSources(map, points);
    updateEstimatedSource(map, estimatedTracks);
    updateFixOverlay(map, fix);
    if (hasTrajectory && !initialTrackHandled && !userInteracted) {
      fitTrajectory(false);
      return;
    }
    if (shouldApplyInitialFocus({ hasFix: !!fix, handled: initialFixHandled, userInteracted })) {
      initialFixHandled = true;
      if (
        !large ||
        points.filter(isValidLocation).length +
          (focusPoint && isValidLocation(focusPoint) ? 1 : 0) <=
          1
      ) {
        map.jumpTo({ center: [fix!.data.lon!, fix!.data.lat!], zoom: 14 });
      }
    }
  });

  onMount(() => {
    const onFullscreenChange = () => {
      if (document.fullscreenElement !== shell && expanded) {
        expanded = false;
        nativeFullscreen = false;
        expandButton?.focus();
      }
      void resizeMap();
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && expanded && !document.fullscreenElement) {
        expanded = false;
        expandButton?.focus();
        void resizeMap();
      }
    };
    const observer = new ResizeObserver(() => mapInstance?.resize());
    observer.observe(host);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('keydown', onKeydown);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('keydown', onKeydown);
      observer.disconnect();
    };
  });
</script>

<div bind:this={shell} class="map-view" class:expanded class:native-fullscreen={nativeFullscreen}>
  <div class="map-tools">
    {#if hasTrajectory}
      <button type="button" class="map-fit" onclick={() => fitTrajectory()}>軌跡全体</button>
    {/if}
    {#if latestValidPoint}
      <button type="button" class="map-fit" onclick={focusLatest}>最新地点</button>
    {/if}
    <button
      type="button"
      class="map-expand"
      bind:this={expandButton}
      aria-pressed={expanded}
      onclick={toggleExpanded}
    >
      {expanded ? '全画面を終了' : '全画面で表示'}
    </button>
  </div>
  <div class="map-wrap" class:map-large={large}>
    <div
      bind:this={host}
      class="map"
      role="img"
      aria-label="測位方式ごとの軌跡と最終測位の精度範囲を示す地図"
    ></div>
    {#if failed}<div class="map-fallback">
        <span>地図を読み込めません</span><small>地図以外の記録は引き続き利用できます</small>
      </div>{/if}
    {#if !failed && (!points.length || mapError)}
      <div class="map-notice">
        {#if mapError}<span>地図の一部を読み込めません</span>{/if}
        {#if !points.length}<span>位置データがありません</span>{/if}
      </div>
    {/if}
  </div>
  <div class="map-meta">
    <ul class="map-legend" aria-label="軌跡の測位方式">
      {#each methods as method}
        {#if countByMethod[method.id]}
          <li>
            <span
              class="legend-line"
              class:legend-dashed={method.id === 'wifi'}
              class:legend-dotted={method.id === 'cell'}
              class:legend-ground={method.id === 'groundfix'}
              style={`--legend-color:var(${method.color})`}
              aria-hidden="true"
            ></span>{method.label}<span class="legend-count">{countByMethod[method.id]}</span>
          </li>
        {/if}
      {/each}
      {#if estimatedTracks.length}
        <li>
          <span class="legend-line legend-estimated" aria-hidden="true"
          ></span>推定ルート（計測距離外）
          <span class="legend-count">{estimatedTracks.length}</span>
        </li>
      {/if}
    </ul>
    {#if connectedIntervals > 0}
      <p class="map-track-count">{connectedIntervals} 区間の軌跡</p>
    {:else if hasTrajectory}
      <p class="map-track-count">連続する測位点がないため、記録点のみ表示</p>
    {/if}
    <p class="muted map-privacy">
      地図タイル提供元に表示範囲が伝わる場合があります。© OpenStreetMap contributors
    </p>
  </div>
</div>

<style>
  .map-view {
    position: relative;
    min-width: 0;
  }
  .map-wrap {
    position: relative;
    min-height: 360px;
    height: clamp(360px, 48vh, 640px);
    overflow: hidden;
    border-radius: var(--glk-radius-md, 12px);
    background: var(--glk-map-bg, #e9efe9);
  }
  .map-wrap.map-large {
    height: clamp(420px, 68vh, 900px);
  }
  .map {
    position: absolute;
    inset: 0;
  }
  .map-tools {
    position: absolute;
    z-index: 3;
    top: 12px;
    right: 12px;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    max-width: calc(100% - 24px);
    gap: 8px;
  }
  .map-fit {
    min-height: 44px;
    max-width: 100%;
    padding: 0 14px;
    border: 1px solid var(--glk-border, #d4e0da);
    border-radius: 10px;
    background: var(--glk-surface, white);
    color: var(--glk-text, #142e2b);
    font: inherit;
    box-shadow: var(--glk-shadow);
    cursor: pointer;
  }
  .map-expand {
    min-height: 44px;
    max-width: 100%;
    padding: 0 14px;
    border: 1px solid var(--glk-border, #d4e0da);
    border-radius: 10px;
    background: var(--glk-surface, white);
    color: var(--glk-text, #142e2b);
    font: inherit;
    box-shadow: var(--glk-shadow);
    cursor: pointer;
  }
  .map-expand:focus-visible {
    outline: 3px solid var(--glk-focus, #087568);
    outline-offset: 2px;
  }
  .map-meta {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding-top: 10px;
    min-width: 0;
  }
  .map-meta > * {
    min-width: 0;
  }
  .map-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--glk-text, #142e2b);
    font: 500 12px/18px var(--glk-font, sans-serif);
  }
  .map-legend li {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .legend-line {
    width: 22px;
    height: 0;
    border-top: 3px solid var(--legend-color);
    border-radius: 2px;
  }
  .legend-estimated {
    border-top: 3px dashed #7c3aed;
  }
  .legend-line.legend-dashed {
    border-top-style: dashed;
  }
  .legend-line.legend-dotted {
    border-top-style: dotted;
  }
  .legend-line.legend-ground {
    border-top-style: double;
  }
  .legend-count {
    color: var(--glk-muted, #526760);
    font-variant-numeric: tabular-nums;
  }
  .map-privacy {
    flex: 1 1 250px;
    margin: 0;
    font: 400 12px/18px var(--glk-font, sans-serif);
  }
  .map-track-count {
    margin: 0;
    color: var(--glk-text, #142e2b);
    font: 500 12px/18px var(--glk-font, sans-serif);
  }
  .map-fallback {
    position: absolute;
    z-index: 2;
    inset: 0;
    display: grid;
    align-content: center;
    justify-items: center;
    gap: 4px;
    background: var(--glk-map-bg, #e9efe9);
    color: var(--glk-text, #142e2b);
    text-align: center;
  }
  .map-fallback small {
    color: var(--glk-muted, #526760);
  }
  .map-notice {
    position: absolute;
    z-index: 2;
    top: 12px;
    left: 12px;
    max-width: calc(100% - 140px);
    display: grid;
    gap: 4px;
    padding: 8px 12px;
    border: 1px solid var(--glk-border, #d4e0da);
    border-radius: 10px;
    background: var(--glk-surface, white);
    color: var(--glk-text, #142e2b);
    box-shadow: var(--glk-shadow);
    font-size: 13px;
    pointer-events: none;
  }
  :global(.map-fix-marker) {
    width: 16px;
    height: 16px;
    border: 3px solid white;
    border-radius: 50%;
    background: var(--fix-color);
    box-shadow: 0 1px 7px rgb(0 0 0 / 0.4);
  }
  :global(.maplibregl-ctrl-attrib) {
    font-size: 10px;
  }
  :global(:fullscreen.map-view) {
    display: flex;
    flex-direction: column;
    padding: 16px;
    background: var(--glk-bg, #f3f6f4);
  }
  .map-view.expanded:not(.native-fullscreen) {
    position: fixed;
    z-index: 10000;
    inset: 0;
    display: flex;
    flex-direction: column;
    padding: max(8px, env(safe-area-inset-top)) max(8px, env(safe-area-inset-right))
      max(8px, env(safe-area-inset-bottom)) max(8px, env(safe-area-inset-left));
    background: var(--glk-bg, #f3f6f4);
  }
  .map-view.expanded:not(.native-fullscreen) .map-tools {
    top: max(8px, env(safe-area-inset-top));
    right: max(8px, env(safe-area-inset-right));
  }
  .map-view.expanded:not(.native-fullscreen) .map-wrap {
    flex: 1;
    min-height: 0;
    height: auto;
  }
  :global(:fullscreen.map-view .map-wrap) {
    flex: 1;
    min-height: 0;
    height: auto;
  }
  @media (max-width: 767px) {
    .map-wrap,
    .map-wrap.map-large {
      min-height: 300px;
      height: min(58vh, 520px);
    }
    .map-tools {
      gap: 6px;
    }
    .map-fit,
    .map-expand {
      padding-inline: 10px;
      font-size: 12px;
    }
    .map-meta {
      align-items: stretch;
      flex-direction: column;
      gap: 8px;
    }
    .map-legend {
      gap: 6px 12px;
    }
    .map-privacy {
      flex-basis: auto;
    }
    .map-notice {
      top: auto;
      bottom: 36px;
      left: 12px;
      max-width: calc(100% - 24px);
    }
    :global(:fullscreen.map-view) {
      padding: max(8px, env(safe-area-inset-top)) max(8px, env(safe-area-inset-right))
        max(8px, env(safe-area-inset-bottom)) max(8px, env(safe-area-inset-left));
    }
  }
</style>
