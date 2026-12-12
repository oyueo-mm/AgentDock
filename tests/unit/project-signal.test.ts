import { acknowledgeProject, applySidebarSignal, type ProjectSignalState, type SidebarSignal } from '../../src/core/project-signal';

/** Feed a sequence of signals; return the alert states raised. */
function run(seq: Array<[SidebarSignal, number, string?]>, start?: ProjectSignalState) {
  // Projects start from an observed quiet baseline unless a state is given.
  let st = start ?? applySidebarSignal(undefined, { kind: 'none' }, 0).next;
  const alerts: string[] = [];
  for (const [sig, at, rep] of seq) {
    const r = applySidebarSignal(st, sig, at, rep);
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
  it('first sighting after install/update is a baseline, not an alert', () => {
    const r = applySidebarSignal(undefined, W(3), 5);
    expect(r.alert).toBeNull();
    expect(applySidebarSignal(r.next, W(3), 6).alert).toBeNull();
    expect(applySidebarSignal(r.next, W(4), 7).alert?.state).toBe('needs_input');
    expect(applySidebarSignal(applySidebarSignal(undefined, U, 1).next, U, 2).alert).toBeNull();
  });
  it('a lagging tab showing no status cannot reset what another tab still shows waiting', () => {
    const r = run([[W(2), 1, 'tab:B'], [N, 2, 'tab:A'], [W(2), 3, 'tab:A']]);
    expect(r.alerts).toEqual(['needs_input']);
  });
  it('after the user answers (acknowledge), the next request alerts even without a quiet label', () => {
    let { st } = run([[W(1), 1]]);
    st = acknowledgeProject(st, true)!;
    expect(applySidebarSignal(st, R, 2).alert).toBeNull();
    expect(applySidebarSignal(applySidebarSignal(st, R, 2).next, W(1), 3).alert?.state).toBe('needs_input');
  });
  it('opening the project ends the unread episode: the next reply alerts', () => {
    let { st } = run([[U, 1]]);
    st = acknowledgeProject(st, false)!;
    expect(applySidebarSignal(applySidebarSignal(st, R, 2).next, U, 3).alert?.state).toBe('completed');
  });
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
  it('page reloads / other tabs replay the same signal: no new alert', () => {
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
