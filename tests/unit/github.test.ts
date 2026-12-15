import { afterResponse, canCall, derive, dueKinds, extract, freshBudget, newFailure, parseRepo, pathFor, RESERVE, type RepoCache } from '../../src/core/github';

const NOW = Date.parse('2026-12-15T10:00:00Z');

describe('github: repository links', () => {
  it('accepts only https github.com owner/repo links', () => {
    expect(parseRepo('https://github.com/oyueo-mm/AgentDock')).toEqual({ owner: 'oyueo-mm', repo: 'AgentDock' });
    expect(parseRepo('https://github.com/a/b.git/tree/main')).toEqual({ owner: 'a', repo: 'b' });
    for (const bad of ['http://github.com/a/b', 'https://gist.github.com/a/b', 'https://github.com/a', 'https://x:y@github.com/a/b', 'https://github.com/../b', 'https://github.com/a/..', 'nope', undefined]) expect(parseRepo(bad)).toBeNull();
  });
  it('builds encoded API paths', () => {
    expect(pathFor('runs', { owner: 'a', repo: 'b' }, 'main')).toBe('/repos/a/b/actions/runs?per_page=1&branch=main');
    expect(pathFor('pulls', { owner: 'a', repo: 'b' })).toBe('/repos/a/b/pulls?state=open&per_page=20');
  });
});

describe('github: extract keeps only the shown fields', () => {
  it('pulls: counts, drafts, harness branches; no titles', () => {
    const d = extract('pulls', [
      { draft: false, created_at: '2026-12-15T08:00:00Z', head: { ref: 'harness/x/a1' }, title: 'secret title' },
      { draft: true, created_at: '2026-12-15T07:00:00Z', head: { ref: 'feat' } },
    ]);
    expect(d).toEqual({ prs: { open: 2, draft: 1, harness: 1, oldestReadyAt: Date.parse('2026-12-15T08:00:00Z') } });
    expect(JSON.stringify(d)).not.toContain('secret');
  });
  it('runs, release, deploy, repo; junk gives nothing', () => {
    expect(extract('runs', { workflow_runs: [{ status: 'completed', conclusion: 'failure', run_started_at: '2026-12-15T09:00:00Z', updated_at: '2026-12-15T09:10:00Z', html_url: 'https://github.com/a/b/actions/runs/1' }] }).ci)
      .toMatchObject({ status: 'completed', conclusion: 'failure', url: 'https://github.com/a/b/actions/runs/1' });
    expect(extract('runs', { workflow_runs: [{ html_url: 'https://evil.example/' }] }).ci?.url).toBeUndefined();
    expect(extract('release', [{ tag_name: 'v1.0.0', published_at: '2026-12-14T00:00:00Z' }]).release).toMatchObject({ tag: 'v1.0.0' });
    expect(extract('deploy', []).deploy).toBeNull();
    expect(extract('repo', { private: false, default_branch: 'main', pushed_at: '2026-12-15T09:30:00Z' })).toMatchObject({ defaultBranch: 'main' });
    expect(extract('pulls', { message: 'Not Found' })).toEqual({});
  });
});

describe('github: budget and backoff', () => {
  it('keeps a reserve and backs off on 403/429/5xx', () => {
    expect(canCall(freshBudget(), NOW)).toBe(true);
    let b = afterResponse(freshBudget(), NOW, 200, RESERVE, NOW / 1000 + 1800);
    expect(canCall(b, NOW)).toBe(false); // reserve reached
    expect(canCall(b, NOW + 1801_000)).toBe(true); // new hour
    b = afterResponse(freshBudget(), NOW, 403, 0, NOW / 1000 + 3000);
    expect(b.backoffUntil).toBeGreaterThanOrEqual(NOW + 3000_000);
    b = afterResponse(freshBudget(), NOW, 502, null, null);
    expect(b.backoffUntil).toBe(NOW + 120_000);
    expect(afterResponse(b, NOW, 200, 50, null).backoffUntil).toBe(0);
  });
  it('due kinds: repo first, fast every 15 min, slow every 2 h, paused repos none', () => {
    expect(dueKinds(undefined, NOW)).toEqual(['repo', 'pulls', 'runs', 'release', 'deploy', 'harness']);
    const c: RepoCache = { data: {}, etags: {}, fetchedAt: { repo: NOW, pulls: NOW - 16 * 60_000, runs: NOW, release: NOW, deploy: NOW, harness: NOW, hstatus: NOW } };
    expect(dueKinds(c, NOW)).toEqual(['pulls']);
    expect(dueKinds({ ...c, pausedUntil: NOW + 1 }, NOW)).toEqual([]);
    // The harness summary is looked for only where a .harness folder exists; a missing one every 2 h.
    const withHarness: RepoCache = { ...c, data: { harness: { stopped: false, experiment: false }, hstatus: null }, fetchedAt: { ...c.fetchedAt, pulls: NOW, hstatus: NOW - 20 * 60_000 } };
    expect(dueKinds(withHarness, NOW)).toEqual([]);
    expect(dueKinds({ ...withHarness, data: { ...withHarness.data, hstatus: undefined } }, NOW)).toEqual(['hstatus']);
  });
});

describe('github: harness control files', () => {
  it('reads only file names: STOP, experiment.json; junk gives nothing', () => {
    expect(pathFor('harness', { owner: 'a', repo: 'b' }, 'main')).toBe('/repos/a/b/contents/.harness?ref=main');
    expect(extract('harness', [{ name: 'config.json' }, { name: 'STOP' }]).harness).toEqual({ stopped: true, experiment: false });
    expect(extract('harness', [{ name: 'experiment.json' }]).harness).toEqual({ stopped: false, experiment: true });
    expect(extract('harness', { message: 'x' })).toEqual({});
    expect(derive({ data: { harness: { stopped: true, experiment: false } }, etags: {}, fetchedAt: {} }, NOW).summary).toContain('하네스 정지');
  });
});

describe('github: derived status stays separate from Claude state', () => {
  const base = (ci: RepoCache['data']['ci'], prs = { open: 0, draft: 0, harness: 0 }): RepoCache => ({ data: { ci, prs }, etags: {}, fetchedAt: {} });
  it('distinguishes CI failure, running, stalled, merge waiting', () => {
    expect(derive(base({ status: 'completed', conclusion: 'failure', startedAt: NOW, updatedAt: NOW }), NOW)).toMatchObject({ level: 'bad', signals: ['ci-failed'] });
    expect(derive(base({ status: 'in_progress', conclusion: null, startedAt: NOW - 5 * 60_000, updatedAt: NOW }), NOW).level).toBe('busy');
    expect(derive(base({ status: 'in_progress', conclusion: null, startedAt: NOW - 90 * 60_000, updatedAt: NOW }), NOW).signals).toEqual(['ci-stalled']);
    const w = derive(base({ status: 'completed', conclusion: 'success', startedAt: NOW, updatedAt: NOW }, { open: 3, draft: 1, harness: 1 }), NOW);
    expect(w.level).toBe('wait');
    expect(w.summary).toContain('병합 대기 PR 2');
    expect(w.summary).toContain('하네스 PR 1');
    expect(derive({ data: {}, etags: {}, fetchedAt: {}, pausedUntil: NOW + 1, error: 'not-found' }, NOW).signals).toEqual(['private']);
    expect(derive(undefined, NOW).summary).toBe('조회 전');
  });
  it('notifies a CI failure only when it is new (never on the first look)', () => {
    const fail = { ci: { status: 'completed', conclusion: 'failure', startedAt: 1, updatedAt: 2 } };
    expect(newFailure(undefined, fail)).toBe(false);
    expect(newFailure({}, fail)).toBe(false);
    expect(newFailure({ ci: { status: 'completed', conclusion: 'success', startedAt: 0, updatedAt: 1 } }, fail)).toBe(true);
    expect(newFailure(fail, fail)).toBe(false);
  });
});
