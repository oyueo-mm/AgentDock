import { dayKey, pruneStats, recordAlert, recordResponse, summarize, sweepResponses, type Stats } from '../../src/core/stats';

const T0 = new Date(2026, 11, 13, 10, 0, 0).getTime();
const MIN = 60_000;

describe('stats', () => {
  it('counts alerts by kind, hour and project; ignores unknown kinds', () => {
    const s: Stats = {};
    recordAlert(s, 'completed', 'A', T0);
    recordAlert(s, 'needs_approval', 'A', T0 + MIN);
    recordAlert(s, 'needs_input', 'B', T0 + 2 * MIN);
    recordAlert(s, 'working', 'B', T0);
    const d = s[dayKey(T0)]!;
    expect(d.counts).toMatchObject({ completed: 1, needs_approval: 1, needs_input: 1 });
    expect(d.byHour[10]).toBe(3);
    expect(d.byProject.A).toMatchObject({ alerts: 2, attention: 1 });
  });
  it('buckets response times and ignores absurd ones', () => {
    const s: Stats = {};
    recordResponse(s, T0, T0 + 30_000, 'A');
    recordResponse(s, T0, T0 + 3 * MIN, 'A');
    recordResponse(s, T0, T0 + 20 * MIN, 'B');
    recordResponse(s, T0, T0 - 1, 'B');
    recordResponse(s, T0, T0 + 13 * 3600_000, 'B');
    const d = s[dayKey(T0)]!;
    expect(d.responseCount).toBe(3);
    expect(d.responseBuckets).toEqual([1, 1, 0, 1, 0]);
  });
  it('sweep closes attention alerts once, when the session leaves the state', () => {
    const s: Stats = {};
    const alerts = [
      { sessionKey: 'k', state: 'needs_approval', at: T0 },
      { sessionKey: 'k', state: 'completed', at: T0 },
      { sessionKey: 'gone', state: 'needs_input', at: T0 },
    ] as Array<{ sessionKey: string; state: string; at: number; resolvedAt?: number }>;
    const sessions: Record<string, { state: string; stateSince: number }> = { k: { state: 'needs_approval', stateSince: T0 } };
    sweepResponses(alerts, sessions, s, T0 + MIN, () => 'A');
    expect(alerts[0]!.resolvedAt).toBeUndefined();
    sessions.k = { state: 'working', stateSince: T0 + 4 * MIN };
    sweepResponses(alerts, sessions, s, T0 + 5 * MIN, () => 'A');
    sweepResponses(alerts, sessions, s, T0 + 6 * MIN, () => 'A');
    expect(alerts[0]!.resolvedAt).toBe(T0 + 4 * MIN);
    expect(s[dayKey(T0)]!.responseCount).toBe(1);
    expect(s[dayKey(T0)]!.responseMsSum).toBe(4 * MIN);
    expect(alerts[1]!.resolvedAt).toBeUndefined();
    sweepResponses(alerts, sessions, s, T0 + 13 * 3600_000, () => 'A');
    expect(alerts[2]!.resolvedAt).toBe(-1);
  });
  it('a closed tab / unknown state is not counted as the user answering', () => {
    const s: Stats = {};
    for (const state of ['disconnected', 'unknown']) {
      const alerts = [{ sessionKey: 'k', state: 'needs_input', at: T0 }] as Array<{ sessionKey: string; state: string; at: number; resolvedAt?: number }>;
      expect(sweepResponses(alerts, { k: { state, stateSince: T0 + MIN } }, s, T0 + 2 * MIN, () => 'A')).toBe(false);
      expect(alerts[0]!.resolvedAt).toBe(-1);
    }
    expect(s[dayKey(T0)]).toBeUndefined();
  });
  it('summarizes a range with empty days, median bucket and projects; prunes old days', () => {
    const s: Stats = {};
    recordAlert(s, 'completed', 'A', T0 - 2 * 86_400_000);
    recordAlert(s, 'needs_input', 'B', T0);
    recordResponse(s, T0, T0 + 2 * MIN, 'B');
    recordResponse(s, T0, T0 + 90 * MIN, 'B');
    recordResponse(s, T0, T0 + 3 * MIN, 'B');
    const sum = summarize(s, T0, 7);
    expect(sum.days).toHaveLength(7);
    expect(sum.days.at(-1)).toMatchObject({ completed: 0, attention: 1 });
    expect(sum.days.at(-3)).toMatchObject({ completed: 1 });
    expect(sum.medianBucket).toBe(1);
    expect(sum.projects.find((p) => p.name === 'B')?.avgResponseMs).toBe(((2 + 90 + 3) * MIN) / 3);
    expect(sum.busiestHour).toBe(10);
    const old = { ...s, '2020-01-01': s[dayKey(T0)]! };
    expect(Object.keys(pruneStats(old, T0))).not.toContain('2020-01-01');
  });
});
