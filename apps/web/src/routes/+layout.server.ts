import type { LayoutServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
export const load: LayoutServerLoad = async ({ fetch, url }) => {
  if (url.pathname === '/login') return { devices: [], apiError: null };
  let response: Response;
  try {
    response = await fetch('/api/devices');
  } catch {
    return { devices: [], apiError: 'APIに接続できません' };
  }
  if (response.status === 401) {
    redirect(303, `/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }
  try {
    if (!response.ok)
      return {
        devices: [],
        apiError: response.status === 401 ? 'ログインが必要です' : 'データを取得できません',
      };
    const result = (await response.json()) as { devices?: unknown[] };
    return { devices: result.devices ?? [], apiError: null };
  } catch {
    return { devices: [], apiError: 'APIに接続できません' };
  }
};
