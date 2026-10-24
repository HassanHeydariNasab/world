import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

test('map renders saved colors on occupied and empty tiles', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    cacheDir: 'node_modules/.vite/map-test',
    plugins: [svelte({ configFile: false })],
    server: { middlewareMode: true, watch: null, ws: false },
    appType: 'custom',
  });
  try {
    const { default: WorldMap } = await vite.ssrLoadModule('/src/lib/WorldMap.svelte');
    const { render } = await vite.ssrLoadModule('svelte/server');
    const player = {
      id: 'player',
      name: 'Player',
      position: { x: 0, y: 0 },
      health: 100,
      food: 0,
      avatarUrl: null,
    };
    const { body } = render(WorldMap, {
      props: {
        player,
        view: {
          tiles: [
            { position: player.position, player, color: '#abcdef' },
            { position: { x: 1, y: 0 }, color: '#123456' },
            { position: { x: 2, y: 0 }, color: '#fedcba' },
          ],
          bounds: { minX: -8, maxX: 8, minY: -8, maxY: 8 },
        },
        avatarRefresh: {},
        selected: null,
        disabled: false,
        onselect() {},
        onmove() {},
      },
    });
    const buttons = body.match(/<button\b[^>]*>/g)!;
    assert.equal(buttons.length, 17 * 17);
    for (const [label, color] of [
      ['0, 0, you', '#abcdef'],
      ['1, 0', '#123456'],
      ['2, 0', '#fedcba'],
    ]) {
      const button = buttons.find((button: string) => button.includes(`aria-label="${label}"`));
      assert(button);
      assert(button.includes(`background-color: ${color}`));
    }
  } finally {
    await vite.close();
  }
});
