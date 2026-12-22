<script lang="ts">
  let { data } = $props();
  type ArchiveSegment = {
    id: string;
    day_ms: number;
    generation: number;
    sha256: string;
    compressed_bytes: number;
    uncompressed_bytes: number;
    schema_version: number;
    record_count: number;
    range_start_ms: number;
    range_end_ms: number;
    created_at_ms: number;
    verified_at_ms: number;
  };
  let segments = $state<ArchiveSegment[]>([]);
  let selectedDayKey = $state('');
  let busy = $state(false);
  let status = $state('');
  let error = $state('');
  let checks = $state<Record<string, { safe: boolean; missing: number; id: string }>>({});
  $effect(() => {
    const key = `${data.device ?? ''}:${data.day ?? ''}`;
    if (selectedDayKey === key) return;
    selectedDayKey = key;
    segments = data.segments ?? [];
    checks = {};
  });

  function formatBytes(value: number) {
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshSegments() {
    if (!data.device) return;
    const response = await fetch(
      `/api/devices/${encodeURIComponent(data.device)}/archives?from_day_ms=${data.day}&to_day_ms=${data.day + 86400000}`,
    );
    if (!response.ok) throw new Error('アーカイブ一覧を更新できませんでした。');
    segments = ((await response.json()).segments ?? []) as ArchiveSegment[];
  }

  async function createArchive() {
    if (!data.device) return;
    busy = true;
    status = '';
    error = '';
    try {
      const response = await fetch(`/api/devices/${encodeURIComponent(data.device)}/archives`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ day_ms: data.day }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? 'アーカイブを作成できませんでした。');
      status = result.archived
        ? `${result.segment.record_count}件を検証済みアーカイブに保存しました。${result.late_segment ? '遅着データ用の追加segmentです。' : ''}`
        : 'この日の未アーカイブ記録はありません。';
      await refreshSegments();
    } catch (cause) {
      error = String(cause).replace(/^Error: /, '');
    } finally {
      busy = false;
    }
  }

  async function verifyRestore(segment: ArchiveSegment) {
    busy = true;
    status = '';
    error = '';
    try {
      const response = await fetch(`/api/archives/${encodeURIComponent(segment.id)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: true }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? '復元検証に失敗しました。');
      checks = {
        ...checks,
        [segment.id]: {
          safe: result.safe_to_restore,
          missing: result.missing_count,
          id: result.restore_check_id,
        },
      };
      status = `検証済み: ${result.record_count}件 · 既存 ${result.existing_count}件 · 復元対象 ${result.missing_count}件 · 衝突 ${result.collision_count}件`;
    } catch (cause) {
      error = String(cause).replace(/^Error: /, '');
    } finally {
      busy = false;
    }
  }

  async function restore(segment: ArchiveSegment) {
    const check = checks[segment.id];
    if (!check?.safe) return;
    if (
      !confirm(
        `このアーカイブから${check.missing}件を復元します。既存のログは変更せず、復元後もアーカイブを保持します。続けますか？`,
      )
    )
      return;
    busy = true;
    status = '';
    error = '';
    try {
      const response = await fetch(`/api/archives/${encodeURIComponent(segment.id)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: false, confirm: true }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? '復元に失敗しました。');
      const verification = await fetch(`/api/archives/${encodeURIComponent(segment.id)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: true }),
      });
      const verified = await verification.json();
      if (!verification.ok || verified.missing_count !== 0 || !verified.safe_to_restore)
        throw new Error('復元後の完全性確認に失敗しました。');
      checks = {
        ...checks,
        [segment.id]: { safe: true, missing: 0, id: verified.restore_check_id },
      };
      status = `${result.restored_count}件を復元しました。ロールアップは元の集計値を保持しました。復元後検証も通過しました。`;
    } catch (cause) {
      error = String(cause).replace(/^Error: /, '');
    } finally {
      busy = false;
    }
  }

  async function prune(segment: ArchiveSegment) {
    busy = true;
    status = '';
    error = '';
    try {
      const response = await fetch(`/api/archives/${encodeURIComponent(segment.id)}/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: true }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? '保持期限削除を検証できませんでした。');
      if (!result.eligible)
        throw new Error(
          '削除条件を満たしていません。復元検証、衝突、または派生ルート参照を確認してください。',
        );
      if (
        !confirm(
          `保持期限を超えた${result.record_count}件のraw記録を削除します。アーカイブと再送防止tombstone、集計値は保持します。実行しますか？`,
        )
      )
        return;
      const deleted = await fetch(`/api/archives/${encodeURIComponent(segment.id)}/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: false, confirm: true }),
      });
      const outcome = await deleted.json();
      if (!deleted.ok) throw new Error(outcome.message ?? 'raw記録を削除できませんでした。');
      status = `${outcome.pruned_count}件のraw記録を保持期限により削除しました。集計とtombstoneは保持しました。`;
    } catch (cause) {
      error = String(cause).replace(/^Error: /, '');
    } finally {
      busy = false;
    }
  }
</script>

<section class="intro">
  <div>
    <p class="muted">非公開R2 · 検証可能なJSONL gzip segment</p>
    <h2>アーカイブと復元</h2>
  </div>
</section>

<form class="panel archive-select" method="GET">
  <label>
    端末<select name="device" value={data.device ?? ''}>
      {#each data.devices ?? [] as device (device.id)}<option value={device.id}>
          {device.name}
        </option>{/each}
    </select>
  </label>
  <label>UTC日付<input name="date" type="date" value={data.date} required /></label>
  <button class="outline" type="submit">一覧を表示</button>
</form>

{#if !data.available}
  <section class="panel archive-note" role="status">
    <h3>アーカイブ機能を利用できません</h3>
    <p>R2 bindingとアーカイブmigrationの設定を確認してください。</p>
  </section>
{:else}
  <section class="panel archive-note">
    <h3>この日のログを圧縮保存</h3>
    <p>
      1回最大98件または2
      MiBのsegmentを作成します。遅着記録は別generationで追加されます。R2オブジェクトのSHA-256とサイズを確認してからmanifestを保存します。
    </p>
    <button class="primary" type="button" onclick={createArchive} disabled={busy || !data.device}>
      {busy ? '処理中…' : '未アーカイブ記録を保存'}
    </button>
  </section>
  {#if status}<p class="archive-status" role="status">{status}</p>{/if}
  {#if error}<p class="archive-error" role="alert">{error}</p>{/if}

  <section class="panel archive-list">
    <div class="panel-head">
      <div>
        <h3>保存済みsegment</h3>
        <p>{segments.length}件 · raw削除は無効</p>
      </div>
    </div>
    {#if segments.length}
      <ol>
        {#each segments as segment (segment.id)}<li>
            <div class="segment-head">
              <strong>Generation {segment.generation} · {segment.record_count} records</strong>
              <span>{formatBytes(segment.compressed_bytes)} gzip</span>
            </div>
            <small>
              SHA-256 <code>{segment.sha256}</code>
            </small>
            <small>
              範囲 {new Date(segment.range_start_ms).toLocaleString('ja-JP')} –
              {new Date(segment.range_end_ms).toLocaleString('ja-JP')}
            </small>
            {#if checks[segment.id]}<small>
                Dry run: {checks[segment.id].missing}件の復元対象 · {checks[segment.id].safe
                  ? '衝突なし'
                  : '衝突あり'}
              </small>{/if}
            <div class="segment-actions">
              <button
                class="outline"
                type="button"
                onclick={() => verifyRestore(segment)}
                disabled={busy}
              >
                復元を検証
              </button>
              {#if checks[segment.id]?.safe}<button
                  class="primary"
                  type="button"
                  onclick={() => restore(segment)}
                  disabled={busy}
                >
                  明示確認して復元
                </button>{/if}
              <button class="outline" type="button" onclick={() => prune(segment)} disabled={busy}>
                365日超のraw削除を検証
              </button>
            </div>
          </li>{/each}
      </ol>
    {:else}
      <p class="empty">この日のアーカイブsegmentはありません。</p>
    {/if}
  </section>
{/if}

<p class="muted archive-footnote">
  自動削除は無効です。手動削除には365日経過、完全な復元検証、正確なdigest、派生ルート参照なしが必要です。ロールアップとtombstoneは保持します。
</p>

<style>
  .archive-select,
  .archive-note,
  .archive-list {
    display: grid;
    gap: 14px;
    margin-bottom: 18px;
    min-width: 0;
  }
  .archive-note > p,
  .archive-footnote {
    color: var(--glk-muted);
  }
  .archive-list ol {
    display: grid;
    gap: 12px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .archive-list li {
    display: grid;
    gap: 8px;
    padding: 14px;
    border: 1px solid var(--glk-border);
    border-radius: var(--glk-radius-sm);
  }
  .segment-head,
  .segment-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .segment-head span,
  .archive-list small {
    color: var(--glk-muted);
  }
  .segment-head span {
    margin-left: auto;
  }
  .archive-list code {
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .archive-status {
    padding: 12px;
    background: var(--glk-sunken);
    border-radius: var(--glk-radius-sm);
  }
  .archive-error {
    color: var(--glk-danger, #a12222);
  }
  .archive-list li,
  .archive-select label,
  .segment-actions {
    min-width: 0;
  }
  .archive-footnote {
    font-size: 13px;
  }
  @media (max-width: 600px) {
    .segment-head {
      align-items: flex-start;
      flex-direction: column;
    }
    .segment-head span {
      margin-left: 0;
    }
    .segment-actions > button {
      flex: 1 1 9rem;
    }
  }
</style>
