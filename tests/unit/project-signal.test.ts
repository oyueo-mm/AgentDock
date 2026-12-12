import { acknowledgeOpen, acknowledgeSubmit, applySidebarSignal, refreshReporter, type ProjectSignalState, type SidebarSignal } from '../../src/core/project-signal';

/** Feed a sequence of signals; return the alert states raised. */
function run(seq: Array<[SidebarSignal, number, string?]>, start?: ProjectSignalState) {
  // Projects start from an observed quiet baseline unless a state is given.
  let st = start ?? applySidebarSignal(undefined, { kind: 'none' }, 0).next;
  const alerts: string[] = [];
  for (const [sig, at, rep] of seq) {
    const r = applySidebarSignal(st, sig, at, { reporter: rep });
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
  it('after the user submits in a waiting thread, the next request alerts even without a quiet label', () => {
    let { st } = run([[W(1), 1]]);
    st = acknowledgeSubmit(st, true, 2)!;
    const r1 = applySidebarSignal(st, R, 3);
    expect(r1.alert).toBeNull();
    expect(applySidebarSignal(r1.next, W(1), 4).alert?.state).toBe('needs_input');
  });
  it('no double decrement when the sidebar already showed the answer', () => {
    let { st } = run([[W(2), 1], [W(1), 2]]);
    st = acknowledgeSubmit(st, true, 3)!;
    expect(st.waitingAnnounced).toBe(1);
    expect(applySidebarSignal(st, W(1), 4).alert).toBeNull();
  });
  it('submitting in a thread that was not waiting does not touch the waiting count', () => {
    let { st } = run([[W(2), 1]]);
    st = acknowledgeSubmit(st, false, 100_000)!;
    expect(st.waitingAnnounced).toBe(2);
  });
  it('opening the project ends the unread episode only when no tab still shows unread', () => {
    let { st } = run([[U, 1, 'tab:A']]);
    expect(acknowledgeOpen(st, 2)!.unreadAnnounced).toBe(true); // tab A still shows unread
    st = run([[N, 3, 'tab:A']], st).st;
    st = applySidebarSignal(st, R, 4, { reporter: 'tab:A' }).next;
    st = applySidebarSignal(st, U, 5, { reporter: 'tab:A' }).next; // alerts, announced
    const quiet = applySidebarSignal(st, R, 6, { reporter: 'tab:A' }).next;
    expect(acknowledgeOpen(quiet, 7)!.unreadAnnounced).toBe(false);
  });
  it('the tab in front of the user wins over a lagging tab', () => {
    const { st } = run([[U, 1, 'tab:B'], [U, 2, 'tab:A']]);
    const r = applySidebarSignal(st, N, 3, { reporter: 'tab:A', authoritative: true });
    expect(r.next.unreadAnnounced).toBe(false);
  });
  it('heartbeats keep reporters alive past the TTL', () => {
    let { st } = run([[U, 0, 'tab:B']]);
    st = refreshReporter(st, 'tab:B', 'unread', 200_000)!;
    const r = applySidebarSignal(st, N, 200_001, { reporter: 'tab:A' });
    expect(r.next.unreadAnnounced).toBe(true);
  });
  it('outside the post-install window a first sighting is a real event', () => {
    expect(applySidebarSignal(undefined, W(1), 1, { baselineFirstSighting: false }).alert?.state).toBe('needs_input');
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
