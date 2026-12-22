/**
 * Cloud-plane scheduler (GitHub = source of truth) — VIRTUAL verification.
 * GitHub facts are hand-built fixtures; no network.
 */
import { describe, expect, it } from 'vitest';
import {
  buildFirePayload,
  collectFacts,
  renderSummary,
  schedule,
  QueueError,
  type CommitFact,
  type GitHubFacts,
  type HarnessConfig,
  type PullFact,
  type Queue,
  type QueueTask,
} from '../src/index.js';

const NOW = '2026-12-12T12:00:00Z';
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3600_000).toISOString();

const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true,
  mode: 'live',
  automation: 'supervised',
  baseBranch: 'main',
  branchPrefix: 'harness/',
  maxActiveTasks: 1,
  maxDispatchPerDay: 6,
  maxAttemptsPerTask: 3,
  maxFixRounds: 3,
  claimLeaseHours: 6,
  autoMergeRisks: ['low'],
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
  ...over,
});
const queue = (...tasks: QueueTask[]): Queue => ({ version: 1, tasks });
const facts = (over: Partial<GitHubFacts> = {}): GitHubFacts => ({ now: NOW, stop: false, branches: [], pulls: [], ...over });
const commit = (sha: string, checks: Record<string, string | null>, dispatchedAt: string | null = null): CommitFact => ({
  sha,
  checks: Object.entries(checks).map(([name, conclusion]) => ({ name, conclusion })),
  dispatchedAt,
});
const pr = (n: number, headRef: string, over: Partial<PullFact> = {}): PullFact => ({
  number: n,
  state: 'open',
  merged: false,
  headRef,
  sameRepo: true,
  createdAt: hoursAgo(30),
  commits: [],
  files: [],
  ...over,
});
const PASS = { check: 'success', guard: 'success' };
const SHA40 = 'a'.repeat(40);

describe('cloud scheduler: queue and dependencies', () => {
  it('starts the first ready task with a deterministic claim branch', () => {
    const r = schedule(queue(qt('a'), qt('b', { deps: ['a'] })), cfg(), facts());
    expect(r.decision).toEqual({ action: 'start', taskId: 'a', attempt: 1, branch: 'harness/a/a1' });
    expect(r.statuses.map((s) => s.state)).toEqual(['ready', 'pending']);
  });

  it('completes only on a merged PR whose head commit passed every required check', () => {
    const merged = pr(1, 'harness/a/a1', { state: 'closed', merged: true, commits: [commit('s1', PASS)] });
    const r = schedule(queue(qt('a'), qt('b', { deps: ['a'] })), cfg(), facts({ pulls: [merged] }));
    expect(r.statuses[0]!.state).toBe('completed');
    expect(r.decision).toMatchObject({ action: 'start', taskId: 'b' });
  });

  it('a merge without passing evidence is unknown and blocks dependents', () => {
    const merged = pr(1, 'harness/a/a1', { state: 'closed', merged: true, commits: [commit('s1', { check: 'success' })] });
    const r = schedule(queue(qt('a'), qt('b', { deps: ['a'] }), qt('c', { deps: ['b'] })), cfg(), facts({ pulls: [merged] }));
    expect(r.statuses.map((s) => s.state)).toEqual(['unknown', 'blocked', 'blocked']);
    expect(r.decision.action).toBe('none');
    expect(r.notices[0]).toMatch(/without passing evidence/);
  });

  it('rejects invalid queues (cycle, bad id, no checks)', () => {
    expect(() => schedule(queue(qt('a', { deps: ['b'] }), qt('b', { deps: ['a'] })), cfg(), facts())).toThrow(/cycle/);
    expect(() => schedule(queue(qt('A B')), cfg(), facts())).toThrow(QueueError);
    expect(() => schedule(queue(qt('a', { requiredChecks: [] })), cfg(), facts())).toThrow(/requiredChecks/);
  });
});

describe('cloud scheduler: duplicate prevention and concurrency', () => {
  it('a fresh claim branch counts as running: no second dispatch', () => {
    const r = schedule(queue(qt('a'), qt('b')), cfg(), facts({ branches: [{ name: 'harness/a/a1', sha: 'x', date: hoursAgo(1) }] }));
    expect(r.statuses[0]!.state).toBe('running');
    expect(r.decision).toEqual({ action: 'none', reason: 'max active tasks 1 (a)' });
  });

  it('with more slots, skips tasks whose resources overlap an active task', () => {
    const q = queue(qt('a', { resources: ['area:sidepanel'] }), qt('b', { resources: ['area:sidepanel'] }), qt('c'));
    const r = schedule(q, cfg({ maxActiveTasks: 3 }), facts({ branches: [{ name: 'harness/a/a1', sha: 'x', date: hoursAgo(1) }] }));
    expect(r.decision).toMatchObject({ action: 'start', taskId: 'c' });
  });

  it('an expired claim without PR is a failed attempt; next attempt number increments', () => {
    const r = schedule(queue(qt('a')), cfg(), facts({ branches: [{ name: 'harness/a/a1', sha: 'x', date: hoursAgo(7) }] }));
    expect(r.decision).toEqual({ action: 'start', taskId: 'a', attempt: 2, branch: 'harness/a/a2' });
  });

  it('stops after maxAttemptsPerTask failed attempts', () => {
    const pulls = [1, 2, 3].map((n) => pr(n, `harness/a/a${n}`, { state: 'closed' }));
    const r = schedule(queue(qt('a')), cfg(), facts({ pulls }));
    expect(r.statuses[0]!.state).toBe('failed');
    expect(r.decision.action).toBe('none');
  });

  it('ignores fork PRs and non-harness branches entirely', () => {
    const fork = pr(9, 'harness/a/a1', { sameRepo: false, state: 'closed', merged: true, commits: [commit('f', PASS)] });
    const other = pr(10, 'feature/a', { state: 'closed', merged: true, commits: [commit('o', PASS)] });
    const r = schedule(queue(qt('a')), cfg(), facts({ pulls: [fork, other] }));
    expect(r.statuses[0]!.state).toBe('ready');
  });
});

describe('cloud scheduler: verification-driven recovery', () => {
  it('failing checks on an open PR → fix decision with failing check names only', () => {
    const open = pr(5, 'harness/a/a1', { commits: [commit('h1', { check: 'failure', guard: 'success' })] });
    const r = schedule(queue(qt('a'), qt('b')), cfg(), facts({ pulls: [open] }));
    expect(r.decision).toEqual({ action: 'fix', taskId: 'a', pr: 5, branch: 'harness/a/a1', headSha: 'h1', failingChecks: ['check'], round: 1 });
  });

  it('a dispatched fix round on the head commit is running, not re-dispatched', () => {
    const open = pr(5, 'harness/a/a1', { commits: [commit('h1', { check: 'failure', guard: 'success' }, hoursAgo(0.5))] });
    const r = schedule(queue(qt('a')), cfg(), facts({ pulls: [open] }));
    expect(r.statuses[0]!.state).toBe('running');
    expect(r.decision.action).toBe('none');
  });

  it('gives up after maxFixRounds failing rounds', () => {
    const commits = [1, 2, 3].map((i) => commit(`h${i}`, { check: 'failure', guard: 'success' }, hoursAgo(5 - i)));
    commits.push(commit('h4', { check: 'failure', guard: 'success' }));
    const r = schedule(queue(qt('a')), cfg(), facts({ pulls: [pr(5, 'harness/a/a1', { commits })] }));
    expect(r.statuses[0]!.state).toBe('failed');
    expect(r.statuses[0]!.fixRounds).toBe(3);
  });

  it('pending or missing checks keep the task verifying (never completed)', () => {
    const open = pr(5, 'harness/a/a1', { commits: [commit('h1', { check: 'success', guard: null })] });
    const r = schedule(queue(qt('a')), cfg({ maxActiveTasks: 2 }), facts({ pulls: [open] }));
    expect(r.statuses[0]!.state).toBe('verifying');
  });

  it('latest re-run wins (newest-first order from the collector)', () => {
    const open = pr(5, 'harness/a/a1', {
      commits: [{ sha: 'h', dispatchedAt: null, checks: [{ name: 'check', conclusion: 'success' }, { name: 'check', conclusion: 'failure' }, { name: 'guard', conclusion: 'success' }] }],
    });
    expect(schedule(queue(qt('a')), cfg(), facts({ pulls: [open] })).statuses[0]!.state).toBe('awaiting_merge');
  });
});

describe('cloud scheduler: policy, limits and stop', () => {
  it('disabled config and emergency stop never dispatch', () => {
    expect(schedule(queue(qt('a')), cfg({ enabled: false }), facts()).decision.action).toBe('none');
    expect(schedule(queue(qt('a')), cfg(), facts({ stop: true })).decision).toEqual({ action: 'none', reason: 'emergency stop is set' });
  });

  it('daily dispatch cap counts claims and fix rounds in the last 24h', () => {
    const branches = [1, 2].map((n) => ({ name: `harness/x${n}/a1`, sha: 's', date: hoursAgo(10) }));
    const open = pr(7, 'harness/y/a1', { createdAt: hoursAgo(2), commits: [commit('c', PASS, hoursAgo(1))] });
    const r = schedule(queue(qt('a')), cfg({ maxDispatchPerDay: 4 }), facts({ branches, pulls: [open] }));
    expect(r.dispatchesLast24h).toBe(4);
    expect(r.decision.action).toBe('none');
    // null = no daily limit; still counted for the summary
    const free = schedule(queue(qt('a')), cfg({ maxDispatchPerDay: null }), facts({ branches, pulls: [open] }));
    expect(free.dispatchesLast24h).toBe(4);
    expect(free.decision).toMatchObject({ action: 'start', taskId: 'a' });
  });

  it('high and critical risk always wait for approval, even when autonomous', () => {
    const q = queue(qt('h', { risk: 'high' }), qt('c', { risk: 'critical' }));
    expect(schedule(q, cfg(), facts()).statuses.map((s) => s.state)).toEqual(['awaiting_approval', 'awaiting_approval']);
    expect(schedule(q, cfg({ automation: 'autonomous' }), facts()).statuses.map((s) => s.state)).toEqual(['awaiting_approval', 'awaiting_approval']);
    const approved = queue(qt('h', { risk: 'high', approved: true }));
    expect(schedule(approved, cfg(), facts()).decision.action).toBe('start');
  });
});

describe('fire payload and summary', () => {
  it('contains task data from the queue and check names, never CI logs; auto-merge only per policy', () => {
    const q = queue(qt('a', { kind: 'tests', allowedPaths: ['tests/'] }));
    const auto = cfg({ automation: 'autonomous', autoMergeKinds: ['tests'] });
    const open = pr(5, 'harness/a/a1', { commits: [commit('h1', { check: 'failure', guard: 'success' })] });
    const r = schedule(q, auto, facts({ pulls: [open] }));
    const text = buildFirePayload(r.decision, q, auto, 'o/r')!;
    const json = JSON.parse(text.split('```json\n')[1]!.split('\n```')[0]!);
    expect(json).toMatchObject({ harness: 1, action: 'fix', pr: 5, failingChecks: ['check'], autoMergeAllowed: true, task: { id: 'a' } });
    expect(buildFirePayload({ action: 'none', reason: 'x' }, q, cfg(), 'o/r')).toBeNull();
    const sup = buildFirePayload({ action: 'start', taskId: 'a', attempt: 1, branch: 'harness/a/a1' }, q, cfg(), 'o/r')!;
    expect(sup).toContain('"autoMergeAllowed": false');
    expect(renderSummary(r, false)).toContain('Dry Run');
  });
});

describe('collector (fake fetch)', () => {
  it('builds facts from read-only endpoints and marks fork PRs', async () => {
    const routes: Record<string, unknown> = {
      '/repos/o/r/git/matching-refs/heads/harness/': [{ ref: 'refs/heads/harness/a/a1', object: { sha: 'b1' } }],
      '/repos/o/r/commits/b1': { commit: { committer: { date: hoursAgo(1) } } },
      '/repos/o/r/pulls?state=all&base=main&per_page=100&page=1': [
        { number: 3, state: 'open', merged_at: null, created_at: hoursAgo(1), head: { ref: 'harness/a/a1', repo: { full_name: 'o/r' } } },
        { number: 4, state: 'open', merged_at: null, created_at: hoursAgo(1), head: { ref: 'harness/b/a1', repo: { full_name: 'evil/r' } } },
        { number: 5, state: 'open', merged_at: null, created_at: hoursAgo(1), head: { ref: 'feat/x', repo: { full_name: 'o/r' } } },
      ],
      '/repos/o/r/pulls/3/commits?per_page=100': [{ sha: 'h3' }],
      '/repos/o/r/commits/h3/check-runs?per_page=100': {
        check_runs: [
          { name: 'check', conclusion: 'failure', started_at: '2026-12-12T10:00:00Z' },
          { name: 'check', conclusion: 'success', started_at: '2026-12-12T11:00:00Z' },
        ],
      },
      '/repos/o/r/commits/h3/statuses?per_page=100': [
        { context: 'harness/review-dispatch', state: 'success', created_at: hoursAgo(0.25) },
        { context: 'harness/dispatch', state: 'error', created_at: hoursAgo(0.4) }, // newest: fire failed
        { context: 'harness/dispatch', state: 'success', created_at: hoursAgo(0.5) },
        { context: 'harness/merge', state: 'failure', created_at: hoursAgo(0.1) },
      ],
      '/repos/o/r/pulls/3/files?per_page=100&page=1': [
        { filename: 'docs/a.md' },
        { filename: 'docs/b.md', previous_filename: '.harness/config.json' },
      ],
      '/repos/o/r/git/matching-refs/heads/harness-state/': [{ ref: 'refs/heads/harness-state/exp-1/exhausted' }, { ref: 'refs/heads/harness-state/BAD/x' }],
      '/repos/o/r/git/matching-refs/heads/harness-review/': [{ ref: `refs/heads/harness-review/a/${SHA40}-pass`, object: { sha: SHA40 } }],
    };
    const methods: string[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      const path = url.replace('https://api.github.com', '');
      if (path.startsWith('/repos/o/r/contents/.harness/STOP')) return new Response('', { status: 404 });
      if (!(path in routes)) return new Response('', { status: 500 });
      return new Response(JSON.stringify(routes[path]), { status: 200 });
    }) as typeof fetch;
    const f = await collectFacts({ repo: 'o/r', token: 't', branchPrefix: 'harness/', baseBranch: 'main', now: new Date(NOW), fetchImpl: fakeFetch });
    expect(methods.every((m) => m === 'GET')).toBe(true);
    expect(f.stop).toBe(false);
    expect(f.branches).toEqual([{ name: 'harness/a/a1', sha: 'b1', date: hoursAgo(1) }]);
    expect(f.pulls.map((p) => [p.number, p.sameRepo, p.commits.length])).toEqual([[3, true, 1], [4, false, 0]]);
    expect(f.pulls[0]!.commits[0]!.checks[0]).toEqual({ name: 'check', conclusion: 'success' });
    expect(f.pulls[0]!.commits[0]!.dispatchedAt).toBeNull(); // latest marker errored → ignored
    expect(f.pulls[0]!.commits[0]!.reviewDispatchedAt).toBe(hoursAgo(0.25));
    expect(f.pulls[0]!.commits[0]!.mergeFailedAt).toBe(hoursAgo(0.1));
    expect(f.pulls[0]!.files).toEqual(['docs/a.md', 'docs/b.md', '.harness/config.json']);
    expect(f.pulls[1]!.files).toBeUndefined(); // fork: nothing collected
    expect(f.endedExperiments).toEqual([{ id: 'exp-1', state: 'exhausted' }]);
    expect(f.reviews).toEqual([{ taskId: 'a', sha: SHA40, verdict: 'pass' }]);
  });
});

describe('cloud scheduler: merge decisions', () => {
  const verified = pr(5, 'harness/a/a1', { commits: [commit('h1', PASS)] });
  it('autonomous + allowed risk/kind (review not required) → merge exactly the verified head sha, before anything else', () => {
    const c = cfg({ automation: 'autonomous', maxDispatchPerDay: 0, autoMergeKinds: ['docs'], requireReview: false });
    const r = schedule(queue(qt('a', { kind: 'docs', allowedPaths: ['docs/'] }), qt('b')), c, facts({ pulls: [verified] }));
    expect(r.decision).toEqual({ action: 'merge', taskId: 'a', pr: 5, branch: 'harness/a/a1', headSha: 'h1' });
  });
  it('supervised (or risk outside policy) waits for the user to merge', () => {
    const r = schedule(queue(qt('a')), cfg({ autoMergeRisks: ['low'] }), facts({ pulls: [verified] }));
    expect(r.decision.action).toBe('none');
    expect(r.notices.join()).toMatch(/사용자 병합 대기/);
    const r2 = schedule(queue(qt('a', { risk: 'high', approved: true })), cfg({ automation: 'autonomous' }), facts({ pulls: [verified] }));
    expect(r2.decision.action).toBe('none');
  });
  it('emergency stop also blocks merges', () => {
    expect(schedule(queue(qt('a')), cfg({ automation: 'autonomous' }), facts({ pulls: [verified], stop: true })).decision.action).toBe('none');
  });
});
