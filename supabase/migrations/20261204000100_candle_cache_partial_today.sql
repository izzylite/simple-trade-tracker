-- ============================================================
-- Candle Cache: opt-in short-TTL row for today's partial UTC day
-- ============================================================
--
-- Until now only past UTC days were cached; any request touching today
-- went to the provider. The trade price chart (market-candles) views
-- recent trades constantly, and today's bars are identical for every
-- user of a symbol/interval, so getMarketHistory can now (opt-in, via
-- todayTtlSeconds) store today's bars as ONE shared row flagged
-- is_partial = true and serve it while fetched_at is within the TTL.
--
-- Readers of past days only accept is_partial = false. A partial row
-- left behind when the UTC day rolls over is therefore treated as a
-- miss, refetched in full, and overwritten (upsert on the PK) with
-- is_partial = false. Existing rows are all complete past days, so the
-- DEFAULT false is correct for them.
--
-- Deploy order: apply this migration BEFORE deploying the edge
-- functions that read/write is_partial.
-- ============================================================

ALTER TABLE public.candle_cache
  ADD COLUMN IF NOT EXISTS is_partial boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.candle_cache.is_partial IS
  'true = still-forming snapshot of today''s UTC day (short TTL via fetched_at); never served as a complete past day.';

COMMENT ON TABLE public.candle_cache IS
  'Per-UTC-day OHLC history cache. One row covers exactly one UTC calendar day of bars for (symbol, interval, timezone). Past days are complete rows (is_partial=false). Today may be cached as a short-TTL partial row (is_partial=true) for callers that opt in. LRU-evicted after 90 days unread.';
