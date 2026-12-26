import type { Context } from 'hono';
import { forgetSite, type AppEnv, type Site } from './env';
import { randomId } from './lib/crypto';
import type { BreakdownRow, overview } from './stats';

/** The dashboard sends the key from a /share/<key> page in this header. */
export const SHARE_HEADER = 'X-Share-Key';

/** What a share link without details may load: totals only, nothing about one reader or one payment. */
export const LIMITED_READS = /^\/api\/sites\/[\w-]+(\/(overview|breakdown|funnels(\/[\w-]+\/stats)?))?\/?$/;

export async function siteByShareKey(db: D1Database, key: string): Promise<Site | null> {
  if (!/^[a-z0-9]{32}$/.test(key)) return null;
  return db.prepare('SELECT * FROM sites WHERE share_key = ?').bind(key).first<Site>();
}

type Overview = Awaited<ReturnType<typeof overview>>;
const NO_REVENUE = { revenue: 0, renewals: 0, unattributed: 0, payments: 0, customers: 0, conversionRate: 0, revenuePerVisitor: 0 };

export function overviewWithoutRevenue(o: Overview): Overview {
  return {
    ...o,
    current: { ...o.current, ...NO_REVENUE },
    previous: { ...o.previous, ...NO_REVENUE },
    series: o.series.map((s) => ({ ...s, revenue: 0, renewals: 0, payments: 0 })),
  };
}

/** Rows without visitors are there only because they made money, so they go too. */
export const breakdownWithoutRevenue = (rows: BreakdownRow[]): BreakdownRow[] =>
  rows.filter((r) => r.visitors > 0).map((r) => ({ ...r, revenue: 0, customers: 0 }));

/** Make the site's share link, or replace it: the old one stops working. */
export async function createShareLink(c: Context<AppEnv>) {
  const site = c.get('site');
  const key = randomId(16);
  await c.env.DB.prepare('UPDATE sites SET share_key = ? WHERE id = ?').bind(key, site.id).run();
  forgetSite(site.id);
  return c.json({ share_key: key });
}

/** Turn the link off. The next one starts without details again. */
export async function deleteShareLink(c: Context<AppEnv>) {
  const site = c.get('site');
  await c.env.DB.prepare('UPDATE sites SET share_key = NULL, share_details = 0 WHERE id = ?').bind(site.id).run();
  forgetSite(site.id);
  return c.json({ share_key: null, share_details: 0 });
}
