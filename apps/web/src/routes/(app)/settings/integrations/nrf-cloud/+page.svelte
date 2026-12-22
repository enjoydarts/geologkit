<script lang="ts">
  import { untrack } from 'svelte';

  let { data } = $props();
  const initial = untrack(() => ({
    settings: data.settings,
    etag: data.etag,
    currentPeriodStartMs: data.currentPeriodStartMs,
  }));
  const initialPlan = initial.settings?.plan;
  let returnedSettings = $state(initial.settings);
  const plan = $derived(returnedSettings?.plan);
  const planNames: Record<string, string> = {
    unknown: '未確認',
    free: 'Free',
    pro: 'Pro',
    enterprise: 'Enterprise',
  };
  const date = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value)
      ? new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeZone: 'UTC' }).format(value)
      : '未確認';
  const toDateInput = (value: unknown, fallback: number) =>
    new Date(typeof value === 'number' ? value : fallback).toISOString().slice(0, 10);

  let form = $state({
    plan: initialPlan?.plan && initialPlan.plan !== 'unknown' ? initialPlan.plan : 'pro',
    orgScope: initialPlan?.org_scope ?? '',
    projectRef: initialPlan?.project_ref ?? '',
    periodStart: toDateInput(initialPlan?.period_start_ms, initial.currentPeriodStartMs),
    rateCardVersion: String(initialPlan?.rate_card_version ?? 1),
    policyVersion: String(initialPlan?.policy_version ?? 1),
    budgetUsd: String(initialPlan?.plan === 'unknown' ? 5 : (initialPlan?.budget_usd ?? 5)),
    enforcement: initialPlan?.enforcement ?? 'warn_only',
    contractConfirmed:
      initialPlan?.source === 'manual_verified' || initialPlan?.source === 'provider_verified',
    ratesConfirmed: initial.settings?.rates_confirmed === true,
    overageConsent: initialPlan?.enforcement === 'warn_only',
    c2cConsent: initialPlan?.c2c_enabled === true,
  });
  let etag = $state(
    initial.etag ?? (typeof initialPlan?.version === 'number' ? `"${initialPlan.version}"` : null),
  );
  let saving = $state(false);
  let savedMessage = $state('');
  let errorMessage = $state('');
  let periodStartMs = $derived.by(() => {
    const [year, month, day] = form.periodStart.split('-').map(Number);
    if (!year || !month || day !== 1) return null;
    return Date.UTC(year, month - 1, 1);
  });
  let periodEndMs = $derived.by(() => {
    if (periodStartMs === null) return null;
    const start = new Date(periodStartMs);
    return Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1);
  });
  const errors: Record<string, string> = {
    rate_card_unconfirmed:
      '選択した料金表は未確認です。確認済みの料金表バージョンを選んでください。',
    period_not_utc_calendar_month: '請求期間はUTCの月初から翌月初までにしてください。',
    period_invalid: '現在を含む請求期間を入力してください。',
    version_conflict:
      '設定が別の操作で更新されました。画面を再読み込みしてから再度保存してください。',
    org_scope_already_assigned:
      'この組織またはプロジェクトは別のGeoLogKit所有者に登録されています。',
    org_scope_change_requires_reconciliation:
      '利用履歴があるため、組織・プロジェクトを変更できません。先に利用履歴を照合してください。',
    invalid_settings: '設定内容を確認してください。',
    settings_version_required: '設定の更新情報を取得できません。画面を再読み込みしてください。',
  };

  function updatePlan(value: string) {
    form.plan = value;
    if (value === 'free') {
      form.budgetUsd = '0';
      form.enforcement = 'hard_stop';
      form.overageConsent = false;
      form.c2cConsent = false;
    } else if (value === 'enterprise' && form.enforcement === 'warn_only') {
      form.enforcement = 'hard_stop';
      form.overageConsent = false;
      form.c2cConsent = false;
    } else if (form.enforcement === 'hard_stop' && value === 'pro') {
      form.budgetUsd = '5';
      form.enforcement = 'warn_only';
      form.overageConsent = true;
    }
  }

  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    if (periodStartMs === null || periodEndMs === null) {
      errorMessage = '請求期間はUTCの月初日を入力してください。';
      return;
    }
    if (!etag) {
      errorMessage = errors.settings_version_required;
      return;
    }
    if (!form.contractConfirmed) {
      errorMessage = 'nRF Cloud Billingで契約を確認してから保存してください。';
      return;
    }
    if (!form.ratesConfirmed) {
      errorMessage = '料金表の単価・適用期間を確認してから保存してください。';
      return;
    }
    if (form.enforcement === 'warn_only' && !form.overageConsent) {
      errorMessage = '予算超過を許容する場合は、明示的な同意が必要です。';
      return;
    }
    saving = true;
    savedMessage = '';
    errorMessage = '';
    try {
      const response = await fetch('/api/settings/nrf-cloud', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': etag },
        body: JSON.stringify({
          plan: form.plan,
          org_scope: form.orgScope.trim(),
          project_ref: form.projectRef.trim(),
          period_start_ms: periodStartMs,
          period_end_ms: periodEndMs,
          policy_version: Number(form.policyVersion),
          rate_card_version: Number(form.rateCardVersion),
          rates_confirmed: true,
          budget_usd: Number(form.budgetUsd),
          enforcement: form.enforcement,
          overage_consent: form.enforcement === 'warn_only' && form.overageConsent,
          c2c_enabled: form.plan === 'pro' && form.c2cConsent,
          c2c_consent: form.plan === 'pro' && form.c2cConsent,
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        errorMessage =
          errors[result?.code] ?? '設定を保存できませんでした。入力と契約状態を確認してください。';
        if (response.status === 412) errorMessage = errors.version_conflict;
        return;
      }
      returnedSettings = result;
      etag =
        response.headers.get('ETag') ??
        `"${result?.plan?.version ?? Number(plan?.version ?? 0) + 1}"`;
      savedMessage = '確認した契約設定を保存しました。nRF Cloud側の契約は変更されていません。';
      form.contractConfirmed = true;
      form.ratesConfirmed = true;
    } catch {
      errorMessage = '通信できませんでした。再読み込み後、保存状態を確認してください。';
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head><title>nRF Cloud連携 | GeoLogKit</title></svelte:head>

<section class="intro">
  <div>
    <p class="muted">連携設定 · nRF Cloud</p>
    <h2>契約と予算</h2>
  </div>
  <a class="outline" href="/usage">使用量を見る</a>
</section>

<section class="panel integration-panel">
  <div class="integration-heading">
    <div>
      <span class="eyebrow">CURRENT RECORD</span>
      <h3>{planNames[returnedSettings?.plan?.plan ?? 'unknown'] ?? '未確認'}</h3>
    </div>
    <span class="integration-badge">
      {returnedSettings?.plan?.source === 'provider_verified'
        ? 'Provider確認済み'
        : returnedSettings?.plan?.source === 'manual_verified'
          ? '手動確認済み'
          : '契約確認が必要'}
    </span>
  </div>
  {#if returnedSettings}
    <dl>
      <div>
        <dt>確認日</dt>
        <dd>{date(returnedSettings.plan?.confirmed_at_ms)}</dd>
      </div>
      <div>
        <dt>請求期間</dt>
        <dd>
          {date(returnedSettings.plan?.period_start_ms)} – {date(
            returnedSettings.plan?.period_end_ms,
          )}
        </dd>
      </div>
      <div>
        <dt>組織スコープ</dt>
        <dd>{returnedSettings.plan?.org_scope ?? '未確認'}</dd>
      </div>
      <div>
        <dt>料金表</dt>
        <dd>
          v{returnedSettings.plan?.rate_card_version ?? '—'} · {returnedSettings.rates_confirmed
            ? '確認済み'
            : '未確認'}
        </dd>
      </div>
      <div>
        <dt>予算超過時</dt>
        <dd>
          {returnedSettings.plan?.enforcement === 'warn_only'
            ? '警告のみ (warn_only)'
            : '任意要求を停止 (hard_stop)'}
        </dd>
      </div>
    </dl>
  {:else}
    <p class="muted">設定APIの応答がありません。設定は保存できません。</p>
  {/if}

  <div class="integration-guidance">
    <strong>契約内容を先に確認してください</strong>
    <p>
      Billing画面で契約プラン、組織、請求期間、単価を確認した内容だけ登録します。このフォームはGeoLogKit内の予算ポリシーを保存し、契約・支払い・クラウドAPIを変更しません。
    </p>
    <a href="https://nrfcloud.com/#/billing" target="_blank" rel="noreferrer">
      nRF Cloud Billingを開く ↗
    </a>
  </div>
</section>

<section class="panel integration-panel">
  <h3>端末診断とクラウド状態</h3>
  <p class="muted">
    端末詳細から保存済みの観測データとDevice
    Shadowのキャッシュを確認できます。クラウド参照には別途、読み取り権限と端末の対応付けが必要です。
  </p>
  <a href="/devices" class="outline">端末を選ぶ</a>
</section>

{#if data.unavailable || !returnedSettings}
  <section class="usage-status" role="status">
    <strong>連携設定を読み込めません</strong>
    <p>設定APIが利用可能になった後に保存できます。</p>
  </section>
{:else}
  <form class="panel integration-form" onsubmit={saveSettings}>
    <div class="form-heading">
      <div>
        <p class="eyebrow">LOCAL POLICY</p>
        <h3>確認済み設定を登録</h3>
      </div>
      <span>Version {plan?.version ?? 0}</span>
    </div>
    <p class="form-note">
      組織IDやプロジェクトslugはnRF
      Cloudで確認した値を入力してください。認証トークンやAPIキーは入力しないでください。
    </p>

    <div class="form-grid">
      <label>
        契約プラン
        <select value={form.plan} onchange={(event) => updatePlan(event.currentTarget.value)}>
          <option value="free">Free</option><option value="pro">Pro</option><option
            value="enterprise"
          >
            Enterprise
          </option>
        </select>
      </label>
      <label>
        月間予算 (USD)
        <input
          type="number"
          min="0"
          max="1000000"
          step="0.01"
          bind:value={form.budgetUsd}
          required
        />
      </label>
      <label>
        nRF Cloud Organization slug
        <input type="text" maxlength="128" bind:value={form.orgScope} autocomplete="off" required />
      </label>
      <label>
        Project slug
        <input
          type="text"
          maxlength="128"
          bind:value={form.projectRef}
          autocomplete="off"
          required
        />
      </label>
      <label>
        請求期間の開始日 (UTC)
        <input type="date" bind:value={form.periodStart} required />
      </label>
      <label>
        請求期間の終了日 (UTC)
        <input
          type="text"
          value={periodEndMs === null
            ? '開始日を月初日にしてください'
            : new Date(periodEndMs).toISOString().slice(0, 10)}
          readonly
        />
      </label>
      <label>
        料金表バージョン
        <input
          type="number"
          min="1"
          max="65535"
          step="1"
          bind:value={form.rateCardVersion}
          required
        />
      </label>
      <label>
        Policyバージョン
        <input
          type="number"
          min="1"
          max="65535"
          step="1"
          bind:value={form.policyVersion}
          required
        />
      </label>
      <label>
        予算到達時の扱い
        <select bind:value={form.enforcement}>
          <option value="hard_stop">任意の新規要求を停止</option><option value="warn_only">
            警告のみ
          </option>
        </select>
      </label>
    </div>

    <div class="confirmations">
      <label class="confirm-row">
        <input type="checkbox" bind:checked={form.contractConfirmed} /><span>
          <strong>Billingで契約を確認しました</strong><small>
            選択したプラン、組織、プロジェクト、請求期間が現在の契約と一致します。
          </small>
        </span>
      </label>
      <label class="confirm-row">
        <input type="checkbox" bind:checked={form.ratesConfirmed} /><span>
          <strong>料金表の単価と適用期間を確認しました</strong><small>
            未確認または暫定の料金表では保存後も利用を開始できません。
          </small>
        </span>
      </label>
      {#if form.enforcement === 'warn_only'}
        <label class="confirm-row">
          <input type="checkbox" bind:checked={form.overageConsent} /><span>
            <strong>予算超過を許容します</strong><small>
              GeoLogKit側の予算は請求額の上限を保証しません。Proのwarn-only設定は超過後も要求を許可する場合があります。
            </small>
          </span>
        </label>
      {/if}
    </div>

    <div class="c2c-note">
      <strong>Cloud-to-cloud: {form.plan === 'pro' && form.c2cConsent ? 'ON' : 'OFF'}</strong>
      {#if form.plan === 'pro'}
        <label class="confirm-row">
          <input type="checkbox" bind:checked={form.c2cConsent} /><span>
            <strong>住所の取得を許可する</strong><small>
              取得操作を行った測位点の座標をnRF Cloudへ送信します。別途、WorkerのOAT設定が必要です。
            </small>
          </span>
        </label>
      {/if}
    </div>
    {#if savedMessage}<p class="form-success" role="status">{savedMessage}</p>{/if}
    {#if errorMessage}<p class="form-error" role="alert">{errorMessage}</p>{/if}
    <div class="form-footer">
      <p>保存には契約と料金表の確認が必要です。料金表が未確認の場合はサーバー側で拒否されます。</p>
      <button type="submit" disabled={saving || !etag}>
        {saving ? '保存中…' : '確認内容を保存'}
      </button>
    </div>
  </form>
{/if}

<style>
  .integration-panel,
  .integration-form {
    max-width: 900px;
  }
  .integration-heading,
  .form-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--glk-border);
    min-width: 0;
    flex-wrap: wrap;
  }
  .integration-heading h3,
  .form-heading h3 {
    margin: 3px 0 0;
    font-size: 24px;
  }
  .integration-badge {
    padding: 5px 10px;
    border: 1px solid var(--glk-border);
    border-radius: 999px;
    color: var(--glk-muted);
    font-size: 12px;
  }
  dl {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px;
    padding: 20px 0;
    margin: 0;
  }
  dt {
    color: var(--glk-muted);
    font-size: 12px;
  }
  dd {
    margin: 5px 0 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .integration-guidance {
    padding: 18px;
    margin-top: 8px;
    background: var(--glk-sunken);
    border-radius: var(--glk-radius-sm);
  }
  .integration-guidance p,
  .form-note,
  .form-footer p {
    margin: 7px 0 12px;
    color: var(--glk-muted);
    font-size: 13px;
  }
  .integration-form {
    margin-top: 20px;
  }
  .form-heading > span {
    color: var(--glk-muted);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .form-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    margin-top: 20px;
  }
  .form-grid label {
    display: grid;
    gap: 6px;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .form-grid input,
  .form-grid select {
    width: 100%;
    min-height: 42px;
    padding: 9px 11px;
    color: var(--glk-text);
    background: var(--glk-bg);
    border: 1px solid var(--glk-control-border);
    border-radius: var(--glk-radius-sm);
    font-size: 14px;
  }
  .form-grid input[readonly] {
    color: var(--glk-muted);
  }
  .confirmations {
    display: grid;
    gap: 10px;
    margin-top: 22px;
    padding: 16px 0;
    border-top: 1px solid var(--glk-border);
    border-bottom: 1px solid var(--glk-border);
  }
  .confirm-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    cursor: pointer;
  }
  .confirm-row input {
    margin-top: 4px;
    accent-color: var(--glk-action);
  }
  .confirm-row span {
    display: grid;
    gap: 3px;
  }
  .confirm-row strong {
    font-size: 13px;
  }
  .confirm-row small {
    color: var(--glk-muted);
    font-size: 12px;
  }
  .c2c-note {
    display: grid;
    gap: 3px;
    padding: 13px 0;
    color: var(--glk-muted);
    font-size: 12px;
  }
  .c2c-note strong {
    color: var(--glk-text);
  }
  .form-success,
  .form-error {
    padding: 11px 13px;
    border-radius: var(--glk-radius-sm);
    font-size: 13px;
  }
  .form-success {
    background: var(--glk-sunken);
  }
  .form-error {
    border: 1px solid var(--glk-border);
  }
  .form-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-top: 14px;
  }
  .form-footer p {
    margin: 0;
    max-width: 560px;
  }
  .form-footer button {
    min-height: 42px;
    padding: 9px 15px;
    border: 0;
    border-radius: var(--glk-radius-sm);
    background: var(--glk-action);
    color: var(--glk-action-text, #fff);
    font-weight: 600;
    cursor: pointer;
  }
  .form-footer button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .integration-panel,
  .integration-form,
  .form-grid > label {
    min-width: 0;
  }
  .confirm-row span,
  .integration-guidance,
  .form-note {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  @media (max-width: 600px) {
    dl,
    .form-grid {
      grid-template-columns: 1fr;
    }
    .form-footer {
      align-items: stretch;
      flex-direction: column;
    }
    .form-footer button {
      width: 100%;
    }
  }
  @media (max-width: 359px) {
    .integration-heading h3,
    .form-heading h3 {
      font-size: 20px;
    }
    .integration-guidance {
      padding: 12px;
    }
  }
</style>
