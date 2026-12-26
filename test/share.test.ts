import { describe, expect, it } from 'vitest';
import { LIMITED_READS, breakdownWithoutRevenue, overviewWithoutRevenue } from '../src/worker/share';

describe('share link without details', () => {
  it('may load totals, never one reader, a payment or the live view', () => {
    for (const p of ['', '/overview', '/breakdown', '/funnels', '/funnels/f1/stats']) expect(LIMITED_READS.test(`/api/sites/s1${p}`)).toBe(true);
    for (const p of ['/customers', '/visitors', '/visitors/v1', '/realtime', '/held', '/import', '/pending-payments', '/share', '/overview/x'])
      expect(LIMITED_READS.test(`/api/sites/s1${p}`)).toBe(false);
  });

  it('removes every revenue number from the overview', () => {
    const k = { visitors: 10, sessions: 12, pageviews: 30, bounceRate: 0.5, avgDuration: 40, revenue: 900, renewals: 100, unattributed: 50, payments: 3, customers: 2, conversionRate: 0.2, revenuePerVisitor: 90 };
    const out = overviewWithoutRevenue({ current: k, previous: k, series: [{ bucket: 'a', visitors: 5, pageviews: 9, revenue: 900, renewals: 100, payments: 3 }] } as any);
    const none = { revenue: 0, renewals: 0, unattributed: 0, payments: 0, customers: 0, conversionRate: 0, revenuePerVisitor: 0 };
    expect(out.current).toEqual({ ...k, ...none });
    expect(out.previous).toEqual({ ...k, ...none });
    expect(out.series).toEqual([{ bucket: 'a', visitors: 5, pageviews: 9, revenue: 0, renewals: 0, payments: 0 }]);
  });

  it('drops rows that are only there because they made money', () => {
    const rows = [{ label: 'Google', visitors: 4, revenue: 500, customers: 1 }, { label: 'X', visitors: 0, revenue: 200, customers: 1 }];
    expect(breakdownWithoutRevenue(rows)).toEqual([{ label: 'Google', visitors: 4, revenue: 0, customers: 0 }]);
  });
});
