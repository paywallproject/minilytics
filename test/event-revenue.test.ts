import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { eventRevenue, type Filters } from '../src/worker/stats';

// Vite doesn't know node:sqlite yet, so it's loaded by Node itself.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const db = new DatabaseSync(':memory:');
for (const f of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));

const session = db.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, 0, 'x', ?)`);
const event = db.prepare('INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, ?, ?, ?, ?, ?, ?)');
const pay = db.prepare(`INSERT INTO payments (id, site_id, provider, ts, amount, currency, visitor_id) VALUES (?, ?, 'x', ?, ?, 'USD', ?)`);
session.run('a', 's1', 'v1', 100, 'Email');
session.run('a', 's2', 'v2', 100, 'Direct');
session.run('a', 's3', 'v3', 100, 'Direct');
session.run('b', 's4', 'v1', 100, 'Direct');
event.run('a', 's1', 'v1', 110, 'pageview', null, '/x');
event.run('a', 's1', 'v1', 111, 'pageview', null, '/x'); // twice: still one customer
event.run('a', 's1', 'v1', 112, 'goal', 'signup', '/x');
event.run('a', 's2', 'v2', 113, 'pageview', null, '/x');
event.run('a', 's2', 'v2', 114, 'pageview', null, '/y');
event.run('a', 's2', 'v2', 999, 'pageview', null, '/late'); // after the period
event.run('a', 's3', 'v3', 115, 'pageview', null, '/never-paid');
event.run('b', 's4', 'v1', 116, 'pageview', null, '/other-site');
pay.run('p1', 'a', 150, 500, 'v1');
pay.run('p2', 'a', 151, 200, 'v1');
pay.run('p3', 'a', 152, 1000, 'v2');

function query(col: 'path' | 'name', type: string, filters: Filters = {}) {
  let sql = '';
  let args: any[] = [];
  const fake = { prepare: (s: string) => ((sql = s), { bind: (...a: any[]) => (args = a) }) };
  eventRevenue({ db: fake as any, site: { id: 'a' } as any, range: { from: 0, to: 500 } as any, filters }, col, type);
  return {
    rows: db.prepare(`${sql} ORDER BY label`).all(...args).map((r: any) => ({ ...r })),
    plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r: any) => r.detail).join('\n'),
  };
}

describe('revenue per page and goal', () => {
  it('credits each page once per customer, within the site and period', () => {
    expect(query('path', 'pageview').rows).toEqual([
      { label: '/x', revenue: 1700, customers: 2 },
      { label: '/y', revenue: 1000, customers: 1 },
    ]);
    expect(query('name', 'goal').rows).toEqual([{ label: 'signup', revenue: 700, customers: 1 }]);
  });
  it('follows the dashboard filters', () => {
    expect(query('path', 'pageview', { channel: 'Email' }).rows).toEqual([{ label: '/x', revenue: 700, customers: 1 }]);
    expect(query('path', 'pageview', { page: '/y' }).rows.map((r: any) => r.label)).toEqual(['/x', '/y']);
  });
  it('reads events from the index alone, and never rereads the payers for each one', () => {
    const { plan } = query('path', 'pageview');
    expect(plan).toContain('e USING COVERING INDEX events_site_type_time');
    expect(plan).toMatch(/SEARCH payers USING AUTOMATIC/);
    expect(plan).not.toMatch(/SCAN payers/);
  });
  it('with filters, walks only the payers\' own sessions and events', () => {
    const { plan } = query('path', 'pageview', { channel: 'Email' });
    expect(plan).toContain('s USING INDEX sessions_visitor (site_id=? AND visitor_id=?)');
    expect(plan).toContain('e USING INDEX events_session (site_id=? AND session_id=?)');
  });
});
