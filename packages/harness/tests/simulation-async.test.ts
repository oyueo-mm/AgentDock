/**
 * Asynchronous execution and failure recovery in the virtual GitHub world: sessions and CI take
 * time, runs get lost, the merge job fails. The scheduler must never double-dispatch while work
 * is in flight, and every stuck state must fail closed (no loop, no merge) within a bounded time.
 */
import { describe, expect, it } from 'vitest';
import type { Experiment, HarnessConfig, Queue, QueueTask } from '../src/index.js';
import { SimWorld } from './sim.js';

const T0 = '2026-12-20T00:00:00.000Z';
const h = (x: number) => new Date(Date.parse(T0) + x * 3600_000).toISOString();
const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true, mode: 'live', automation: 'autonomous', baseBranch: 'main', branchPrefix: 'harness/',
  maxActiveTasks: 1, maxDispatchPerDay: 4, maxAttemptsPerTask: 3, maxFixRounds: 3, claimLeaseHours: 6,
  autoMergeRisks: ['low'], autoMergeKinds: ['docs', 'tests'], requireReview: true, ...over,
});
const task = (id: string, over: Partial<QueueTask> = {}): QueueTask => ({
  id, title: id, goal: id, acceptance: ['ok'], deps: [], resources: [], risk: 'low', requiredChecks: ['check', 'guard'],
  kind: 'docs', allowedPaths: ['docs/'], ...over,
});
const q = (...t: QueueTask[]): Queue => ({ version: 1, tasks: t });
const exp = (over: Partial<Experiment> = {}): Experiment => ({
  version: 1, id: 'sim-async', approvedAt: T0, expiresAt: h(96), maxDispatches: 10, goalTasks: ['a'], ...over,
});
const busy = (w: SimWorld) => w.actions().filter((a) => a !== 'none');

describe('asynchronous runs', () => {
  it('slow worker, CI and reviewer: waits while in flight, never dispatches twice', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], workerDelayMin: 50, ciDelayMin: 20, reviewDelayMin: 40 } }, exp(), T0).run(16, 15);
    expect(busy(w)).toEqual(['start:a', 'review:a', 'merge:a']);
    expect(w.dispatches()).toBe(2);
    // every tick between start and review saw the claim (running) or pending CI (verifying): no action
    const gap = w.actions().slice(1, w.actions().indexOf('review:a'));
    expect(gap.length).toBeGreaterThanOrEqual(4);
    expect(gap.every((a) => a === 'none')).toBe(true);
  });

  it('slow fix round: no second fix while the first is still running', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['failure', 'success'], workerDelayMin: 90 } }, exp(), T0).run(24, 15);
    expect(busy(w)).toEqual(['start:a', 'fix:a', 'review:a', 'merge:a']);
  });
});

describe('failure recovery', () => {
  it('a lost start run (no PR) is retried as a new attempt only after the claim lease expires', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], workerLost: [0] } }, exp(), T0).run(20, 30);
    expect(busy(w)).toEqual(['start:a', 'start:a', 'review:a', 'merge:a']);
    const starts = w.trace.filter((t) => t.decision.action === 'start');
    expect(starts.map((t) => (t.decision as { branch: string }).branch)).toEqual(['harness/a/a1', 'harness/a/a2']);
    expect(Date.parse(starts[1]!.at) - Date.parse(starts[0]!.at)).toBeGreaterThanOrEqual(6 * 3600_000);
  });

  it('every start run lost: stops after maxAttemptsPerTask, no endless retries', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], workerLost: [0, 1, 2, 3, 4] } }, exp({ expiresAt: h(160) }), T0).run(60, 60);
    expect(busy(w)).toEqual(['start:a', 'start:a', 'start:a']);
  });

  it('a lost fix run fails closed after the lease instead of re-dispatching on the same head', () => {
    const w = new SimWorld(q(task('a'), task('b', { deps: ['a'] })), cfg(), { a: { ci: ['failure'], workerLost: [1] }, b: { ci: ['success'] } }, exp({ goalTasks: ['b'] }), T0).run(30, 30);
    expect(busy(w)).toEqual(['start:a', 'fix:a']);
    const st = w.tick().statuses;
    expect(st.find((s) => s.id === 'a')).toMatchObject({ state: 'unknown' });
    expect(st.find((s) => s.id === 'a')!.reason).toMatch(/pushed no commit/);
    expect(st.find((s) => s.id === 'b')!.state).toBe('blocked');
  });

  it('a lost review fails closed (unknown) after the lease: no re-review loop, no merge', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], reviewLost: [0] } }, exp(), T0).run(30, 30);
    expect(busy(w)).toEqual(['start:a', 'review:a']);
    expect(w.tick().statuses[0]).toMatchObject({ state: 'unknown' });
  });

  it('a failed merge is recorded once and never retried', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], mergeFails: true } }, exp(), T0).run(10, 30);
    expect(busy(w)).toEqual(['start:a', 'review:a', 'merge:a']);
    expect(w.tick().statuses[0]!.reason).toMatch(/auto-merge of .* failed/);
  });

  it('back-to-back Dispatch runs: the second sees the first claim and does not dispatch again', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], workerDelayMin: 120 } }, exp(), T0);
    w.tick(); // run 1 claims
    w.tick(); // run 2 (same minute) sees the claim branch → running
    expect(w.actions()).toEqual(['start:a', 'none']);
    expect(w.facts.branches).toHaveLength(1);
  });
});
