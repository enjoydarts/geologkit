<script lang="ts">
  import { onMount } from 'svelte';
  import { recordSegments, type LocationRecord } from '$lib/track';
  import { createGsiTerrainProvider, sampleGsiElevation } from '$lib/gsi-terrain';
  import { geoidModelName, geoidModelSource, loadGeoidModel, type GeoidModel } from '$lib/geoid';

  type Point = LocationRecord & { temperature_c?: number; rsrp_dbm?: number };
  type ColorMode = 'track' | 'altitude' | 'speed' | 'temperature' | 'signal';
  type CesiumApi = typeof import('@cesium/engine');
  let {
    points,
    estimates,
    device,
    date,
  }: { points: Point[]; estimates: [number, number][][]; device: string; date: string } = $props();
  let host: HTMLDivElement;
  let overlay: HTMLCanvasElement;
  let C: CesiumApi;
  let viewer: import('@cesium/engine').CesiumWidget;
  let terrain: import('@cesium/engine').CustomHeightmapTerrainProvider;
  let buildings: import('@cesium/engine').Cesium3DTileset | undefined;
  let marker: import('@cesium/engine').Entity | undefined;
  let lines: import('@cesium/engine').Entity[] = [];
  let model: GeoidModel | null = null;
  let ready = $state(false);
  let status = $state('3D地図を読み込んでいます…'),
    error = $state('');
  let demStatus = $state('標高タイル読み込み待ち'),
    buildingStatus = $state('PLATEAU読み込み待ち');
  let showEstimates = $state(false);
  let showBuildings = $state(true),
    showTerrain = $state(true),
    follow = $state(false);
  let playing = $state(false),
    playbackRate = $state(1),
    cursor = $state(0);
  let altitudeMode = $state<'ground' | 'raw' | 'comparison'>('ground');
  let colorMode = $state<ColorMode>('track');
  let emphasize = $state(true);
  const trackColor = '#ff2865';
  let exaggeration = $state(1);
  let terrainSample = $state<Awaited<ReturnType<typeof sampleGsiElevation>>>(null);
  let terrainLoading = $state(false);
  let regions: { boundingVolume: { region: number[] }; content: { uri: string } }[] = [];
  const ordered = $derived(
    [...points].sort((a, b) => (a.observed_at_ms ?? 0) - (b.observed_at_ms ?? 0)),
  );
  const fixes = $derived(
    ordered.filter(
      (p) =>
        p.data.status === 'ok' &&
        p.observed_at_ms !== null &&
        Number.isFinite(p.data.lat) &&
        Number.isFinite(p.data.lon),
    ),
  );
  const paths = $derived(recordSegments(ordered));
  const current = $derived(fixes[Math.min(cursor, Math.max(0, fixes.length - 1))]);
  const hasAltitude = (p: LocationRecord) =>
    typeof p.data.altitude_m === 'number' && Number.isFinite(p.data.altitude_m);
  function value(p: Point, mode: ColorMode): number | null {
    if (mode === 'track') return null;
    const raw =
      mode === 'altitude'
        ? p.data.altitude_m
        : mode === 'speed'
          ? p.data.speed_mps
          : mode === 'temperature'
            ? p.temperature_c
            : p.rsrp_dbm;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  }
  const colorValues = $derived(
    fixes.map((p) => value(p, colorMode)).filter((v): v is number => v !== null),
  );
  const minColor = $derived(colorValues.length ? Math.min(...colorValues) : 0);
  const maxColor = $derived(colorValues.length ? Math.max(...colorValues) : 1);
  const units: Record<ColorMode, string> = {
    track: '',
    altitude: 'm',
    speed: 'm/s',
    temperature: '°C',
    signal: 'dBm',
  };
  const altitudeValues = $derived(fixes.filter(hasAltitude).map((p) => p.data.altitude_m!));
  const chartMin = $derived(altitudeValues.length ? Math.min(...altitudeValues) : 0);
  const chartMax = $derived(altitudeValues.length ? Math.max(...altitudeValues) : 1);
  const chartX = (p: LocationRecord) => {
    const first = fixes[0]?.observed_at_ms ?? 0,
      last = fixes.at(-1)?.observed_at_ms ?? first;
    return (100 * ((p.observed_at_ms ?? first) - first)) / Math.max(1, last - first);
  };
  const chartY = (p: LocationRecord) =>
    35 - (34 * (p.data.altitude_m! - chartMin)) / Math.max(1, chartMax - chartMin);
  function ellipsoid(p: LocationRecord) {
    if (!hasAltitude(p)) return null;
    if (p.data.altitude_datum === 'ellipsoid') return p.data.altitude_m!;
    if (p.data.altitude_datum !== 'orthometric') return null;
    const n = model?.height(p.data.lat!, p.data.lon!) ?? null;
    return n === null ? null : p.data.altitude_m! + n;
  }
  function routeColor(point: Point, color = colorMode) {
    if (color === 'track') return C.Color.fromCssColorString(trackColor);
    const metric = value(point, color);
    return metric === null
      ? C.Color.fromCssColorString('#a8a8a8')
      : C.Color.fromHsl(
          0.65 *
            (1 -
              Math.max(0, Math.min(1, (metric - minColor) / Math.max(0.001, maxColor - minColor)))),
          0.9,
          0.53,
        );
  }

  // The foreground guide reprojects only recorded locations and the existing
  // quality-filtered segments. It does not create a connection across a gap.
  // This separate canvas is deliberately visible through buildings and terrain.
  function drawOverlay() {
    if (!viewer || viewer.isDestroyed() || !overlay) return;
    const width = host.clientWidth,
      height = host.clientHeight;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (
      overlay.width !== Math.round(width * ratio) ||
      overlay.height !== Math.round(height * ratio)
    ) {
      overlay.width = Math.round(width * ratio);
      overlay.height = Math.round(height * ratio);
    }
    const context = overlay.getContext('2d');
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    if (!emphasize || !fixes.length || width === 0 || height === 0) return;
    const scene = viewer.scene;
    const Cartesian3 = C.Cartesian3;
    const Cartographic = C.Cartographic;
    const projection = (point: LocationRecord, groundOnly = false) => {
      const cartographic = Cartographic.fromDegrees(point.data.lon!, point.data.lat!);
      const raw = altitudeMode === 'raw' && !groundOnly ? ellipsoid(point) : null;
      if (altitudeMode === 'raw' && !groundOnly && raw === null) return null;
      const ground = showTerrain ? (scene.globe.getHeight(cartographic) ?? 0) : 0;
      const position = Cartesian3.fromDegrees(
        point.data.lon!,
        point.data.lat!,
        raw ?? ground * exaggeration + 1,
      );
      const direction = Cartesian3.subtract(position, viewer.camera.positionWC, new Cartesian3());
      if (Cartesian3.dot(direction, viewer.camera.directionWC) <= 0) return null;
      // Suppress the far hemisphere, even if a high camera can project it
      // into the same screen region as the near surface.
      const surfaceNormal = C.Ellipsoid.WGS84.geodeticSurfaceNormalCartographic(cartographic);
      if (Cartesian3.dot(direction, surfaceNormal) >= 0) return null;
      const screen = C.SceneTransforms.worldToWindowCoordinates(scene, position);
      if (!screen || !Number.isFinite(screen.x) || !Number.isFinite(screen.y)) return null;
      return screen;
    };
    const projected = new Map<string, ReturnType<typeof projection>>();
    for (const point of fixes) projected.set(point.id, projection(point));
    context.lineJoin = 'round';
    context.lineCap = 'round';
    for (const path of paths) {
      for (let index = 1; index < path.length; index++) {
        const a = projected.get(path[index - 1].id),
          b = projected.get(path[index].id);
        if (!a || !b) continue;
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.lineWidth = 9;
        context.strokeStyle = 'rgba(15,23,42,0.9)';
        context.stroke();
        context.lineWidth = 5;
        context.strokeStyle = routeColor(path[index] as Point).toCssColorString();
        context.stroke();
      }
    }
    // Every successful observation remains visible, even if quality or timing
    // prevents it from forming a continuous line.
    for (const point of fixes) {
      const rawMissing = altitudeMode === 'raw' && ellipsoid(point) === null;
      const at = rawMissing ? projection(point, true) : projected.get(point.id);
      if (!at) continue;
      context.beginPath();
      context.arc(at.x, at.y, rawMissing ? 3 : 3.5, 0, Math.PI * 2);
      context.fillStyle = rawMissing ? '#a8a8a8' : routeColor(point).toCssColorString();
      context.fill();
      context.lineWidth = 1.5;
      context.strokeStyle = '#fff';
      context.stroke();
    }
    const endpoint = (point: Point, label: string, color: string, offset: number) => {
      const at = projected.get(point.id) ?? projection(point, true);
      if (!at) return;
      context.beginPath();
      context.arc(at.x, at.y, 7, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
      context.lineWidth = 2.5;
      context.strokeStyle = '#fff';
      context.stroke();
      context.font = 'bold 12px system-ui,sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      const textWidth = context.measureText(label).width + 14;
      const x = at.x - textWidth / 2,
        y = at.y + offset - 10;
      context.fillStyle = '#17263a';
      context.fillRect(x, y, textWidth, 20);
      context.fillStyle = '#fff';
      context.fillText(label, at.x, at.y + offset);
    };
    if (fixes.length === 1) endpoint(fixes[0], '測位点', trackColor, -20);
    else {
      endpoint(fixes[0], '開始', '#0a8a73', -22);
      endpoint(fixes[fixes.length - 1], '終了', trackColor, 22);
    }
    if (current) {
      const at = projected.get(current.id) ?? projection(current, true);
      if (at) {
        context.beginPath();
        context.arc(at.x, at.y, 10, 0, Math.PI * 2);
        context.lineWidth = 3;
        context.strokeStyle = '#fff';
        context.stroke();
        context.lineWidth = 1.5;
        context.strokeStyle = '#0f2638';
        context.stroke();
      }
    }
  }
  let fitGeneration = 0;
  let cachedAnchorHeight: number | null = null;
  let previousExaggeration = 1;
  async function fit() {
    if (!ready || !fixes.length) return;
    const generation = ++fitGeneration;
    const route = fixes;
    const sampled = [route[0], route[Math.floor(route.length / 2)], route.at(-1)!];
    const measured = route
      .map(ellipsoid)
      .filter((height): height is number => height !== null && Number.isFinite(height));
    const orient = (anchorHeight: number, duration: number) => {
      const sphere = C.BoundingSphere.fromPoints(
        route.map((p) => C.Cartesian3.fromDegrees(p.data.lon!, p.data.lat!, anchorHeight)),
      );
      sphere.radius = Math.max(100, sphere.radius);
      viewer.camera.flyToBoundingSphere(sphere, {
        duration,
        offset: new C.HeadingPitchRange(0, -Math.PI / 3, Math.max(800, sphere.radius * 4.5)),
      });
    };
    if (cachedAnchorHeight !== null) {
      orient(cachedAnchorHeight * exaggeration, 0.6);
      return;
    }
    orient(Math.max(4500, ...measured) * exaggeration, 0);
    // Ground height is needed to keep the camera above mountainous terrain.
    // Requests contain only the public DEM tile index, never the raw coordinate.
    const terrainHeights = await Promise.all(
      sampled.map(async (p) => {
        const result = await sampleGsiElevation(p.data.lat!, p.data.lon!);
        if (!result) return null;
        return result.altitude_m + (model?.height(p.data.lat!, p.data.lon!) ?? 0);
      }),
    );
    if (generation !== fitGeneration || !viewer || viewer.isDestroyed()) return;
    const ground = terrainHeights.filter((height): height is number => height !== null);
    cachedAnchorHeight = Math.max(0, ...measured, ...(ground.length ? ground : [9000]));
    orient(cachedAnchorHeight * exaggeration, 0.6);
  }
  function coverage() {
    if (!regions.length || !viewer || !C) return;
    const view = viewer.camera.computeViewRectangle();
    if (!view) return;
    const covered = regions.filter((r) => {
      const [west, south, east, north] = r.boundingVolume.region;
      return view.west <= east && view.east >= west && view.south <= north && view.north >= south;
    });
    buildingStatus = covered.length
      ? `PLATEAU LOD1 · 対象範囲 ${covered.length} 区画（2026-12-20 カタログ）`
      : 'PLATEAU建物未提供地域';
  }
  onMount(() => {
    let cancelled = false;
    void (async () => {
      try {
        (window as Window & { CESIUM_BASE_URL?: string }).CESIUM_BASE_URL = '/cesium/';
        C = await import('@cesium/engine');
        C.Ion.defaultAccessToken = '';
        if (cancelled) return;
        model = await loadGeoidModel();
        if (cancelled) return;
        terrain = createGsiTerrainProvider(C, (source, missing) => {
          if (!cancelled) demStatus = `${source} · 欠損 ${missing}/4225点`;
        });
        viewer = new C.CesiumWidget(host, {
          baseLayer: new C.ImageryLayer(
            new C.UrlTemplateImageryProvider({
              url: 'https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png',
              maximumLevel: 18,
              credit: '地理院地図（国土地理院）',
            }),
          ),
          terrainProvider: terrain,
          skyBox: false,
          skyAtmosphere: false,
          requestRenderMode: true,
          maximumRenderTimeChange: Infinity,
        });
        viewer.scene.backgroundColor = C.Color.fromCssColorString('#e5e9ed');
        viewer.scene.globe.baseColor = C.Color.fromCssColorString('#e5e9ed');
        viewer.scene.globe.depthTestAgainstTerrain = true;
        viewer.scene.postRender.addEventListener(drawOverlay);
        viewer.scene.globe.tileCacheSize = 64;
        viewer.resolutionScale = Math.min(1, 1 / (window.devicePixelRatio || 1));
        viewer.camera.setView({ destination: C.Cartesian3.fromDegrees(138.7, 35.7, 250000) });
        ready = true;
        await fit();
        if (cancelled) return;
        status = '3D地図';
        try {
          const url = '/plateau/lod1-20261220.json';
          const catalog = await fetch(url);
          if (!catalog.ok) throw Error();
          regions = (await catalog.json()).root.children ?? [];
          const tiles = await C.Cesium3DTileset.fromUrl(url, {
            maximumScreenSpaceError: 24,
            cacheBytes: 64 * 1024 * 1024,
          });
          if (cancelled) {
            tiles.destroy();
            return;
          }
          buildings = tiles;
          viewer.scene.primitives.add(tiles);
          tiles.show = showBuildings;
          tiles.tileFailed.addEventListener(() => {
            buildingStatus = '一部のPLATEAUタイルを取得できません';
          });
          viewer.camera.moveEnd.addEventListener(coverage);
          coverage();
        } catch {
          buildingStatus = 'PLATEAU配信を利用できません';
        }
      } catch (reason) {
        if (import.meta.env.DEV) console.error('Cesium initialization', reason);
        error = '3D地図を初期化できません。2D地図へ戻って表示してください。';
      }
    })();
    return () => {
      cancelled = true;
      if (viewer && !viewer.isDestroyed()) viewer.destroy();
    };
  });

  $effect(() => {
    if (!ready) return;
    const mode = altitudeMode,
      color = colorMode;
    for (const line of lines) viewer.entities.remove(line);
    lines = [];
    for (const path of paths) {
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1],
          b = path[i];
        const raw = mode === 'raw';
        const h1 = raw ? ellipsoid(a) : 0,
          h2 = raw ? ellipsoid(b) : 0;
        if (h1 === null || h2 === null) continue;
        const lineColor = routeColor(b as Point, color);
        const material = new C.PolylineOutlineMaterialProperty({
          color: lineColor,
          outlineColor: C.Color.fromCssColorString('#17263a'),
          outlineWidth: 2,
        });
        lines.push(
          viewer.entities.add({
            polyline: {
              positions: C.Cartesian3.fromDegreesArrayHeights([
                a.data.lon!,
                a.data.lat!,
                h1,
                b.data.lon!,
                b.data.lat!,
                h2,
              ]),
              width: 8,
              clampToGround: !raw,
              material,
              ...(raw ? { depthFailMaterial: material } : {}),
            },
          }),
        );
      }
    }
    if (showEstimates && mode !== 'raw') {
      for (const coordinates of estimates) {
        if (coordinates.length < 2) continue;
        lines.push(
          viewer.entities.add({
            polyline: {
              positions: C.Cartesian3.fromDegreesArray(coordinates.flat()),
              width: 4,
              clampToGround: true,
              material: new C.PolylineDashMaterialProperty({
                color: C.Color.fromCssColorString('#f59e0b'),
                dashLength: 16,
              }),
            },
          }),
        );
      }
    }
    viewer.scene.requestRender();
  });

  $effect(() => {
    if (!ready) return;
    // These are also read by the render event handler when camera / tiles move.
    drawOverlay();
    viewer.scene.requestRender();
  });

  $effect(() => {
    if (!ready) return;
    viewer.terrainProvider = showTerrain ? terrain : new C.EllipsoidTerrainProvider();
    viewer.scene.verticalExaggeration = exaggeration;
    if (exaggeration > previousExaggeration) void fit();
    previousExaggeration = exaggeration;
    viewer.scene.requestRender();
  });
  $effect(() => {
    if (!ready) return;
    const visible = showBuildings;
    if (buildings) buildings.show = visible;
    viewer.scene.requestRender();
  });
  $effect(() => {
    if (!ready || !current) return;
    if (marker) viewer.entities.remove(marker);
    const raw = altitudeMode === 'raw' ? ellipsoid(current) : null;
    marker = viewer.entities.add({
      position: C.Cartesian3.fromDegrees(current.data.lon!, current.data.lat!, raw ?? 0),
      point: {
        pixelSize: 12,
        show: !emphasize,
        color: C.Color.WHITE,
        outlineColor: C.Color.fromCssColorString('#e74475'),
        outlineWidth: 3,
        heightReference: raw === null ? C.HeightReference.CLAMP_TO_GROUND : C.HeightReference.NONE,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    if (follow)
      viewer.camera.setView({
        destination: C.Cartesian3.fromDegrees(
          current.data.lon!,
          current.data.lat!,
          Math.max(
            500,
            viewer.camera.positionCartographic.height,
            (ellipsoid(current) ?? 0) * exaggeration + 500,
          ),
        ),
      });
    viewer.scene.requestRender();
  });
  $effect(() => {
    if (!playing) return;
    if (cursor >= fixes.length - 1) {
      playing = false;
      return;
    }
    const timer = setTimeout(() => cursor++, 1000 / playbackRate);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    const point = current;
    terrainSample = null;
    if (altitudeMode !== 'comparison' || !point) return;
    let cancelled = false;
    terrainLoading = true;
    void sampleGsiElevation(point.data.lat!, point.data.lon!).then((v) => {
      if (!cancelled) {
        terrainSample = v;
        terrainLoading = false;
      }
    });
    return () => {
      cancelled = true;
    };
  });
  function approximateOrthometric(p: LocationRecord) {
    if (!hasAltitude(p)) return null;
    if (p.data.altitude_datum === 'orthometric') return p.data.altitude_m!;
    if (p.data.altitude_datum !== 'ellipsoid') return null;
    const n = model?.height(p.data.lat!, p.data.lon!) ?? null;
    return n === null ? null : p.data.altitude_m! - n;
  }
</script>

<svelte:head>
  <title>3D軌跡 | GeoLogKit</title>
  <link rel="stylesheet" href="/cesium/Widgets/CesiumWidget/CesiumWidget.css" />
</svelte:head>
<section class="globe-page">
  <header>
    <h2>3D軌跡</h2>
    <a
      class="outline"
      href={`/tracks?device=${encodeURIComponent(device)}&date=${encodeURIComponent(date)}`}
    >
      2D地図へ
    </a>
  </header>
  <div class="controls">
    <label>
      高度 <select bind:value={altitudeMode}>
        <option value="ground">地表追従</option><option value="raw">実測高度</option><option
          value="comparison"
        >
          地形標高比較
        </option>
      </select>
    </label>
    <label>
      色 <select bind:value={colorMode}>
        <option value="track">軌跡（強調色）</option><option value="altitude">高度</option><option
          value="speed"
        >
          速度
        </option>
        <option value="temperature">気温</option><option value="signal">RSRP</option>
      </select>
    </label>
    <button class="outline" onclick={() => host.requestFullscreen?.()} disabled={!ready}>
      全画面
    </button>
    <button class="outline" onclick={fit} disabled={!ready}>全経路</button>
    <label><input type="checkbox" bind:checked={emphasize} /> 軌跡を前面表示</label>
    <label><input type="checkbox" bind:checked={showTerrain} /> 地形</label>
    <label><input type="checkbox" bind:checked={showBuildings} /> 建物</label>
    {#if estimates.length}<label>
        <input type="checkbox" bind:checked={showEstimates} disabled={altitudeMode === 'raw'} /> 推定経路（破線）
      </label>{/if}
    <label>
      地形強調 <select bind:value={exaggeration}>
        {#each [1, 2, 3, 4, 5] as n}<option value={n}>{n}×</option>{/each}
      </select>
    </label>
  </div>
  <div class="map-wrap">
    <div class="map" bind:this={host}>
      <canvas class="route-overlay" bind:this={overlay} aria-label="強調軌跡"></canvas>
    </div>
    <p class="status" role="status">{error || status} · {demStatus} · {buildingStatus}</p>
  </div>
  <div class="legend">
    {#if colorMode === 'track'}
      <span class="track-swatch"></span><span>記録軌跡</span>
    {:else if colorValues.length}
      <span>{minColor.toFixed(1)} {units[colorMode]}</span><span class="gradient"></span>
      <span>{maxColor.toFixed(1)} {units[colorMode]}</span>
      <span class="missing">■ 欠損</span>
    {:else}
      <span class="missing">■ 選択した測定項目の記録なし</span>
    {/if}
    <span>● 有効測位 {fixes.length}件 · 連続区間 {paths.length}件</span>
    {#if fixes.length && !paths.length}<span class="muted">
        連続軌跡がなく、記録地点を表示しています。
      </span>{/if}
    {#if emphasize}<span class="muted">前面表示中（建物・地形による遮蔽を無視）</span>{/if}
    {#if emphasize && altitudeMode === 'raw' && altitudeValues.length < fixes.length}
      <span class="muted">高度未取得の測位点は地表に灰色で表示</span>
    {/if}
  </div>
  <section class="panel timeline">
    <div class="row">
      <button
        class="primary"
        onclick={() => {
          if (cursor >= fixes.length - 1) cursor = 0;
          playing = !playing;
        }}
        disabled={fixes.length < 2}
      >
        {playing ? '一時停止' : '再生'}
      </button>
      <label>
        速度 <select bind:value={playbackRate}>
          {#each [0.5, 1, 2, 4] as rate}<option value={rate}>{rate}×</option>{/each}
        </select>
      </label>
      <label><input type="checkbox" bind:checked={follow} /> カメラ追従</label>
      <span>
        {current?.observed_at_ms
          ? new Date(current.observed_at_ms).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) +
            ' JST'
          : '測位記録なし'}
      </span>
    </div>
    <input
      aria-label="時刻カーソル"
      class="scrub"
      type="range"
      min="0"
      max={Math.max(0, fixes.length - 1)}
      bind:value={cursor}
    />
    <svg viewBox="0 0 100 36" preserveAspectRatio="none" role="img" aria-label="実測高度グラフ">
      {#each paths as path}
        {#each path.slice(1) as b, i}
          {@const a = path[i]}
          {#if hasAltitude(a) && hasAltitude(b) && a.data.altitude_datum === b.data.altitude_datum}
            <line
              x1={chartX(a)}
              y1={chartY(a)}
              x2={chartX(b)}
              y2={chartY(b)}
              stroke="#e74475"
              stroke-width=".8"
            />
          {/if}
        {/each}
      {/each}
      {#if current}<line
          x1={chartX(current)}
          x2={chartX(current)}
          y1="0"
          y2="36"
          stroke="#35a7ff"
          stroke-dasharray="2 1"
        />{/if}
    </svg>
    <p>
      実測高度 {altitudeValues.length}/{fixes.length}点
      {#if altitudeValues.length}
        · {chartMin.toFixed(1)}〜{chartMax.toFixed(1)} m{:else}
        · 高度記録なし{/if}
    </p>
    {#if current}
      <p>
        現在の記録 {hasAltitude(current)
          ? `${current.data.altitude_m!.toFixed(1)} m (${current.data.altitude_datum ?? 'unknown'})`
          : '高度未計測'} · 精度 {current.data.altitude_accuracy_m == null
          ? '不明'
          : `${current.data.altitude_accuracy_m.toFixed(1)} m`}
      </p>
      {#if altitudeMode === 'comparison'}
        <p>
          地形標高（GSI） {terrainLoading
            ? '取得中'
            : terrainSample
              ? `${terrainSample.altitude_m.toFixed(1)} m (${terrainSample.source})`
              : '未取得'} · 実測高度の地形基準換算（近似） {approximateOrthometric(
            current,
          )?.toFixed(1) ?? '補正不可'} m
        </p>
      {/if}
    {/if}
  </section>
  <p class="attribution">
    地図・地形 <a href="https://maps.gsi.go.jp/development/ichiran.html">
      国土地理院 地理院タイル（GeoLogKit加工）
    </a>
    · 高度補正 <a href={geoidModelSource}>{geoidModelName}</a>（離島固有の基準面補正未適用） · 建物
    <a href="https://www.mlit.go.jp/plateau/site-policy/">
      PLATEAU／各自治体
    </a>。表示範囲は外部タイル配信元に伝わる場合があります。欠測・低精度・方式切替・2分超の間隔で軌跡を分割します。灰色は対象測定なし、気温とRSRPは5分以内の測定の対応付けです。地表追従と強調は表示用です。
  </p>
</section>

<style>
  .globe-page {
    display: grid;
    gap: 14px;
    min-width: 0;
  }
  header,
  .row,
  .controls,
  .legend {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    min-width: 0;
  }
  header,
  .row {
    justify-content: space-between;
  }
  h2 {
    margin: 0;
  }
  .controls label {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    gap: 6px;
    align-items: center;
  }
  .controls select {
    min-width: 0;
    max-width: 100%;
  }
  .controls input[type='checkbox'] {
    flex: 0 0 auto;
    width: auto;
  }
  .map-wrap {
    position: relative;
    min-height: 65vh;
    overflow: hidden;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius);
  }
  .map {
    position: absolute;
    inset: 0;
  }
  .route-overlay {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 2;
  }
  .track-swatch {
    display: inline-block;
    width: 42px;
    height: 8px;
    border-radius: 8px;
    background: #ff2865;
    border: 1px solid #17263a;
  }

  .status {
    position: absolute;
    z-index: 3;
    left: 12px;
    top: 12px;
    margin: 0;
    max-width: min(85%, calc(100% - 24px));
    overflow-wrap: anywhere;
    background: var(--glk-surface);
    color: var(--glk-text);
    padding: 8px;
    border-radius: 6px;
    pointer-events: none;
  }
  .legend .gradient {
    height: 8px;
    width: min(180px, 40vw);
    border-radius: 4px;
    background: linear-gradient(90deg, #263cff, #00c2ff, #29c93b, #ffc21d, #f33);
  }
  .missing {
    color: #888;
  }
  .legend > * {
    min-width: 0;
  }
  .timeline {
    display: grid;
    gap: 8px;
    min-width: 0;
    padding: 16px;
  }
  .timeline p {
    margin: 0;
  }
  .scrub {
    width: 100%;
  }
  svg {
    width: 100%;
    height: 100px;
    border: 1px solid var(--glk-border);
    border-radius: 6px;
  }
  .attribution {
    color: var(--glk-muted);
    font-size: 0.82rem;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  @media (max-width: 640px) {
    .map-wrap {
      min-height: min(70vh, 560px);
    }
    .controls,
    .legend {
      gap: 8px;
    }
    .row > span {
      flex: 1 1 100%;
      overflow-wrap: anywhere;
    }
  }
</style>
