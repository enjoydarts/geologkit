<script lang="ts">
  import { startRegistration } from '@simplewebauthn/browser';
  let { data } = $props();
  type Credential = {
    id: string;
    label: string;
    device_type: string;
    backed_up: number;
    created_at_ms: number;
    last_used_at_ms: number | null;
  };
  let updated = $state<Credential[] | null>(null);
  const credentials = $derived(updated ?? ((data.passkeys?.credentials ?? []) as Credential[]));
  let label = $state('');
  let busy = $state(false);
  let status = $state('');
  const date = (value: number | null) =>
    value === null
      ? '未使用'
      : new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(value);
  async function register(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !label.trim()) return;
    busy = true;
    status = '';
    try {
      const r = await fetch('/api/owner/passkeys/options', { method: 'POST' });
      if (!r.ok) throw Error('登録を開始できませんでした。');
      const { challenge_id, options } = await r.json();
      const credential = await startRegistration({ optionsJSON: options });
      const result = await fetch('/api/owner/passkeys/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge_id, credential, label: label.trim() }),
      });
      const body = await result.json();
      if (!result.ok) throw Error('Passkeyの登録を確認できませんでした。');
      updated = body.credentials;
      label = '';
      status = 'Passkeyを登録しました。';
    } catch (e) {
      status = e instanceof Error ? e.message : '登録に失敗しました。';
    } finally {
      busy = false;
    }
  }
  async function revoke(credential: Credential) {
    if (busy || !window.confirm(`${credential.label} のPasskeyを失効しますか？`)) return;
    busy = true;
    status = '';
    try {
      const r = await fetch(`/api/owner/passkeys/${encodeURIComponent(credential.id)}`, {
        method: 'DELETE',
      });
      if (!r.ok) throw Error('失効できませんでした。最後のPasskeyは削除できません。');
      updated = (await r.json()).credentials;
      status = 'Passkeyを失効しました。';
    } catch (e) {
      status = e instanceof Error ? e.message : '失効できませんでした。';
    } finally {
      busy = false;
    }
  }
  async function logout() {
    if (busy) return;
    busy = true;
    try {
      const r = await fetch('/api/owner/passkeys/logout', { method: 'POST' });
      if (!r.ok && r.status !== 401) throw Error();
      window.location.replace('/login');
    } catch {
      status = 'セッションの終了に失敗しました。';
      busy = false;
    }
  }
</script>

<svelte:head><title>認証設定 | GeoLogKit</title></svelte:head>
<section class="intro">
  <div>
    <p class="muted">オーナー認証</p>
    <h2>Passkey</h2>
  </div>
  {#if data.hasPasskeySession}
    <button class="outline" disabled={busy} onclick={logout}>ログアウト</button>
  {:else}
    <a href="/login" class="outline">ログイン画面</a>
  {/if}
</section>
<section class="panel passkey-panel">
  <div class="panel-head">
    <div>
      <h3>登録済みPasskey</h3>
      <p>端末の生体認証・PINを使用してログインできます。</p>
    </div>
  </div>
  {#if !data.passkeys?.enabled}<p class="muted">Passkeyは現在有効化されていません。</p>
  {:else if !credentials.length}<p class="muted">Passkeyは未登録です。</p>{/if}
  {#each credentials as credential (credential.id)}
    <div class="credential-row">
      <div>
        <strong>{credential.label}</strong><small>
          登録 {date(credential.created_at_ms)} · 最新利用 {date(credential.last_used_at_ms)}
        </small><small>{credential.backed_up ? '同期済み' : '端末固有'}</small>
      </div>
      <button
        class="outline"
        disabled={busy || credentials.length < 2}
        onclick={() => revoke(credential)}
      >
        失効
      </button>
    </div>
  {/each}
  {#if data.passkeys?.enabled}<form class="export-form" onsubmit={register}>
      <label>
        Passkeyの名前<input
          bind:value={label}
          placeholder="MacBook、iPhone など"
          maxlength="80"
          required
        />
      </label>
      <button class="primary" disabled={busy || !label.trim()}>Passkeyを登録</button>
    </form>{/if}
  <p role="status" class="muted">{status}</p>
</section>

<style>
  .passkey-panel {
    max-width: 760px;
    display: grid;
    gap: 20px;
  }
  .credential-row {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    padding: 14px 0;
    border-bottom: 1px solid var(--glk-border);
  }
  .credential-row div {
    display: grid;
    gap: 6px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .credential-row small {
    color: var(--glk-muted);
  }
  @media (max-width: 420px) {
    .credential-row {
      flex-direction: column;
      gap: 10px;
    }
    .credential-row button,
    .passkey-panel form > button {
      width: 100%;
    }
  }
</style>
