import { healthHints, LONG_RUN_MS, WATCH_STALE_MS } from '../../src/core/health';
import type { SessionRecord } from '../../src/core/types';

const NOW = 10_000_000;
const sess = (key: string, state: SessionRecord['state'], since = NOW - 1000): SessionRecord => ({ sessionKey: key, state, stateSince: since, label: key, url: 'https://claude.ai/code/x', confidence: 'high', evidence: 'x', source: 'dom-rule', lastSeenAt: NOW, acknowledged: true } as SessionRecord);

describe('healthHints', () => {
  it('no page reporting = only the "no tab" warning', () => {
    expect(healthHints(undefined, [sess('a', 'unknown')], NOW).map((h) => h.id)).toEqual(['no-tab']);
    expect(healthHints({ pageAt: NOW - WATCH_STALE_MS - 1, sidebarAt: NOW }, [], NOW)[0]!.level).toBe('warn');
  });
  it('all good = nothing', () => {
    expect(healthHints({ pageAt: NOW, sidebarAt: NOW }, [sess('a', 'working'), sess('b', 'idle')], NOW)).toEqual([]);
  });
  it('sidebar not seen, unknown sessions, long runs (oldest first, max 3)', () => {
    const s = [sess('u', 'unknown'), ...[1, 2, 3, 4].map((i) => sess(`w${i}`, 'working', NOW - LONG_RUN_MS - i * 60_000))];
    const h = healthHints({ pageAt: NOW, sidebarAt: NOW - WATCH_STALE_MS - 1 }, s, NOW, (x) => `[${x.sessionKey}]`);
    expect(h.map((x) => x.id)).toEqual(['no-sidebar', 'unknown', 'long-run', 'long-run', 'long-run']);
    expect(h[2]!.sessionKey).toBe('w4');
    expect(h[2]!.text).toContain('[w4]');
    expect(h[2]!.text).toContain('64분째');
  });
});
