export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The key when this page is a share link (/share/<key>). The API then shows what the link shows, even to someone logged in. */
export const shareKey = () => /^\/share\/([\w-]+)\/?$/.exec(window.location.pathname)?.[1] ?? null;

export async function api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.json !== undefined) headers['Content-Type'] = 'application/json';
  const key = shareKey();
  if (key && path.startsWith('/api/sites/')) headers['X-Share-Key'] = key;
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const data: any = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth')) {
    window.dispatchEvent(new Event('ml:logout'));
  }
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data as T;
}

export interface Site {
  id: string;
  name: string;
  domain: string;
  timezone: string;
  currency: string;
  api_key: string;
  dodo_webhook_secret: string | null;
  dodo_product_ids?: string | null;
  stripe_webhook_secret?: string | null;
  polar_webhook_secret?: string | null;
  created_at: number;
  /** 1 = anyone with the link can view the dashboard. */
  public?: number;
  /** Secret part of the private share link; null = no link. */
  share_key?: string | null;
  /** 1 = the share link also shows revenue and individual readers. */
  share_details?: number;
  /** Opened with a share link that shows no revenue and no individual readers. */
  limited?: boolean;
  /** Viewing someone else's public site, or view-only access: no settings or edits. */
  readOnly?: boolean;
  /** What you can do here: admin (every site), owner, manager (no delete) or viewer. Null on a public dashboard. */
  role?: 'admin' | 'owner' | 'manager' | 'viewer' | null;
  /** Site list: whose site it is, when it isn't yours (a client's email, or who shared it with you). */
  owner?: string | null;
  owner_id?: string | null;
}

/** Sites the list (or the site switcher) already loaded, so a dashboard opened from them shows at once. */
export const knownSites = new Map<string, Site>();
export function rememberSites(sites: Site[] | null | undefined) {
  for (const s of sites ?? []) knownSites.set(s.id, s);
}

export interface SiteSpark {
  id: string;
  visitors: number;
  revenue: number;
  online: number;
  series: { visitors: number; revenue: number }[];
}

export interface Kpis {
  visitors: number;
  sessions: number;
  pageviews: number;
  bounceRate: number;
  avgDuration: number;
  revenue: number;
  /** Part of revenue from automatic subscription renewals. */
  renewals: number;
  /** Revenue not linked to any visit (no channel, page or country gets it). */
  unattributed: number;
  payments: number;
  customers: number;
  conversionRate: number;
  revenuePerVisitor: number;
}

export interface Overview {
  range: { from: number; to: number; granularity: 'hour' | 'day' | 'week' | 'month' };
  currency: string;
  decimals: number;
  current: Kpis;
  previous: Kpis;
  online: number;
  /** Imported (Plausible) days included in this period; `hidden` when filters keep them out. */
  imported?: { from: string; to: string; hidden: boolean } | null;
  series: { bucket: string; visitors: number; pageviews: number; revenue: number; renewals: number; payments: number }[];
}

export interface BreakdownRow {
  label: string | null;
  visitors: number;
  pageviews?: number;
  revenue: number;
  customers: number;
  extra?: string | null;
}

export type Filters = Record<string, string>;

export interface Query {
  period: string;
  from?: string;
  to?: string;
  granularity?: string;
  filters: Filters;
}

export function qs(q: Query, extra: Record<string, string | number> = {}) {
  const p = new URLSearchParams();
  p.set('period', q.period);
  if (q.from) p.set('from', q.from);
  if (q.to) p.set('to', q.to);
  if (q.granularity) p.set('granularity', q.granularity);
  if (Object.keys(q.filters).length) p.set('filters', JSON.stringify(q.filters));
  for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
  return p.toString();
}

export interface Me {
  loggedIn: boolean;
  hosted: boolean;
  /** Self-hosted login asks for an email as well as the password. */
  emailLogin?: boolean;
  /** Self-hosted sign-up is open (ALLOW_SIGNUP). */
  signup?: boolean;
  /** False for logins that only have view access to sites shared with them. */
  canAddSites?: boolean;
  user: {
    id: string;
    email: string | null;
    name: string | null;
    avatar: string | null;
    admin: boolean;
    /** Self-hosted teammate of the admin. */
    staff?: boolean;
    paid: boolean;
    plan_status: string;
    plan_until: number | null;
    plan: string | null;
  } | null;
}

export interface PlanInfo {
  hosted: boolean;
  price: string;
  interval: string;
  spots: number;
  spotsLeft: number | null;
  nextPrice: string | null;
  /** Earlier prices whose spots are all sold, oldest first. */
  soldOut?: { price: string; spots: number }[];
  checkout: boolean;
  supportEmail: string | null;
  /** Monthly subscription offered next to the main plan, when configured. */
  monthly?: { price: string } | null;
}
