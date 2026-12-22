/** Experiment approval lifecycle — VIRTUAL verification (fixtures, no network). */
import { describe, expect, it } from 'vitest';
import { countDispatchesSince, evaluateExperiment } from '../src/github/experiment.js';
import { renderSummary, schedule, type CommitFact, type Experiment, type GitHubFacts, type HarnessConfig, type PullFact, type Queue, type QueueTask } from '../src/index.js';

const NOW = '2026-12-13T12:00:00Z';
const at = (h: number) => new Date(Date.parse(NOW) + h * 3600_000).toISOString();
const S1 = '1'.repeat(40);
const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true, mode: 'live', automation: 'autonomous', baseBranch: 'main', branchPrefix: 'harness/',
  maxActiveTasks: 1, maxDispatchPerDay: 4, maxAttemptsPerTask: 3, maxFixRounds: 3, claimLeaseHours: 6,
  autoMergeRisks: ['low'], autoMergeKinds: ['docs', 'tests'], requireReview: true, ...over,
});
const qt = (id: string, over: Partial<QueueTask> = {}): QueueTask => ({
  id, title: id, goal: id, acceptance: ['ok'], deps: [], resources: [], risk: 'low',
  requiredChecks: ['check', 'guard'], kind: 'docs', allowedPaths: ['docs/'], ...over,
});
const queue = (...t: QueueTask[]): Queue => ({ version: 1, tasks: t });
const PASS = { check: 'success', guard: 'success' };
const commit = (sha: string, over: Partial<CommitFact> = {}): CommitFact => ({
  sha, checks: Object.entries(PASS).map(([name, conclusion]) => ({ name, conclusion })), dispatchedAt: null, ...over,
});
const pr = (n: number, headRef: string, over: Partial<PullFact> = {}): PullFact => ({
  number: n, state: 'open', merged: false, headRef, sameRepo: true, createdAt: at(-1), commits: [], files: ['docs/a.md'], ...over,
});
const facts = (over: Partial<GitHubFacts> = {}): GitHubFacts => ({ now: NOW, stop: false, branches: [], pulls: [], reviews: [], ...over });
const exp = (over: Partial<Experiment> = {}): Experiment => ({
  version: 1, id: 'exp-2', approvedAt: at(-2), expiresAt: at(10), maxDispatches: 3, goalTasks: ['a', 'b'], ...over,
});

describe('experiment approval gate', () => {
  it('no approval file → nothing runs (CLI passes null)', () => {
    const r = schedule(queue(qt('a')), cfg(), facts(), null);
    expect(r.decision).toMatchObject({ action: 'none', reason: expect.stringMatching(/not_approved/) });
    expect(r.experiment!.state).toBe('not_approved');
  });

  it('active approval → normal scheduling; summary shows usage', () => {
    const r = schedule(queue(qt('a'), qt('b', { deps: ['a'] })), cfg(), facts(), exp());
    expect(r.decision).toMatchObject({ action: 'start', taskId: 'a' });
    expect(r.experiment).toMatchObject({ state: 'active', used: 0, max: 3 });
    expect(renderSummary(r, true)).toContain('실험: `exp-2` — **active** (0/3회)');
  });

  it('expired or not yet started → no dispatch and no merge', () => {
    const verified = pr(5, 'harness/a/a1', { commits: [commit(S1, { reviewDispatchedAt: at(-0.5) })] });
    const f = facts({ pulls: [verified], reviews: [{ taskId: 'a', sha: S1, verdict: 'pass' }] });
    expect(schedule(queue(qt('a'), qt('b')), cfg(), f).decision.action).toBe('merge'); // sanity without gate
    const expired = schedule(queue(qt('a'), qt('b')), cfg(), f, exp({ expiresAt: at(-0.1) }));
    expect(expired.decision).toMatchObject({ action: 'none', reason: expect.stringMatching(/expired/) });
    const future = schedule(queue(qt('a'), qt('b')), cfg(), facts(), exp({ approvedAt: at(1), expiresAt: at(5) }));
    expect(future.experiment!.state).toBe('not_started');
    expect(future.decision.action).toBe('none');
  });

  it('total budget counts only dispatches since approval; exhausted stays exhausted after the 24h window recovers', () => {
    // two dispatches before approval (previous experiment) do not count
    const old = pr(1, 'harness/x/a1', { state: 'closed', merged: true, createdAt: at(-30), commits: [commit('o1', { reviewDispatchedAt: at(-29) })] });
    const a = pr(2, 'harness/a/a1', { state: 'closed', merged: true, createdAt: at(-1.5), commits: [commit('h1', { reviewDispatchedAt: at(-1) })] });
    const b = { name: 'harness/b/a1', sha: 'x', date: at(-0.5) };
    const f = facts({ pulls: [old, a], branches: [b] });
    expect(countDispatchesSince(cfg(), f, Date.parse(exp().approvedAt))).toBe(3);
    const q = queue(qt('x'), qt('a'), qt('b'), qt('c'));
    const r = schedule(q, cfg(), f, exp({ goalTasks: ['c'] }));
    expect(r.experiment).toMatchObject({ state: 'exhausted', used: 3 });
    expect(r.decision.action).toBe('none');
    // 30 hours later the rolling daily cap is free again, but the experiment is still exhausted
    const later = { ...f, now: at(30), branches: [{ ...b }] };
    const r2 = schedule(q, cfg(), later, exp({ goalTasks: ['c'], expiresAt: at(40) }));
    expect(r2.dispatchesLast24h).toBe(0);
    expect(r2.experiment!.state).toBe('exhausted');
    expect(r2.decision.action).toBe('none');
  });

  it('an exhausted experiment may still merge work already reviewed (merge uses no AI)', () => {
    const verified = pr(5, 'harness/a/a1', { createdAt: at(-1), commits: [commit(S1, { reviewDispatchedAt: at(-0.5) })] });
    const f = facts({ pulls: [verified], branches: [{ name: 'harness/z/a1', sha: 'z', date: at(-1.2) }], reviews: [{ taskId: 'a', sha: S1, verdict: 'pass' }] });
    const r = schedule(queue(qt('a'), qt('z'), qt('b')), cfg(), f, exp({ maxDispatches: 2, goalTasks: ['b'] }));
    expect(r.experiment!.state).toBe('exhausted');
    expect(r.decision).toMatchObject({ action: 'merge', headSha: S1 });
  });

  it('goal reached → experiment ends even with budget and time left', () => {
    const done = (n: number, id: string) => pr(n, `harness/${id}/a1`, { state: 'closed', merged: true, commits: [commit(`m${n}`)] });
    const r = schedule(queue(qt('a'), qt('b'), qt('c')), cfg(), facts({ pulls: [done(1, 'a'), done(2, 'b')] }), exp());
    expect(r.experiment!.state).toBe('goal_reached');
    expect(r.decision).toMatchObject({ action: 'none', reason: expect.stringMatching(/goal_reached/) });
  });

  it('malformed approvals are invalid (fail closed)', () => {
    const st = (e: Experiment) => evaluateExperiment(e, cfg(), facts(), [{ id: 'a', state: 'ready' } as never]);
    expect(st(exp({ expiresAt: 'soon' })).state).toBe('invalid');
    expect(st(exp({ expiresAt: at(-3) })).state).toBe('invalid'); // expires before approval
    expect(st(exp({ maxDispatches: 1.5 })).state).toBe('invalid');
    expect(st(exp({ maxDispatches: undefined } as never)).state).toBe('invalid');
    expect(st(exp({ id: 'Bad Id' })).state).toBe('invalid');
    expect(st(exp({ goalTasks: ['nope'] })).state).toBe('invalid');
    expect(schedule(queue(qt('a')), cfg(), facts(), exp({ id: 'Bad Id', goalTasks: [] })).decision.action).toBe('none');
  });

  it('an id whose end was recorded never restarts, even with a longer expiry or bigger budget', () => {
    const r = schedule(queue(qt('a'), qt('b')), cfg(), facts({ endedExperiments: [{ id: 'exp-2', state: 'exhausted' }] }), exp({ maxDispatches: 99 }));
    expect(r.experiment).toMatchObject({ state: 'invalid', reason: expect.stringMatching(/already ended/) });
    expect(r.decision.action).toBe('none');
    expect(schedule(queue(qt('a'), qt('b')), cfg(), facts({ endedExperiments: [{ id: 'exp-1', state: 'exhausted' }] }), exp()).decision.action).toBe('start');
  });

  it('emergency stop still wins over an active approval', () => {
    expect(schedule(queue(qt('a'), qt('b')), cfg(), facts({ stop: true }), exp()).decision.action).toBe('none');
  });
});

describe('approval without a run-count limit (maxDispatches: null)', () => {
  const branches = Array.from({ length: 30 }, (_, i) => ({ name: `harness/x${i}/a1`, sha: 's', date: at(-1) }));
  const c = cfg({ maxDispatchPerDay: null });
  const q = queue(qt('a'), qt('b'));

  it('keeps dispatching past the old caps and shows the count without a limit', () => {
    const r = schedule(q, c, facts({ branches }), exp({ maxDispatches: null }));
    expect(r.experiment).toMatchObject({ state: 'active', used: 30, max: null });
    expect(r.decision).toMatchObject({ action: 'start', taskId: 'a' });
    expect(renderSummary(r, true)).toContain('30회, 제한 없음');
  });

  it('expiry, stop and the per-task attempt limit still hold', () => {
    const e = exp({ maxDispatches: null });
    expect(schedule(q, c, facts({ branches, now: at(11) }), e).experiment!.state).toBe('expired');
    expect(schedule(q, c, facts({ stop: true }), e).decision.action).toBe('none');
    const dead = [1, 2, 3].map((n) => ({ name: `harness/a/a${n}`, sha: 's', date: at(-20 + n) }));
    expect(schedule(queue(qt('a')), c, facts({ branches: dead }), exp({ maxDispatches: null, goalTasks: ['a'] })).decision).toEqual({ action: 'none', reason: 'no ready task' });
  });
});
