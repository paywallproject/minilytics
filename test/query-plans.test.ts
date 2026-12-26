import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { firstTouchSessionSql } from '../src/worker/payments';
import * as stats from '../src/worker/stats';

// Vite doesn't know node:sqlite yet, so it's loaded by Node itself.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const db = new DatabaseSync(':memory:');
for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r: any) => r.detail as string);

/** Stands in for D1: runs nothing, remembers every statement. */
function recorder() {
  const seen = new Set<string>();
  const stmt = (sql: string): any => {
    seen.add(sql);
    return { bind: () => stmt(sql), all: async () => ({ results: [] }), first: async () => null };
  };
  return { seen, prepare: stmt, batch: async (l: unknown[]) => l.map(() => ({ results: [{ n: 0 }] })) };
}

async function dashboardQueries() {
  const rec = recorder();
  const d1 = rec as any;
  const site = { id: 'a', currency: 'USD', timezone: 'UTC' } as any;
  const range = { from: 1e12, to: 1e12 + 86_400_000, granularity: 'day' } as any;
  for (const filters of [{}, { channel: 'Email' }, { page: '/x' }, { goal: 'signup' }] as stats.Filters[]) {
    const ctx: stats.Ctx = { db: d1, site, range, filters, offset: 0, imp: null };
    await stats.overview(ctx);
    for (const dim of ['channel', 'source', 'city', 'browser', 'page', 'goal', 'exit_link']) await stats.breakdown(ctx, dim);
    await stats.customers(ctx);
    await stats.visitors(ctx);
    await stats.funnel(ctx, [{ type: 'page', value: '/a*' }, { type: 'goal', value: 'signup' }]);
  }
  await stats.realtime(d1, site);
  await stats.visitorProfile(d1, site, 'v');
  return [...rec.seen];
}

describe('query plans', () => {
  it('no dashboard query reads a whole site to look something up', async () => {
    const queries = await dashboardQueries();
    expect(queries.length).toBeGreaterThan(50);
    const bad: string[] = [];
    for (const sql of queries) {
      for (const step of plan(sql)) {
        // A search by site alone (or site + type, or site up to a date) walks the site's whole history.
        const whole =
          /\((site_id=\?|site_id=\? AND type=\?|site_id=\? AND (started_at|ts)<\?)\)/.test(step) || /^SCAN (sessions|events|visitors|payments|s|e|v|p)\b/.test(step);
        if (whole) bad.push(`${step}\n  ${sql.replace(/\s+/g, ' ').slice(0, 200)}`);
      }
    }
    expect(bad).toEqual([]);
  });
  it('finds the visit that gets credit for a payment by visitor', () => {
    expect(plan(firstTouchSessionSql())[0]).toContain('sessions_visitor (site_id=? AND visitor_id=?)');
  });
});
