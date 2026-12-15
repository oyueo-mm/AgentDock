/**
 * End-to-end lifecycle simulations — VIRTUAL verification.
 * Covers the paths the 2026-12-13 live experiment did not exercise (fix loop, review fail).
 */
import { describe, expect, it } from 'vitest';
import type { Experiment, HarnessConfig, Queue, QueueTask } from '../src/index.js';
import { SimWorld } from './sim.js';

const T0 = '2026-12-15T00:00:00Z';
const h = (n: number) => new Date(Date.parse(T0) + n * 3600_000).toISOString();
const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true, mode: 'live', automation: 'autonomous', baseBranch: 'main', branchPrefix: 'harness/',
  maxActiveTasks: 1, maxDispatchPerDay: 4, maxAttemptsPerTask: 3, maxFixRounds: 3, claimLeaseHours: 6,
  autoMergeRisks: ['low'], autoMergeKinds: ['docs', 'tests'], requireReview: true, ...over,
});
const task = (id: string, over: Partial<QueueTask> = {}): QueueTask => ({
  id, title: id, goal: id, acceptance: ['ok'], deps: [], resources: [], risk: 'low',
  requiredChecks: ['check', 'guard'], kind: 'docs', allowedPaths: ['docs/'], ...over,
});
const q = (...t: QueueTask[]): Queue => ({ version: 1, tasks: t });
const exp = (over: Partial<Experiment> = {}): Experiment => ({
  version: 1, id: 'sim-1', approvedAt: T0, expiresAt: h(48), maxDispatches: 8, goalTasks: ['a', 'b'], ...over,
});

describe('simulated lifecycle', () => {
  it('happy path: start → review → merge → follow-up start → review → merge → goal reached, then nothing', () => {
    const w = new SimWorld(q(task('a'), task('b', { deps: ['a'] })), cfg(), { a: { ci: ['success'] }, b: { ci: ['success'] } }, exp(), T0).run(10);
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'review:a', 'merge:a', 'start:b', 'review:b', 'merge:b']);
    expect(w.trace.map((t) => t.experiment)).toContain('goal_reached');
    expect(w.ended).toEqual(['sim-1']);
    // once the end is recorded, the same id is refused for good
    expect(w.trace.at(-1)!.experiment).toBe('invalid');
    expect(w.dispatches()).toBe(4);
  });

  it('CI failure → bounded fix round → review fail → second fix → review pass → merge (same sha)', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['failure', 'success', 'success'], reviews: ['fail', 'pass'] } }, exp({ goalTasks: ['a'] }), T0).run(60);
    // 5 AI runs > 4/day: the fifth waits for the rolling 24h window
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'fix:a', 'review:a', 'fix:a', 'review:a', 'merge:a']);
    const fixes = w.trace.filter((t) => t.decision.action === 'fix').map((t) => (t.decision as { failingChecks: string[] }).failingChecks);
    expect(fixes).toEqual([['check', 'guard'], ['review']]);
    expect(w.ended).toEqual(['sim-1']);
  });

  it('a task that never goes green stops after maxFixRounds; dependents are blocked, no infinite loop', () => {
    const w = new SimWorld(q(task('a'), task('b', { deps: ['a'] })), cfg(), { a: { ci: ['failure'] }, b: { ci: ['success'] } }, exp({ maxDispatches: 20 }), T0).run(12);
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'fix:a', 'fix:a', 'fix:a']);
    expect(w.trace.slice(-3).every((t) => t.decision.action === 'none')).toBe(true);
  });

  it('experiment budget exhausts mid-way and stays stopped after the 24h window recovers', () => {
    const w = new SimWorld(q(task('a'), task('b', { deps: ['a'] })), cfg(), { a: { ci: ['success'] }, b: { ci: ['success'] } }, exp({ maxDispatches: 3, expiresAt: h(100) }), T0);
    w.run(8);
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'review:a', 'merge:a', 'start:b']);
    expect(w.trace.map((t) => t.experiment)).toContain('exhausted');
    expect(w.ended).toEqual(['sim-1']);
    w.now = Date.parse(h(40)); // well past any rolling 24h window
    w.run(4);
    expect(w.trace.slice(-4).every((t) => t.decision.action === 'none' && t.experiment === 'invalid')).toBe(true);
  });

  it('daily cap paces work across days inside one approval', () => {
    const w = new SimWorld(q(task('a'), task('b', { deps: ['a'] })), cfg({ maxDispatchPerDay: 2 }), { a: { ci: ['success'] }, b: { ci: ['success'] } }, exp({ expiresAt: h(72) }), T0);
    w.run(6);
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'review:a', 'merge:a']);
    w.now = Date.parse(h(25));
    w.run(4);
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'review:a', 'merge:a', 'start:b', 'review:b', 'merge:b']);
  });

  it('expiry stops everything, including a merge that would otherwise be next', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'] } }, exp({ expiresAt: h(0.75), goalTasks: ['a'] }), T0).run(4);
    expect(w.actions()).toEqual(['start:a', 'review:a', 'none', 'none']);
    expect(w.trace.map((t) => t.experiment)).toEqual(['active', 'active', 'expired', 'invalid']);
  });

  it('no approval → the world never changes', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'] } }, null, T0).run(5);
    expect(w.actions()).toEqual(Array(5).fill('none'));
    expect(w.facts.branches).toEqual([]);
  });

  it('out-of-scope changes fail the task instead of being reviewed or merged', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], files: ['docs/a.md', '.github/workflows/x.yml'] } }, exp({ goalTasks: ['a'] }), T0).run(4);
    expect(w.actions()).toEqual(['start:a', 'none', 'none', 'none']);
  });

  it('emergency STOP mid-run halts dispatch and merge; removing it resumes without duplicates', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'] } }, exp({ goalTasks: ['a'] }), T0).run(2);
    expect(w.actions()).toEqual(['start:a', 'review:a']);
    w.facts.stop = true;
    w.run(3);
    expect(w.actions().slice(-3)).toEqual(['none', 'none', 'none']);
    w.facts.stop = false;
    w.run(2);
    expect(w.actions().filter((a) => a !== 'none')).toEqual(['start:a', 'review:a', 'merge:a']);
    expect(w.dispatches()).toBe(2);
  });

  it('a config above the policy caps is refused at plan time even if it reached main', () => {
    const w = new SimWorld(q(task('a')), cfg({ maxDispatchPerDay: 10 }), { a: { ci: ['success'] } }, exp({ goalTasks: ['a'] }), T0).run(3);
    expect(w.actions()).toEqual(['none', 'none', 'none']);
    expect((w.trace[0]!.decision as { reason: string }).reason).toMatch(/config exceeds policy caps/);
  });

  it('an approval above the policy caps is invalid (no dispatch)', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'] } }, exp({ maxDispatches: 100 }), T0).run(2);
    expect(w.actions()).toEqual(['none', 'none']);
    expect(w.trace[0]!.experiment).toBe('invalid');
  });
});
