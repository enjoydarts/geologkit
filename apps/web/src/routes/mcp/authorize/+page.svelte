<script lang="ts">
  import { enhance } from '$app/forms';
  let { data, form } = $props();
</script>

<svelte:head><title>MCP接続の認可 | GeoLogKit</title></svelte:head>

<section class="panel consent">
  <h1>MCP接続の認可</h1>
  {#if data.consent}
    <p>クライアントがGeoLogKitの記録を読み取る許可を求めています。</p>
    <dl>
      <dt>接続先クライアント</dt>
      <dd>{data.consent.client_name}</dd>
      {#if data.consent.client_domain}<dt>クライアントドメイン</dt>
        <dd>{data.consent.client_domain}</dd>{/if}
      <dt>認証後の送信先</dt>
      <dd>{data.consent.redirect_host}</dd>
      <dt>コールバックURL</dt>
      <dd>{data.consent.redirect_uri}</dd>
    </dl>
    {#if data.consent.loopback}
      <p>この接続先はローカルアプリです。端末で動作するクライアントを確認してください。</p>
    {/if}
    <form
      method="POST"
      use:enhance={() =>
        async ({ result, update }) => {
          if (result.type === 'redirect') {
            window.location.assign(result.location);
            return;
          }
          await update();
        }}
    >
      <input type="hidden" name="intent" value={data.consent.intent} />
      <p>許可すると、所有デバイスの状態・集計、nRF Cloudの利用量と予算を読み取れます。</p>
      {#if data.consent.scopes.includes('geologkit:location')}
        <label>
          <input type="checkbox" name="precise_location" value="yes" /> 正確な座標・軌跡・滞在地点も許可する
        </label>
      {/if}
      <div class="actions">
        <button class="outline" name="decision" value="deny">拒否する</button>
        <button class="primary" name="decision" value="allow">許可する</button>
      </div>
    </form>
  {:else}
    <p>
      {data.unavailable
        ? 'MCPは現在利用できません。'
        : '認可要求が無効です。接続元からやり直してください。'}
    </p>
  {/if}
  {#if form?.error}<p role="alert">{form.error}</p>{/if}
</section>

<style>
  .consent {
    max-width: 40rem;
    margin: 2rem auto;
    padding: clamp(0.875rem, 4vw, 1.5rem);
    min-width: 0;
  }
  dt {
    font-weight: 600;
    margin-top: 1rem;
  }
  dd {
    margin-left: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .actions {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    margin-top: 1.5rem;
  }
  .consent form,
  .consent label {
    min-width: 0;
  }
  .consent label {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
  }
  .consent label input {
    flex: 0 0 auto;
    margin-top: 0.25rem;
  }
  @media (max-width: 420px) {
    .consent {
      margin: 1rem 0;
    }
    .actions {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
