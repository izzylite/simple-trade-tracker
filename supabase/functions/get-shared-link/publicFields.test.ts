// Run with: deno test --allow-env supabase/functions/get-shared-link/publicFields.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { pickFields, toPublicCalendar, toPublicTrade } from './publicFields.ts';

const OWNER = '3f2b9c1e-8a4d-4c6b-9e1f-0a2b3c4d5e6f';
const CAL = '0c9d5f0e-1b2a-4c3d-8e4f-5a6b7c8d9e0f';

const tradeRow = {
  id: 'trade-1',
  calendar_id: CAL,
  user_id: OWNER,
  name: 'EURUSD long',
  amount: 120,
  trade_type: 'win',
  trade_date: '2026-11-01T00:00:00Z',
  risk_to_reward: 2,
  session: 'London',
  direction: 'bullish',
  notes: 'journal text',
  tags: ['Asset:EURUSD'],
  economic_events: [],
  share_id: `share_${CAL}_trade-1`,
  share_link: 'https://x/shared/share_...',
  is_shared: true,
  shared_at: '2026-11-02T00:00:00Z',
  source_trade_id: 'src',
  is_synced_copy: false,
  is_temporary: false,
  is_pinned: true,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  images: [
    {
      id: '1751875257031_image.png',
      url: 'https://p.supabase.co/storage/v1/object/public/trade-images/a.png',
      calendar_id: CAL,
      storage_path: `users/${OWNER}/trade-images/1751875257031_image.png`,
      original_filename: 'my-broker-statement.png',
      caption: 'entry',
      width: 800,
      height: 600,
      row: 0,
      column: 1,
      column_width: 50,
    },
    { id: 'p1', url: 'blob:https://app/123', pending: true },
    null,
  ],
};

Deno.test('toPublicTrade strips owner ids, share internals and private flags', () => {
  const pub = toPublicTrade(tradeRow);
  for (const k of [
    'user_id', 'calendar_id', 'share_id', 'share_link', 'is_shared', 'shared_at',
    'source_trade_id', 'is_synced_copy', 'is_temporary', 'is_pinned',
    'created_at', 'updated_at',
  ]) {
    assertEquals(k in pub, false, k);
  }
  assertEquals(pub.id, 'trade-1');
  assertEquals(pub.amount, 120);
  assertEquals(pub.notes, 'journal text');
  assertEquals(pub.direction, 'bullish');
});

Deno.test('toPublicTrade projects images and drops pending/invalid entries', () => {
  const pub = toPublicTrade(tradeRow);
  assertEquals(pub.images, [{
    id: '1751875257031_image.png',
    url: 'https://p.supabase.co/storage/v1/object/public/trade-images/a.png',
    caption: 'entry',
    width: 800,
    height: 600,
    row: 0,
    column: 1,
    column_width: 50,
  }]);
});

Deno.test('toPublicTrade leaves absent fields absent', () => {
  assertEquals(toPublicTrade({ id: 't', user_id: OWNER }), { id: 't' });
});

Deno.test('toPublicCalendar keeps display fields, strips owner/private metadata', () => {
  const pub = toPublicCalendar({
    id: CAL,
    user_id: OWNER,
    name: 'Main',
    account_balance: 10000,
    year_stats: { '2026': { year: 2026 } },
    notes: [{ id: 'n1', title: 'Private plan', tags: [] }],
    share_link: 'https://x/shared-calendar/...',
    share_id: `calendar_share_${CAL}`,
    is_shared: true,
    share_view_count: 12,
    deleted_at: null,
    deleted_by: null,
    auto_delete_at: null,
    source_calendar_id: 'other',
    linked_to_calendar_id: 'linked',
    duplicated_calendar: false,
    some_future_secret_column: 'x',
  });
  assertEquals(pub, {
    id: CAL,
    name: 'Main',
    share_id: `calendar_share_${CAL}`,
    account_balance: 10000,
    year_stats: { '2026': { year: 2026 } },
  });
});

Deno.test('pickFields ignores inherited properties', () => {
  const row = Object.create({ user_id: OWNER });
  row.id = 'x';
  assertEquals(pickFields(row, ['id', 'user_id']), { id: 'x' });
});
