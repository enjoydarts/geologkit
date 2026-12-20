import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch }) => {
  try {
    const result = await fetch('/api/owner/passkeys');
    return { passkeys: result.ok ? await result.json() : null };
  } catch {
    return { passkeys: null };
  }
};
