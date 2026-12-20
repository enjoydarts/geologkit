import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { ownerApiFetch, originIsValid } from '$lib/server/api';

type Consent = {
  intent: string;
  client_name: string;
  client_domain: string | null;
  redirect_host: string;
  redirect_uri: string;
  loopback: boolean;
  scopes: string[];
};

export const load: PageServerLoad = async (event) => {
  const { url } = event;
  const response = await ownerApiFetch(event, '/api/mcp/consent' + url.search);
  if (response.status === 401) {
    redirect(303, '/login?returnTo=' + encodeURIComponent(url.pathname + url.search));
  }
  return {
    consent: response.ok ? ((await response.json()) as Consent) : null,
    unavailable: response.status === 503,
  };
};

export const actions: Actions = {
  default: async (event) => {
    if (!originIsValid(event))
      return fail(403, { error: '認可画面の送信元を確認できませんでした。' });
    const form = await event.request.formData();
    const decision = form.get('decision');
    if (decision !== 'allow' && decision !== 'deny')
      return fail(400, { error: '認可の許可・拒否を選択してください。' });
    const response = await ownerApiFetch(event, '/api/mcp/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        intent: form.get('intent'),
        allow: decision === 'allow',
        precise_location: form.get('precise_location') === 'yes',
      }),
    });
    if (!response.ok) {
      const result = (await response.json().catch(() => null)) as { code?: string } | null;
      const errors: Record<string, string> = {
        invalid_origin: '認可画面の送信元を確認できませんでした。再度接続を開始してください。',
        invalid_request: '認可要求の形式が無効です。接続元からやり直してください。',
        expired_intent:
          '認可要求が期限切れか、すでに使用されています。接続元からやり直してください。',
        unauthorized: 'オーナー認証が切れています。再ログインしてください。',
        authorization_failed: 'OAuth認可の確定に失敗しました。接続元から再度お試しください。',
        mcp_unavailable: 'MCP認可サービスは現在利用できません。',
        storage_unavailable: '認可情報の保存に失敗しました。少し待ってから再度お試しください。',
      };
      return fail(response.status >= 400 && response.status < 600 ? response.status : 400, {
        error: errors[result?.code ?? ''] ?? `MCP認可に失敗しました（HTTP ${response.status}）。`,
      });
    }
    const result = (await response.json()) as { redirect: string };
    redirect(303, result.redirect);
  },
};
