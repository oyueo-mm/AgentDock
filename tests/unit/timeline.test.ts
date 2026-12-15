import { appendEvents, githubEvents, MAX_EVENTS, type RepoCache } from '../../src/core/github';
import { parseHarnessStatus } from '../../src/core/harness-status';
import { projectTimeline } from '../../src/core/timeline';

const P = 'claude-code-web:/code/project/p1';
const T = Date.now() - 86_400_000;

describe('harness status file', () => {
  it('keeps ids, states, numbers and times only; rejects other schemas', () => {
    const h = parseHarnessStatus({
      schema: 1, updatedAt: '2026-12-15T10:00:00Z', mode: 'live', run: 'approval_ended', source: 'github',
      experiment: { id: 'exp-1', expiresAt: '2026-12-16T00:00:00Z', maxDispatches: 4, used: 4, state: 'ended' },
      tasks: [{ id: 'a', state: 'awaiting_merge', pr: 12, dependsOn: ['b', '../x y'], updatedAt: '2026-12-15T09:00:00Z', title: 'secret' }, { id: 'bad id!', state: 'done' }, { id: 'c', state: 'weird' }],
      budget: { dayLimit: 4, usedToday: 2, windowResetAt: null },
      stalls: [{ taskId: 'a', reason: 'waiting\u0007 for merge', since: '2026-12-15T09:30:00Z', owner: 'user' }],
      next: 'c',
    });
    expect(h?.mode).toBe('live');
    expect(h?.run).toBe('approval_ended');
    expect(h?.tasks.map((t) => [t.id, t.state])).toEqual([['a', 'awaiting_merge'], ['c', 'unknown']]);
    expect(h?.tasks[0]).not.toHaveProperty('title');
    expect(h?.tasks[0]!.dependsOn).toEqual(['b']);
    expect(h?.stalls[0]!.reason).toBe('waiting  for merge');
    expect(h?.budget).toEqual({ dayLimit: 4, usedToday: 2, windowResetAt: null });
    expect(parseHarnessStatus({ schema: 2 })).toBeNull();
    const odd = parseHarnessStatus({ schema: 1, updatedAt: 1e20, tasks: [{ id: 'z', state: 'done', updatedAt: -5 }], stalls: [{ taskId: 'z', reason: 'a\u202eb', since: '9999-01-01' }] });
    expect([odd?.updatedAt, odd?.tasks[0]!.updatedAt, odd?.stalls[0]!.since, odd?.stalls[0]!.reason]).toEqual([0, 0, 0, 'a b']);
    expect(parseHarnessStatus('x')).toBeNull();
  });
});

describe('github events and project timeline', () => {
  it('records what changed between looks (never on the first look)', () => {
    const before = { ci: { status: 'in_progress', conclusion: null, startedAt: T, updatedAt: T }, release: { tag: 'v1', at: T, prerelease: false }, prs: { open: 1, draft: 0, harness: 0 } };
    expect(githubEvents(undefined, before, T)).toEqual([]);
    const after = { ...before, ci: { status: 'completed', conclusion: 'failure', startedAt: T, updatedAt: T + 60_000, url: 'https://github.com/a/b/actions/runs/1' }, release: { tag: 'v2', at: T + 1, prerelease: false }, prs: { open: 2, draft: 0, harness: 0 } };
    const ev = githubEvents(before, after, T + 120_000);
    expect(ev.map((e) => [e.kind, e.text, e.level])).toEqual([['ci', 'CI 실패', 'bad'], ['release', '릴리스 v2', 'ok'], ['pr', '열린 PR 1 → 2', 'info']]);
    expect(githubEvents(after, after, T + 1)).toEqual([]);
    // A partial first look (only repo info) or a private-then-public repo replays nothing.
    expect(githubEvents({ defaultBranch: 'main' }, after, T)).toEqual([{ at: T, kind: 'pr', text: '열린 PR 0 → 2', level: 'info' }].slice(0, 0));
    expect(githubEvents({ private: true }, after, T)).toEqual([]);
    expect(githubEvents({ ...before, ci: { ...before.ci, status: 'completed', conclusion: 'success', updatedAt: T } }, { ...before, ci: { status: 'completed', conclusion: 'constructor', startedAt: T, updatedAt: T + 5 } }, T)[0]!.text).toBe('CI 완료');
    expect(appendEvents(Array.from({ length: 70 }, (_, i) => ({ at: i, kind: 'push' as const, text: 'x', level: 'info' as const })), []).length).toBe(MAX_EVENTS);
  });
  it('merges Claude alerts with GitHub/harness items, newest first, inferred ones marked', () => {
    const repo: RepoCache = {
      data: { hstatus: parseHarnessStatus({ schema: 1, tasks: [{ id: 't1', state: 'failed', updatedAt: T + 3 }], stalls: [{ taskId: 't1', reason: 'CI red', since: T + 4, owner: 'ci' }] }) },
      etags: {}, fetchedAt: {}, events: [{ at: T + 2, kind: 'ci', text: 'CI 실패', level: 'bad' }],
    };
    const alerts = [
      { id: '1', sessionKey: `${P}?thread=x`, state: 'needs_approval', at: T + 1, label: '스레드', read: false, renotifyCount: 0 },
      { id: '2', sessionKey: 'claude-code-web:/code/project/other', state: 'completed', at: T + 5, label: '다른', read: false, renotifyCount: 0 },
    ] as never;
    const tl = projectTimeline(P, { alerts, repo });
    expect(tl.map((i) => [i.source, i.inferred, i.level])).toEqual([['harness', true, 'bad'], ['harness', true, 'bad'], ['github', true, 'bad'], ['claude', false, 'wait']]);
    expect(tl[3]!.text).toBe('승인 요청 · 스레드');
  });
});
