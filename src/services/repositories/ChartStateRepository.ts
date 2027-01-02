/**
 * Saved price-chart state per user (`chart_states`): the chart settings and indicator list
 * (scope `prefs`), and drawings per symbol, day or trade. The state itself is opaque JSON
 * owned by the chart (Vela documents). Row-level security keeps every row to its owner;
 * the database caps day and trade rows at 100 each per user, dropping the ones changed
 * longest ago (migration 20270102120000_chart_states).
 */
import { supabase } from 'config/supabase';

export type ChartStateScope = 'prefs' | 'symbol' | 'day' | 'trade';

/** One saved row's identity within the signed-in user's rows. */
export interface ChartStateKey {
  scope: ChartStateScope;
  key: string;
}

/** The saved state under `key`; null when nothing is saved. Throws when the read fails. */
export async function loadChartState({ scope, key }: ChartStateKey): Promise<unknown | null> {
  const { data, error } = await supabase
    .from('chart_states')
    .select('state')
    .eq('scope', scope)
    .eq('scope_key', key)
    .maybeSingle();
  if (error) throw error;
  return data?.state ?? null;
}

/** Save `state` under `key` for `userId`, replacing what was there. Throws when it fails. */
export async function saveChartState(
  userId: string,
  { scope, key }: ChartStateKey,
  state: unknown,
): Promise<void> {
  const { error } = await supabase
    .from('chart_states')
    .upsert(
      { user_id: userId, scope, scope_key: key, state },
      { onConflict: 'user_id,scope,scope_key' },
    );
  if (error) throw error;
}
