// Run with: deno test --allow-env supabase/functions/_shared/storagePaths.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  buildTradeImagePath,
  isOwnedStoragePath,
  isSafeImageId,
  isUuid,
} from './storagePaths.ts';
import { deleteTradeImages } from './utils.ts';

const UID = '3f2b9c1e-8a4d-4c6b-9e1f-0a2b3c4d5e6f';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

Deno.test('isSafeImageId accepts every id shape the frontend generates', () => {
  const legit = [
    '1751875257031_image.png', // TradeRepository.generateImageId (legacy)
    '1751875257031_k3j9x.png', // calendarService.generateImageId
    '1751875257031_k3j9x.jpeg',
    '1751875257031_.png', // base36 substring(7) can be empty
    '1751875257031_k3j9x', // no file → no extension
    '1751875257031_k3j9x.svg+xml', // extension from MIME subtype
    '0c9d5f0e-1b2a-4c3d-8e4f-5a6b7c8d9e0f.png', // tradeCopyService.freshImageId
    '0c9d5f0e-1b2a-4c3d-8e4f-5a6b7c8d9e0f', // CSV import (external URL)
    '1751875257031_k3j9x.my screenshot', // dot-less file name → "extension"
  ];
  for (const id of legit) assertEquals(isSafeImageId(id), true, id);
});

Deno.test('isSafeImageId rejects traversal and path syntax', () => {
  const bad = [
    '',
    '.',
    '..',
    '../x.png',
    'a/../../b.png',
    '..%2f..%2fx.png',
    'x/y.png',
    'x\\y.png',
    '.hidden.png',
    'a..b.png',
    'line\nbreak.png',
    'nul\u0000.png',
    'x'.repeat(129),
    42,
    null,
    undefined,
    { id: 'x' },
  ];
  for (const id of bad) assertEquals(isSafeImageId(id), false, String(id));
});

Deno.test('isUuid requires a canonical UUID', () => {
  assertEquals(isUuid(UID), true);
  assertEquals(isUuid(UID.toUpperCase()), true);
  assertEquals(isUuid(`${UID}/..`), false);
  assertEquals(isUuid('users'), false);
  assertEquals(isUuid(undefined), false);
});

Deno.test('buildTradeImagePath builds the canonical path or returns null', () => {
  assertEquals(
    buildTradeImagePath(UID, '1751875257031_image.png'),
    `users/${UID}/trade-images/1751875257031_image.png`,
  );
  assertEquals(buildTradeImagePath(UID, `../../${OTHER}/trade-images/x.png`), null);
  assertEquals(buildTradeImagePath('not-a-uuid', '1751875257031_image.png'), null);
  assertEquals(buildTradeImagePath(`${UID}/../${OTHER}`, 'x.png'), null);
});

Deno.test('isOwnedStoragePath only accepts paths inside the owner prefix', () => {
  const ok = (b: string, p: string) => assertEquals(isOwnedStoragePath(b, p, UID), true, p);
  const no = (b: string, p: string) => assertEquals(isOwnedStoragePath(b, p, UID), false, p);
  ok('trade-images', `users/${UID}/trade-images/1751875257031_image.png`);
  ok('trade-images', `users/${UID}/note-images/0c9d5f0e-1b2a-4c3d-8e4f-5a6b7c8d9e0f.png`);
  ok('ai-chat-images', `${UID}/conv-1/msg-1-abcdef012345.png`);
  no('trade-images', `users/${OTHER}/trade-images/x.png`); // another user's object
  no('trade-images', `users/${UID}/trade-images/../../${OTHER}/trade-images/x.png`);
  no('trade-images', `users/${UID}//x.png`);
  no('trade-images', `users/${UID}/trade-images/x.png?token=1`);
  no('trade-images', `users/${UID}/trade-images/a%2F..%2Fb.png`);
  no('trade-images', `${UID}/x.png`); // wrong layout for the bucket
  no('ai-chat-images', `users/${UID}/x.png`);
  no('unknown-bucket', `users/${UID}/x.png`);
  assertEquals(isOwnedStoragePath('trade-images', `users/x/y.png`, 'x'), false);
});

Deno.test('deleteTradeImages skips unsafe ids and never calls storage for them', async () => {
  const removed: string[][] = [];
  const fakeClient = {
    storage: {
      from: (_bucket: string) => ({
        remove: (paths: string[]) => {
          removed.push(paths);
          return Promise.resolve({ error: null });
        },
      }),
    },
  };
  const logs: unknown[][] = [];
  const result = await deleteTradeImages(
    // deno-lint-ignore no-explicit-any
    fakeClient as any,
    ['1751875257031_image.png', `../../${OTHER}/trade-images/x.png`, 'a/b.png'],
    UID,
    (...args: unknown[]) => logs.push(args),
  );
  assertEquals(result, { successCount: 1, totalCount: 3 });
  assertEquals(removed, [[`users/${UID}/trade-images/1751875257031_image.png`]]);
  assertEquals(logs.filter((l) => l[1] === 'warn').length, 2);
});

Deno.test('deleteTradeImages refuses everything when the owner id is not a UUID', async () => {
  let calls = 0;
  const remove = () => {
    calls++;
    return Promise.resolve({ error: null });
  };
  const fakeClient = { storage: { from: () => ({ remove }) } };
  // deno-lint-ignore no-explicit-any
  const result = await deleteTradeImages(fakeClient as any, ['x.png'], '../..', () => {});
  assertEquals(result, { successCount: 0, totalCount: 1 });
  assertEquals(calls, 0);
});
