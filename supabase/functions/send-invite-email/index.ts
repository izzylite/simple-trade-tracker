/**
 * Send Invite Email Edge Function
 *
 * Sends an invite email for an EXISTING, usable invite_links code.
 *
 * AUTH: service-role only. Deployed verify_jwt=false, so the function checks
 * itself that `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` matches
 * (constant-time). User JWTs / anon keys are rejected — otherwise this is an
 * open relay for branded mail to arbitrary addresses. No frontend caller.
 *
 * Request body:
 *   - email: string (required) - Recipient address (format-validated)
 *   - inviteCode: string (required) - Must exist in invite_links, be active,
 *     unexpired and have uses remaining. The email's usage/expiry text is
 *     derived from that row, not from the request.
 *
 * Response: { success, data: { message, emailId } }
 *
 * Example (operator / server-side only):
 *   await fetch(`${SUPABASE_URL}/functions/v1/send-invite-email`, {
 *     method: 'POST',
 *     headers: {
 *       'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
 *       'Content-Type': 'application/json',
 *     },
 *     body: JSON.stringify({ email: 'user@example.com', inviteCode: 'ABC123' }),
 *   });
 */

import {
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
  successResponse,
} from "../_shared/supabase.ts";
import {
  buildExpiryText,
  buildInviteEmailHtml,
  type InviteRow,
  inviteUnusableReason,
  isServiceRoleCaller,
  isValidEmail,
  isValidInviteCode,
} from "./inviteEmail.ts";

interface SendInviteEmailRequest {
  email?: unknown;
  inviteCode?: unknown;
}

// Get app URL from environment or default to production
const APP_URL = Deno.env.get("APP_URL") || "https://journotrades.com/";

async function loadInvite(code: string): Promise<InviteRow | null> {
  const { data, error } = await createServiceClient()
    .from("invite_links")
    .select("code, is_active, expires_at, uses_remaining, max_uses")
    .eq("code", code)
    .maybeSingle();
  if (error) throw new Error(`invite lookup failed: ${error.message}`);
  return data as InviteRow | null;
}

async function sendViaResend(apiKey: string, to: string, html: string): Promise<Response> {
  return await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "JournoTrades <noreply@journotrades.com>",
      to: [to],
      subject: "You're Invited to Join JournoTrades!",
      html,
    }),
  });
}

Deno.serve(async (req: Request) => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  // Service-role only, checked before parsing anything.
  if (!isServiceRoleCaller(req, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))) {
    log("send-invite-email rejected: caller is not service-role", "warn");
    return errorResponse("Unauthorized", 401);
  }

  try {
    const payload = await parseJsonBody<SendInviteEmailRequest>(req);
    const email = typeof payload?.email === "string" ? payload.email.trim() : payload?.email;
    const inviteCode = typeof payload?.inviteCode === "string"
      ? payload.inviteCode.trim()
      : payload?.inviteCode;

    if (!isValidEmail(email)) return errorResponse("Invalid or missing email", 400);
    if (!isValidInviteCode(inviteCode)) return errorResponse("Invalid or missing inviteCode", 400);

    const invite = await loadInvite(inviteCode);
    const unusable = inviteUnusableReason(invite);
    if (unusable || !invite) {
      log("send-invite-email rejected: invite not usable", "warn", { inviteCode, reason: unusable });
      return errorResponse(`Invite code is not usable (${unusable})`, 400);
    }

    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    if (!resendApiKey) {
      log("RESEND_API_KEY not configured", "error");
      return errorResponse("Email service not configured", 500);
    }

    const html = buildInviteEmailHtml({
      inviteCode: invite.code,
      appUrl: APP_URL,
      expiryText: buildExpiryText(invite),
    });
    const emailResponse = await sendViaResend(resendApiKey, email, html);
    if (!emailResponse.ok) {
      log("Failed to send email via Resend", "error", { error: await emailResponse.text() });
      return errorResponse("Failed to send email", 500);
    }

    const emailData = await emailResponse.json();
    log("Invite email sent successfully", "info", { inviteCode, emailId: emailData.id });
    return successResponse({
      success: true,
      message: "Invite email sent successfully",
      emailId: emailData.id,
    });
  } catch (error) {
    log("Unexpected error in send-invite-email", "error", error);
    return errorResponse("An unexpected error occurred", 500);
  }
});
