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
  const expiry = (ms: number) =>
    new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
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
      status = '更新オファーを登録しました。端末側の署名検証後に適用されます。';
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
      status = '更新オファーを取り消しました。';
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
  {#if !data.firmware?.enabled}<p role="status">
      安全な更新に必要な署名鍵・ブートチェーンの確認が完了していないため、LTE更新は無効です。
    </p>{/if}
  {#each items as item (item.id)}<div class="release-row">
      <strong>バージョン {item.version}</strong><span>
        {Math.ceil(item.image_size / 1024)} KB · 期限 {expiry(item.expires_at_ms)}
      </span><small>{item.sha256}</small>
    </div>{/each}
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
{#if data.firmware?.enabled && data.device}<section class="panel firmware-panel">
    <h3>{data.device.name} の更新</h3>
    <form class="export-form" onsubmit={activate}>
      <label>
        リリース<select bind:value={selectedRelease}>
          <option value="">選択してください</option>{#each items as item}<option value={item.id}>
              バージョン {item.version}
            </option>{/each}
        </select>
      </label><label>
        現在の更新バージョン<input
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
    <button class="outline" disabled={busy} onclick={revoke}>配信を取消</button>
  </section>{/if}
<p role="status">{status}</p>

<style>
  .firmware-panel {
    max-width: 800px;
    margin-bottom: 20px;
    display: grid;
    gap: 16px;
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
</style>
