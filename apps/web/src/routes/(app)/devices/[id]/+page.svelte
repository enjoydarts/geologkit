<script lang="ts">
  import DeviceObservability from '$lib/components/DeviceObservability.svelte';
  let { data } = $props();
  let s = $derived(data.summary);
  let health = $derived(s?.health?.data);
  const pgpsStageLabels: Record<string, string> = {
    idle: '待機',
    init: '初期化',
    request: '取得要求',
    jwt: '認証',
    rest: 'クラウド取得',
    process: '応答処理',
    ready: '保存準備完了',
    stored: '保存完了',
    inject: 'モデム適用',
    grant: '利用枠確認',
    ledger: '状態記録',
    ledger_reserve: '利用枠予約',
    ledger_report: '利用台帳への報告',
    ledger_reconcile: '未確定台帳の精算',
    ledger_ack: '端末内台帳の確定',
  };
  type DeviceConfig = {
    version: number;
    mode: string;
    automatic_enabled: boolean;
    gps_interval_s: number;
    env_interval_s: number;
    upload_interval_s: number;
    fallback_cooldown_s: number;
    daily_fallback_budget: number;
    monthly_fallback_budget: number;
    high_accuracy_until_ms: number;
    applied_version: number | null;
    applied_at_ms: number | null;
    ack_status: string | null;
    ack_version: number | null;
    ack_reason: string | null;
    adaptive_stationary_gps_interval_s?: number;
    adaptive_walking_gps_interval_s?: number;
    adaptive_cycling_gps_interval_s?: number;
    adaptive_vehicle_gps_interval_s?: number;
    adaptive_long_stationary_after_s?: number;
    adaptive_schedule_supported?: boolean;
  };
  let configValue = $state<DeviceConfig | null>(null);
  let configDeviceId = $state<string | null>(null);
  let selectedConfigMode = $state<string | null>(null);
  let settings = $derived(
    configDeviceId === s?.id && configValue ? configValue : (s?.config as DeviceConfig | undefined),
  );
  let selectedModeDeviceId = $state<string | null>(null);
  let activeConfigMode = $derived(selectedConfigMode ?? settings?.mode ?? 'normal_moving');
  let adaptiveScheduleSupported = $derived(
    settings?.adaptive_schedule_supported ?? (health?.power?.policy_version ?? 0) >= 5,
  );
  let highAccuracyRemainingSeconds = $derived(
    settings?.high_accuracy_until_ms && settings.high_accuracy_until_ms > Date.now()
      ? Math.min(
          86400,
          Math.max(300, Math.ceil((settings.high_accuracy_until_ms - Date.now()) / 1000)),
        )
      : 3600,
  );
  let status = $state('');
  let busy = $state(false);
  let rotateBusy = $state(false);
  let oneTimeToken = $state('');
  $effect(() => {
    const deviceId = s?.id ?? null;
    if (selectedModeDeviceId === deviceId) return;
    selectedModeDeviceId = deviceId;
    selectedConfigMode = null;
  });
  type LedSettings = {
    version: number;
    mode: string;
    applied_version: number | null;
    applied_mode: string | null;
    applied_at_ms: number | null;
    ack_version: number | null;
    ack_status: string | null;
    ack_reason: string | null;
  };
  let led = $state<LedSettings | null>(null);
  let ledDeviceId = $state<string | null>(null);
  let ledBusy = $state(false);
  let ledStatus = $state('');
  const ledModes = [
    { value: 'standard', label: 'Standard', description: '通常の動作状態表示' },
    { value: 'eco', label: 'Eco', description: '30秒に1回だけ生存確認' },
    { value: 'silent', label: 'Silent', description: '消灯。ボタン短押しで状態確認' },
    { value: 'debug', label: 'Debug', description: '詳細な動作状態表示' },
  ];
  const configPresets: Record<string, [number, number, number]> = {
    normal_moving: [30, 60, 300],
    stationary: [600, 300, 900],
    high_accuracy: [5, 30, 60],
    eco_moving: [300, 300, 900],
    low_power: [3600, 900, 3600],
    usb_power: [5, 30, 60],
  };
  const intervalFields = [
    ['gps_interval_s', '測位間隔 (秒)', 5, 86400],
    ['env_interval_s', '環境間隔 (秒)', 5, 86400],
    ['upload_interval_s', '送信間隔 (秒)', 60, 3600],
    ['fallback_cooldown_s', '測位支援クールダウン (秒)', 60, 86400],
  ] as const;
  function selectConfigMode(event: Event) {
    const form = (event.currentTarget as HTMLSelectElement).form;
    const mode = (event.currentTarget as HTMLSelectElement).value;
    selectedConfigMode = mode;
    const preset = configPresets[mode];
    if (!form || !preset) return;
    for (const [name, value] of [
      ['gps_interval_s', preset[0]],
      ['env_interval_s', preset[1]],
      ['upload_interval_s', preset[2]],
    ] as const) {
      const input = form.elements.namedItem(name);
      if (input instanceof HTMLInputElement) input.value = String(value);
    }
  }
  const ledState = $derived(
    (ledDeviceId === s?.id ? led : null) ?? (data.led as LedSettings | null),
  );
  $effect(() => {
    const deviceId = s?.id;
    const current = ledState;
    if (
      !deviceId ||
      !current ||
      ledBusy ||
      current.applied_version === current.version ||
      (current.ack_status === 'failed' && current.ack_version === current.version)
    )
      return;

    const version = current.version;
    const controller = new AbortController();
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/led`, {
          signal: controller.signal,
        });
        if (!response.ok || controller.signal.aborted) return;
        const latest = (await response.json()) as LedSettings;
        if (
          controller.signal.aborted ||
          s?.id !== deviceId ||
          ledBusy ||
          ledState?.version !== version ||
          latest.version < version
        )
          return;
        ledDeviceId = deviceId;
        led = latest;
        if (latest.version > version) {
          ledStatus = '設定が更新されました。最新の設定を表示しています。';
        } else if (latest.ack_version === version && latest.ack_status === 'failed') {
          const reason = ledAckReasonName(latest.ack_reason);
          ledStatus = `端末への反映に失敗しました${reason ? `：${reason}` : ''}。`;
        } else if (latest.applied_version === version) {
          ledStatus = '端末に反映されました。';
        }
      } catch {
        // A transient read error should not interrupt the pending status check.
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  });
  $effect(() => {
    const deviceId = s?.id;
    const current = settings;
    if (
      !deviceId ||
      !current ||
      busy ||
      current.applied_version === current.version ||
      (current.ack_version === current.version && current.ack_status === 'failed')
    )
      return;
    const version = current.version;
    const controller = new AbortController();
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/config`, {
          signal: controller.signal,
        });
        if (!response.ok || controller.signal.aborted) return;
        const latest = (await response.json()) as DeviceConfig;
        if (controller.signal.aborted || s?.id !== deviceId || busy || latest.version < version)
          return;
        configDeviceId = deviceId;
        configValue = latest;
        if (latest.version > version) {
          status = '設定が更新されました。最新の設定を表示しています。';
        } else if (latest.ack_version === version && latest.ack_status === 'failed') {
          status = `端末への反映に失敗しました${latest.ack_reason ? `：${latest.ack_reason}` : ''}。`;
        } else if (latest.applied_version === version) {
          status = '端末に反映されました。';
        }
      } catch {
        // Keep the last known state during transient polling failures.
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  });
  const ledModeName = (mode: string | null | undefined) =>
    ledModes.find((value) => value.value === mode)?.label ?? '未確認';
  const ledAckReasonName = (reason: string | null | undefined) => {
    switch (reason) {
      case 'hardware_unavailable':
        return 'LEDハードウェアを利用できません';
      case 'storage_error':
        return '設定を端末に保存できません';
      case 'invalid_mode':
        return 'モード設定が無効です';
      default:
        return '';
    }
  };
  async function saveLed(event: SubmitEvent) {
    event.preventDefault();
    if (!s || !ledState) return;
    const deviceId = s.id;
    ledBusy = true;
    ledStatus = '';
    const mode = new FormData(event.currentTarget as HTMLFormElement).get('led_mode');
    try {
      const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/led`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${ledState.version}"` },
        body: JSON.stringify({ mode }),
      });
      if (!response.ok)
        throw new Error(
          response.status === 412
            ? '設定が更新されました。再読み込みしてください。'
            : 'LED設定の保存に失敗しました。',
        );
      const saved = (await response.json()) as LedSettings;
      if (s?.id !== deviceId) return;
      ledDeviceId = deviceId;
      led = saved;
      ledStatus =
        saved.applied_version === saved.version
          ? '反映済みです。'
          : '保存しました。端末の次回送信時に反映されます。';
    } catch (error) {
      if (s?.id === deviceId) ledStatus = String(error).replace(/^Error: /, '');
    } finally {
      ledBusy = false;
    }
  }
  async function rotateToken() {
    if (
      !s ||
      !confirm(
        '端末トークンを更新しますか？旧トークンは24時間後に失効します。新しい値を端末に設定してください。',
      )
    )
      return;
    rotateBusy = true;
    status = '';
    oneTimeToken = '';
    try {
      const r = await fetch(`/api/devices/${s.id}/tokens/rotate`, { method: 'POST' });
      if (!r.ok) throw Error('トークンを更新できませんでした。');
      const result = await r.json();
      oneTimeToken = result.token;
      status = `旧トークンの有効期限 ${new Date(result.previous_token_expires_at_ms).toLocaleString('ja-JP')}`;
    } catch (e) {
      status = String(e).replace(/^Error: /, '');
    } finally {
      rotateBusy = false;
    }
  }
  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (!s || !settings) return;
    busy = true;
    status = '';
    const settingsDeviceId = s.id;
    const form = new FormData(e.currentTarget as HTMLFormElement);
    try {
      const body = {
        mode: String(form.get('mode')),
        automatic_enabled: form.get('automatic_enabled') === 'on',
        gps_interval_s: Number(form.get('gps_interval_s')),
        env_interval_s: Number(form.get('env_interval_s')),
        upload_interval_s: Number(form.get('upload_interval_s')),
        fallback_cooldown_s: Number(form.get('fallback_cooldown_s')),
        ...(adaptiveScheduleSupported
          ? {
              adaptive_stationary_gps_interval_s: Number(
                form.get('adaptive_stationary_gps_interval_s'),
              ),
              adaptive_walking_gps_interval_s: Number(form.get('adaptive_walking_gps_interval_s')),
              adaptive_cycling_gps_interval_s: Number(form.get('adaptive_cycling_gps_interval_s')),
              adaptive_vehicle_gps_interval_s: Number(form.get('adaptive_vehicle_gps_interval_s')),
              adaptive_long_stationary_after_s: Number(
                form.get('adaptive_long_stationary_after_s'),
              ),
            }
          : {}),
        daily_fallback_budget: settings.daily_fallback_budget,
        monthly_fallback_budget: settings.monthly_fallback_budget,
        ...(form.get('mode') === 'high_accuracy'
          ? { high_accuracy_duration_s: Number(form.get('high_accuracy_duration_s')) }
          : {}),
      };
      const r = await fetch(`/api/devices/${s.id}/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${settings.version}"` },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const failure = (await r.json().catch(() => null)) as { code?: string } | null;
        throw Error(
          r.status === 412
            ? '設定が変更されました。再読み込みしてください。'
            : failure?.code === 'adaptive_schedule_unsupported'
              ? '対応ファームウェアからの報告を確認できません。端末の通信後に再読み込みしてください。'
              : '設定値を確認してください。',
        );
      }
      const saved = (await r.json()) as DeviceConfig;
      if (s?.id === settingsDeviceId) {
        configDeviceId = settingsDeviceId;
        configValue = saved;
        selectedConfigMode = saved.mode;
      }
      status = '保存しました。端末への反映待ちです。';
    } catch (e) {
      status = String(e).replace(/^Error: /, '');
    } finally {
      busy = false;
    }
  }
</script>

<section class="intro">
  <div>
    <p class="muted">設定と端末状態</p>
    <h2>{s?.name ?? 'デバイス'}</h2>
  </div>
  {#if s?.id}<a class="outline" href={`/settings/firmware?device=${encodeURIComponent(s.id)}`}>
      ファームウェア更新
    </a>{/if}
</section>
<section class="panel settings">
  <h3>端末情報</h3>
  <div class="status-row">
    <span>FWバージョン（最終受信）</span><b>{s?.firmware_version ?? '未報告'}</b>
  </div>
  <div class="status-row">
    <span>観測時プロファイル</span><b>{health?.cellular_profile_id ?? 'unknown'}</b>
  </div>
  <div class="status-row">
    <span>最終送信プロファイル</span><b>{s?.uplink?.profile_id ?? 'unknown'}</b>
  </div>
  <div class="status-row">
    <span>バッテリー残量</span><b>
      {health?.battery_pct == null ? '—' : `${health.battery_pct} %`}
    </b>
  </div>
  <div class="status-row">
    <span>充電状態</span><b>
      {health?.charging === true ? '充電中' : health?.charging === false ? '充電停止中' : '不明'}
    </b>
  </div>
  {#if health?.battery_mv != null}
    <div class="status-row">
      <span>バッテリー電圧</span><b>{(health.battery_mv / 1000).toFixed(2)} V</b>
    </div>
  {/if}
  <div class="status-row">
    <span>設定バージョン</span><b>
      {settings?.version ?? '—'} / 反映 {settings?.applied_version ?? '—'}
    </b>
  </div>
  {#if settings}<div class="status-row">
      <span>端末設定の状態</span><b>
        {settings.ack_version === settings.version && settings.ack_status === 'failed'
          ? `適用失敗${settings.ack_reason ? `：${settings.ack_reason}` : ''}`
          : settings.applied_version === settings.version
            ? '反映済み'
            : '反映待ち'}
      </b>
    </div>{/if}
  <div class="status-row"><span>未送信ログ</span><b>{health?.queue_pending ?? '—'} 件</b></div>
  <div class="status-row">
    <span>端末認証</span><b>
      {data.identity?.active === true
        ? 'モデム鍵登録済み'
        : data.identity?.active === false
          ? '初回認証設定待ち'
          : '未確認'}
    </b>
  </div>
  <div class="status-row">
    <span>欠落カウンタ</span><b>{health?.queue_dropped_total ?? '—'} 件</b>
  </div>
  <div class="status-row">
    <span>A-GNSS / P-GPS</span><b>
      {health?.gnss_assistance
        ? `${health.gnss_assistance.agnss_enabled ? 'A-GNSS有効' : 'A-GNSS無効'} / ${health.gnss_assistance.pgps_enabled ? 'P-GPS有効' : 'P-GPS無効'}`
        : '未確認'}
    </b>
  </div>
  {#if health?.gnss_assistance?.agnss_enabled}
    <div class="status-row">
      <span>GNSS要求イベント / キュー</span><b>
        {health.gnss_assistance.events} / {health.gnss_assistance.queued}
      </b>
    </div>
    <div class="status-row">
      <span>要求読み取り失敗 / キュー破棄</span><b>
        {health.gnss_assistance.read_errors} / {health.gnss_assistance.queue_drops}
      </b>
    </div>
    <div class="status-row">
      <span>期限確認 / エラー / 要求</span><b>
        {health.gnss_assistance.expiry_checks} / {health.gnss_assistance.expiry_errors} / {health
          .gnss_assistance.expiry_requests}
      </b>
    </div>
    <div class="status-row">
      <span>A-GNSS要求開始 / 適用成功 / 結果不確定（起動後累計）</span><b>
        {health.gnss_assistance.provider_started} / {health.gnss_assistance.assistance_applied} / {health
          .gnss_assistance.provider_uncertain}
      </b>
    </div>
  {/if}
  {#if health?.gnss_assistance?.pgps}
    {@const pgps = health.gnss_assistance.pgps}
    <div class="status-row">
      <span>P-GPS処理 / 段階 / 戻り値</span><b>
        {health.gnss_assistance.pgps_enabled ? '有効' : '無効'} / {pgpsStageLabels[pgps.stage]} / {pgps.code}
      </b>
    </div>
    <div class="status-row">
      <span>P-GPSデータキャッシュ</span><b>{pgps.cache_ready ? '利用可能' : '未取得'}</b>
    </div>
    <div class="status-row">
      <span>P-GPS取得開始 / 保存成功 / 失敗（起動後累計）</span><b>
        {pgps.fill_started} / {pgps.fill_stored} / {pgps.fill_failed}
      </b>
    </div>
    <div class="status-row">
      <span>P-GPS適用成功 / 失敗（起動後累計）</span><b>
        {pgps.inject_applied} / {pgps.inject_failed}
      </b>
    </div>
    {#if pgps.http_status !== null}
      <div class="status-row"><span>P-GPS HTTP応答</span><b>{pgps.http_status}</b></div>
    {/if}
    {#if pgps.ledger_http_status != null}
      <div class="status-row"><span>利用台帳 HTTP応答</span><b>{pgps.ledger_http_status}</b></div>
    {/if}
    {#if pgps.response_bytes !== null}
      <div class="status-row"><span>P-GPS応答サイズ</span><b>{pgps.response_bytes} bytes</b></div>
    {/if}
  {/if}
  <div class="status-row">
    <span>モーション記録</span><b>
      {data.capabilities?.motion_telemetry_enabled === true
        ? (s?.motion?.data?.status ?? '観測待ち')
        : data.capabilities?.motion_telemetry_enabled === false
          ? '未有効'
          : '未確認'}
    </b>
  </div>
  {#if data.capabilities?.motion_telemetry_enabled === true && s}
    <p><a href={`/motion?device=${encodeURIComponent(s.id)}`}>モーションの観測を確認</a></p>
  {/if}
  <div class="privacy-note">
    回線を切り替える場合は、端末の電源を切ってからSIMを交換し、USB接続で端末を設定してください。画面上の操作だけでは回線は切り替わりません。SIM識別子や認証情報は表示されません。
  </div>
  <h3>端末トークン</h3>
  <p class="muted">
    更新後の値は一度だけ表示されます。USBで端末へ設定し、旧トークンは24時間後に失効します。
  </p>
  <button class="primary" type="button" onclick={rotateToken} disabled={rotateBusy}>
    トークンを更新
  </button>
  {#if oneTimeToken}<label>
      新しいトークン<input
        readonly
        value={oneTimeToken}
        onfocus={(event) => event.currentTarget.select()}
      />
    </label><button type="button" onclick={() => (oneTimeToken = '')}>
      保存済み・表示を閉じる
    </button>{/if}
  <p role="status" class="muted">{status}</p>
</section>
{#if s?.id}{#key s.id}<DeviceObservability deviceId={s.id} config={settings} />{/key}{/if}
{#if ledState}<section class="panel settings led-settings">
    <h3>本体LED</h3>
    <div class="status-row"><span>設定中のモード</span><b>{ledModeName(ledState.mode)}</b></div>
    <div class="status-row">
      <span>端末への反映</span><b>
        {ledModeName(ledState.applied_mode)} · {ledState.ack_status === 'failed' &&
        ledState.ack_version === ledState.version
          ? `適用失敗${ledAckReasonName(ledState.ack_reason) ? `：${ledAckReasonName(ledState.ack_reason)}` : ''}`
          : ledState.applied_version === ledState.version
            ? '反映済み'
            : '反映待ち'}
      </b>
    </div>
    {#if ledState.applied_at_ms}<div class="status-row">
        <span>反映時刻</span><b>{new Date(ledState.applied_at_ms).toLocaleString('ja-JP')}</b>
      </div>{/if}
    <aside class="led-help" aria-label="LEDの見かた">
      <h4>LEDの見かた</h4>
      <p class="muted">
        Standardは状態ごとの点滅、Ecoは30秒ごとの緑の短い点灯、Silentは消灯、Debugは状態別の点滅回数で知らせます。
        Silent中は本体ボタンを短押しすると、約3.5秒だけ現在の状態を表示します。
      </p>
      <ul>
        <li><span class="led-dot white"></span><b>白</b> 起動時に一度点灯</li>
        <li><span class="led-dot green"></span><b>緑</b> 正常・記録中（約5秒ごとに短く点灯）</li>
        <li><span class="led-dot blue"></span><b>青</b> GPS測位中（約0.7秒ごと）</li>
        <li><span class="led-dot purple"></span><b>紫</b> 送信中（約0.6秒ごと）</li>
        <li><span class="led-dot yellow"></span><b>黄</b> 圏外・ローカル記録中（約3秒ごと）</li>
        <li><span class="led-dot orange"></span><b>橙</b> 電池残量低下（2回点滅）</li>
        <li><span class="led-dot red"></span><b>赤</b> システムエラー（高速点滅）</li>
      </ul>
      <p class="muted">
        状態が重なると、エラー → 起動 → 電池低下 → 送信 → GPS測位 → 圏外 →
        正常の順で優先表示します。 重大な電池保護中はLEDも消灯します。
      </p>
    </aside>
    <form class="led-options" onsubmit={saveLed}>
      {#each ledModes as mode}<label class="led-choice">
          <input
            type="radio"
            name="led_mode"
            value={mode.value}
            checked={ledState.mode === mode.value}
            required
          />
          <span><b>{mode.label}</b><small>{mode.description}</small></span>
        </label>{/each}
      <button class="primary" type="submit" disabled={ledBusy}>LED設定を保存</button>
      <p role="status" class="muted">{ledStatus}</p>
    </form>
  </section>{/if}
{#if settings}<form class="panel export-form" onsubmit={save}>
    <label>
      動作モード<select name="mode" value={activeConfigMode} onchange={selectConfigMode}>
        {#each ['normal_moving', 'stationary', 'high_accuracy', 'eco_moving', 'low_power', 'usb_power'] as m}<option
            value={m}
          >
            {m}
          </option>{/each}
      </select>
    </label>
    {#if activeConfigMode === 'high_accuracy'}
      <div class="high-accuracy-setting">
        <label>
          高精度モードの継続時間（秒）
          <input
            name="high_accuracy_duration_s"
            type="number"
            min="300"
            max="86400"
            step="1"
            value={highAccuracyRemainingSeconds}
            required
          />
        </label>
        <p>
          5分〜24時間で指定します。端末の再起動後も期限は延長されず、期限後は通常の安全設定へ戻ります。
        </p>
        <div class="status-row">
          <span>現在の期限</span><b>
            {settings.high_accuracy_until_ms > Date.now()
              ? new Date(settings.high_accuracy_until_ms).toLocaleString('ja-JP')
              : settings.high_accuracy_until_ms > 0
                ? '期限切れ'
                : '設定されていません（保存時は1時間）'}
          </b>
        </div>
        {#if settings.high_accuracy_until_ms > 0 && settings.high_accuracy_until_ms <= Date.now()}
          <p class="high-accuracy-expired" role="alert">
            高精度モードの期限が切れています。端末は通常の安全設定へ戻ります。
          </p>
        {/if}
      </div>
    {/if}
    <label class="automatic-setting">
      <input name="automatic_enabled" type="checkbox" checked={settings.automatic_enabled} />
      <span>
        <b>自動省電力を有効にする</b><small>
          バッテリー駆動の通常移動モードではセンサーと測位速度に応じて測位間隔を調整します。初期値は静止10分、徒歩20秒、自転車10秒、自動車・バイク5秒です。電池保護は常に優先されます。
        </small>
      </span>
    </label>
    {#if adaptiveScheduleSupported}
      <fieldset class="adaptive-schedule">
        <legend>自動省電力の測位間隔</legend>
        <p>端末が検知した移動状態ごとのGNSS測位間隔です。単位は秒です。</p>
        <label>
          停止中（300〜900秒）<input
            name="adaptive_stationary_gps_interval_s"
            type="number"
            min="300"
            max="900"
            step="1"
            value={settings.adaptive_stationary_gps_interval_s ?? 600}
            required
          />
        </label>
        <label>
          徒歩（15〜30秒）<input
            name="adaptive_walking_gps_interval_s"
            type="number"
            min="15"
            max="30"
            step="1"
            value={settings.adaptive_walking_gps_interval_s ?? 20}
            required
          />
        </label>
        <label>
          自転車（5〜10秒）<input
            name="adaptive_cycling_gps_interval_s"
            type="number"
            min="5"
            max="10"
            step="1"
            value={settings.adaptive_cycling_gps_interval_s ?? 10}
            required
          />
        </label>
        <label>
          車両（1〜5秒）<input
            name="adaptive_vehicle_gps_interval_s"
            type="number"
            min="1"
            max="5"
            step="1"
            value={settings.adaptive_vehicle_gps_interval_s ?? 5}
            required
          />
        </label>
        <label>
          長時間静止と判定するまで（1800〜86400秒）<input
            name="adaptive_long_stationary_after_s"
            type="number"
            min="1800"
            max="86400"
            step="1"
            value={settings.adaptive_long_stationary_after_s ?? 1800}
            required
          />
        </label>
        <small>閾値を超えるとGNSSを休止し、移動を検知したら再開します。</small>
      </fieldset>
    {:else}
      <p class="adaptive-unsupported" role="status">
        状態別の測位間隔設定には対応ファームウェアが必要です。現在の端末は既存の設定で動作します。
      </p>
    {/if}
    {#each intervalFields as [key, label, min, max]}<label>
        {label}<input name={key} type="number" {min} {max} value={settings[key]} required />
      </label>{/each}
    <div class="legacy-budget">
      <b>nRF Cloud予算の旧表示項目</b>
      <p>
        この端末設定値はクラウド利用を制限しません。実際の予算警告は
        <a href="/settings/integrations/nrf-cloud">nRF Cloud連携設定</a>で管理します。
      </p>
      <div class="status-row"><span>旧日次値</span><b>{settings.daily_fallback_budget}</b></div>
      <div class="status-row"><span>旧月次値</span><b>{settings.monthly_fallback_budget}</b></div>
    </div>
    <button class="primary" disabled={busy}>設定を保存</button>
    <p role="status" class="muted">{status}</p>
  </form>{/if}

<style>
  .led-settings {
    margin-top: 18px;
  }
  .led-settings h3 {
    margin-bottom: 16px;
  }
  .led-help {
    margin-top: 20px;
    padding: 16px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
    background: var(--glk-sunken);
  }
  .led-help h4 {
    margin: 0 0 8px;
  }
  .led-help p {
    margin: 8px 0;
    line-height: 1.6;
  }
  .led-help ul {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
    gap: 8px 16px;
    margin: 12px 0;
    padding: 0;
    list-style: none;
  }
  .led-help li {
    display: flex;
    align-items: center;
    gap: 7px;
    line-height: 1.5;
  }
  .led-dot {
    width: 11px;
    height: 11px;
    flex: 0 0 11px;
    border-radius: 50%;
    background: currentColor;
  }
  .led-dot.white {
    color: #fff;
    border: 1px solid #777;
  }
  .led-dot.green {
    color: #18a058;
  }
  .led-dot.blue {
    color: #2684ff;
  }
  .led-dot.purple {
    color: #a855f7;
  }
  .led-dot.yellow {
    color: #e5a900;
  }
  .led-dot.orange {
    color: #f07818;
  }
  .led-dot.red {
    color: #dc3545;
  }
  .led-options {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
    gap: 16px;
    margin-top: 24px;
    padding-top: 20px;
    border-top: 1px solid var(--glk-border);
  }
  .led-choice {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-height: 88px;
    padding: 18px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
    cursor: pointer;
  }
  .led-choice:has(input:checked) {
    background: var(--glk-sunken);
    border-color: var(--glk-teal, #087f7c);
  }
  .led-choice input {
    width: auto;
    margin: 3px 0 0;
  }
  .led-choice span {
    display: grid;
    gap: 8px;
    line-height: 1.55;
  }
  .led-choice small {
    color: var(--glk-muted);
  }
  .led-options button,
  .led-options p {
    grid-column: 1 / -1;
    justify-self: start;
    margin: 0;
  }
  .led-options button {
    margin-top: 4px;
  }
  .led-settings .status-row + .status-row {
    margin-top: 12px;
  }
  .automatic-setting {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 16px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .adaptive-schedule {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
    gap: 12px;
    margin: 0;
    padding: 16px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .adaptive-schedule legend {
    padding: 0 6px;
    font-weight: 700;
  }
  .adaptive-schedule p,
  .adaptive-schedule small {
    grid-column: 1 / -1;
    margin: 0;
    color: var(--glk-muted);
  }
  .adaptive-unsupported {
    margin: 0;
    padding: 12px 14px;
    color: var(--glk-muted);
    background: var(--glk-sunken);
    border-radius: var(--glk-radius-sm);
  }
  .automatic-setting input {
    width: auto;
    margin: 3px 0 0;
  }
  .automatic-setting span {
    display: grid;
    gap: 6px;
  }
  .automatic-setting small {
    color: var(--glk-muted);
  }
  .legacy-budget {
    padding: 14px 16px;
    color: var(--glk-muted);
    background: var(--glk-sunken);
    border-radius: var(--glk-radius-sm);
  }
  .high-accuracy-setting {
    padding: 16px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
    background: var(--glk-sunken);
  }
  .high-accuracy-setting p {
    margin: 10px 0;
    color: var(--glk-muted);
  }
  .high-accuracy-expired {
    padding: 10px 12px;
    color: var(--glk-warning-text, #8a4b08) !important;
    background: var(--glk-warning-surface, #fff4dc);
    border-radius: var(--glk-radius-sm);
  }
  .legacy-budget p {
    margin: 8px 0 12px;
  }
  .legacy-budget .status-row + .status-row {
    margin-top: 8px;
  }
  .status-row {
    min-width: 0;
    flex-wrap: wrap;
  }
  .status-row > span,
  .status-row > b {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .led-settings,
  .high-accuracy-setting,
  .legacy-budget,
  .adaptive-schedule {
    min-width: 0;
  }
  @media (max-width: 420px) {
    .led-options {
      grid-template-columns: minmax(0, 1fr);
      gap: 10px;
    }
    .led-choice,
    .automatic-setting,
    .adaptive-schedule,
    .high-accuracy-setting {
      padding: 12px;
    }
    .status-row {
      align-items: flex-start;
      flex-direction: column;
      gap: 4px;
    }
    .status-row > b {
      text-align: left;
    }
  }
</style>
