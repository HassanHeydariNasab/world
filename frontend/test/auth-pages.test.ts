import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

test('entry, login and signup render separate pages with working route links', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    plugins: [
      {
        name: 'test-navigation',
        resolveId(id) {
          if (id === '$app/navigation') return '\0test-navigation';
        },
        load(id) {
          if (id === '\0test-navigation')
            return 'export const goto = () => {}; export const beforeNavigate = () => {};';
        },
      },
      svelte({ configFile: false }),
    ],
    server: { middlewareMode: true, watch: null, ws: false },
    appType: 'custom',
  });
  try {
    const { render } = await vite.ssrLoadModule('svelte/server');
    for (const route of ['', 'login/', 'signup/']) {
      const { default: Page } = await vite.ssrLoadModule(
        `/src/routes/(entry)/${route}+page.svelte`,
      );
      const { body, head } = render(Page);
      if (!route) {
        assert.match(body, /A civilization emulation\./);
        assert.match(body, /href="\/login"/);
        assert.match(body, /href="\/signup"/);
        assert.doesNotMatch(body, /<form/);
      } else {
        assert.match(head, route === 'login/' ? /Log in \| World/ : /Create account \| World/);
        assert.match(body, /name="email"/);
        assert.match(body, /name="password"/);
        assert.match(body, /href="\/"/);
        assert.match(body, route === 'login/' ? /href="\/signup"/ : /href="\/login"/);
        assert.equal(body.includes('name="name"'), route === 'signup/');
        assert.doesNotMatch(body, /minlength|72 UTF-8/);
      }
    }
  } finally {
    await vite.close();
  }
});
