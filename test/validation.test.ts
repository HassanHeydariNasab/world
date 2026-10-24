import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { movePlayer, eatFood, createDocument, changeTileColor } from '../src/world.ts';
import type { Stores } from '../src/stores.ts';
import {
  integerSchema,
  textSchema,
  itemSchema,
  playerSchema,
  uuidSchema,
  positionSchema,
  emptyInputSchema,
  createDocumentInputSchema,
  editDocumentInputSchema,
  documentContentSchema,
  signupInputSchema,
  loginInputSchema,
  tileColorInputSchema,
} from '../src/validation.ts';

test('signup and login accept any nonempty password within the bcrypt byte limit', () => {
  for (const schema of [signupInputSchema, loginInputSchema]) {
    for (const password of ['a', '1', ' ', '🔑', 'a'.repeat(72), '🌍'.repeat(18)]) {
      assert.equal(schema.parse({ email: 'player@example.invalid', password }).password, password);
    }
    for (const password of ['', null, 123, 'a'.repeat(73), '🌍'.repeat(19), 'a\0b', '\ud800']) {
      assert.equal(schema.safeParse({ email: 'player@example.invalid', password }).success, false);
    }
  }
});

test('validate canonical Players and the three Item forms, without count limits', () => {
  const id = randomUUID(),
    position = { x: -1, y: 0 };
  const player = { id, name: '', position, health: 100, food: 50, token: 'private' };
  assert.deepEqual(playerSchema(50).parse(player), player);
  const items = [
    { food: 1, content: null, playerId: null, position },
    { food: 0, content: '', playerId: null, position },
    { food: 0, content: 'سند 🌍', playerId: id, position: null },
  ];
  for (const item of items) assert.deepEqual(itemSchema(100).parse(item), item);
  for (const health of [-1, 101, 0.5, NaN])
    assert.throws(() => playerSchema(50).parse({ ...player, health }));
  assert.throws(() => playerSchema(50).parse({ ...player, food: 51 }));
  for (const item of [
    { food: 0, content: null, playerId: null, position },
    { food: 1, content: 'mixed', playerId: null, position },
    { food: 0, content: '', playerId: id, position },
    { food: 101, content: null, playerId: null, position },
  ])
    assert.throws(() => itemSchema(100).parse(item));
});

test('named mutations reject forged state, noncardinal moves and imprecise integers', async () => {
  const stores = {} as Stores;
  const actor = { id: randomUUID(), token: 'private' };
  for (const [dx, dy] of [
    [0, 0],
    [1, 1],
    [2, 0],
    [0.5, 0],
  ]) {
    assert.throws(() => movePlayer(stores, actor, { from: { x: 0, y: 0 }, dx, dy }));
  }
  assert.throws(() => eatFood(stores, actor, { amount: 1, health: 100 }));
  await assert.rejects(createDocument(stores, actor, { content: 'x', failAfter: 1 }));
  assert.throws(() => integerSchema.parse(Number.MAX_SAFE_INTEGER + 1));
  assert.throws(() => textSchema.parse('\ud800'));
  assert.throws(() => textSchema.parse('a\0b'));
});

test('tile colors accept six hex digits and reject forged tile targets', () => {
  const from = { x: -1, y: 0 };
  assert.deepEqual(tileColorInputSchema.parse({ from, color: '#AbCdEf' }), {
    from,
    color: '#abcdef',
  });
  const stores = {} as Stores;
  const actor = { id: randomUUID(), token: 'private' };
  for (const color of ['red', '#abc', '#12345678', '#12345g', '#123456\n', '', null, 123])
    assert.throws(() => changeTileColor(stores, actor, { from, color }));
  for (const input of [
    { color: '#123456' },
    { from, color: '#123456', position: { x: 2, y: 0 } },
    { from: { x: 0.5, y: 0 }, color: '#123456' },
  ])
    assert.throws(() => changeTileColor(stores, actor, input));
});

test('Zod schemas keep strict shapes, safe integer limits and normalized UUIDs', () => {
  for (const value of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0])
    assert.equal(integerSchema.parse(value), value);
  for (const value of ['1', null, undefined, Infinity, NaN, Number.MIN_SAFE_INTEGER - 1])
    assert.equal(integerSchema.safeParse(value).success, false);
  const id = randomUUID();
  assert.equal(uuidSchema.parse(id.toUpperCase()), id);
  assert.equal(
    uuidSchema.parse('00000000-0000-0000-0000-000000000000'),
    '00000000-0000-0000-0000-000000000000',
  );
  assert.equal(positionSchema.safeParse({ x: 0, y: 0, health: 100 }).success, false);
  assert.equal(
    playerSchema(50).safeParse({
      id,
      name: '',
      position: { x: 0, y: 0 },
      health: 100,
      food: 0,
      token: '',
      extra: true,
    }).success,
    false,
  );
  assert.equal(
    itemSchema(100).safeParse({ food: 0, content: '', playerId: id, position: null, extra: true })
      .success,
    false,
  );
  assert.equal(emptyInputSchema.safeParse({ health: 100 }).success, false);
  assert.equal(createDocumentInputSchema.parse({ content: 'x'.repeat(8193) }).content.length, 8193);
});

test('document content is limited to 4 MiB of UTF-8 bytes, with no version field', () => {
  for (const content of [
    'x'.repeat(4 * 1024 * 1024),
    '🌍'.repeat(1024 * 1024),
    '\x01'.repeat(4 * 1024 * 1024),
  ]) {
    assert.equal(documentContentSchema.parse(content), content);
    assert.equal(documentContentSchema.safeParse(content + 'x').success, false);
  }
  assert.equal(documentContentSchema.safeParse('\0').success, false);
  assert.equal(
    editDocumentInputSchema.safeParse({ id: randomUUID(), content: '', expectedRef: randomUUID() })
      .success,
    false,
  );
});
