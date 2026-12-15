/** Dashboard/timeline data, dependency graph, next-task recommendation, stalls, reports (virtual). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildReport, recommendNext, renderPeriodReport, statusFingerprint, toStatusFile, type Experiment, type HarnessConfig, type Queue, type QueueTask, type TaskStatus } from '../src/index.js';
import { SimWorld } from './sim.js';

const T0 = '2026-12-20T00:00:00.000Z';
const h = (x: number) => new Date(Date.parse(T0) + x * 3600_000).toISOString();
const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true, mode: 'live', automation: 'autonomous', baseBranch: 'main', branchPrefix: 'harness/',
  maxActiveTasks: 1, maxDispatchPerDay: 4, maxAttemptsPerTask: 3, maxFixRounds: 3, claimLeaseHours: 6,
  autoMergeRisks: ['low'], autoMergeKinds: ['docs'], requireReview: true, ...over,
});
const task = (id: string, deps: string[] = [], over: Partial<QueueTask> = {}): QueueTask => ({
  id, title: `Task ${id}`, goal: id, acceptance: ['ok'], deps, resources: [], risk: 'low', requiredChecks: ['check', 'guard'], kind: 'docs', allowedPaths: ['docs/'], ...over,
});
const q = (...t: QueueTask[]): Queue => ({ version: 1, tasks: t });
const exp = (over: Partial<Experiment> = {}): Experiment => ({ version: 1, id: 'r1', approvedAt: T0, expiresAt: h(96), maxDispatches: 20, goalTasks: [], ...over });
const st = (id: string, state: TaskStatus['state']): TaskStatus => ({
  id, state, attempts: 0, failedAttempts: 0, reason: state, pr: null, branch: null, headSha: null, fixRounds: 0, failingChecks: [], needsReview: false, prOpen: false,
});

describe('recommendNext', () => {
  const queue = q(task('docs'), task('core'), task('ui', ['core']), task('e2e', ['ui']), task('extra', ['docs']));
  it('prefers the ready task that unblocks the most work, then queue order', () => {
    const r = recommendNext(queue, [st('docs', 'ready'), st('core', 'ready'), st('ui', 'pending'), st('e2e', 'pending'), st('extra', 'pending')], null);
    expect(r).toMatchObject({ taskId: 'core', alsoReady: ['docs'] });
    expect(r.why).toMatch(/unblocks 2/);
  });
  it('without ready work it points at the open task, then at what needs the user', () => {
    expect(recommendNext(queue, [st('docs', 'needs_fix'), st('core', 'completed')], null).why).toMatch(/finish the open task/);
    expect(recommendNext(queue, [st('docs', 'unknown'), st('core', 'completed')], null).why).toMatch(/needs the user/);
    expect(recommendNext(queue, [st('docs', 'completed')], null)).toMatchObject({ taskId: null, why: 'all tasks completed' });
  });
});

describe('buildReport over a simulated history', () => {
  it('timeline is GitHub-inferred, ordered, and matches what happened', () => {
    const w = new SimWorld(q(task('a'), task('b', ['a'])), cfg(), { a: { ci: ['failure', 'success'] }, b: { ci: ['success'], workerDelayMin: 300 } }, exp(), T0).run(12, 30);
    const rep = buildReport('o/r', q(task('a'), task('b', ['a'])), cfg(), w.facts, exp());
    expect(rep.source).toBe('github');
    expect(rep.timeline.every((e) => e.source === 'github')).toBe(true);
    expect(rep.timeline.map((e) => `${e.kind}:${e.taskId}`)).toEqual(['pr_opened:a', 'fix_dispatched:a', 'review_dispatched:a', 'merged:a', 'claimed:b']);
    const times = rep.timeline.map((e) => Date.parse(e.at));
    expect([...times].sort((x, y) => x - y)).toEqual(times);
    expect(rep.tasks.find((t) => t.id === 'b')).toMatchObject({ state: 'running', title: 'Task b', deps: ['a'] });
    expect(rep.graph).toContain('t_a --> t_b');
    expect(rep.graph).toMatch(/t_b\["b<br\/>running ★"\]:::run/); // ★ = recommended (finish the open task)
  });

  it('stalls name cause, owner and action; a slow worker is flagged after 2h', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], workerDelayMin: 600 } }, exp(), T0).run(6, 30); // 3h, no PR yet
    const rep = buildReport('o/r', q(task('a')), cfg(), w.facts, exp());
    expect(rep.stalls).toEqual([expect.objectContaining({ taskId: 'a', state: 'running', owner: 'worker' })]);
    expect(rep.stalls[0]!.hours).toBeGreaterThanOrEqual(2);
  });

  it('when stopped, ready work is reported as waiting on the user, and the run state says why', () => {
    const facts = { now: T0, stop: true, branches: [], pulls: [], reviews: [], endedExperiments: [] };
    const rep = buildReport('o/r', q(task('a')), cfg(), facts, null);
    expect(rep.run.state).toBe('stopped');
    expect(rep.recommendation.taskId).toBe('a');
    expect(rep.stalls[0]).toMatchObject({ taskId: 'a', owner: 'user' });
    expect(rep.stalls[0]!.cause).toMatch(/harness not running/);
  });

  it('a failed merge shows up as a user stall and in the timeline', () => {
    const w = new SimWorld(q(task('a')), cfg(), { a: { ci: ['success'], mergeFails: true } }, exp(), T0).run(4, 30);
    const rep = buildReport('o/r', q(task('a')), cfg(), w.facts, exp());
    expect(rep.timeline.map((e) => e.kind)).toContain('merge_failed');
    expect(rep.stalls[0]).toMatchObject({ state: 'unknown', owner: 'user' });
  });

  it('daily and weekly reports count only their window and label the data as inferred', () => {
    const queue = q(task('a'), task('b', ['a']));
    const w = new SimWorld(queue, cfg(), { a: { ci: ['success'] }, b: { ci: ['success'] } }, exp(), T0).run(4, 30);
    w.now = Date.parse(h(30));
    w.run(6, 30);
    const rep = buildReport('o/r', queue, cfg(), w.facts, exp());
    const daily = renderPeriodReport(rep, 'daily');
    const weekly = renderPeriodReport(rep, 'weekly');
    expect(daily).toContain('GitHub 기록에서 추론');
    expect(daily).toMatch(/병합 1 ·/); // only b inside the last 24h
    expect(weekly).toMatch(/병합 2 ·/);
    expect(weekly).toContain('```mermaid');
  });

  it('report over the committed AgentDock files (stopped) builds and recommends nothing new to start', () => {
    const root = new URL('../../../', import.meta.url);
    const j = <T>(p: string) => JSON.parse(readFileSync(new URL(p, root), 'utf8')) as T;
    const rep = buildReport('oyueo-mm/AgentDock', j('.harness/queue.json'), j('.harness/config.json'), { now: T0, stop: true, branches: [], pulls: [] }, null);
    expect(rep.run.state).toBe('stopped');
    expect(rep.decision.action).toBe('none');
  });

  it('status.json: ids, states, numbers and times only; stable fingerprint between identical runs', () => {
    const queue = q(task('a'), task('b', ['a']));
    const w = new SimWorld(queue, cfg(), { a: { ci: ['success'] }, b: { ci: ['success'], workerDelayMin: 600 } }, exp(), T0).run(5, 30);
    const s1 = toStatusFile(buildReport('o/r', queue, cfg(), w.facts, exp()));
    expect(s1).toMatchObject({ schema: 1, source: 'github', mode: 'live', run: 'live', experiment: { id: 'r1', maxDispatches: 20, used: 3 } });
    expect(s1.tasks).toEqual([
      expect.objectContaining({ id: 'a', state: 'done', dependsOn: [] }),
      expect.objectContaining({ id: 'b', state: 'running', pr: null, dependsOn: ['a'] }),
    ]);
    expect(s1.budget).toMatchObject({ dayLimit: 4, usedToday: 3 });
    expect(Date.parse(s1.budget.windowResetAt!)).toBe(Date.parse(T0) + 24 * 3600_000);
    expect(JSON.stringify(s1)).not.toContain('Task '); // titles never leave the queue
    const later = toStatusFile(buildReport('o/r', queue, cfg(), { ...w.facts, now: new Date(w.now + 60_000).toISOString() }, exp()));
    expect(statusFingerprint(later)).toBe(statusFingerprint(s1));
    expect(later.updatedAt).not.toBe(s1.updatedAt);
  });

  it('status.json mode when stopped', () => {
    const s = toStatusFile(buildReport('o/r', q(task('a')), cfg(), { now: T0, stop: true, branches: [], pulls: [] }, null));
    expect(s).toMatchObject({ mode: 'stopped', run: 'stopped', experiment: null, next: 'a' });
    // live config without an approval cannot run anything: mode says stopped, run says why
    const na = toStatusFile(buildReport('o/r', q(task('a')), cfg(), { now: T0, stop: false, branches: [], pulls: [] }, null));
    expect(na).toMatchObject({ mode: 'stopped', run: 'not_approved' });
    expect(s.stalls[0]).toMatchObject({ taskId: 'a', owner: 'user' });
  });
});
