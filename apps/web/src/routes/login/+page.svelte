<script lang="ts">
  import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
  let { data } = $props();
  let setupCode = $state('');
  let setupLabel = $state('この端末');
  let busy = $state(false),
    status = $state('');
  async function login() {
    if (busy) return;
    busy = true;
    status = '';
    try {
      const r = await fetch('/api/auth/passkeys/options', { method: 'POST' });
      if (!r.ok) throw Error('認証を開始できませんでした。');
      const { challenge_id, options } = await r.json();
      const credential = await startAuthentication({ optionsJSON: options });
      const result = await fetch('/api/auth/passkeys/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge_id, credential }),
      });
      if (!result.ok) throw Error('Passkeyを確認できませんでした。');
      window.location.href = data.returnTo;
    } catch (e) {
      status = e instanceof Error ? e.message : 'ログインできませんでした。';
      busy = false;
    }
  }
  async function setup(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !/^[A-Za-z0-9_-]{43}$/.test(setupCode)) {
      status = 'セットアップコードを確認してください。';
      return;
    }
    busy = true;
    status = '';
    const code = setupCode;
    try {
      const response = await fetch('/api/auth/passkeys/setup/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (!response.ok) throw Error();
      const { challenge_id, options } = await response.json();
      const credential = await startRegistration({ optionsJSON: options });
      const result = await fetch('/api/auth/passkeys/setup/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          challenge_id,
          credential,
          label: setupLabel.trim() || 'この端末',
        }),
      });
      if (!result.ok) throw Error();
      setupCode = '';
      window.location.href = data.returnTo;
    } catch {
      setupCode = '';
      status = '登録できませんでした。コードを確認して、もう一度お試しください。';
      busy = false;
    }
  }
</script>

<section class="login">
  <a class="brand" href="/" aria-label="GeoLogKit">
    <img class="brand-wordmark brand-light" src="/brand/wordmark.svg" alt="GeoLogKit" />
    <img class="brand-wordmark brand-dark" src="/brand/wordmark-on-dark.svg" alt="" />
  </a>
  <h2>{data.setupEnabled ? '初回セットアップ' : 'オーナーとしてログイン'}</h2>
  {#if data.passkeyEnabled && !data.setupEnabled}<button
      class="primary"
      disabled={busy}
      onclick={login}
    >
      {busy ? '認証中…' : 'Passkeyでログイン'}
    </button>
    <p role="status" class="muted">{status}</p>{/if}
  {#if data.setupEnabled}
    <form onsubmit={setup}>
      <label>
        初回セットアップコード<input
          type="password"
          autocomplete="one-time-code"
          bind:value={setupCode}
          maxlength="43"
          required
        />
      </label>
      <label>このパスキーの名前<input bind:value={setupLabel} maxlength="80" /></label>
      <button class="primary" disabled={busy}>{busy ? '登録中…' : '最初のパスキーを登録'}</button>
      <p role="status" class="muted">{status}</p>
    </form>
  {/if}
  {#if data.accessEnabled}<p>
      Cloudflare Accessで認証済みの場合は<a href="/">ダッシュボードへ</a>戻れます。
    </p>{/if}
  {#if !data.passkeyEnabled}<p role="status" class="muted">パスキー認証を利用できません。</p>{/if}
</section>

<style>
  .login {
    width: min(100%, 420px);
    margin: 0;
    display: grid;
    gap: 18px;
  }
  .login form,
  .login form label {
    display: grid;
    gap: 8px;
    min-width: 0;
  }
  .login input {
    width: 100%;
    min-width: 0;
  }
  .login form {
    gap: 16px;
  }
</style>
