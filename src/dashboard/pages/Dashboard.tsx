import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { navigate } from '../App';
import { GoalsPanel } from '../components/GoalsPanel';
import { HeldPanel } from '../components/HeldPanel';
import { OverviewCard } from '../components/OverviewCard';
import { Panel, renderLabel } from '../components/Panel';
import { Toolbar } from '../components/Toolbar';
import { VisitorModal } from '../components/VisitorModal';
import { knownSites, qs, type Overview, type Site } from '../lib/api';
import { DashContext, type Dash } from '../lib/context';
import { fmtMoney } from '../lib/format';
import { useApi } from '../lib/useApi';
import { useQueryState } from '../lib/useQueryState';

// The globe pulls in a map library, so it's only downloaded when opened.
const LiveView = lazy(() => import('../components/LiveView'));

const FILTER_LABELS: Record<string, { label: string; dim: string }> = {
  channel: { label: 'Channel', dim: 'channel' },
  source: { label: 'Referrer', dim: 'source' },
  utm_campaign: { label: 'Campaign', dim: 'campaign' },
  utm_term: { label: 'Keyword', dim: 'keyword' },
  utm_source: { label: 'UTM source', dim: 'utm_source' },
  utm_medium: { label: 'UTM medium', dim: 'utm_medium' },
  ref: { label: 'Ref', dim: 'ref' },
  country: { label: 'Country', dim: 'country' },
  region: { label: 'Region', dim: 'region' },
  city: { label: 'City', dim: 'city' },
  browser: { label: 'Browser', dim: 'browser' },
  os: { label: 'OS', dim: 'os' },
  device: { label: 'Device', dim: 'device' },
  page: { label: 'Visited page', dim: 'page' },
  entry_page: { label: 'Entry page', dim: 'entry_page' },
  hostname: { label: 'Hostname', dim: 'hostname' },
  goal: { label: 'Completed goal', dim: 'goal' },
};

/** How long to wait on the site lookup before asking again. */
const SITE_RETRY_MS = 8_000;

/** `fallback` replaces the page when the site can't be loaded (e.g. the login, for a private site seen logged out). */
export function Dashboard({ siteId, fallback, header }: { siteId: string; fallback?: ReactNode; header?: ReactNode }) {
  const [q, update] = useQueryState(siteId);
  const [reloadKey, setReloadKey] = useState(0);
  const [visitor, setVisitor] = useState<string | null>(null);
  const [live, setLive] = useState<null | 'map' | 'list' | 'last'>(() => {
    const p = new URLSearchParams(window.location.search).get('live');
    return p === '1' ? 'last' : p === 'map' || p === 'list' ? p : null;
  });

  // "M" opens the live map, like DataFast; "L" opens the live list.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      const k = e.key.toLowerCase();
      if (k === 'm') setLive('map');
      else if (k === 'l') setLive('list');
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  // Your own site, or someone's public site (then it comes back read-only).
  // Opened from the site list, it's already known: show it at once and refresh it in the background.
  // If the lookup stalls (a busy database), ask again rather than sit on an empty page until a reload.
  const [siteTry, setSiteTry] = useState(0);
  const { data: fetched, error: siteError } = useApi<Site>(`/api/sites/${siteId}`, siteTry);
  const site = fetched?.id === siteId ? fetched : knownSites.get(siteId) ?? null;
  useEffect(() => {
    if (fetched) knownSites.set(fetched.id, fetched);
  }, [fetched]);
  const waiting = !site && !siteError;
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => setSiteTry((n) => n + 1), SITE_RETRY_MS);
    return () => clearTimeout(t);
  }, [waiting, siteTry]);
  const readOnly = !!site?.readOnly;
  // Name the tab after the site, so a shared link (and a row of open tabs) says whose stats these are.
  useEffect(() => {
    if (!site) return;
    document.title = `${site.name}${site.name.toLowerCase() !== site.domain.toLowerCase() ? ` (${site.domain})` : ''} · Minilytics`;
    return () => {
      document.title = 'Minilytics';
    };
  }, [site]);
  const { data: overview, loading, error: overviewError } = useApi<Overview>(site ? `/api/sites/${siteId}/overview?${qs(q)}` : null, reloadKey);

  const addFilter = useCallback((key: string, value: string) => update({ filters: { ...q.filters, [key]: value } }), [q.filters, update]);
  const removeFilter = useCallback(
    (key: string) => {
      const { [key]: _, ...rest } = q.filters;
      update({ filters: rest });
    },
    [q.filters, update],
  );

  const dash: Dash | null = useMemo(() => {
    if (!site) return null;
    const decimals = overview?.decimals ?? 2;
    return {
      site,
      q,
      reloadKey,
      decimals,
      money: (minor, compact) => fmtMoney(minor, site.currency, decimals, compact),
      addFilter,
      removeFilter,
      openVisitor: setVisitor,
      readOnly,
    };
  }, [site, q, reloadKey, overview?.decimals, addFilter, removeFilter, readOnly]);

  if (siteError && fallback) return <>{fallback}</>;
  if (siteError) {
    return (
      <div className="p-10 text-center">
        Site not found.{' '}
        <button className="underline" onClick={() => navigate('/')}>
          Back to websites
        </button>
      </div>
    );
  }
  if (!dash || !site) {
    return (
      <>
        {header}
        <div className="mx-auto max-w-[1480px] px-3 py-6 sm:px-6 lg:py-10" aria-busy="true" aria-label="Loading dashboard">
          <div className="h-10 w-64 animate-pulse rounded-xl bg-stone-200/60" />
          <div className="mt-6 h-80 animate-pulse rounded-2xl bg-stone-200/60" />
          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            <div className="h-72 animate-pulse rounded-2xl bg-stone-200/60" />
            <div className="h-72 animate-pulse rounded-2xl bg-stone-200/60" />
          </div>
        </div>
      </>
    );
  }

  return (
    <DashContext.Provider value={dash}>
      {header}
      <div className="mx-auto max-w-[1480px] px-3 py-6 sm:px-6 lg:py-10">
        <Toolbar
          site={site}
          q={q}
          update={update}
          overview={overview}
          onRefresh={() => setReloadKey((k) => k + 1)}
          onLive={() => setLive('last')}
          loading={loading}
        />

        {Object.keys(q.filters).length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {Object.entries(q.filters).map(([k, v]) => (
              <span key={k} className="flex items-center gap-2 rounded-xl border border-stone-200 bg-white py-1 pl-3 pr-1 text-sm shadow-card">
                <span className="text-stone-500">{FILTER_LABELS[k]?.label ?? k} is</span>
                <span className="flex items-center gap-1.5 font-medium">{renderLabel(FILTER_LABELS[k]?.dim ?? k, { label: v || null })}</span>
                <button className="rounded-lg px-1.5 text-stone-400 hover:bg-stone-100 hover:text-ink" onClick={() => removeFilter(k)} aria-label="Remove filter">
                  ✕
                </button>
              </span>
            ))}
            <button className="text-sm text-stone-500 underline-offset-2 hover:underline" onClick={() => update({ filters: {} })}>
              Clear all
            </button>
          </div>
        )}

        {overviewError && (
          <p className="mt-5 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
            Couldn't load the totals and chart: {overviewError}{' '}
            <button className="font-medium underline underline-offset-2" onClick={() => setReloadKey((k) => k + 1)}>
              Try again
            </button>
          </p>
        )}

        <div className="mt-5">
          <OverviewCard data={overview} onLive={(v) => setLive(v ?? 'last')} />
        </div>

        {overview?.imported && (
          <p className="mt-2 text-xs text-stone-500">
            {overview.imported.hidden
              ? `Imported Plausible history (${overview.imported.from} to ${overview.imported.to}) isn't included while a filter is on.`
              : `Includes imported Plausible data from ${overview.imported.from} to ${overview.imported.to} (no revenue attribution for those days).`}
          </p>
        )}
        {dash && overview && overview.current.unattributed > 0 && Object.keys(q.filters).length === 0 && (
          <p className="mt-2 text-xs text-stone-500">
            {dash.money(overview.current.unattributed)} of the {dash.money(overview.current.revenue)} revenue isn't linked to a visit
            {overview.current.renewals > 0 ? ' (mostly automatic subscription renewals)' : ''}, so it isn't credited to a channel, page or
            country below. Renewals are linked to how the subscriber first arrived once they visit while logged in.
          </p>
        )}

        <div className="mt-5 grid gap-5 lg:grid-cols-2">
          <Panel
            tabs={[
              { label: 'Channel', dim: 'channel', filter: 'channel' },
              { label: 'Referrer', dim: 'source', filter: 'source' },
              { label: 'Campaign', dim: 'campaign', filter: 'utm_campaign' },
              { label: 'Keyword', dim: 'keyword', filter: 'utm_term' },
            ]}
          />
          <Panel
            tabs={[
              { label: 'Country', dim: 'country', filter: 'country' },
              { label: 'Region', dim: 'region', filter: 'region' },
              { label: 'City', dim: 'city', filter: 'city' },
            ]}
          />
          <Panel
            tabs={[
              { label: 'Page', dim: 'page', filter: 'page' },
              { label: 'Entry page', dim: 'entry_page', filter: 'entry_page' },
              { label: 'Exit link', dim: 'exit_link' },
              { label: 'Hostname', dim: 'hostname', filter: 'hostname' },
            ]}
          />
          <Panel
            tabs={[
              { label: 'Browser', dim: 'browser', filter: 'browser' },
              { label: 'OS', dim: 'os', filter: 'os' },
              { label: 'Device', dim: 'device', filter: 'device' },
            ]}
          />
        </div>

        <div className="mt-5">
          <GoalsPanel totalVisitors={overview?.current.visitors ?? 0} />
        </div>

        {site.role === 'admin' && <HeldPanel />}

        <p className="mt-8 text-center text-xs text-stone-400">
          Times in {site.timezone} · Revenue in {site.currency}
          {!readOnly && (
            <>
              {' · '}
              <button className="underline-offset-2 hover:underline" onClick={() => navigate(`/site/${site.id}/settings`)}>
                Settings & install
              </button>
            </>
          )}
        </p>
      </div>
      {live && (
        <Suspense fallback={<div className="fixed inset-0 z-50 bg-[#070b1a]" />}>
          <LiveView initialView={live === 'last' ? undefined : live} onClose={() => setLive(null)} />
        </Suspense>
      )}
      <VisitorModal key={visitor ?? 'none'} visitorId={visitor} onClose={() => setVisitor(null)} />
    </DashContext.Provider>
  );
}
