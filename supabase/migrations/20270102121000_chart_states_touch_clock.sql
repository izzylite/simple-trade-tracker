-- Stamp each write with the moment it ran, not its transaction's start, so rows written
-- in one transaction still order (the day/trade cap evicts the one changed longest ago).
CREATE OR REPLACE FUNCTION public.chart_states_touch()
  RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
