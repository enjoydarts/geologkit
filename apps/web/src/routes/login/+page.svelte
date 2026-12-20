<script lang="ts">
  import { startAuthentication } from '@simplewebauthn/browser';
  let { data } = $props();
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
</script>

<section class="login">
  <a class="brand" href="/" aria-label="GeoLogKit">
    <img class="brand-wordmark brand-light" src="/brand/wordmark.svg" alt="GeoLogKit" />
    <img class="brand-wordmark brand-dark" src="/brand/wordmark-on-dark.svg" alt="" />
  </a>
  <h2>オーナーとしてログイン</h2>
  {#if data.passkeyEnabled}<button class="primary" disabled={busy} onclick={login}>
      {busy ? '認証中…' : 'Passkeyでログイン'}
    </button>
    <p role="status" class="muted">{status}</p>{/if}
  <p>Cloudflare Accessの認証も利用できます。</p>
  <a class="outline" href="/">認証済みダッシュボードへ</a>
</section>
