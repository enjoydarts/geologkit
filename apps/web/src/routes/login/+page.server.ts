import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch }) => {
  try {
    const r = await fetch('/api/auth/passkeys/status');
    return { passkeyEnabled: r.ok && (await r.json()).enabled === true };
  } catch {
    return { passkeyEnabled: false };
  }
};
