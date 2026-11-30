/**
 * Orion's SQL tools (execute_sql, list_tables), executed natively — no Supabase MCP.
 *
 * The security boundary is the database: public.orion_run_sql() runs the model's SQL
 * as `orion_sql_reader` (NOBYPASSRLS, SELECT on trades/calendars/notes/economic_events
 * only, RESTRICTIVE per-user policies, read-only, 8s timeout, 500-row cap) — see
 * migration 20261130130000_orion_sql_reader_rls.sql. orionSqlGuard is a pre-filter
 * that turns obviously-out-of-scope queries into helpful errors before a round-trip.
 *
 * Error contract (unchanged from the MCP path): failures return a string starting
 * with "Error: " so the tool loop marks ok=false; raw DB detail is logged, not
 * forwarded verbatim.
 */
import { log, createServiceClient } from './supabase.ts';
import { checkOrionSql } from './orionSqlGuard.ts';
import type { GeminiFunctionDeclaration } from './gemini.ts';

type ServiceClient = ReturnType<typeof createServiceClient>;

export const ORION_SQL_TOOL_NAMES: ReadonlySet<string> = new Set(['execute_sql', 'list_tables']);

export const ORION_SQL_TOOLS: GeminiFunctionDeclaration[] = [
  {
    name: 'execute_sql',
    description:
      "Run a read-only PostgreSQL query against the trader's journal and get the rows " +
      'back as JSON. Visible data: this user\'s rows in trades, calendars and notes, plus ' +
      'the global economic_events table. SELECT/WITH only; max 500 rows; 8 second limit. ' +
      'Aggregate in SQL (COUNT/SUM/AVG/GROUP BY) rather than fetching raw rows to total them.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A single SELECT or WITH statement.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_tables',
    description:
      'List the queryable tables (trades, calendars, notes, economic_events) with their ' +
      'columns and types. Use only when you need a column the schema reference omits.',
    parameters: { type: 'object', properties: {} },
  },
];

// Postgres error codes worth explaining to the model.
const PG_HINTS: Record<string, string> = {
  '57014': 'query took longer than 8 seconds — simplify or aggregate it',
  '42501': 'that object is not accessible — query only trades, calendars, notes, economic_events',
  '42P01': 'unknown table — query only trades, calendars, notes, economic_events',
  '42703': 'unknown column — call list_tables to see the available columns',
};

function errorResult(error: { code?: string; message?: string }): string {
  const hint = (error.code && PG_HINTS[error.code]) ?? error.message ?? 'query failed';
  return `Error: ${hint}`;
}

const ROW_CAP = 500; // must match the LIMIT in orion_sql.run()

/** Rows as JSON; flags a capped result so the model doesn't total a truncated set. */
function formatRows(data: unknown): string {
  const rows = Array.isArray(data) ? data : [];
  const json = JSON.stringify(rows);
  if (rows.length < ROW_CAP) return json;
  return `${json}\n(Note: result truncated at ${ROW_CAP} rows — any totals computed from these ` +
    'rows would be wrong. Re-query with COUNT/SUM/GROUP BY in SQL.)';
}

async function runQuery(client: ServiceClient, userId: string, query: unknown): Promise<string> {
  const refusal = checkOrionSql(query);
  if (refusal) {
    return `Error: query refused (${refusal}). Query only trades, calendars, notes and ` +
      'economic_events.';
  }
  const { data, error } = await client.rpc('orion_run_sql', {
    p_user_id: userId,
    p_sql: query as string,
  });
  if (error) {
    log('Orion execute_sql failed', 'warn', { code: error.code, message: error.message });
    return errorResult(error);
  }
  return formatRows(data);
}

async function listTables(client: ServiceClient): Promise<string> {
  const { data, error } = await client.rpc('orion_list_tables');
  if (error) {
    log('Orion list_tables failed', 'warn', { code: error.code, message: error.message });
    return errorResult(error);
  }
  return JSON.stringify(data ?? []);
}

/** Execute execute_sql / list_tables for `userId`. Caller checks ORION_SQL_TOOL_NAMES. */
export function executeOrionSqlTool(
  name: string,
  args: Record<string, unknown>,
  userId: string,
  client: ServiceClient,
): Promise<string> {
  if (name === 'list_tables') return listTables(client);
  return runQuery(client, userId, args.query);
}
