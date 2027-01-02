-- Close the ways around chart_states' per-user caps (security review):
--  - 'prefs' is one row per user: its key must be ''
--  - 'symbol' rows are capped too (100; there are ~40 chartable symbols)
--  - a row's identity (user, scope, key) cannot change after insert, so an update cannot
--    move a row out of a capped scope or pile rows under one uncapped key

ALTER TABLE public.chart_states DROP CONSTRAINT IF EXISTS chart_states_prefs_single;
ALTER TABLE public.chart_states
  ADD CONSTRAINT chart_states_prefs_single CHECK (scope <> 'prefs' OR scope_key = '');

CREATE OR REPLACE FUNCTION public.chart_states_touch()
  RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.scope_key IS DISTINCT FROM OLD.scope_key) THEN
    RAISE EXCEPTION 'chart_states rows keep their user, scope and key' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;

-- Keep the 100 most recently changed rows per user in every capped scope.
CREATE OR REPLACE FUNCTION public.trim_chart_states()
  RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.scope IN ('symbol', 'day', 'trade') THEN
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

COMMENT ON TABLE public.chart_states IS
  'Per-user saved price-chart state: settings/indicators (prefs, one row) and drawings per symbol, day or trade. Symbol/day/trade rows capped at 100 each per user; row identity is immutable.';
