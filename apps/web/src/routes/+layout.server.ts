import type { LayoutServerLoad } from './$types';
export const load: LayoutServerLoad = async ({ fetch }) => {
  try {
    const response = await fetch('/api/devices');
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
