import { panelNeedsRefresh } from '../../src/core/panel-refresh';

describe('panel refresh: heartbeats alone do not rebuild the panel', () => {
  const base = { sessions: { a: { state: 'working' } }, alerts: [], heartbeats: { a: 1 }, watch: { pageAt: 1, sidebarAt: 1 }, usage: { label: 'x', at: 1 } };
  it('ignores liveness-only state changes and ignored keys', () => {
    expect(panelNeedsRefresh({ state: { oldValue: base, newValue: { ...base, heartbeats: { a: 2 }, watch: { pageAt: 2, sidebarAt: 2 }, usage: { label: 'x', at: 2 }, projectSignals: { a: {} } } } })).toBe(false);
    expect(panelNeedsRefresh({ stats: { newValue: {} } })).toBe(false);
  });
  it('refreshes on real changes', () => {
    expect(panelNeedsRefresh({ state: { oldValue: base, newValue: { ...base, sessions: { a: { state: 'completed' } } } } })).toBe(true);
    expect(panelNeedsRefresh({ state: { oldValue: base, newValue: { ...base, usage: { label: 'y', at: 2 } } } })).toBe(true);
    expect(panelNeedsRefresh({ settings: { newValue: {} } })).toBe(true);
    expect(panelNeedsRefresh({ state: { newValue: base } })).toBe(true);
  });
});
