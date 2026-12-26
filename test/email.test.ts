import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/worker/env';
import { emailConfigured, sendEmail } from '../src/worker/reports';

const env = { REPORT_FROM: 'Analytics <reports@example.com>', POSTSHIBA_API_KEY: 'key', POSTSHIBA_CLUSTER_ID: 'abc' } as Env;
const mail = { subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' };
const answer = (status: number, body: string) => {
  const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status }));
  vi.stubGlobal('fetch', f);
  return f;
};
afterEach(() => vi.unstubAllGlobals());

describe('sending with PostShiba', () => {
  it('needs a sender and either service', () => {
    expect(emailConfigured(env)).toBe(true);
    expect(emailConfigured({ ...env, REPORT_FROM: undefined })).toBe(false);
    expect(emailConfigured({ ...env, POSTSHIBA_API_KEY: undefined })).toBe(false);
    expect(emailConfigured({ REPORT_FROM: 'x@example.com', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b', SES_REGION: 'us-east-1' } as Env)).toBe(true);
  });
  it('posts the email, on the chosen cluster, with our own unsubscribe link', async () => {
    const f = answer(201, '{"queued":true}');
    await sendEmail(env, 'a@example.com', mail, 'https://m.example/unsub');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://app.postshiba.com/api/v1/emails');
    expect(init.headers).toMatchObject({ authorization: 'Bearer key', 'x-capsule-cluster-id': 'abc' });
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'Analytics <reports@example.com>',
      to: ['a@example.com'],
      ...mail,
      headers: { 'List-Unsubscribe': '<https://m.example/unsub>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
  });
  it('adds no headers without an unsubscribe link, and reports a refusal without the key', async () => {
    const f = answer(403, '{"error":"domain_unverified"}');
    await expect(sendEmail(env, 'a@example.com', mail, null)).rejects.toThrow('PostShiba 403: {"error":"domain_unverified"}');
    expect(JSON.parse(f.mock.calls[0][1].body as string)).not.toHaveProperty('headers');
  });
});
