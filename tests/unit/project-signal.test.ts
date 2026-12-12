import { applySidebarSignal, type ProjectSignalState, type SidebarSignal } from '../../src/core/project-signal';

/** Feed a sequence of signals; return the alert states raised. */
function run(seq: Array<[SidebarSignal, number]>, start?: ProjectSignalState) {
  let st = start;
  const alerts: string[] = [];
  for (const [sig, at] of seq) {
    const r = applySidebarSignal(st, sig, at);
    st = r.next;
    if (r.alert) alerts.push(r.alert.state);
  }
  return { alerts, st };
}
const R: SidebarSignal = { kind: 'running' };
const N: SidebarSignal = { kind: 'none' };
const U: SidebarSignal = { kind: 'unread' };
const W = (count: number): SidebarSignal => ({ kind: 'waiting', count });

describe('applySidebarSignal (real-use regressions)', () => {
  it('background wakes (running on/off without a reply) never alert', () => {
    expect(run([[N, 1], [R, 2], [N, 3], [R, 4], [N, 5], [R, 6], [N, 7]]).alerts).toEqual([]);
  });
  it('the same waiting threads toggling with running alert once', () => {
    expect(run([[W(2), 1], [R, 2], [W(2), 3], [R, 4], [W(2), 5]]).alerts).toEqual(['needs_input']);
  });
  it('a new waiting thread alerts again; answering one then a new one alerts', () => {
    expect(run([[W(1), 1], [R, 2], [W(2), 3], [W(1), 4], [W(2), 5]]).alerts).toEqual(['needs_input', 'needs_input', 'needs_input']);
  });
  it('unread reply alerts once per unread episode, running in between does not repeat it', () => {
    expect(run([[R, 1], [U, 2], [R, 3], [U, 4], [N, 5], [R, 6], [U, 7]]).alerts).toEqual(['completed', 'completed']);
  });
  it('page reloads / other tabs / extension updates replay the same signal: no new alert', () => {
    const first = run([[W(3), 10]]);
    expect(first.alerts).toEqual(['needs_input']);
    expect(run([[W(3), 20], [W(3), 21]], first.st).alerts).toEqual([]);
  });
  it('stale observations from a slower tab are ignored (no state reversal)', () => {
    const a = run([[W(1), 100], [N, 200]]);
    const stale = applySidebarSignal(a.st, W(1), 150);
    expect(stale.applied).toBe(false);
    expect(stale.alert).toBeNull();
    expect(stale.next).toEqual(a.st);
  });
});
