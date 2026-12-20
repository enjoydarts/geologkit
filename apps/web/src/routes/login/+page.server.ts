import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, url }) => {
  const target = url.searchParams.get('returnTo');
  let returnTo = '/';
  if (
    target?.startsWith('/') &&
    !target.startsWith('//') &&
    !/[\\\u0000-\u001f\u007f]/.test(target)
  ) {
    const destination = new URL(target, url.origin);
    if (destination.origin === url.origin && destination.pathname !== '/login') {
      returnTo = destination.pathname + destination.search + destination.hash;
    }
  }
  try {
    const r = await fetch('/api/auth/passkeys/status');
    const status = r.ok ? await r.json() : {};
    return {
      returnTo,
      passkeyEnabled: status.enabled === true,
      accessEnabled: status.access_enabled === true,
      setupEnabled: status.setup_enabled === true,
    };
  } catch {
    return { returnTo, passkeyEnabled: false, accessEnabled: false, setupEnabled: false };
  }
};
