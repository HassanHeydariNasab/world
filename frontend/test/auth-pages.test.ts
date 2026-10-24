import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

test('entry, login and signup render separate pages with working route links', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    cacheDir: 'node_modules/.vite/auth-pages-test',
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
    const { default: EntryLayout } = await vite.ssrLoadModule('/src/routes/(entry)/+layout.svelte');
    const { body: entry } = render(EntryLayout, { props: { children: () => {} } });
    const { default: WorldPage } = await vite.ssrLoadModule('/src/routes/world/+page.svelte');
    const { body: world } = render(WorldPage);
    for (const html of [entry, world]) {
      assert.match(html, /<nav[^>]+aria-label="World guides"/);
      assert.match(html, /<dialog[^>]+aria-labelledby="rule-book-title"/);
      assert.match(html, /<dialog[^>]+aria-labelledby="role-book-title"/);
      assert.match(html, /aria-label="Close rule book"/);
      assert.match(html, /aria-label="Close role book"/);
      assert.match(html, /Each successful move costs 1 health/);
      assert.match(html, /no special engine authority/);
    }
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
