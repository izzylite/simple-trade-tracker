/**
 * Pure helpers for send-invite-email: caller auth, input validation, invite
 * lookup, and HTML rendering. Kept out of index.ts (which calls Deno.serve on
 * import) so they can be unit-tested.
 */
import { constantTimeEquals } from '../_shared/crypto.ts';

/** Mirrors the invite_links.code CHECK constraint (036_create_invite_links_table.sql). */
const INVITE_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Deliberately conservative: one @, no whitespace/control chars/HTML metachars,
// a dot in the domain. Resend does its own RFC validation downstream.
const EMAIL_RE = /^[^\s@<>"'`,;:()\[\]\\]+@[^\s@<>"'`,;:()\[\]\\]+\.[A-Za-z]{2,}$/;
const MAX_EMAIL_LENGTH = 254;

export interface InviteRow {
  code: string;
  is_active: boolean | null;
  expires_at: string | null;
  uses_remaining: number | null;
  max_uses: number | null;
}

/**
 * Service-role only: Bearer token must equal SUPABASE_SERVICE_ROLE_KEY
 * (constant-time). Same semantics as ai-trading-agent/callerAuth.ts
 * `kind: 'service'`. User JWTs and anon keys are rejected.
 */
export function isServiceRoleCaller(req: Request, serviceKey: string | undefined): boolean {
  if (!serviceKey) return false;
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return false;
  return constantTimeEquals(authHeader.slice(7), serviceKey);
}

export function isValidEmail(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length <= MAX_EMAIL_LENGTH &&
    EMAIL_RE.test(value);
}

export function isValidInviteCode(value: unknown): value is string {
  return typeof value === 'string' && INVITE_CODE_RE.test(value);
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Why an invite row can't be sent, or null when it is usable right now. */
export function inviteUnusableReason(row: InviteRow | null, now = new Date()): string | null {
  if (!row) return 'not_found';
  if (row.is_active !== true) return 'inactive';
  if (row.expires_at && new Date(row.expires_at) <= now) return 'expired';
  if (row.uses_remaining !== null && row.uses_remaining <= 0) return 'exhausted';
  return null;
}

/** Usage/expiry sentence derived from the DB row (never from caller input). */
export function buildExpiryText(row: Pick<InviteRow, 'max_uses' | 'expires_at'>): string {
  let text = 'can be used ';
  if (row.max_uses && row.max_uses > 0) {
    text += row.max_uses === 1 ? 'once' : `up to ${row.max_uses} times`;
  } else {
    text += 'unlimited times';
  }
  if (row.expires_at) {
    const date = new Date(row.expires_at).toLocaleDateString('en-US', {
      year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
    });
    text += ` and expires on ${date}`;
  } else {
    text += ' and never expires';
  }
  return `${text}.`;
}

const CHECK_BADGE =
  'display: inline-block; background: #e3f2fd; color: #1976d2; width: 28px; height: 28px; ' +
  'border-radius: 50%; text-align: center; line-height: 28px; font-weight: bold; ' +
  'margin-right: 10px; vertical-align: middle;';
const FEATURE_TEXT = 'color: #666666; font-size: 15px; line-height: 1.6; vertical-align: middle;';
const FEATURES: Array<[string, string]> = [
  ['Trading Journal', 'Document every trade with detailed notes'],
  ['Performance Analytics', 'Track your progress with advanced charts'],
  ['Economic Calendar', 'Stay updated with market events'],
  ['AI Trading Assistant', 'Get intelligent insights powered by AI'],
  ['Risk Management', 'Calculate and track your risk per trade'],
];

function renderFeatures(): string {
  return FEATURES.map(([title, desc], i) => `
            <div style="${i < FEATURES.length - 1 ? 'margin-bottom: 15px;' : ''}">
              <div style="${CHECK_BADGE}">✓</div>
              <span style="${FEATURE_TEXT}"><strong>${title}</strong> - ${desc}</span>
            </div>`).join('');
}

/**
 * Render the invite email. Every interpolated value is HTML-escaped; the
 * invite code is additionally URL-encoded inside the link's query string.
 */
export function buildInviteEmailHtml(args: {
  inviteCode: string;
  appUrl: string;
  expiryText: string;
}): string {
  const code = escapeHtml(args.inviteCode);
  const appUrl = escapeHtml(args.appUrl);
  const acceptHref = escapeHtml(`${args.appUrl}?invite=${encodeURIComponent(args.inviteCode)}`);
  const expiryText = escapeHtml(args.expiryText);

  return `
      <!-- User Invite Template for JournoTrades -->
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff;">
        <div style="background: linear-gradient(135deg, #1976d2 0%, #9c27b0 100%); padding: 40px 20px; text-align: center;">
          <img
            src="https://gwubzauelilziaqnsfac.supabase.co/storage/v1/object/public/app-resources/Icons/android-chrome-512x512.png"
            alt="JournoTrades"
            style="width: 80px; height: 80px; border-radius: 20px; margin: 0 auto 20px; display: block; box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);"
          />
          <h1 style="color: #ffffff; margin: 0; font-size: 28px; font-weight: 700;">You're Invited to JournoTrades!</h1>
        </div>

        <div style="padding: 40px 30px; background: #f5f5f5;">
          <h2 style="color: #333333; margin-top: 0; font-size: 22px; font-weight: 600;">Join the Trading Community</h2>

          <p style="color: #666666; line-height: 1.6; font-size: 16px; margin: 20px 0;">
            You've been invited to join <strong>JournoTrades</strong> - the professional trading journal that helps traders track, analyze, and improve their performance.
          </p>

          <div style="background: #ffffff; border: 2px dashed #1976d2; border-radius: 8px; padding: 20px; margin: 30px 0; text-align: center;">
            <p style="color: #666666; font-size: 14px; margin: 0 0 10px 0;">Your Invite Code</p>
            <p style="color: #1976d2; font-size: 32px; font-weight: 700; letter-spacing: 2px; margin: 0; font-family: 'Courier New', monospace;">
              ${code}
            </p>
          </div>

          <div style="background: #ffffff; border-radius: 8px; padding: 25px; margin: 30px 0;">
            <h3 style="color: #333333; font-size: 18px; font-weight: 600; margin: 0 0 20px 0;">What you'll get:</h3>
${renderFeatures()}
          </div>

          <div style="text-align: center; margin: 30px 0;">
            <a
              href="${acceptHref}"
              style="background: #1976d2; color: #ffffff; padding: 14px 32px; text-decoration: none; border-radius: 8px; display: inline-block; font-weight: 600; font-size: 16px; box-shadow: 0 4px 12px rgba(25, 118, 210, 0.3);"
            >
              Accept Invitation
            </a>
          </div>

          <p style="color: #999999; font-size: 14px; line-height: 1.6; margin: 30px 0; text-align: center;">
            Or visit <strong style="color: #666666;">${appUrl}</strong> and enter your invite code when signing up
          </p>

          <hr style="border: none; border-top: 1px solid #dddddd; margin: 30px 0;">

          <div style="background: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0; border-radius: 4px;">
            <p style="color: #856404; font-size: 14px; margin: 0; line-height: 1.6;">
              <strong>Note:</strong> This invite code ${expiryText}
            </p>
          </div>

          <p style="color: #666666; font-size: 15px; margin: 20px 0 0 0;">
            Welcome aboard!<br>
            <strong>The JournoTrades Team</strong>
          </p>
        </div>

        <div style="background: #e0e0e0; padding: 20px; text-align: center;">
          <p style="color: #666666; font-size: 12px; margin: 0;">
            © 2024 JournoTrades. All rights reserved.
          </p>
        </div>
      </div>
    `;
}
