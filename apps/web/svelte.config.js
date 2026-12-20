import adapter from '@sveltejs/adapter-cloudflare';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
export default {
  preprocess: vitePreprocess(),
  kit: {
    adapter: adapter(),
    csp: {
      mode: 'nonce',
      directives: {
        'default-src': ['self'],
        'script-src': ['self', 'wasm-unsafe-eval'],
        'style-src': ['self'],
        'style-src-attr': ['unsafe-inline'],
        'img-src': [
          'self',
          'data:',
          'blob:',
          'https://tile.openstreetmap.org',
          'https://cyberjapandata.gsi.go.jp',
          'https://assets.cms.plateau.reearth.io',
        ],
        'connect-src': [
          'self',
          'https://tile.openstreetmap.org',
          'https://cyberjapandata.gsi.go.jp',
          'https://assets.cms.plateau.reearth.io',
        ],
        'worker-src': ['self', 'blob:'],
        'font-src': ['self', 'data:'],
        'object-src': ['none'],
        'base-uri': ['self'],
        'form-action': ['self'],
        'frame-ancestors': ['none'],
      },
    },
  },
};
