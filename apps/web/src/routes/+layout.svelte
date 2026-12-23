<script lang="ts">
  import './app.css';
  import { onMount } from 'svelte';
  import { page } from '$app/state';

  let { children, data } = $props();
  let theme = $state<'light' | 'dark'>('light');
  let moreOpen = $state(false);
  let loggingOut = $state(false);
  let logoutError = $state('');
  const devices = $derived(
    (data.devices ?? []) as Array<{ id: string; name?: string; firmware_version?: string | null }>,
  );
  const selected = $derived(
    devices.find((d) => d.id === page.url.searchParams.get('device')) ?? devices[0],
  );
  const links = [
    { href: '/', label: '概要', short: '概' },
    { href: '/tracks', label: '移動履歴', short: '履' },
    { href: '/environment', label: '環境', short: '環' },
    { href: '/power', label: '電源', short: '電' },
    { href: '/motion', label: 'モーション', short: '動' },
    { href: '/network', label: '通信', short: '通' },
    { href: '/comparison', label: '測位比較', short: '比' },
    { href: '/location-usage', label: '測位活用', short: '測' },
    { href: '/usage', label: 'クラウド使用量', short: '課' },
    { href: '/sim-usage', label: 'SIM通信量', short: 'SIM' },
    { href: '/exports', label: 'エクスポート', short: '出' },
    { href: '/archives', label: 'アーカイブ', short: '庫' },
    { href: '/settings/security', label: '認証設定', short: '鍵' },
  ];
  const path = (href: string) =>
    selected ? `${href}?device=${encodeURIComponent(selected.id)}` : href;
  const heading = $derived(
    links.find((item) => item.href === page.url.pathname)?.label ??
      (page.url.pathname.startsWith('/tracks/')
        ? '移動履歴'
        : page.url.pathname.startsWith('/devices')
          ? 'デバイス'
          : 'ログイン'),
  );

  onMount(() => {
    theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  });

  function toggleTheme() {
    theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('geologkit-theme', theme);
    } catch {
      // Theme still changes for this session when storage is unavailable.
    }
  }

  function selectDevice(deviceId: string) {
    const target = new URL(page.url);
    target.searchParams.set('device', deviceId);
    if (target.pathname.startsWith('/devices/')) target.pathname = `/devices/${deviceId}`;
    window.location.href = target.pathname + target.search;
  }

  async function logout() {
    if (loggingOut) return;
    loggingOut = true;
    logoutError = '';
    try {
      const response = await fetch('/api/owner/passkeys/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (response.ok || response.status === 401) {
        window.location.replace('/login');
        return;
      }
      logoutError = 'ログアウトできませんでした。接続を確認して再度お試しください。';
    } catch {
      logoutError = 'ログアウトできませんでした。接続を確認して再度お試しください。';
    }
    loggingOut = false;
  }
</script>

<a class="skip-link" href="#main-content">本文へ移動</a>
{#if page.url.pathname === '/login'}
  <main class="auth-page" id="main-content">{@render children()}</main>
{:else}
  <div class="shell">
    <aside class="sidebar" aria-label="アプリナビゲーション">
      <a class="brand" href={path('/')} aria-label="GeoLogKit 概要">
        <img class="brand-wordmark brand-light" src="/brand/wordmark.svg" alt="GeoLogKit" />
        <img class="brand-wordmark brand-dark" src="/brand/wordmark-on-dark.svg" alt="" />
        <img class="brand-mark" src="/brand/mark.svg" alt="" />
      </a>
      <div class="device-chip">
        <label class="device-label" for="device-select">デバイス</label>
        <select
          id="device-select"
          aria-label="表示するデバイス"
          value={selected?.id ?? ''}
          onchange={(event) => selectDevice(event.currentTarget.value)}
        >
          {#if !devices.length}<option value="">デバイスなし</option>{/if}
          {#each devices as device (device.id)}
            <option value={device.id}>
              {device.name ?? device.id}{device.firmware_version
                ? ` · FW ${device.firmware_version}`
                : ''}
            </option>
          {/each}
        </select>
        <small>{devices.length}台</small>
      </div>
      <nav class="side-nav" aria-label="メインメニュー">
        {#each links as item (item.href)}
          <a
            class:active={page.url.pathname === item.href}
            aria-current={page.url.pathname === item.href ? 'page' : undefined}
            aria-label={item.label}
            data-short={item.short}
            href={path(item.href)}
          >
            {item.label}
          </a>
        {/each}
        {#if selected}
          <a
            class:active={page.url.pathname.startsWith('/devices/')}
            aria-current={page.url.pathname.startsWith('/devices/') ? 'page' : undefined}
            aria-label="端末設定"
            data-short="端"
            href={path(`/devices/${selected.id}`)}
          >
            端末設定
          </a>
        {/if}
      </nav>
      <div class="side-bottom">
        {#if !data.hasPasskeySession}
          <a href="/login">ログイン</a>
        {:else}
          <button class="logout-button" type="button" disabled={loggingOut} onclick={logout}>
            {loggingOut ? 'ログアウト中…' : 'ログアウト'}
          </button>
        {/if}
      </div>
    </aside>

    <main id="main-content">
      <header class="page-header">
        <h1>{heading}</h1>
        <div class="header-right">
          <span class="privacy"><i aria-hidden="true"></i>非公開</span>
          {#if data.hasPasskeySession}
            <button
              class="logout-button tablet-logout"
              type="button"
              disabled={loggingOut}
              onclick={logout}
            >
              {loggingOut ? 'ログアウト中…' : 'ログアウト'}
            </button>
          {/if}
          <button
            class="theme-toggle"
            type="button"
            aria-label={`テーマを${theme === 'dark' ? 'ライト' : 'ダーク'}に切り替え`}
            title={`テーマを${theme === 'dark' ? 'ライト' : 'ダーク'}に切り替え`}
            onclick={toggleTheme}
          >
            テーマ: {theme === 'dark' ? 'Dark' : 'Light'}
          </button>
        </div>
      </header>
      {#if data.apiError}
        <div class="notice" role="status">{data.apiError}。認証後に最新データを表示します。</div>
      {/if}
      {#if logoutError}<p class="logout-error" role="alert">{logoutError}</p>{/if}
      {@render children()}
    </main>

    <nav class="mobile-nav" aria-label="メインメニュー">
      {#each links.slice(0, 3) as item (item.href)}
        <a
          class:active={page.url.pathname === item.href}
          aria-current={page.url.pathname === item.href ? 'page' : undefined}
          href={path(item.href)}
          onclick={() => (moreOpen = false)}
        >
          {item.label}
        </a>
      {/each}
      <details class="mobile-more" bind:open={moreOpen}>
        <summary aria-label="その他のメニュー">その他</summary>
        <div class="mobile-more-menu">
          {#each links.slice(3) as item (item.href)}
            <a
              href={path(item.href)}
              aria-current={page.url.pathname === item.href ? 'page' : undefined}
              onclick={() => (moreOpen = false)}
            >
              {item.label}
            </a>
          {/each}
          {#if selected}<a
              href={path(`/devices/${selected.id}`)}
              onclick={() => (moreOpen = false)}
            >
              端末設定
            </a>{/if}
          <button type="button" onclick={toggleTheme}>
            テーマ: {theme === 'dark' ? 'Dark' : 'Light'}
          </button>
          {#if data.hasPasskeySession}
            <button class="logout-button" type="button" disabled={loggingOut} onclick={logout}>
              {loggingOut ? 'ログアウト中…' : 'ログアウト'}
            </button>
          {/if}
        </div>
      </details>
    </nav>
  </div>
{/if}

<style>
  .auth-page {
    display: grid;
    width: 100%;
    min-height: 100dvh;
    margin: 0;
    place-items: center;
    padding: 24px;
  }
</style>
