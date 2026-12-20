import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, url }) => {
  const target = url.searchParams.get('returnTo');
  const returnTo = target?.startsWith('/mcp/authorize?') ? target : '/';
  try {
    const r = await fetch('/api/auth/passkeys/status');
    return { returnTo, passkeyEnabled: r.ok && (await r.json()).enabled === true };
  } catch {
    return { returnTo, passkeyEnabled: false };
  }
};
