/**
 * Public-field allowlists for get-shared-link (anonymous, verify_jwt=false).
 *
 * The share viewer is unauthenticated, so rows are projected down to ONLY the
 * fields the public share UI renders. Owner identifiers (user_id), the trade's
 * calendar_id, share internals, soft-delete / linking metadata, and the
 * calendar's private notes index are never returned. Adding a column to the
 * DB does NOT expose it here — it has to be added to an allowlist explicitly.
 *
 * Frontend readers (keep in sync when the share UI starts rendering more):
 *   trade    → features/calendar/components/TradeDetailExpanded.tsx,
 *              TradeGalleryDialog.tsx, events/components/EconomicEventsPanel.tsx,
 *              RichTextEditor/hooks/useTradeLinkInsertion.tsx (id/date/amount)
 *   calendar → pages/SharedCalendarPage.tsx → pages/TradeCalendarPage.tsx
 *              (read-only TradeCalendar: header, stats, targets, risk, tags,
 *              hero image, year_stats, performance + events filters)
 */

type Row = Record<string, unknown>;

export const PUBLIC_TRADE_FIELDS = [
  'id', // React keys, gallery selection, trade-link chip
  'name',
  'amount',
  'trade_type',
  'trade_date',
  'entry_price',
  'exit_price',
  'stop_loss',
  'take_profit',
  'risk_to_reward',
  'partials_taken',
  'session',
  'direction',
  'notes', // trade journal text, rendered read-only in the detail view
  'tags',
  'images', // projected through PUBLIC_IMAGE_FIELDS
  'economic_events',
] as const;

export const PUBLIC_IMAGE_FIELDS = [
  'id',
  'url',
  'caption',
  'width',
  'height',
  'row',
  'column',
  'column_width',
] as const;

export const PUBLIC_CALENDAR_FIELDS = [
  // id is required: the read-only TradeCalendar keys its trade loading,
  // tag panel and gallery on it (it is also embedded in the share id).
  'id',
  'name',
  'created_at',
  'updated_at',
  'shared_at',
  'share_id', // the viewer already holds it (URL); feeds shareInfo.id
  'account_balance',
  'max_daily_drawdown',
  'weekly_target',
  'monthly_target',
  'yearly_target',
  'risk_per_trade',
  'dynamic_risk_enabled',
  'increased_risk_percentage',
  'profit_threshold_percentage',
  'required_tag_groups',
  'tags',
  'hero_image_url',
  'hero_image_attribution',
  'excluded_tags_from_patterns',
  'economic_calendar_filters',
  'year_stats',
  'win_rate',
  'profit_factor',
  'max_drawdown',
  'target_progress',
  'pnl_performance',
  'total_trades',
  'win_count',
  'loss_count',
  'total_pnl',
  'drawdown_start_date',
  'drawdown_end_date',
  'drawdown_recovery_needed',
  'drawdown_duration',
  'avg_win',
  'avg_loss',
  'current_balance',
  'weekly_pnl',
  'monthly_pnl',
  'yearly_pnl',
  'weekly_pnl_percentage',
  'monthly_pnl_percentage',
  'yearly_pnl_percentage',
  'weekly_progress',
  'monthly_progress',
] as const;

/** Copy only `fields` that are present on `row` (absent keys stay absent). */
export function pickFields(row: Row, fields: readonly string[]): Row {
  const out: Row = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(row, field)) out[field] = row[field];
  }
  return out;
}

function toPublicImages(images: unknown): unknown {
  if (!Array.isArray(images)) return images;
  return images
    .filter((img): img is Row => !!img && typeof img === 'object')
    // Unsaved uploads hold blob: previews that mean nothing to a viewer.
    .filter((img) => img.pending !== true)
    .map((img) => pickFields(img, PUBLIC_IMAGE_FIELDS));
}

export function toPublicTrade(row: Row): Row {
  const trade = pickFields(row, PUBLIC_TRADE_FIELDS);
  if ('images' in trade) trade.images = toPublicImages(trade.images);
  return trade;
}

export function toPublicCalendar(row: Row): Row {
  return pickFields(row, PUBLIC_CALENDAR_FIELDS);
}
