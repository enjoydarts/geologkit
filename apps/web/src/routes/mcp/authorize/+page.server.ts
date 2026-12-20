import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';

type Consent = {
  intent: string;
  client_name: string;
  client_domain: string | null;
  redirect_host: string;
  redirect_uri: string;
  loopback: boolean;
  scopes: string[];
};

export const load: PageServerLoad = async ({ fetch, url }) => {
  const response = await fetch('/api/mcp/consent' + url.search);
  if (response.status === 401) {
    redirect(303, '/login?returnTo=' + encodeURIComponent(url.pathname + url.search));
  }
  return {
    consent: response.ok ? ((await response.json()) as Consent) : null,
    unavailable: response.status === 503,
  };
};

export const actions: Actions = {
  default: async ({ request, fetch }) => {
    const form = await request.formData();
    const response = await fetch('/api/mcp/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        intent: form.get('intent'),
        allow: form.get('decision') === 'allow',
        precise_location: form.get('precise_location') === 'yes',
      }),
    });
    if (!response.ok) return fail(400, { error: '認可要求の有効期限が切れたか、無効です。' });
    const result = (await response.json()) as { redirect: string };
    redirect(303, result.redirect);
  },
};
