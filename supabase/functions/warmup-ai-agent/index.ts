/**
 * Warmup AI Agent Edge Function
 * Cron job that pings the ai-trading-agent function every 4 minutes to prevent cold starts
 *
 * Invoked by the pg_cron job `warmup-ai-agent` (20251029204453_setup_ai_warmup_cron.sql),
 * which sends no Authorization header — so this function is pinned
 * verify_jwt=false in config.toml. It is intentionally unauthenticated: it does
 * nothing but send an `X-Warmup: true` ping, which ai-trading-agent answers
 * before reading the body or touching data/LLMs (and that short-circuit is
 * itself reachable directly, so a secret here would add no protection).
 *
 * ai-trading-agent is also verify_jwt=false (it authenticates every data path in
 * code via callerAuth.ts / the backfill dispatcher secret), so no bearer is sent.
 * The legacy anon-JWT WARMUP_BEARER_KEY is gone: legacy JWT keys are disabled.
 */

import { corsHeaders, handleCors, log } from '../_shared/supabase.ts';

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify({ ...body, timestamp: new Date().toISOString() }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    if (!supabaseUrl) {
      throw new Error('SUPABASE_URL environment variable not configured');
    }

    log('Starting warmup ping to ai-trading-agent', 'info');
    const warmupResponse = await fetch(`${supabaseUrl}/functions/v1/ai-trading-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Warmup': 'true' },
      body: JSON.stringify({}),
    });

    if (!warmupResponse.ok) {
      const errorText = (await warmupResponse.text()).slice(0, 500);
      // Greppable marker: a non-2xx here means every warmup is failing (e.g. the
      // gateway re-enabled verify_jwt on ai-trading-agent after a redeploy).
      log(`WARMUP_AI_AGENT_FAILED: ai-trading-agent returned ${warmupResponse.status} - ${errorText}`, 'error');
      return jsonResponse(
        { success: false, error: `Warmup failed: ${warmupResponse.status}`, details: errorText },
        502,
      );
    }

    const warmupData = await warmupResponse.json();
    log('Warmup successful', 'info');
    return jsonResponse(
      { success: true, message: 'AI agent warmed up successfully', agentResponse: warmupData },
      200,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error occurred';
    log(`WARMUP_AI_AGENT_FAILED: ${message}`, 'error', error);
    return jsonResponse({ success: false, error: message }, 500);
  }
});
