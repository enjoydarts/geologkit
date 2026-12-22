<script lang="ts">
  let { data } = $props();
  type Release = {
    id: string;
    version: number;
    min_eligible_version: number;
    sha256: string;
    image_size: number;
    expires_at_ms: number;
  };
  let releases = $state<Release[] | null>(null);
  const items = $derived(releases ?? ((data.firmware?.releases ?? []) as Release[]));
  let file = $state<File | null>(null),
    publishable = $state(false),
    busy = $state(false),
    status = $state('');
  let selectedRelease = $state(''),
    runningVersion = $state<number | undefined>(),
    evidence = $state(''),
    trusted = $state(false);
  type DeviceFirmware = {
    device: { firmware_version: string | null; last_seen_ms: number | null };
    offer: {
      release_id: string;
      running_version: number;
      activated_at_ms: number;
      revoked_at_ms: number | null;
      target_version: number;
      sha256: string;
      last_fetched_at_ms: number | null;
      expires_at_ms: number;
    } | null;
    audit: { action: string; created_at_ms: number; target_version: number | null }[];
  };
  let refreshedDeviceFirmware = $state<DeviceFirmware | null | undefined>(undefined);
  const deviceFirmware = $derived(
    refreshedDeviceFirmware ?? (data.deviceFirmware as DeviceFirmware | null),
  );
  const expiry = (ms: number) =>
    new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
  const versionLabel = (n: number) =>
    `${Math.floor(n / 0x1000000)}.${Math.floor(n / 0x10000) % 256}.${n % 0x10000}`;
  async function refreshDeviceFirmware() {
    if (!data.device) return false;
    const r = await fetch(`/api/firmware/devices/${encodeURIComponent(data.device.id)}`);
    if (!r.ok) return false;
    refreshedDeviceFirmware = await r.json();
    return true;
  }
  async function publish(e: SubmitEvent) {
    e.preventDefault();
    if (!file || !publishable || busy) return;
    busy = true;
    status = '';
    try {
      if (file.size > 1200000) throw Error('ファイルが大きすぎます。');
      const body = JSON.parse(await file.text());
      const r = await fetch('/api/firmware/releases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, publishable: true }),
      });
      if (!r.ok) throw Error('署名・ファームウェアの検証に失敗しました。');
      releases = (await r.json()).releases;
      status = '署名済みリリースを登録しました。';
    } catch (e) {
      status = e instanceof Error ? e.message : '登録できませんでした。';
    } finally {
      busy = false;
    }
  }
  async function activate(e: SubmitEvent) {
    e.preventDefault();
    if (
      !data.device ||
      !selectedRelease ||
      runningVersion === undefined ||
      !trusted ||
      !evidence.trim() ||
      busy
    )
      return;
    if (!window.confirm('選択した署名済みファームウェアを端末に配信しますか？')) return;
    busy = true;
    try {
      const r = await fetch(`/api/devices/${encodeURIComponent(data.device.id)}/firmware-offer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          release_id: selectedRelease,
          running_version: runningVersion,
          trusted_boot_confirmed: true,
          trusted_boot_evidence: evidence.trim(),
        }),
      });
      if (!r.ok) throw Error('更新条件を確認してください。');
      const refreshed = await refreshDeviceFirmware();
      status = refreshed
        ? '更新オファーを登録しました。端末への適用結果はまだ確認されていません。'
        : '更新オファーは登録されましたが、端末状態の再取得に失敗しました。';
    } catch (e) {
      status = e instanceof Error ? e.message : '配信できませんでした。';
    } finally {
      busy = false;
    }
  }
  async function revoke() {
    if (!data.device || busy) return;
    busy = true;
    try {
      const r = await fetch(`/api/devices/${encodeURIComponent(data.device.id)}/firmware-offer`, {
        method: 'DELETE',
      });
      if (!r.ok) throw Error();
      const refreshed = await refreshDeviceFirmware();
      status = refreshed
        ? '更新オファーを取り消しました。'
        : '更新オファーは取り消されましたが、端末状態の再取得に失敗しました。';
    } catch {
      status = '取消に失敗しました。';
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>ファームウェア更新 | GeoLogKit</title></svelte:head>
<section class="intro">
  <div>
    <p class="muted">端末管理</p>
    <h2>ファームウェア更新</h2>
  </div>
</section>
<section class="panel firmware-panel">
  <div class="panel-head">
    <div>
      <h3>署名済みリリース</h3>
      <p>署名鍵と信頼済みブートチェーンを備えた端末向けのLTE更新です。</p>
    </div>
  </div>
  {#if !data.firmware?.enabled}<div role="status" class="gate-status">
      <p>LTE更新は現在無効です。設定状況:</p>
      <ul>
        <li>
          管理者による配信機能の有効化: {data.firmware?.gates?.rollout_enabled ? '済み' : '未実施'}
        </li>
        <li>
          独立したリリース公開鍵: {data.firmware?.gates?.independent_release_key_configured
            ? '設定済み'
            : '未設定'}
        </li>
        <li>
          成果物ストレージ: {data.firmware?.gates?.artifact_storage_configured
            ? '設定済み'
            : '未設定'}
        </li>
      </ul>
      <small>
        これらの設定が揃っても、本番実機の信頼済みブートチェーンと署名検証は別途確認が必要です。
      </small>
    </div>{/if}
  {#if items.length}{#each items as item (item.id)}<div class="release-row">
        <strong>バージョン {versionLabel(item.version)}</strong><span>
          {Math.ceil(item.image_size / 1024)} KB · 期限 {expiry(item.expires_at_ms)}
        </span><small>{item.sha256}</small>
      </div>{/each}{:else}<p>登録済みの署名済みリリースはありません。</p>{/if}
  {#if data.firmware?.enabled}<form class="export-form" onsubmit={publish}>
      <label>
        署名済みリリースJSON<input
          type="file"
          accept="application/json,.json"
          onchange={(e) => (file = e.currentTarget.files?.[0] ?? null)}
          required
        />
      </label><label>
        <input type="checkbox" bind:checked={publishable} /> この更新バイナリの配信を許可します
      </label><button class="primary" disabled={busy || !file || !publishable}>登録</button>
    </form>{/if}
</section>
{#if data.device}<section class="panel firmware-panel">
    <h3>{data.device.name} の更新</h3>
    <div class="device-state" aria-live="polite">
      <div><span>最終受信FW</span><b>{deviceFirmware?.device.firmware_version ?? '未報告'}</b></div>
      <div>
        <span>最終通信</span><b>
          {deviceFirmware?.device.last_seen_ms
            ? expiry(deviceFirmware.device.last_seen_ms)
            : '未報告'}
        </b>
      </div>
      {#if deviceFirmware?.offer}
        {#if deviceFirmware.offer.revoked_at_ms !== null}
          <p>
            v{versionLabel(deviceFirmware.offer.target_version)} の更新オファーは取り消し済みです。
          </p>
        {:else if deviceFirmware.offer.expires_at_ms <= Date.now()}
          <p>v{versionLabel(deviceFirmware.offer.target_version)} の更新オファーは期限切れです。</p>
        {:else}
          <p>
            v{versionLabel(deviceFirmware.offer.target_version)} の更新オファーは有効です（期限 {expiry(
              deviceFirmware.offer.expires_at_ms,
            )}）。
          </p>
          <p>
            {deviceFirmware.offer.last_fetched_at_ms
              ? `認証済み端末から要求を受け、APIがmanifest応答を準備した時刻: ${expiry(deviceFirmware.offer.last_fetched_at_ms)}`
              : 'APIのmanifest応答記録はありません。'}
            端末での受信・署名確認・更新適用・ロールバック結果は未確認です。
          </p>
        {/if}
      {:else}<p>更新オファーはありません。</p>{/if}
    </div>
    {#if data.firmware?.enabled}
      <form class="export-form" onsubmit={activate}>
        <label>
          リリース<select bind:value={selectedRelease}>
            <option value="">選択してください</option>{#each items as item}<option value={item.id}>
                バージョン {versionLabel(item.version)}
              </option>{/each}
          </select>
        </label><label>
          現在の更新バージョン（MCUboot packed uint32: major × 2²⁴ + minor × 2¹⁶ +
          revision。最終受信値と照合）<input
            type="number"
            min="0"
            max="4294967295"
            bind:value={runningVersion}
            required
          />
        </label><label>
          ブートチェーン確認記録<textarea
            bind:value={evidence}
            minlength="10"
            maxlength="512"
            required></textarea>
        </label><label>
          <input type="checkbox" bind:checked={trusted} /> 端末に固有の信頼済みブート鍵を検証しました
        </label><button class="primary" disabled={busy || !trusted || !selectedRelease}>
          配信を開始
        </button>
      </form>
    {/if}
    {#if deviceFirmware?.offer && deviceFirmware.offer.revoked_at_ms === null}
      <button class="outline" disabled={busy} onclick={revoke}>配信オファーを取消</button>
    {/if}
    <div class="audit">
      <h4>配信操作履歴</h4>
      {#if deviceFirmware?.audit.length}
        {#each deviceFirmware.audit as entry, i (`${entry.action}-${entry.created_at_ms}-${i}`)}
          <p>
            {expiry(entry.created_at_ms)} · {entry.action === 'activated'
              ? 'オファー発行'
              : 'オファー取消'} · v{entry.target_version == null
              ? '不明'
              : versionLabel(entry.target_version)}
          </p>
        {/each}
      {:else}<p>この端末の配信操作履歴はありません。</p>{/if}
      <small>
        ここに表示する履歴はサーバーの配信操作記録です。端末上での更新成功やロールバックは、現在のAPIでは報告されません。
      </small>
    </div>
  </section>{/if}
<p role="status">{status}</p>

<style>
  .firmware-panel {
    max-width: 800px;
    margin-bottom: 20px;
    display: grid;
    gap: 16px;
  }
  .gate-status {
    padding: 12px;
    border: 1px solid var(--glk-border);
    border-radius: 8px;
  }
  .gate-status p,
  .gate-status ul {
    margin-top: 0;
  }
  .gate-status small {
    color: var(--glk-muted);
  }
  .release-row {
    display: grid;
    gap: 6px;
    padding: 12px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .release-row small {
    overflow-wrap: anywhere;
    color: var(--glk-muted);
  }
  .device-state {
    display: grid;
    gap: 8px;
    padding: 12px;
    background: var(--glk-surface-soft, var(--glk-bg));
    border-radius: 8px;
  }
  .device-state div {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 12px;
  }
  .device-state div > :last-child {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .device-state span,
  .audit small {
    color: var(--glk-muted);
  }
  .device-state p,
  .audit p {
    margin: 0;
  }
  .audit {
    display: grid;
    gap: 8px;
  }
  .audit h4 {
    margin: 0;
  }
  .firmware-panel,
  .device-state,
  .audit {
    min-width: 0;
  }
  @media (max-width: 420px) {
    .firmware-panel {
      gap: 12px;
    }
    .device-state div {
      flex-direction: column;
      gap: 2px;
    }
    .firmware-panel textarea {
      min-width: 0;
      max-width: 100%;
    }
  }
</style>
