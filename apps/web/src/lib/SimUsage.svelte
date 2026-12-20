<script lang="ts">
  import { page } from '$app/state';
  type Missing = { field: string; reason: string };
  type Day = {
    day: string;
    state: 'complete' | 'provisional' | 'missing';
    upload_bytes: number | null;
    download_bytes: number | null;
    total_bytes: number | null;
    valid_fixes: number | null;
    bytes_per_fix: number | null;
    period_end: number | null;
    missing: Missing[];
  };
  type Line = {
    line_key: string;
    display_name: string;
    status: string;
    upload_bytes: number | null;
    download_bytes: number | null;
    total_bytes: number | null;
    cap_bytes: number | null;
    remaining_bytes: number | null;
    overage_bytes: number | null;
    usage_percent: number | null;
    forecast_bytes: number | null;
    forecast_method: 'remaining_time' | 'calendar_average' | null;
    forecast_reference: boolean;
    basic_fee_jpy: number | null;
    bytes_per_mb: number | null;
    today: Day | null;
    valid_fixes: number | null;
    bytes_per_fix: number | null;
    last_attempt_at: number | null;
    last_success_at: number | null;
    statistics_through: number | null;
    freshness_seconds: number | null;
    missing: Missing[];
    daily?: Day[];
  };
  type Usage = {
    device_id: string;
    month: string;
    period: { from: number; to: number };
    status: string;
    lines: Line[];
    missing: Missing[];
  };
  let { usage, currentMonth }: { usage: Usage; currentMonth: string } = $props();
  const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
  const jst = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const amount = (value: number | null | undefined, unit: number | null = null) =>
    value == null
      ? '—'
      : unit
        ? `${number.format(value / unit)} MB`
        : Math.abs(value) >= 1048576
          ? `${number.format(value / 1048576)} MiB`
          : `${number.format(value)} B`;
  const date = (value: number | null | undefined) => (value == null ? '—' : jst.format(value));
  const monthOffset = (offset: number) => {
    const d = new Date(`${usage.month}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + offset);
    return d.toISOString().slice(0, 7);
  };
  const monthHref = (month: string | null) => {
    const params = new URLSearchParams(page.url.searchParams);
    if (month === null) params.delete('sim_month');
    else params.set('sim_month', month);
    const query = params.toString();
    return `${page.url.pathname}${query ? `?${query}` : ''}`;
  };
  const stateLabel = (status: string) =>
    ({
      ok: '取得済み',
      pending: '同期待ち',
      partial: '一部欠損',
      delayed: '更新遅延',
      external_error: '同期エラー',
      invalid_configuration: '設定エラー',
      not_configured: '回線未設定',
    })[status] ?? '未確認';
  const dayLabel = (day: Day) =>
    day.state === 'missing'
      ? '欠損'
      : day.state === 'provisional'
        ? '暫定'
        : day.total_bytes === 0
          ? '実測ゼロ'
          : '取得済み';
  const reason = (value: string) =>
    ({
      partial_usage: '欠損があるため取得済み分を表示しています。',
      sync_delayed: '最終同期から2時間以上経過しています。',
      plan_or_unit_unverified: '契約容量・換算単位の確認待ちです。',
      authentication_failed: 'SORACOM認証に失敗しました。',
      missing_credentials: 'SORACOMの認証設定がありません。',
      permission_denied: 'SORACOMの統計取得権限を確認してください。',
      rate_limited: 'SORACOMのリクエスト上限に達しました。',
      provider_unavailable: 'SORACOMの統計APIを利用できません。',
      invalid_response: '統計の応答を検証できませんでした。',
      forecast_unavailable: '予測に必要な完了日または連続データが不足しています。',
      no_valid_fixes: '有効なGNSS測位がありません。',
      statistics_period_end_unknown: '統計対象末が不明なため測位と比較できません。',
      assignment_period_mismatch: '回線と端末の集計期間が一致していません。',
      location_records_missing: '比較できる測位記録がありません。',
      location_archive_restore_required: '測位のアーカイブ復元が必要です。',
      location_source_unknown: '測位種別を確認できません。',
      observation_time_unsynchronized: '観測時刻が未同期の測位記録があります。',
    })[value] ?? '集計条件を満たしていません。';
  const reasons = (line: Line) => [
    ...new Set(line.missing.flatMap((entry) => entry.reason.split(',').map(reason))),
  ];
  const maxDaily = (days: Day[]) => Math.max(1, ...days.map((day) => day.total_bytes ?? 0));
  let isCurrent = $derived(usage.month === currentMonth);
</script>

{#if usage.status !== 'disabled'}
  <section class="panel sim-usage">
    <header class="usage-header">
      <div>
        <p class="muted">SORACOM Air</p>
        <h3>SIM通信量</h3>
      </div>
      <nav class="month-nav" aria-label="通信量の対象月">
        <a class="outline" href={monthHref(monthOffset(-1))} aria-label="前月">‹</a>
        <strong>{usage.month.replace('-', '年')}月</strong>
        {#if !isCurrent}<a class="outline" href={monthHref(monthOffset(1))} aria-label="翌月">
            ›
          </a>{:else}<span class="disabled-arrow" aria-hidden="true">›</span>{/if}
        {#if !isCurrent}<a href={monthHref(null)} class="outline">当月</a>{/if}
      </nav>
    </header>
    <p class="muted cutoff">
      料金月と日別集計はUTC基準です。日本時間の毎朝9時に日付が切り替わります。
    </p>
    {#if !usage.lines.length}
      <p class="empty-state">
        {usage.status === 'pending'
          ? '初回の同期を待っています。'
          : usage.status === 'invalid_configuration'
            ? 'SORACOMの回線設定を確認してください。'
            : 'この期間のSORACOM回線は紐付けられていません。'}
      </p>
    {/if}
    {#each usage.lines as line (line.line_key)}
      <article class="usage-line">
        <div class="line-heading">
          <h4>{line.display_name}</h4>
          <span class:warning={line.status !== 'ok'} class="state">{stateLabel(line.status)}</span>
        </div>
        <div class="usage-hero">
          <div>
            <span class="muted">
              {isCurrent ? '当月使用量' : '月間使用量'}{line.missing.some(
                (m) => m.reason === 'partial_usage',
              )
                ? '（取得済み分）'
                : ''}
            </span><strong>{amount(line.total_bytes, line.bytes_per_mb)}</strong><span
              class="muted"
            >
              / {amount(line.cap_bytes, line.bytes_per_mb)}
            </span>
          </div>
          <div class="usage-percent">
            <span class="muted">使用率</span><strong
              class:warning={(line.usage_percent ?? 0) >= 80}
            >
              {line.usage_percent == null ? '—' : `${number.format(line.usage_percent)}%`}
            </strong>
          </div>
        </div>
        {#if line.usage_percent !== null}<div
            class="allowance"
            role="progressbar"
            aria-label="通信量使用率"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(100, line.usage_percent)}
            aria-valuetext={`${number.format(line.usage_percent)}%`}
          >
            <div
              class:warning={line.usage_percent >= 80}
              style:width={`${Math.min(100, line.usage_percent)}%`}
            ></div>
          </div>{/if}
        <div class="usage-metrics">
          <div><span>残容量</span><b>{amount(line.remaining_bytes, line.bytes_per_mb)}</b></div>
          <div>
            <span>超過量</span><b class:warning={(line.overage_bytes ?? 0) > 0}>
              {amount(line.overage_bytes, line.bytes_per_mb)}
            </b>
          </div>
          {#if isCurrent}<div>
              <span>月末予測 {line.forecast_reference ? '（参考）' : ''}</span><b
                class:warning={line.forecast_bytes !== null &&
                  line.cap_bytes !== null &&
                  line.forecast_bytes > line.cap_bytes}
              >
                {amount(line.forecast_bytes, line.bytes_per_mb)}
              </b><small>
                {line.forecast_method === 'remaining_time'
                  ? '統計対象末から推計'
                  : line.forecast_method === 'calendar_average'
                    ? '完了日平均 × 月の日数'
                    : '予測保留'}
              </small>
            </div>{/if}
          {#if isCurrent}<div>
              <span>本日 {line.today ? `（${dayLabel(line.today)}）` : ''}</span><b>
                {amount(line.today?.total_bytes, line.bytes_per_mb)}
              </b><small>
                上り {amount(line.today?.upload_bytes, line.bytes_per_mb)} / 下り {amount(
                  line.today?.download_bytes,
                  line.bytes_per_mb,
                )}
              </small>
            </div>{/if}
          <div>
            <span>月間 上り / 下り</span><b>
              {amount(line.upload_bytes, line.bytes_per_mb)} / {amount(
                line.download_bytes,
                line.bytes_per_mb,
              )}
            </b>
          </div>
          <div>
            <span>基本料（設定値）</span><b>
              {line.basic_fee_jpy === null ? '—' : `¥${number.format(line.basic_fee_jpy)}`}
            </b>
          </div>
          <div>
            <span>有効GNSS測位</span><b>
              {line.valid_fixes === null ? '—' : `${number.format(line.valid_fixes)} 回`}
            </b>
          </div>
          <div>
            <span>有効測位1回あたりの総通信量（参考）</span><b>
              {line.bytes_per_fix === null ? '—' : `${number.format(line.bytes_per_fix)} B`}
            </b>
          </div>
          <div>
            <span>最終同期（JST）</span><b>{date(line.last_success_at)}</b><small>
              最終試行 {date(line.last_attempt_at)}
            </small>
          </div>
          <div><span>統計対象末（JST）</span><b>{date(line.statistics_through)}</b></div>
        </div>
        {#if isCurrent && line.forecast_bytes !== null && line.cap_bytes !== null && line.forecast_bytes > line.cap_bytes}<p
            class="warning usage-note"
          >
            現在のペースでは月末に契約容量を超える見込みです。
          </p>{/if}
        {#if reasons(line).length}<ul class="usage-notes muted">
            {#each reasons(line) as message}<li>{message}</li>{/each}
          </ul>{/if}
        {#if line.daily?.length}
          <div class="chart-heading">
            <h4>日別通信量</h4>
            <div class="legend">
              <span><i class="up"></i>上り</span><span><i class="down"></i>下り</span>
            </div>
          </div>
          <div
            class="usage-chart"
            role="img"
            aria-label="日別の上りと下り通信量の積み上げ棒グラフ。下の一覧に数値を表示しています。"
          >
            {#each line.daily as day (day.day)}
              <div
                class="chart-column"
                title={`${day.day} ${dayLabel(day)} 上り ${amount(day.upload_bytes, line.bytes_per_mb)} 下り ${amount(day.download_bytes, line.bytes_per_mb)}`}
              >
                <div class="bar-space">
                  <div
                    class="stack"
                    class:missing={day.state === 'missing'}
                    class:provisional={day.state === 'provisional'}
                    style:height={`${day.total_bytes !== null && day.total_bytes > 0 ? Math.max(2, (day.total_bytes / maxDaily(line.daily)) * 100) : 2}%`}
                  >
                    {#if day.total_bytes !== null && day.total_bytes > 0}<i
                        class="down"
                        style:flex={day.download_bytes ?? 0}
                      ></i><i class="up" style:flex={day.upload_bytes ?? 0}></i>{/if}
                  </div>
                </div>
                <small>
                  {Number(day.day.slice(-2)) % 5 === 0 || day.day.endsWith('-01')
                    ? Number(day.day.slice(-2))
                    : ''}
                </small>
              </div>
            {/each}
          </div>
          <div class="daily-list" role="table" aria-label="日別通信量の詳細">
            <div class="daily-header" role="row">
              <span role="columnheader">UTC日付・状態</span><span role="columnheader">
                上り
              </span><span role="columnheader">下り</span><span role="columnheader">合計</span><span
                role="columnheader"
              >
                有効測位 / 参考値
              </span>
            </div>
            {#each line.daily as day (day.day)}
              <div class="daily-row" role="row">
                <span role="cell">
                  <b>{day.day.slice(5).replace('-', '/')}</b>
                  <small class:warning={day.state === 'missing'}>{dayLabel(day)}</small>
                </span><span role="cell">
                  <small>上り</small>{amount(day.upload_bytes, line.bytes_per_mb)}
                </span><span role="cell">
                  <small>下り</small>{amount(day.download_bytes, line.bytes_per_mb)}
                </span><span role="cell">
                  <small>合計</small>{amount(day.total_bytes, line.bytes_per_mb)}
                </span><span role="cell">
                  <small>測位 / 参考値</small>{day.valid_fixes === null
                    ? '—'
                    : `${day.valid_fixes}回`} / {day.bytes_per_fix === null
                    ? '—'
                    : `${number.format(day.bytes_per_fix)} B/回`}
                </span>
              </div>
            {/each}
          </div>
        {/if}
        <p class="muted usage-note">
          測位あたりの値は、補助測位・再接続・環境データ・再送を含む総通信量から計算した参考値です。
        </p>
      </article>
    {/each}
  </section>
{/if}

<style>
  .sim-usage {
    margin-block: 1rem;
    padding: clamp(1rem, 3vw, 1.5rem);
  }
  .usage-header,
  .line-heading,
  .chart-heading,
  .usage-hero {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .usage-header h3,
  .line-heading h4,
  .chart-heading h4 {
    margin: 0;
  }
  .usage-header p {
    margin: 0 0 0.25rem;
  }
  .month-nav {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
  }
  .month-nav a,
  .disabled-arrow {
    padding: 0.45rem 0.75rem;
    min-width: 2rem;
    text-align: center;
  }
  .disabled-arrow {
    opacity: 0.35;
  }
  .cutoff {
    margin: 0.85rem 0 1.2rem;
    font-size: 0.85rem;
  }
  .usage-line {
    border-top: 1px solid var(--border, #dce0e6);
    padding: 1.1rem 0 0;
    margin-top: 1.1rem;
  }
  .state {
    font-size: 0.8rem;
    padding: 0.2rem 0.55rem;
    border-radius: 0.45rem;
    background: color-mix(in srgb, #20845a 12%, transparent);
    color: #238358;
  }
  .warning {
    color: #d28b25;
  }
  .state.warning {
    background: color-mix(in srgb, #d28b25 14%, transparent);
  }
  .usage-hero {
    margin: 1rem 0 0.8rem;
    align-items: end;
  }
  .usage-hero strong {
    font-size: clamp(1.5rem, 4vw, 2.1rem);
    display: inline-block;
    white-space: nowrap;
  }
  .usage-hero .muted:first-child {
    display: block;
    font-size: 0.85rem;
    margin-bottom: 0.25rem;
  }
  .usage-percent {
    text-align: right;
  }
  .allowance {
    height: 0.65rem;
    border-radius: 999px;
    background: color-mix(in srgb, currentColor 10%, transparent);
    overflow: hidden;
  }
  .allowance > div {
    height: 100%;
    border-radius: inherit;
    background: #367fb4;
  }
  .allowance > div.warning {
    background: #d28b25;
  }
  .usage-metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 1rem;
    margin: 1.25rem 0;
  }
  .usage-metrics > div {
    display: grid;
    align-content: start;
    gap: 0.35rem;
  }
  .usage-metrics span,
  .usage-metrics small,
  .daily-row small {
    font-size: 0.78rem;
    opacity: 0.75;
  }
  .usage-metrics b {
    font-size: 0.94rem;
    overflow-wrap: anywhere;
  }
  .usage-notes {
    font-size: 0.85rem;
    padding-left: 1.25rem;
    margin: 0.8rem 0;
  }
  .usage-note {
    font-size: 0.82rem;
    line-height: 1.5;
  }
  .chart-heading {
    margin: 1.3rem 0 0.7rem;
  }
  .legend {
    display: flex;
    gap: 0.8rem;
    font-size: 0.8rem;
  }
  .legend span {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }
  .legend i {
    width: 0.7rem;
    height: 0.7rem;
    border-radius: 2px;
  }
  .up {
    background: #397bb6;
  }
  .down {
    background: #75b6b1;
  }
  .usage-chart {
    display: flex;
    gap: 3px;
    align-items: end;
    height: 135px;
    padding-bottom: 0.5rem;
    border-bottom: 1px solid var(--border, #dce0e6);
  }
  .chart-column {
    min-width: 0;
    flex: 1;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .bar-space {
    flex: 1;
    display: flex;
    align-items: end;
  }
  .stack {
    width: 100%;
    min-height: 2px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 3px 3px 0 0;
    background: color-mix(in srgb, currentColor 15%, transparent);
  }
  .stack.missing {
    min-height: 8px;
    background: repeating-linear-gradient(
      135deg,
      transparent,
      transparent 2px,
      #a9a9a9 2px,
      #a9a9a9 4px
    );
  }
  .stack.provisional {
    outline: 1px dashed #d28b25;
    outline-offset: -1px;
  }
  .chart-column small {
    text-align: center;
    min-height: 1rem;
    font-size: 0.65rem;
    opacity: 0.8;
  }
  .daily-list {
    margin-top: 0.9rem;
  }
  .daily-header,
  .daily-row {
    display: grid;
    grid-template-columns: 1.15fr 1fr 1fr 1fr 1.5fr;
    gap: 0.65rem;
    padding: 0.65rem 0.2rem;
    border-bottom: 1px solid var(--border, #dce0e6);
    align-items: center;
    font-size: 0.8rem;
  }
  .daily-header {
    font-weight: 600;
    opacity: 0.8;
  }
  .daily-row span {
    overflow-wrap: anywhere;
  }
  .daily-row span:not(:first-child) small {
    display: none;
  }
  @media (max-width: 640px) {
    .usage-header {
      align-items: start;
    }
    .month-nav {
      gap: 0.3rem;
    }
    .usage-metrics {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.9rem;
    }
    .usage-hero {
      align-items: start;
      gap: 0.65rem;
    }
    .daily-header {
      display: none;
    }
    .daily-row {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.5rem;
      padding: 0.75rem 0.2rem;
    }
    .daily-row span:first-child {
      grid-column: 1/-1;
    }
    .daily-row span:not(:first-child) small {
      display: block;
    }
    .usage-chart {
      height: 105px;
      gap: 2px;
    }
    .usage-hero strong {
      font-size: 1.55rem;
    }
  }
</style>
