import type { LayoutServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
export const load: LayoutServerLoad = async ({ fetch, url, cookies }) => {
  const hasPasskeySession = /^[A-Za-z0-9_-]{43}$/.test(
    cookies.get('__Host-geologkit_session') ?? '',
  );
  if (url.pathname === '/login') return { devices: [], apiError: null, hasPasskeySession };
  let response: Response;
  try {
    response = await fetch('/api/devices');
  } catch {
    return { devices: [], apiError: 'APIに接続できません', hasPasskeySession };
  }
  if (response.status === 401) {
    redirect(303, `/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }
  try {
    if (!response.ok)
      return {
        devices: [],
        apiError: response.status === 401 ? 'ログインが必要です' : 'データを取得できません',
        hasPasskeySession,
      };
    const result = (await response.json()) as { devices?: unknown[] };
    return { devices: result.devices ?? [], apiError: null, hasPasskeySession };
  } catch {
    return { devices: [], apiError: 'APIに接続できません', hasPasskeySession };
  }
};
