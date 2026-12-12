/**
 * Continuous-experiment safeguards — VIRTUAL verification (fixtures, no network):
 * auto-merge eligibility, independent review on the exact head commit, change-scope check.
 */
import { describe, expect, it } from 'vitest';
import {
  autoMergeEligible,
  buildFirePayload,
  checkScope,
  countDispatches,
  parseReviewRefs,
  renderSummary,
  schedule,
  type CommitFact,
  type GitHubFacts,
  type HarnessConfig,
  type PullFact,
  type Queue,
  type QueueTask,
  type ReviewFact,
} from '../src/index.js';

const NOW = '2026-12-12T12:00:00Z';
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3600_000).toISOString();
const S1 = '1'.repeat(40);
const S2 = '2'.repeat(40);

const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true,
  mode: 'live',
  automation: 'autonomous',
  baseBranch: 'main',
  branchPrefix: 'harness/',
  maxActiveTasks: 1,
  maxDispatchPerDay: 4,
  maxAttemptsPerTask: 3,
  maxFixRounds: 3,
  claimLeaseHours: 6,
  autoMergeRisks: ['low'],
  autoMergeKinds: ['docs', 'tests', 'improvement'],
  requireReview: true,
  protectedPaths: ['scripts/', 'package.json'],
  ...over,
});
const qt = (id: string, over: Partial<QueueTask> = {}): QueueTask => ({
  id,
  title: id,
  goal: `do ${id}`,
  acceptance: ['works'],
  deps: [],
  resources: [],
  risk: 'low',
  requiredChecks: ['check', 'guard'],
  kind: 'docs',
  allowedPaths: ['docs/harness/'],
  ...over,
});
const queue = (...tasks: QueueTask[]): Queue => ({ version: 1, tasks });
const PASS = { check: 'success', guard: 'success' };
const commit = (sha: string, checks: Record<string, string | null>, over: Partial<CommitFact> = {}): CommitFact => ({
  sha,
  checks: Object.entries(checks).map(([name, conclusion]) => ({ name, conclusion })),
  dispatchedAt: null,
  ...over,
});
const pr = (n: number, headRef: string, over: Partial<PullFact> = {}): PullFact => ({
  number: n,
  state: 'open',
  merged: false,
  headRef,
  sameRepo: true,
  createdAt: hoursAgo(1),
  commits: [],
  files: ['docs/harness/x.md'],
  ...over,
});
const facts = (pulls: PullFact[], reviews: ReviewFact[] = [], over: Partial<GitHubFacts> = {}): GitHubFacts => ({
  now: NOW,
  stop: false,
  branches: [],
  pulls,
  reviews,
  ...over,
});

describe('auto-merge eligibility', () => {
  it('needs autonomous + allowed risk + allowed kind + declared path scope', () => {
    expect(autoMergeEligible(qt('a'), cfg())).toBe(true);
    expect(autoMergeEligible(qt('a'), cfg({ automation: 'supervised' }))).toBe(false);
    expect(autoMergeEligible(qt('a', { risk: 'high' }), cfg())).toBe(false);
    expect(autoMergeEligible(qt('a', { kind: 'security' }), cfg())).toBe(false);
    expect(autoMergeEligible(qt('a', { kind: 'config' }), cfg())).toBe(false);
    expect(autoMergeEligible(qt('a', { kind: undefined }), cfg())).toBe(false);
    expect(autoMergeEligible(qt('a', { allowedPaths: undefined }), cfg())).toBe(false);
    expect(autoMergeEligible(qt('a', { allowedPaths: [] }), cfg())).toBe(false);
    expect(autoMergeEligible(qt('a'), cfg({ autoMergeKinds: undefined }))).toBe(false);
    expect(autoMergeEligible(qt('a', { requiredChecks: ['check'] }), cfg())).toBe(false); // Guard must be required
  });

  it('an ineligible verified PR waits for the user, never review/merge', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS)] });
    const r = schedule(queue(qt('a', { kind: 'feature' })), cfg(), facts([p]));
    expect(r.decision.action).toBe('none');
    expect(r.statuses[0]!.state).toBe('awaiting_merge');
    expect(r.notices.join()).toMatch(/사용자 병합 대기/);
  });
});

describe('independent review on the exact head commit', () => {
  it('checks green but no review → review decision for that head sha (counts as a dispatch)', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS)] });
    const r = schedule(queue(qt('a')), cfg(), facts([p]));
    expect(r.decision).toEqual({ action: 'review', taskId: 'a', pr: 5, branch: 'harness/a/a1', headSha: S1 });
    expect(r.statuses[0]).toMatchObject({ state: 'verifying', needsReview: true });
    const text = buildFirePayload(r.decision, queue(qt('a')), cfg(), 'o/r')!;
    const json = JSON.parse(text.split('```json\n')[1]!.split('\n```')[0]!);
    expect(json).toMatchObject({ action: 'review', pr: 5, headSha: S1, reviewRefPass: `harness-review/a/${S1}-pass`, autoMergeAllowed: true });
    expect(renderSummary(r, true)).toContain('독립 검증');
  });

  it('review dispatched and in progress → reviewing, no second review; stale → unknown', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) })] });
    const r = schedule(queue(qt('a'), qt('b')), cfg(), facts([p]));
    expect(r.statuses[0]!.state).toBe('reviewing');
    expect(r.decision.action).toBe('none'); // max active 1: b does not start either
    const stale = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(7) })] });
    expect(schedule(queue(qt('a')), cfg(), facts([stale])).statuses[0]!.state).toBe('unknown');
  });

  it('review pass on the head sha → merge exactly that sha', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) })] });
    const r = schedule(queue(qt('a')), cfg(), facts([p], [{ taskId: 'a', sha: S1, verdict: 'pass' }]));
    expect(r.decision).toEqual({ action: 'merge', taskId: 'a', pr: 5, branch: 'harness/a/a1', headSha: S1 });
  });

  it('a pass for an older commit does not cover a new head commit', () => {
    const p = pr(5, 'harness/a/a1', {
      commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(1) }), commit(S2, PASS)],
    });
    const r = schedule(queue(qt('a')), cfg(), facts([p], [{ taskId: 'a', sha: S1, verdict: 'pass' }]));
    expect(r.decision).toMatchObject({ action: 'review', headSha: S2 });
  });

  it('a verdict without a dispatched review on that commit is ignored (worker cannot self-approve)', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS)] });
    const r = schedule(queue(qt('a')), cfg(), facts([p], [{ taskId: 'a', sha: S1, verdict: 'pass' }]));
    expect(r.decision.action).toBe('review');
  });

  it('a pass for another task does not count', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) })] });
    const r = schedule(queue(qt('a')), cfg(), facts([p], [{ taskId: 'b', sha: S1, verdict: 'pass' }]));
    expect(r.statuses[0]!.state).toBe('reviewing');
  });

  it('review fail → limited fix round with failing ["review"], then gives up after maxFixRounds', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) })] });
    const r = schedule(queue(qt('a')), cfg(), facts([p], [{ taskId: 'a', sha: S1, verdict: 'fail' }]));
    expect(r.decision).toMatchObject({ action: 'fix', failingChecks: ['review'], round: 1, headSha: S1 });
    const exhausted = pr(5, 'harness/a/a1', {
      commits: [
        commit('c1', PASS, { dispatchedAt: hoursAgo(5) }),
        commit('c2', PASS, { dispatchedAt: hoursAgo(4) }),
        commit('c3', PASS, { dispatchedAt: hoursAgo(3) }),
        commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) }),
      ],
    });
    const r2 = schedule(queue(qt('a')), cfg(), facts([exhausted], [{ taskId: 'a', sha: S1, verdict: 'fail' }]));
    expect(r2.statuses[0]!.state).toBe('failed');
    expect(r2.decision.action).toBe('none');
  });

  it('requireReview false skips review; failing CI never reaches review', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS)] });
    expect(schedule(queue(qt('a')), cfg({ requireReview: false }), facts([p])).decision.action).toBe('merge');
    const red = pr(5, 'harness/a/a1', { commits: [commit(S1, { check: 'failure', guard: 'success' })] });
    expect(schedule(queue(qt('a')), cfg(), facts([red])).decision.action).toBe('fix');
  });

  it('review dispatches count toward the daily cap; cap and stop block reviews', () => {
    const p = pr(5, 'harness/a/a1', { createdAt: hoursAgo(30), commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(1) })] });
    expect(countDispatches(cfg(), facts([p]))).toBe(1); // claim older than 24h; the review counts
    const recent = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(1) })] });
    expect(countDispatches(cfg(), facts([recent]))).toBe(2); // claim + review
    const fresh = pr(5, 'harness/a/a1', { createdAt: hoursAgo(1), commits: [commit(S1, PASS)] });
    const branches = [{ name: 'harness/a/a1', sha: 'x', date: hoursAgo(2) }];
    expect(schedule(queue(qt('a')), cfg({ maxDispatchPerDay: 1 }), facts([fresh], [], { branches })).decision.action).toBe('none');
    expect(schedule(queue(qt('a')), cfg(), facts([fresh], [], { stop: true })).decision.action).toBe('none');
  });

  it('after merge the dependent task starts automatically', () => {
    const merged = pr(5, 'harness/a/a1', { state: 'closed', merged: true, commits: [commit(S1, PASS)] });
    const r = schedule(queue(qt('a'), qt('b', { deps: ['a'] })), cfg(), facts([merged]));
    expect(r.decision).toMatchObject({ action: 'start', taskId: 'b', branch: 'harness/b/a1' });
  });
});

describe('review findings: trusted re-checks in the plan job', () => {
  it('a PR whose files break scope is failed even when every check (incl. a faked guard) and review passed', () => {
    const p = pr(5, 'harness/a/a1', {
      files: ['docs/harness/x.md', '.github/workflows/harness-guard.yml'],
      commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) })],
    });
    const r = schedule(queue(qt('a')), cfg(), facts([p], [{ taskId: 'a', sha: S1, verdict: 'pass' }]));
    expect(r.statuses[0]!.state).toBe('failed');
    expect(r.decision.action).toBe('none');
    expect(r.notices.join()).toMatch(/outside its scope/);
  });

  it('a rename out of a protected path is caught via the previous name', () => {
    const p = pr(5, 'harness/a/a1', { files: ['docs/harness/c.json', '.harness/config.json'], commits: [commit(S1, PASS)] });
    expect(schedule(queue(qt('a')), cfg(), facts([p])).statuses[0]!.state).toBe('failed');
  });

  it('without a collected file list an eligible PR is never reviewed or merged', () => {
    const p = pr(5, 'harness/a/a1', { files: undefined, commits: [commit(S1, PASS)] });
    const r = schedule(queue(qt('a')), cfg(), facts([p]));
    expect(r.statuses[0]!.state).toBe('unknown');
    expect(r.decision.action).toBe('none');
  });

  it('a failed auto-merge does not loop: unknown + notice, and other work is not started', () => {
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(1), mergeFailedAt: hoursAgo(0.5) })] });
    const r = schedule(queue(qt('a'), qt('b')), cfg(), facts([p], [{ taskId: 'a', sha: S1, verdict: 'pass' }]));
    expect(r.statuses[0]!.state).toBe('unknown');
    expect(r.decision).toMatchObject({ action: 'none', reason: expect.stringMatching(/max active/) });
  });

  it('an open PR in failed/unknown state still occupies the only slot', () => {
    const stale = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(7) })] });
    const r = schedule(queue(qt('a'), qt('b')), cfg(), facts([stale]));
    expect(r.statuses.map((s) => s.state)).toEqual(['unknown', 'ready']);
    expect(r.decision.action).toBe('none');
  });
});

describe('review refs', () => {
  it('accepts only refs whose target equals the sha in the name; fail sorts first', () => {
    const got = parseReviewRefs([
      { ref: `refs/heads/harness-review/a/${S1}-pass`, object: { sha: S1 } },
      { ref: `refs/heads/harness-review/a/${S1}-fail`, object: { sha: S1 } },
      { ref: `refs/heads/harness-review/a/${S2}-pass`, object: { sha: S1 } }, // mismatched target
      { ref: `refs/heads/harness-review/A/${S2}-pass`, object: { sha: S2 } }, // bad task id
      { ref: `refs/heads/harness-review/a/${S2}-maybe`, object: { sha: S2 } },
      { ref: `refs/heads/harness-review/a/b/${S2}-pass`, object: { sha: S2 } },
    ]);
    expect(got).toEqual([
      { taskId: 'a', sha: S1, verdict: 'fail' },
      { taskId: 'a', sha: S1, verdict: 'pass' },
    ]);
    const p = pr(5, 'harness/a/a1', { commits: [commit(S1, PASS, { reviewDispatchedAt: hoursAgo(0.2) })] });
    expect(schedule(queue(qt('a')), cfg(), facts([p], got)).decision.action).toBe('fix');
  });
});

describe('change-scope check (Guard)', () => {
  const task = qt('a', { allowedPaths: ['docs/harness/', 'packages/harness/tests/payload.test.ts'] });
  it('passes files inside allowedPaths', () => {
    expect(checkScope(['docs/harness/ops.md', 'packages/harness/tests/payload.test.ts'], task, cfg()).ok).toBe(true);
  });
  it('rejects files outside allowedPaths (exact file vs prefix)', () => {
    const r = checkScope(['docs/harness/ops.md', 'packages/harness/tests/payload.test.ts.bak', 'src/core/x.ts'], task, cfg());
    expect(r.violations.map((v) => [v.path, v.reason])).toEqual([
      ['packages/harness/tests/payload.test.ts.bak', 'outside-allowed'],
      ['src/core/x.ts', 'outside-allowed'],
    ]);
  });
  it('protected paths win even if allowedPaths would include them; .github/.harness always protected', () => {
    const wide = qt('a', { allowedPaths: ['.github/', '.harness/', 'scripts/', 'package.json', 'docs/'] });
    const r = checkScope(['.github/workflows/x.yml', '.harness/config.json', 'scripts/a.mjs', 'package.json', 'docs/a.md'], wide, cfg({ protectedPaths: undefined }));
    expect(r.violations.map((v) => v.path)).toEqual(['.github/workflows/x.yml', '.harness/config.json']);
    const r2 = checkScope(['scripts/a.mjs', 'package.json', 'docs/a.md'], wide, cfg());
    expect(r2.violations.map((v) => v.reason)).toEqual(['protected', 'protected']);
  });
  it('rejects traversal or absolute paths', () => {
    expect(checkScope(['docs/harness/../../.github/x', '/etc/passwd'], task, cfg()).violations.map((v) => v.reason)).toEqual([
      'unsafe-path',
      'unsafe-path',
    ]);
  });
  it('a task without allowedPaths is still bound by protected paths', () => {
    const r = checkScope(['src/a.ts', '.harness/queue.json'], qt('a', { allowedPaths: undefined }), cfg());
    expect(r.violations).toEqual([{ path: '.harness/queue.json', reason: 'protected' }]);
  });
});
