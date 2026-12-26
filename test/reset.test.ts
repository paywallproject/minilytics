import { describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import { signToken } from '../src/worker/lib/crypto';
import { RESET_MS, resetAvailable, resetToken, resetTokenOk, resetUserId } from '../src/worker/reset';

const SECRET = 'test-secret';
const HASH = 'pbkdf2$1$c2FsdA==$aGFzaA==';
const NOW = Date.UTC(2026, 11, 26);

describe('password reset links', () => {
  it('work for their account until they expire', async () => {
    const token = await resetToken(SECRET, 'u1', HASH, NOW);
    expect(resetUserId(token)).toBe('u1');
    expect(await resetTokenOk(SECRET, token, HASH, NOW + RESET_MS - 1)).toBe(true);
    expect(await resetTokenOk(SECRET, token, HASH, NOW + RESET_MS)).toBe(false);
  });
  it('stop working once the password has changed', async () => {
    const token = await resetToken(SECRET, 'u1', HASH, NOW);
    expect(await resetTokenOk(SECRET, token, 'pbkdf2$1$b3RoZXI=$b3RoZXI=', NOW)).toBe(false);
  });
  it("can't be moved to another account, extended or made from another signed value", async () => {
    const token = await resetToken(SECRET, 'u1', HASH, NOW);
    expect(await resetTokenOk(SECRET, token.replace('u1', 'u2'), HASH, NOW)).toBe(false);
    expect(await resetTokenOk(SECRET, token.replace(String(NOW + RESET_MS), String(NOW + 2 * RESET_MS)), HASH, NOW)).toBe(false);
    expect(await resetTokenOk(SECRET, await signToken(SECRET, `reset:u1:${NOW + RESET_MS}`), HASH, NOW)).toBe(false);
    expect(resetUserId('nonsense')).toBeNull();
  });
  it('are only offered when email and the public address are set up', () => {
    const env = { SESSION_SECRET: 's', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b', SES_REGION: 'us-east-1', REPORT_FROM: 'x@example.com', PUBLIC_URL: 'https://m.example' } as Env;
    expect(resetAvailable(env)).toBe(true);
    expect(resetAvailable({ ...env, PUBLIC_URL: undefined })).toBe(false);
    expect(resetAvailable({ ...env, REPORT_FROM: undefined })).toBe(false);
    expect(resetAvailable({ ...env, GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' })).toBe(false);
  });
});
