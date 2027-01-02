-- Saved chart state per user (the trade price chart, Vela).
--   scope 'prefs'  key ''                 chart settings + indicator list, one per user
--   scope 'symbol' key '<SYMBOL>'         the main (toolbar) chart's drawings for a symbol
--   scope 'day'    key '<YYYY-MM-DD>|<SYMBOL>'  a day chart's drawings
--   scope 'trade'  key '<trade id>|<SYMBOL>'    a trade chart's drawings
-- Day and trade rows are capped at 100 per user each: an insert past the cap removes
-- the rows changed longest ago (trim_chart_states). `state` is opaque JSON owned by the
-- client (Vela documents), capped at 256 KB.

CREATE TABLE IF NOT EXISTS public.chart_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('prefs', 'symbol', 'day', 'trade')),
  scope_key text NOT NULL DEFAULT '' CHECK (char_length(scope_key) <= 200),
  state jsonb NOT NULL CHECK (octet_length(state::text) <= 262144),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Non-partial so supabase-js upsert's bare ON CONFLICT (cols) can target it.
  CONSTRAINT chart_states_user_scope_key UNIQUE (user_id, scope, scope_key)
);

CREATE INDEX IF NOT EXISTS chart_states_user_scope_updated
  ON public.chart_states (user_id, scope, updated_at DESC);

COMMENT ON TABLE public.chart_states IS
  'Per-user saved price-chart state: settings/indicators (prefs) and drawings per symbol, day or trade. Day/trade rows capped at 100 each per user.';

ALTER TABLE public.chart_states ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS chart_states_select_own ON public.chart_states;
CREATE POLICY chart_states_select_own ON public.chart_states
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS chart_states_insert_own ON public.chart_states;
CREATE POLICY chart_states_insert_own ON public.chart_states
  FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS chart_states_update_own ON public.chart_states;
CREATE POLICY chart_states_update_own ON public.chart_states
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id) WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS chart_states_delete_own ON public.chart_states;
CREATE POLICY chart_states_delete_own ON public.chart_states
  FOR DELETE TO authenticated USING ((SELECT auth.uid()) = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.chart_states TO authenticated;

-- Every write stamps updated_at: it orders the cap's eviction (changed longest ago goes).
CREATE OR REPLACE FUNCTION public.chart_states_touch()
  RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS chart_states_touch ON public.chart_states;
CREATE TRIGGER chart_states_touch
  BEFORE INSERT OR UPDATE ON public.chart_states
  FOR EACH ROW EXECUTE FUNCTION public.chart_states_touch();

-- Keep the 100 most recently changed day rows and trade rows per user. Runs only on a new
-- row (an upsert that updates an existing row cannot grow the count).
CREATE OR REPLACE FUNCTION public.trim_chart_states()
  RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.scope IN ('day', 'trade') THEN
    DELETE FROM public.chart_states
    WHERE id IN (
      SELECT id FROM public.chart_states
      WHERE user_id = NEW.user_id AND scope = NEW.scope
      ORDER BY updated_at DESC, id DESC
      OFFSET 100
    );
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS chart_states_trim ON public.chart_states;
CREATE TRIGGER chart_states_trim
  AFTER INSERT ON public.chart_states
  FOR EACH ROW EXECUTE FUNCTION public.trim_chart_states();
