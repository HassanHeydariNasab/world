import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

test('avatar refresh changes the image URL while keeping the same player object path', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    plugins: [svelte({ configFile: false })],
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
  });
  try {
    const { default: Avatar } = await vite.ssrLoadModule('/src/lib/Avatar.svelte');
    const { render } = await vite.ssrLoadModule('svelte/server');
    const url = 'https://world.example.invalid/avatars/00112233-4455-6677-8899-aabbccddeeff';
    const sources = [0, 1, 2].map((refresh) => {
      const html = render(Avatar, { props: { url, refresh } }).body;
      const source = html.match(/src="([^"]+)"/);
      assert(source);
      return new URL(source[1]!);
    });
    assert.equal(new Set(sources.map((source) => source.href)).size, sources.length);
    for (const source of sources) {
      assert.equal(source.origin, new URL(url).origin);
      assert.equal(source.pathname, new URL(url).pathname);
    }
  } finally {
    await vite.close();
  }
});
