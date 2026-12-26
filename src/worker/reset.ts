import type { Context } from 'hono';
import { ADMIN_ID, isHosted } from './auth';
import type { AppEnv, Env } from './env';
import { hashPassword, signToken, verifyToken } from './lib/crypto';
import { cleanEmail, validEmail } from './people';
import { emailConfigured, sendEmail } from './reports';

/**
 * "Forgot your password?" for email + password accounts. The link carries a signed token, so nothing is stored.
 * The token is signed with SESSION_SECRET plus the account's current password hash: once the password changes
 * (through this link or any other way), every earlier link stops working.
 * The self-hosted admin is left out: their login may come from ADMIN_PASSWORD, which is changed in Cloudflare.
 */
export const RESET_MS = 60 * 60_000;
/** Links one account can be sent per 15 minutes, so the form can't be used to flood someone's inbox. */
const MAX_EMAILS = 3;
const EMAILS_MS = 15 * 60_000; // login_failures rows are cleared after 15 minutes (tooManyAttempts)

/** PUBLIC_URL is required: the link must never be built from the request's own Host header. */
export const resetAvailable = (env: Env) => !isHosted(env) && emailConfigured(env) && !!env.PUBLIC_URL && !!env.SESSION_SECRET;

const key = (secret: string, hash: string) => `${secret}:reset:${hash}`;

export const resetToken = (secret: string, userId: string, hash: string, now = Date.now()) => signToken(key(secret, hash), `reset:${userId}:${now + RESET_MS}`);

/** The account id a token claims to be for. Not proof of anything until resetTokenOk has checked it. */
export const resetUserId = (token: string) => /^reset:([\w-]+):\d+\./.exec(token)?.[1] ?? null;

export async function resetTokenOk(secret: string, token: string, hash: string, now = Date.now()) {
  const value = await verifyToken(key(secret, hash), token);
  return !!value && Number(value.split(':')[2]) > now;
}

interface Account {
  id: string;
  email: string;
  password_hash: string;
}

async function sendLink(env: Env, email: string) {
  const user = await env.DB.prepare('SELECT id, email, password_hash FROM users WHERE email = ? AND id != ? AND password_hash IS NOT NULL')
    .bind(email, ADMIN_ID)
    .first<Account>();
  if (!user) return;
  // Counted in the same table as failed logins, under the account instead of an IP.
  const bucket = `reset:${user.id}`;
  const now = Date.now();
  const [, , sent] = await env.DB.batch([
    env.DB.prepare('DELETE FROM login_failures WHERE ip = ? AND ts < ?').bind(bucket, now - EMAILS_MS),
    env.DB.prepare('INSERT INTO login_failures (ip, ts) VALUES (?, ?)').bind(bucket, now),
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ?').bind(bucket),
  ]);
  if (((sent.results[0] as { n: number } | undefined)?.n ?? 0) > MAX_EMAILS) return;
  // After the #, so the token isn't sent to the server when the page loads and stays out of its logs.
  const link = `${env.PUBLIC_URL!.replace(/\/+$/, '')}/reset#${encodeURIComponent(await resetToken(env.SESSION_SECRET, user.id, user.password_hash, now))}`;
  await sendEmail(env, user.email, resetEmail(link), null);
}

export function resetEmail(link: string) {
  const ignore = "If you didn't ask for this, you can ignore this email. Your password stays the same.";
  return {
    subject: 'Reset your Minilytics password',
    text: `Choose a new password for your Minilytics login:\n\n${link}\n\nThe link works once, for an hour.\n\n${ignore}`,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:32px 12px;background:#f5f5f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e7e5e4;border-radius:16px;padding:28px">
<h1 style="font-size:20px;margin:0 0 12px">Reset your password</h1>
<p style="font-size:15px;line-height:1.55;margin:0 0 20px">Choose a new password for your Minilytics login. The link works once, for an hour.</p>
<a href="${link}" style="display:inline-block;background:#1c1917;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px">Choose a new password</a>
<p style="font-size:13px;line-height:1.55;color:#78716c;margin:20px 0 0">${ignore}</p>
</div></body></html>`,
  };
}

/** Always answers the same, and before looking the account up, so the form doesn't reveal who has a login. */
export async function forgotPassword(c: Context<AppEnv>) {
  if (!resetAvailable(c.env)) return c.json({ error: "Password reset by email isn't set up here. Ask whoever gave you this login." }, 400);
  const b = await c.req.json<{ email?: string }>().catch(() => ({}) as { email?: string });
  const email = cleanEmail(b.email);
  if (!validEmail(email)) return c.json({ error: 'Enter a valid email.' }, 400);
  c.executionCtx.waitUntil(sendLink(c.env, email).catch((e) => console.error('password reset email failed:', e instanceof Error ? e.message : e)));
  return c.json({ ok: true });
}

/** Sets the new password. Returns the account id, or null when the link is wrong, used or expired. */
export async function resetPassword(env: Env, token: string, next: string): Promise<string | null> {
  const id = resetUserId(token);
  if (!id || id === ADMIN_ID) return null;
  const user = await env.DB.prepare('SELECT id, email, password_hash FROM users WHERE id = ? AND password_hash IS NOT NULL').bind(id).first<Account>();
  if (!user || !(await resetTokenOk(env.SESSION_SECRET, token, user.password_hash))) return null;
  // Matching the old hash makes the link single-use even if it's submitted twice at the same moment.
  const r = await env.DB.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ? AND password_hash = ?')
    .bind(await hashPassword(next), Date.now(), user.id, user.password_hash)
    .run();
  return r.meta.changes ? user.id : null;
}
