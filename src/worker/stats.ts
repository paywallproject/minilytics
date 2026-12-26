import type { Context } from 'hono';
import type { AppEnv, Site } from './env';
import { importedBreakdown, importedBucketSql, importedDays, importedTotals, importedTotalsStmt, loadImport, type ImportedTotals, type SiteImport } from './imports';
import { bucketLabels, bucketSql, parseDay, resolveRange, tzOffset, type Range } from './lib/time';
import { currencyDecimals } from './payments';

/** Filters that live on the session row (clicking a row in the dashboard adds one of these). */
const SESSION_FILTERS = [
  'channel',
  'source',
  'referrer_domain',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'ref',
  'country',
  'region',
  'city',
  'browser',
  'os',
  'device',
  'entry_page',
  'exit_page',
  'hostname',
] as const;

export type Filters = Partial<Record<(typeof SESSION_FILTERS)[number] | 'page' | 'goal', string>>;

export function parseFilters(raw: string | undefined): Filters {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    const out: Filters = {};
    for (const k of [...SESSION_FILTERS, 'page', 'goal'] as const) {
      if (typeof obj[k] === 'string') out[k] = obj[k].slice(0, 500);
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * SQL + params restricting sessions `s` by the dashboard filters (not by time).
 *
 * Lookups of one visitor's sessions, or one session's events, name their index (INDEXED BY) here and below. D1 keeps no
 * statistics, so SQLite can't tell that a visitor has a few sessions and a site has 100,000s, and picks the wrong one.
 */
function filterSql(f: Filters): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const k of SESSION_FILTERS) {
    const v = f[k];
    if (v === undefined) continue;
    if (v === '') parts.push(`s.${k} IS NULL`);
    else {
      parts.push(`s.${k} = ?`);
      params.push(v);
    }
  }
  if (f.page) {
    parts.push(`EXISTS (SELECT 1 FROM events fe INDEXED BY events_session WHERE fe.site_id = s.site_id AND fe.session_id = s.id AND fe.type = 'pageview' AND fe.path = ?)`);
    params.push(f.page);
  }
  if (f.goal) {
    parts.push(`EXISTS (SELECT 1 FROM events fe INDEXED BY events_session WHERE fe.site_id = s.site_id AND fe.session_id = s.id AND fe.type = 'goal' AND fe.name = ?)`);
    params.push(f.goal);
  }
  return { sql: parts.length ? ' AND ' + parts.join(' AND ') : '', params };
}

const hasFilters = (f: Filters) => Object.keys(f).length > 0;

export interface Ctx {
  db: D1Database;
  site: Site;
  range: Range;
  filters: Filters;
  offset: number;
  /** Imported history (Plausible), or null. */
  imp: SiteImport | null;
}

export async function makeCtx(c: Context<AppEnv>): Promise<Ctx> {
  return ctxFor(c.env.DB, c.get('site'), c.req.query());
}

/** The same, outside a request (scheduled reports): `q` is what the dashboard would put in the query string. */
export async function ctxFor(db: D1Database, site: Site, q: Record<string, string>): Promise<Ctx> {
  const c = { env: { DB: db } };
  const imp = await loadImport(c.env.DB, site);
  // "All time" starts with the imported history when there is one.
  const importStart = imp ? (parseDay(imp.dateFrom, site.timezone) ?? site.created_at) : site.created_at;
  const range = resolveRange(q, site.timezone, Math.min(site.created_at, importStart));
  return { db: c.env.DB, site, range, filters: parseFilters(q.filters), offset: tzOffset(site.timezone, range.to), imp };
}

/**
 * Imported data is daily totals per dimension, so it can't be cut by a filter ("Google visitors in Ohio").
 * With filters on, reports show Minilytics' own data only.
 */
const usableImport = (ctx: Ctx) => (hasFilters(ctx.filters) ? null : ctx.imp);

function sessionsWhere(ctx: Ctx, from = ctx.range.from, to = ctx.range.to) {
  const f = filterSql(ctx.filters);
  return {
    sql: `s.site_id = ? AND s.started_at >= ? AND s.started_at < ?${f.sql}`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

/** Payments in the period; with filters, only those credited to a matching visit. */
function paymentsFrom(ctx: Ctx, from = ctx.range.from, to = ctx.range.to) {
  if (!hasFilters(ctx.filters)) {
    return { sql: `payments p WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?`, params: [ctx.site.id, from, to] };
  }
  const f = filterSql(ctx.filters);
  return {
    sql: `payments p JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id
          WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

const KPI_SQL = (where: string) => `
  SELECT COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, COALESCE(SUM(s.pageviews), 0) AS pageviews,
         COALESCE(SUM(CASE WHEN s.pageviews <= 1 AND s.goals = 0 THEN 1 ELSE 0 END), 0) AS bounces,
         COALESCE(SUM(s.duration), 0) AS duration
  FROM sessions s WHERE ${where}`;

const REVENUE_SQL = (from: string) => `
  SELECT COALESCE(SUM(p.amount), 0) AS revenue,
         COUNT(DISTINCT CASE WHEN p.kind = 'payment' AND p.renewal = 0 THEN COALESCE(p.visitor_id, p.id) END) AS customers,
         COALESCE(SUM(CASE WHEN p.kind = 'payment' THEN 1 ELSE 0 END), 0) AS payments,
         COALESCE(SUM(CASE WHEN p.kind = 'payment' AND p.renewal = 1 THEN p.amount ELSE 0 END), 0) AS renewals,
         COALESCE(SUM(CASE WHEN p.session_id IS NULL THEN p.amount ELSE 0 END), 0) AS unattributed
  FROM ${from}`;

interface KpiRow {
  visitors: number;
  sessions: number;
  pageviews: number;
  bounces: number;
  duration: number;
}
interface RevRow {
  revenue: number;
  customers: number;
  payments: number;
  renewals: number;
  unattributed: number;
}

/** Minilytics' own numbers plus imported ones for the same period. Visitors are summed per day, so a person
 *  who came on two imported days counts twice: the closest an aggregate export allows. */
function withImported(k: KpiRow, i: ImportedTotals): KpiRow {
  return {
    visitors: k.visitors + i.visitors,
    sessions: k.sessions + i.sessions,
    pageviews: k.pageviews + i.pageviews,
    bounces: k.bounces + i.bounces,
    duration: k.duration + i.duration,
  };
}

function kpis(k: KpiRow, r: RevRow) {
  return {
    visitors: k.visitors,
    sessions: k.sessions,
    pageviews: k.pageviews,
    bounceRate: k.sessions ? k.bounces / k.sessions : 0,
    avgDuration: k.sessions ? Math.round(k.duration / k.sessions) : 0,
    revenue: r.revenue,
    /** Automatic subscription renewals: part of revenue, but no visit made them happen. */
    renewals: r.renewals,
    /** Revenue that isn't linked to any visit, so no channel, page or country gets it. */
    unattributed: r.unattributed,
    payments: r.payments,
    customers: r.customers,
    conversionRate: k.visitors ? r.customers / k.visitors : 0,
    revenuePerVisitor: k.visitors ? r.revenue / k.visitors : 0,
  };
}

/** Top numbers + chart. */
export async function overview(ctx: Ctx) {
  const { db, range, site } = ctx;
  const prevFrom = range.from - (range.to - range.from);
  const cur = sessionsWhere(ctx);
  const prev = sessionsWhere(ctx, prevFrom, range.from);
  const curPay = paymentsFrom(ctx);
  const prevPay = paymentsFrom(ctx, prevFrom, range.from);
  const sb = bucketSql('s.started_at', range.granularity, ctx.offset);
  const pb = bucketSql('p.ts', range.granularity, ctx.offset);
  const now = Date.now();
  const imp = usableImport(ctx);
  const tz = site.timezone;
  const prevRange = { from: prevFrom, to: range.from };
  const optional = [
    importedTotalsStmt(db, imp, range, tz),
    importedTotalsStmt(db, imp, prevRange, tz),
    (() => {
      const days = imp && importedDays(imp, range.from, range.to, tz);
      if (!imp || !days) return null;
      return db
        .prepare(
          `SELECT ${importedBucketSql(range.granularity)} AS b, SUM(visitors) AS visitors, SUM(pageviews) AS pageviews
           FROM imported_stats WHERE import_id = ? AND dim = 'total' AND date >= ? AND date <= ? GROUP BY b`,
        )
        .bind(imp.id, days.first, days.last);
    })(),
  ];
  const extra = optional.filter((s): s is D1PreparedStatement => !!s);

  const [k1, k0, r1, r0, online, ts, tr, ...rest] = await db.batch([
    db.prepare(KPI_SQL(cur.sql)).bind(...cur.params),
    db.prepare(KPI_SQL(prev.sql)).bind(...prev.params),
    db.prepare(REVENUE_SQL(curPay.sql)).bind(...curPay.params),
    db.prepare(REVENUE_SQL(prevPay.sql)).bind(...prevPay.params),
    db
      .prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM sessions WHERE site_id = ? AND started_at > ? AND last_seen_at > ?')
      .bind(site.id, now - 6 * 3_600_000, now - 5 * 60_000),
    db
      .prepare(
        `SELECT ${sb} AS b, COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews
         FROM sessions s WHERE ${cur.sql} GROUP BY b`,
      )
      .bind(...cur.params),
    db
      .prepare(
        `SELECT ${pb} AS b, SUM(p.amount) AS revenue, SUM(CASE WHEN p.kind = 'payment' THEN 1 ELSE 0 END) AS payments,
                SUM(CASE WHEN p.kind = 'payment' AND p.renewal = 1 THEN p.amount ELSE 0 END) AS renewals
         FROM ${curPay.sql} GROUP BY b`,
      )
      .bind(...curPay.params),
    ...extra,
  ]);
  let n = 0;
  const [i1, i0, its] = optional.map((s) => (s ? rest[n++] : undefined));

  const visitorsBy = new Map((ts.results as any[]).map((r) => [r.b, { ...r }]));
  for (const r of (its?.results ?? []) as any[]) {
    const v = visitorsBy.get(r.b);
    if (v) {
      v.visitors += r.visitors;
      v.pageviews = (v.pageviews ?? 0) + r.pageviews;
    } else visitorsBy.set(r.b, r);
  }
  const revenueBy = new Map((tr.results as any[]).map((r) => [r.b, r]));
  const labels = bucketLabels(range, ctx.offset);
  const series = labels.map((b) => ({
    bucket: b,
    visitors: visitorsBy.get(b)?.visitors ?? 0,
    pageviews: visitorsBy.get(b)?.pageviews ?? 0,
    revenue: revenueBy.get(b)?.revenue ?? 0,
    renewals: revenueBy.get(b)?.renewals ?? 0,
    payments: revenueBy.get(b)?.payments ?? 0,
  }));

  return {
    range,
    currency: site.currency,
    decimals: currencyDecimals(site.currency),
    current: kpis(withImported(k1.results[0] as KpiRow, importedTotals(i1)), r1.results[0] as RevRow),
    previous: kpis(withImported(k0.results[0] as KpiRow, importedTotals(i0)), r0.results[0] as RevRow),
    imported: importNote(ctx),
    online: (online.results[0] as { n: number }).n,
    series,
  };
}

/** Which imported days the current period includes, so the dashboard can say so. */
function importNote(ctx: Ctx) {
  const days = ctx.imp && importedDays(ctx.imp, ctx.range.from, ctx.range.to, ctx.site.timezone);
  if (!days) return null;
  return { from: days.first, to: days.last, hidden: hasFilters(ctx.filters) };
}

/** Session dimensions, keyed by the name the dashboard asks for. */
const SESSION_DIMS: Record<string, string> = {
  channel: 's.channel',
  source: 's.source',
  campaign: 's.utm_campaign',
  keyword: 's.utm_term',
  utm_source: 's.utm_source',
  utm_medium: 's.utm_medium',
  utm_content: 's.utm_content',
  ref: 's.ref',
  country: 's.country',
  region: 's.region',
  city: 's.city',
  browser: 's.browser',
  os: 's.os',
  device: 's.device',
  entry_page: 's.entry_page',
  exit_page: 's.exit_page',
  hostname: 's.hostname',
  referrer: 's.referrer',
  // Bot checks under evaluation (not shown in the dashboard).
  signals: "COALESCE(s.signals, 'none')",
  engaged: 's.engaged',
  network: 's.network',
  engage_kind: 's.engage_kind',
  // Fingerprint's open-source bot detector, run on a new visit's first page (measuring only).
  botd: "COALESCE(s.botd, 'not run')",
  // Hash of a new visit's browser setup (measuring only; see migration 0027).
  fleet: 's.fleet',
  // Age of the article a new visit landed on (measuring only).
  page_age: `CASE WHEN s.page_age IS NULL THEN 'unknown' WHEN s.page_age < 30 THEN 'under a month' WHEN s.page_age < 365 THEN 'under a year' WHEN s.page_age < 3 * 365 THEN '1-3 years' ELSE '3+ years' END`,
  // How much a new visit's first pages were used (measuring only): separate seconds with a move, scroll, tap or key.
  activity: `CASE WHEN s.act_secs IS NULL THEN 'not measured' WHEN s.act_secs = 0 THEN '0s' WHEN s.act_secs = 1 THEN '1s'
    WHEN s.act_secs <= 3 THEN '2-3s' WHEN s.act_secs <= 7 THEN '4-7s' ELSE '8s+' END`,
  // How soon after the page started loading the first interaction came (scripts tend to be instant or fixed).
  engage_delay: `CASE WHEN s.engage_ms IS NULL THEN NULL WHEN s.engage_ms < 500 THEN 'under 0.5s' WHEN s.engage_ms < 1000 THEN '0.5-1s'
    WHEN s.engage_ms < 2000 THEN '1-2s' WHEN s.engage_ms < 5000 THEN '2-5s' WHEN s.engage_ms < 15000 THEN '5-15s' ELSE '15s+' END`,
};

export interface BreakdownRow {
  label: string | null;
  visitors: number;
  pageviews?: number;
  revenue: number;
  customers: number;
  icon?: string | null;
  extra?: string | null;
}

export async function breakdown(ctx: Ctx, dim: string, limit = 100): Promise<BreakdownRow[]> {
  const lim = Math.max(1, Math.min(500, limit));
  const [own, imported] = await Promise.all([
    ownBreakdown(ctx, dim, lim),
    importedBreakdown(ctx.db, usableImport(ctx), ctx.range, ctx.site.timezone, dim, lim),
  ]);
  return imported.length ? addImported(own, imported, lim) : own;
}

/** Add imported rows into Minilytics' own, by label, and keep the top `lim` by visitors. */
export function addImported(
  own: BreakdownRow[],
  imported: { label: string | null; visitors: number; pageviews: number; extra: string | null }[],
  lim: number,
): BreakdownRow[] {
  const rows = own.map((r) => ({ ...r }));
  const byLabel = new Map(rows.map((r) => [r.label, r]));
  for (const i of imported) {
    const r = byLabel.get(i.label);
    if (r) {
      r.visitors += i.visitors;
      if (r.pageviews !== undefined) r.pageviews += i.pageviews;
      r.extra ??= i.extra;
    } else {
      const row: BreakdownRow = { label: i.label, visitors: i.visitors, pageviews: i.pageviews, revenue: 0, customers: 0, extra: i.extra };
      rows.push(row);
      byLabel.set(i.label, row);
    }
  }
  // Rows that only made money (no visits in the period) stay at the end, as in a normal breakdown.
  const visited = rows.filter((r) => r.visitors > 0).sort((a, b) => b.visitors - a.visitors).slice(0, lim);
  return [...visited, ...rows.filter((r) => r.visitors <= 0)];
}

async function ownBreakdown(ctx: Ctx, dim: string, lim: number): Promise<BreakdownRow[]> {
  const { db } = ctx;

  if (SESSION_DIMS[dim]) {
    const col = SESSION_DIMS[dim];
    const w = sessionsWhere(ctx);
    const pay = paymentsFrom(ctx);
    // Payments need the session columns even without filters.
    const payJoin = hasFilters(ctx.filters)
      ? pay
      : {
          sql: `payments p JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?`,
          params: pay.params,
        };
    const extraCol =
      dim === 'source' ? 'MAX(s.referrer_domain)' : dim === 'region' || dim === 'city' ? 'MAX(s.country)' : 'NULL';
    const [v, r] = await db.batch([
      db
        .prepare(
          `SELECT ${col} AS label, COUNT(DISTINCT s.visitor_id) AS visitors, SUM(s.pageviews) AS pageviews, ${extraCol} AS extra
           FROM sessions s WHERE ${w.sql} GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...w.params),
      db
        .prepare(
          `SELECT ${col} AS label, SUM(p.amount) AS revenue,
                  COUNT(DISTINCT CASE WHEN p.kind = 'payment' THEN COALESCE(p.visitor_id, p.id) END) AS customers
           FROM ${payJoin.sql} GROUP BY label`,
        )
        .bind(...payJoin.params),
    ]);
    return merge(v.results as any[], r.results as any[]);
  }

  if (dim === 'page') {
    const f = filterSql(ctx.filters);
    const join = hasFilters(ctx.filters) ? 'JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id' : '';
    const params = [ctx.site.id, ctx.range.from, ctx.range.to, ...f.params];
    const base = `FROM events e ${join} WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ?${f.sql}`;
    const [v, r] = await db.batch([
      db
        .prepare(
          `SELECT e.path AS label, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews ${base}
           GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...params),
      // Revenue from customers who viewed the page during the period.
      eventRevenue(ctx, 'path', 'pageview'),
    ]);
    return merge(v.results as any[], r.results as any[]);
  }

  if (dim === 'exit_link' || dim === 'goal') {
    const type = dim === 'goal' ? 'goal' : 'outbound';
    const f = filterSql(ctx.filters);
    const join = hasFilters(ctx.filters) ? 'JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id' : '';
    const params = [ctx.site.id, type, ctx.range.from, ctx.range.to, ...f.params];
    const base = `FROM events e ${join} WHERE e.site_id = ? AND e.type = ? AND e.ts >= ? AND e.ts < ?${f.sql}`;
    const [v, r] = await db.batch([
      db
        .prepare(
          `SELECT e.name AS label, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews ${base}
           GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...params),
      eventRevenue(ctx, 'name', type),
    ]);
    return merge(v.results as any[], r.results as any[]);
  }

  throw new Error(`unknown dimension ${dim}`);
}

/**
 * Revenue per page (or goal) from customers who viewed it (or hit it) during the period.
 *
 * The join order (CROSS JOIN) and indexes are pinned: left to choose, SQLite looks up a session for every event of a
 * busy site, or rereads every payer for each one, enough to overload D1.
 */
export function eventRevenue(ctx: Pick<Ctx, 'db' | 'site' | 'range' | 'filters'>, col: 'path' | 'name', type: string) {
  const f = filterSql(ctx.filters);
  const { site, range } = ctx;
  const params = [site.id, range.from, range.to, site.id, type, range.from, range.to, ...f.params];
  // Without filters the events index has everything. With them, the payers' own sessions are walked instead.
  const from = hasFilters(ctx.filters)
    ? `payers
       CROSS JOIN sessions s INDEXED BY sessions_visitor ON s.visitor_id = payers.visitor_id
       CROSS JOIN events e INDEXED BY events_session ON e.site_id = s.site_id AND e.session_id = s.id AND e.visitor_id = s.visitor_id
       WHERE s.site_id = ?`
    : `events e INDEXED BY events_site_type_time
       CROSS JOIN payers ON payers.visitor_id = e.visitor_id
       WHERE e.site_id = ?`;
  return ctx.db
    .prepare(
      `WITH payers AS MATERIALIZED (
         SELECT visitor_id, SUM(amount) AS amount FROM payments
         WHERE site_id = ? AND ts >= ? AND ts < ? AND visitor_id IS NOT NULL GROUP BY visitor_id)
       SELECT label, SUM(amount) AS revenue, COUNT(*) AS customers
       FROM (SELECT DISTINCT e.${col} AS label, e.visitor_id, payers.amount
             FROM ${from} AND e.type = ? AND e.ts >= ? AND e.ts < ?${f.sql})
       GROUP BY label`,
    )
    .bind(...params);
}

function merge(visits: any[], revenue: any[]): BreakdownRow[] {
  const rev = new Map(revenue.map((r) => [r.label, r]));
  const rows: BreakdownRow[] = visits.map((v) => ({
    label: v.label,
    visitors: v.visitors,
    pageviews: v.pageviews ?? undefined,
    revenue: rev.get(v.label)?.revenue ?? 0,
    customers: rev.get(v.label)?.customers ?? 0,
    extra: v.extra ?? null,
  }));
  // Sources that made money but had no visits in this period (paid later) still show up.
  const seen = new Set(visits.map((v) => v.label));
  for (const r of revenue) if (!seen.has(r.label)) rows.push({ label: r.label, visitors: 0, revenue: r.revenue, customers: r.customers });
  return rows;
}

/** Customers in the period, with where they came from (the "Journey" tab). */
export async function customers(ctx: Ctx) {
  const { db, site, range } = ctx;
  const f = filterSql(ctx.filters);
  const join = hasFilters(ctx.filters) ? 'JOIN' : 'LEFT JOIN';
  const res = await db
    .prepare(
      `SELECT p.id, p.ts, p.amount, p.currency, p.renewal, p.matched_by, p.email AS pay_email, p.name AS pay_name, p.visitor_id, p.session_id,
              v.first_seen, v.name, v.email, v.user_id,
              s.source, s.channel, s.referrer_domain, s.utm_campaign, s.ref, s.country, s.city, s.device, s.os, s.browser, s.entry_page,
              (SELECT COUNT(*) FROM sessions s2 INDEXED BY sessions_visitor WHERE s2.site_id = p.site_id AND s2.visitor_id = p.visitor_id AND s2.started_at <= p.ts) AS visits
       FROM payments p
       LEFT JOIN visitors v ON v.site_id = p.site_id AND v.id = p.visitor_id
       ${join} sessions s ON s.site_id = p.site_id AND s.id = p.session_id
       WHERE p.site_id = ? AND p.kind = 'payment' AND p.ts >= ? AND p.ts < ?${f.sql}
       ORDER BY p.ts DESC LIMIT 200`,
    )
    .bind(site.id, range.from, range.to, ...f.params)
    .all();
  return res.results;
}

/** Recent visitors in the period (the "Users" tab). */
export async function visitors(ctx: Ctx) {
  const w = sessionsWhere(ctx);
  const res = await ctx.db
    .prepare(
      `SELECT t.*, v.name, v.email, v.user_id, v.first_seen,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.site_id = t.site_id AND p.visitor_id = t.visitor_id) AS spent
       FROM (
         SELECT s.site_id, s.visitor_id, MAX(s.last_seen_at) AS last_seen, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews,
                SUM(s.duration) AS duration, s.source, s.referrer_domain, s.country, s.city, s.device, s.os, s.browser
         FROM sessions s WHERE ${w.sql} GROUP BY s.visitor_id ORDER BY last_seen DESC LIMIT 200
       ) t LEFT JOIN visitors v ON v.site_id = t.site_id AND v.id = t.visitor_id
       ORDER BY t.last_seen DESC`,
    )
    .bind(...w.params)
    .all();
  return res.results;
}

/** Everything one visitor did: visits, pages, clicks, payments. */
export async function visitorProfile(db: D1Database, site: Site, vid: string) {
  const [v, s, e, p] = await db.batch([
    db.prepare('SELECT * FROM visitors WHERE site_id = ? AND id = ?').bind(site.id, vid),
    db.prepare('SELECT * FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 100').bind(site.id, vid),
    db
      .prepare(
        `SELECT session_id, ts, type, name, path, props FROM events INDEXED BY events_session
         WHERE site_id = ? AND session_id IN (SELECT id FROM sessions INDEXED BY sessions_visitor WHERE site_id = ? AND visitor_id = ?)
           AND visitor_id = ? ORDER BY ts DESC LIMIT 1000`,
      )
      .bind(site.id, site.id, vid, vid),
    db.prepare('SELECT * FROM payments INDEXED BY payments_visitor WHERE site_id = ? AND visitor_id = ? ORDER BY ts DESC').bind(site.id, vid),
  ]);
  return {
    visitor: v.results[0] ?? null,
    sessions: s.results,
    events: e.results,
    payments: p.results,
    currency: site.currency,
    decimals: currencyDecimals(site.currency),
  };
}

export interface FunnelStep {
  type: 'page' | 'goal';
  value: string; // page paths support * wildcards, e.g. /blog/*
  label?: string;
}

/** Visitors who completed each step, in order, within the period. */
export async function funnel(ctx: Ctx, steps: FunnelStep[]) {
  if (!steps.length) return [];
  const f = filterSql(ctx.filters);
  const join = hasFilters(ctx.filters) ? 'JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id' : '';
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const st of steps) {
    if (st.type === 'goal') {
      conds.push(`(e.type = 'goal' AND e.name = ?)`);
      params.push(st.value);
    } else {
      conds.push(`(e.type = 'pageview' AND e.path GLOB ?)`);
      params.push(st.value);
    }
  }
  const rows = (
    await ctx.db
      .prepare(
        `SELECT e.visitor_id AS v, e.ts, e.type, e.name, e.path FROM events e ${join}
         WHERE e.site_id = ? AND e.ts >= ? AND e.ts < ? AND (${conds.join(' OR ')})${f.sql}
         ORDER BY e.ts LIMIT 100000`,
      )
      .bind(ctx.site.id, ctx.range.from, ctx.range.to, ...params, ...f.params)
      .all<{ v: string; ts: number; type: string; name: string | null; path: string }>()
  ).results;

  const matchers = steps.map((st) => {
    if (st.type === 'goal') return (r: (typeof rows)[0]) => r.type === 'goal' && r.name === st.value;
    const re = new RegExp('^' + st.value.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return (r: (typeof rows)[0]) => r.type === 'pageview' && re.test(r.path);
  });
  const progress = new Map<string, number>();
  for (const r of rows) {
    const at = progress.get(r.v) ?? 0;
    if (at < steps.length && matchers[at](r)) progress.set(r.v, at + 1);
  }
  const counts = steps.map(() => 0);
  for (const reached of progress.values()) for (let i = 0; i < reached; i++) counts[i]++;
  return steps.map((st, i) => ({ ...st, visitors: counts[i] }));
}

/** Everything the live globe needs: who is on the site right now, and what happened in the last 30 minutes. */
export async function realtime(db: D1Database, site: Site, now = Date.now()) {
  const ACTIVE_MS = 5 * 60_000;
  const FEED_MS = 30 * 60_000;
  const [visitors, events, payments] = await db.batch([
    db
      .prepare(
        `SELECT s.visitor_id, s.id AS session_id, s.lat, s.lon, s.country, s.region, s.city, s.device, s.browser, s.os,
                s.source, s.referrer_domain, s.exit_page AS page, s.started_at, s.last_seen_at, s.pageviews,
                v.name, v.email,
                (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.site_id = s.site_id AND p.visitor_id = s.visitor_id) AS spent
         FROM sessions s LEFT JOIN visitors v ON v.site_id = s.site_id AND v.id = s.visitor_id
         WHERE s.site_id = ? AND s.started_at > ? AND s.last_seen_at > ?
         ORDER BY s.last_seen_at DESC LIMIT 500`,
      )
      .bind(site.id, now - 6 * 3_600_000, now - ACTIVE_MS),
    db
      .prepare(
        `SELECT e.id, e.ts, e.type, e.name, e.path, e.visitor_id, s.country, s.lat, s.lon, v.name AS vname, v.email AS vemail
         FROM events e
         LEFT JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
         LEFT JOIN visitors v ON v.site_id = e.site_id AND v.id = e.visitor_id
         WHERE e.site_id = ? AND e.ts > ? AND e.type IN ('pageview', 'goal')
         ORDER BY e.ts DESC LIMIT 100`,
      )
      .bind(site.id, now - FEED_MS),
    db
      .prepare(
        `SELECT p.id, p.ts, p.amount, p.kind, p.visitor_id, p.name, p.email, s.country, s.lat, s.lon
         FROM payments p LEFT JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id
         WHERE p.site_id = ? AND p.ts > ?
         ORDER BY p.ts DESC LIMIT 50`,
      )
      .bind(site.id, now - FEED_MS),
  ]);

  // One marker per visitor (their most recent visit).
  const seen = new Set<string>();
  const active = (visitors.results as any[]).filter((v) => !seen.has(v.visitor_id) && seen.add(v.visitor_id));

  const feed = [
    ...(events.results as any[]).map((e) => ({
      id: `e${e.id}`,
      ts: e.ts,
      type: e.type as 'pageview' | 'goal',
      label: e.type === 'goal' ? e.name : e.path,
      visitor_id: e.visitor_id,
      name: e.vname ?? e.vemail ?? null,
      country: e.country,
      lat: e.lat,
      lon: e.lon,
    })),
    ...(payments.results as any[]).map((p) => ({
      id: `p${p.id}`,
      ts: p.ts,
      type: (p.kind === 'refund' ? 'refund' : 'payment') as 'payment' | 'refund',
      amount: p.amount,
      visitor_id: p.visitor_id,
      name: p.name ?? p.email ?? null,
      country: p.country,
      lat: p.lat,
      lon: p.lon,
    })),
  ].sort((a, b) => b.ts - a.ts);

  return { now, currency: site.currency, decimals: currencyDecimals(site.currency), domain: site.domain, visitors: active, feed };
}

/** Sparkline sizes for the all-websites view: [range, bucket count]. Rolling windows, so no timezone maths. */
const SPARK_PERIODS: Record<string, [number, number]> = {
  '24h': [86_400_000, 24],
  '7d': [7 * 86_400_000, 28],
  '30d': [30 * 86_400_000, 30],
  '90d': [90 * 86_400_000, 45],
};

export interface SiteSpark {
  id: string;
  visitors: number;
  revenue: number;
  online: number;
  series: { visitors: number; revenue: number }[];
}

/** Totals and a small visitors/revenue series for every site the user can see, in one round trip. */
export async function sparklines(db: D1Database, siteIds: string[], period: string, now = Date.now()): Promise<SiteSpark[]> {
  if (!siteIds.length) return [];
  // D1 allows 100 bound parameters per statement.
  if (siteIds.length > 90) {
    const chunks = [];
    for (let i = 0; i < siteIds.length; i += 90) chunks.push(sparklines(db, siteIds.slice(i, i + 90), period, now));
    return (await Promise.all(chunks)).flat();
  }
  const [span, n] = SPARK_PERIODS[period] ?? SPARK_PERIODS['30d'];
  const width = span / n;
  const from = now - span;
  const ids = siteIds.map(() => '?').join(', ');
  const bucket = (col: string) => `MIN(${n - 1}, CAST((${col} - ${from}) / ${width} AS INTEGER))`;

  const [totals, pay, online, vs, rs] = await db.batch([
    db
      .prepare(`SELECT site_id, COUNT(DISTINCT visitor_id) AS v FROM sessions WHERE site_id IN (${ids}) AND started_at >= ? GROUP BY site_id`)
      .bind(...siteIds, from),
    db.prepare(`SELECT site_id, SUM(amount) AS r FROM payments WHERE site_id IN (${ids}) AND ts >= ? GROUP BY site_id`).bind(...siteIds, from),
    db
      .prepare(
        `SELECT site_id, COUNT(DISTINCT visitor_id) AS n FROM sessions
         WHERE site_id IN (${ids}) AND started_at > ? AND last_seen_at > ? GROUP BY site_id`,
      )
      .bind(...siteIds, now - 6 * 3_600_000, now - 5 * 60_000),
    db
      .prepare(
        `SELECT site_id, ${bucket('started_at')} AS b, COUNT(DISTINCT visitor_id) AS v FROM sessions
         WHERE site_id IN (${ids}) AND started_at >= ? GROUP BY site_id, b`,
      )
      .bind(...siteIds, from),
    db
      .prepare(`SELECT site_id, ${bucket('ts')} AS b, SUM(amount) AS r FROM payments WHERE site_id IN (${ids}) AND ts >= ? GROUP BY site_id, b`)
      .bind(...siteIds, from),
  ]);

  const byId = (rows: unknown[], field: string) => new Map((rows as any[]).map((r) => [r.site_id, r[field] as number]));
  const v = byId(totals.results, 'v');
  const r = byId(pay.results, 'r');
  const o = byId(online.results, 'n');
  const out = new Map(
    siteIds.map((id) => [
      id,
      { id, visitors: v.get(id) ?? 0, revenue: r.get(id) ?? 0, online: o.get(id) ?? 0, series: Array.from({ length: n }, () => ({ visitors: 0, revenue: 0 })) },
    ]),
  );
  for (const row of vs.results as any[]) out.get(row.site_id)!.series[row.b].visitors = row.v;
  for (const row of rs.results as any[]) out.get(row.site_id)!.series[row.b].revenue = row.r;
  return [...out.values()];
}
