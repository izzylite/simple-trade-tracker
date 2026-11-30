/**
 * Stopgap guard for Orion's Supabase-MCP tools (execute_sql / list_tables).
 *
 * WHY: the MCP server runs SQL as `supabase_read_only_user`, which has BYPASSRLS and
 * pg_read_all_data — it can read vault.decrypted_secrets, auth.users and every user's
 * rows. Until model-written SQL runs under a restricted, RLS-bound role (see
 * .planning/architecture/orion-sql-rls.md), this guard blocks the catastrophic paths:
 * non-Orion tools, sensitive schemas/catalogs, GUC tampering, non-allowlisted tables.
 *
 * It is a defence-in-depth filter, NOT a sandbox: cross-user reads inside the
 * allowlisted tables are still prevented only by the prompt's user_id rule.
 */

/** MCP tools Orion may call. Anything else the model names is refused. */
export const ALLOWED_MCP_TOOLS: ReadonlySet<string> = new Set(['execute_sql', 'list_tables']);

/** Tables Orion's SQL may read (SCHEMA_REFERENCE in ai-trading-agent/systemPrompt.ts). */
const ALLOWED_TABLES = new Set(['trades', 'calendars', 'notes', 'economic_events']);

/** Set-returning functions allowed directly after FROM/JOIN. */
const ALLOWED_FROM_FUNCTIONS = new Set([
  'unnest', 'generate_series', 'jsonb_array_elements', 'jsonb_array_elements_text',
  'json_array_elements', 'json_array_elements_text', 'jsonb_each', 'jsonb_each_text',
  'jsonb_to_recordset',
]);

/** Public tables that must never appear anywhere in Orion SQL (secrets, billing, other users). */
const DENIED_TABLES = [
  'api_keys', 'billing_charges', 'subscriptions', 'custom_tools', 'invite_links', 'users',
  'orion_usage_periods', 'tier_budgets', 'memory_audit', 'agent_memory_events',
  'ai_conversations', 'ai_conversation_chunks', 'notifications', 'reminders', 'orion_tasks',
  'orion_task_results', 'storage_cleanup_queue', 'mql5_sync_locks', 'asset_research_pool',
  'asset_macro_queries', 'asset_research_briefings', 'macro_query_catalog', 'tag_definitions',
  'price_cache', 'serper_cache', 'scraped_article_cache', 'candle_cache', 'decrypted_secrets',
  'secrets',
];

const DENIED_SCHEMAS = [
  'vault', 'auth', 'storage', 'pg_catalog', 'information_schema', 'extensions', 'cron',
  'net', 'supabase_functions', 'supabase_migrations', 'graphql', 'graphql_public',
  'realtime', '_realtime', 'pgsodium', 'pgsodium_masks', 'pgbouncer', 'pgmq', 'private',
];

const DENIED_PATTERNS: Array<[RegExp, string]> = [
  [new RegExp(`\\b(${DENIED_SCHEMAS.join('|')})\\s*\\.`), 'restricted schema'],
  [new RegExp(`\\b(${DENIED_TABLES.join('|')})\\b`), 'restricted table'],
  [/\bpg_\w+/, 'system catalog/function'],
  [
    /\b(set_config|current_setting|dblink\w*|lo_\w+|copy|pg_sleep|query_to_xml\w*)\b/,
    'restricted function',
  ],
  [/\bu&/, 'unicode-escaped identifier'],
];

/** Strip comments; drop double quotes so "vault"."x" reads as vault.x. */
function normalize(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/"/g, '')
    .toLowerCase();
}

/** CTE names defined by WITH clauses (allowed as FROM targets). */
function cteNames(q: string): Set<string> {
  return new Set([...q.matchAll(/\b([a-z_][a-z0-9_]*)\s+as\s+(?:not\s+)?(?:materialized\s+)?\(/g)]
    .map((m) => m[1]));
}

/** First identifier after each FROM / JOIN [LATERAL]; flags function calls. */
function fromTargets(q: string): Array<{ name: string; isCall: boolean }> {
  const re = /\b(?:from|join)\s+(?:lateral\s+)?(?:only\s+)?([a-z_][a-z0-9_.]*)\s*(\()?/g;
  return [...q.matchAll(re)].map((m) => ({ name: m[1], isCall: m[2] === '(' }));
}

function checkFromTargets(q: string): string | null {
  const ctes = cteNames(q);
  for (const { name, isCall } of fromTargets(q)) {
    const bare = name.startsWith('public.') ? name.slice('public.'.length) : name;
    if (isCall) {
      if (!ALLOWED_FROM_FUNCTIONS.has(bare)) return `function ${bare} not allowed in FROM`;
      continue;
    }
    if (!ALLOWED_TABLES.has(bare) && !ctes.has(bare)) return `table ${bare} not allowed`;
  }
  return null;
}

/** Returns a refusal reason, or null if the query may run. */
export function checkOrionSql(sql: unknown): string | null {
  if (typeof sql !== 'string' || sql.trim() === '') return 'empty query';
  const q = normalize(sql);
  if (q.replace(/;\s*$/, '').includes(';')) return 'multiple statements';
  if (!/^\s*(select|with)\b/.test(q)) return 'only SELECT / WITH queries are allowed';
  for (const [re, reason] of DENIED_PATTERNS) if (re.test(q)) return reason;
  return checkFromTargets(q);
}

/**
 * Gate one MCP call. Returns an "Error: ..." string (the MCP tool error contract)
 * when refused, or the (possibly constrained) args to forward.
 */
export function guardMcpCall(
  toolName: string,
  args: Record<string, unknown>,
): { refused: string } | { args: Record<string, unknown> } {
  if (!ALLOWED_MCP_TOOLS.has(toolName)) {
    return { refused: `Error: tool ${toolName} is not available.` };
  }
  if (toolName === 'list_tables') return { args: { ...args, schemas: ['public'] } };
  const reason = checkOrionSql(args.query);
  if (reason) {
    return { refused: `Error: query refused (${reason}). Query only trades, calendars, notes ` +
      'and economic_events, filtered to the current user.' };
  }
  return { args };
}
