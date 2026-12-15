import { vi } from 'vitest';

// Minimal chrome + fetch fakes: the poller is exercised end to end without any network.
const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
const notes: Array<{ id: string; title: string }> = [];
let granted = true;
const calls: Array<{ url: string; init: RequestInit }> = [];
let responder: (url: string, init: RequestInit) => { status: number; body?: unknown; etag?: string; remaining?: number } = () => ({ status: 200, body: {} });

const get = (store: Record<string, unknown>) => async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in store).map((x) => [x, structuredClone(store[x])]));
vi.stubGlobal('chrome', {
  permissions: { contains: async () => granted },
  storage: { local: { get: get(local), set: async (o: Record<string, unknown>) => Object.assign(local, structuredClone(o)) }, session: { get: get(session), set: async (o: Record<string, unknown>) => Object.assign(session, o) } },
  notifications: { create: async (id: string, o: { title: string }) => { notes.push({ id, title: o.title }); }, onClicked: { addListener: () => {} }, clear: async () => {} },
  runtime: { getURL: (p: string) => `chrome-extension://x/${p}`, sendMessage: async () => {}, getContexts: async () => [] },
  offscreen: { createDocument: async () => {} },
  tabs: { create: async () => ({}) },
});
vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
  calls.push({ url, init });
  const r = responder(url, init);
  const h = new Headers({ 'x-ratelimit-remaining': String(r.remaining ?? 50), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) });
  if (r.etag) h.set('etag', r.etag);
  return new Response(r.status === 304 ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}), { status: r.status, headers: h });
});

const { pollGithub, watchedRepos } = await import('../../src/background/github');

const P = 'claude-code-web:/code/project/p1';
beforeEach(() => {
  for (const k of Object.keys(local)) delete local[k];
  calls.length = 0; notes.length = 0; granted = true;
  local.links = { [P]: { github: 'https://github.com/acme/app', watchGithub: true, custom: [] } };
});

describe('github poller', () => {
  it('only switched-on github links, at most 5 repositories', () => {
    const links = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, { github: `https://github.com/o/r${i}`, watchGithub: i !== 0, custom: [] }]));
    expect(watchedRepos(links).map((w) => w.id)).toEqual(['o/r1', 'o/r2', 'o/r3', 'o/r4', 'o/r5']);
  });
  it('does nothing without the optional permission', async () => {
    granted = false;
    await pollGithub();
    expect(calls).toHaveLength(0);
  });
  it('fetches unauthenticated, keeps etags, uses 304s, notifies only a new CI failure', async () => {
    let conclusion = 'success';
    responder = (url, init) => {
      const h = new Headers(init.headers);
      if (h.get('If-None-Match') === '"e-repo"') return { status: 304 };
      if (url.endsWith('/repos/acme/app')) return { status: 200, body: { private: false, default_branch: 'main' }, etag: '"e-repo"' };
      if (url.includes('/actions/runs')) return { status: 200, body: { workflow_runs: [{ status: 'completed', conclusion, run_started_at: '2026-12-15T09:00:00Z', updated_at: conclusion === 'success' ? '2026-12-15T09:10:00Z' : '2026-12-15T09:40:00Z', html_url: 'https://github.com/acme/app/actions/runs/9' }] } };
      if (url.includes('/pulls')) return { status: 200, body: [{ draft: false, created_at: '2026-12-15T08:00:00Z', head: { ref: 'f' } }] };
      return { status: 200, body: [] };
    };
    await pollGithub();
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/repos/acme/app', '/repos/acme/app/pulls', '/repos/acme/app/actions/runs', '/repos/acme/app/releases', '/repos/acme/app/deployments', '/repos/acme/app/contents/.harness']);
    expect(calls[2]!.url).toContain('branch=main');
    for (const c of calls) {
      expect(c.url.startsWith('https://api.github.com/')).toBe(true);
      expect(c.init.credentials).toBe('omit');
      expect(new Headers(c.init.headers).has('Authorization')).toBe(false);
    }
    expect(notes).toHaveLength(0); // first look never notifies
    conclusion = 'failure';
    calls.length = 0;
    await pollGithub(true); // forced: PRs and CI again
    // Forced: PRs and CI again; the .harness folder seen on the first look makes its summary due too.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/repos/acme/app/contents/.harness/status.json', '/repos/acme/app/pulls', '/repos/acme/app/actions/runs']);
    expect(notes.map((n) => n.title)).toEqual(['CI 실패 · acme/app']);
    expect((local.github as { repos: Record<string, { data: { prs: { open: number } } }> }).repos['acme/app']!.data.prs.open).toBe(1);
  });
  it('a private or missing repository (404) is not asked again for a day', async () => {
    responder = () => ({ status: 404, body: { message: 'Not Found' } });
    await pollGithub();
    expect(calls).toHaveLength(1);
    calls.length = 0;
    await pollGithub(true);
    expect(calls).toHaveLength(0);
  });
  it('no .harness folder (404) is normal: the repository keeps being watched', async () => {
    responder = (url) => (url.includes('/contents/.harness') ? { status: 404, body: {} } : { status: 200, body: url.endsWith('/app') ? { default_branch: 'main' } : [] });
    await pollGithub();
    const c = (local.github as { repos: Record<string, { pausedUntil?: number; data: { harness?: unknown } }> }).repos['acme/app']!;
    expect(c.pausedUntil).toBeUndefined();
    expect(c.data.harness).toBeNull();
  });
  it('a forced refresh during a running poll runs once more afterwards', async () => {
    responder = (url) => ({ status: 200, body: url.endsWith('/app') ? { default_branch: 'main' } : [] });
    const first = pollGithub();
    void pollGithub(true);
    await first;
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.url.includes('/pulls')).length).toBe(2);
  });
  it('a broken harness summary file is recorded and skipped; polling and the budget are unaffected', async () => {
    let n = 0;
    responder = (url) => {
      if (url.includes('/status.json')) { n++; return { status: 200, body: 'not json' as never }; }
      if (url.includes('/contents/.harness')) return { status: 200, body: [{ name: 'STOP' }] };
      return { status: 200, body: url.endsWith('/app') ? { default_branch: 'main' } : [] };
    };
    await pollGithub();
    await pollGithub(true); // second look: folder known → summary requested
    const g = local.github as { budget: { backoffUntil: number }; repos: Record<string, { error?: string; data: { hstatus?: unknown } }> };
    expect(n).toBe(1);
    expect(g.budget.backoffUntil).toBe(0);
    expect(g.repos['acme/app']!.data.hstatus).toBeNull();
  });
  it('rate limited: stops at once and backs off', async () => {
    responder = () => ({ status: 403, body: {}, remaining: 0 });
    await pollGithub();
    expect(calls).toHaveLength(1);
    calls.length = 0;
    await pollGithub(true);
    expect(calls).toHaveLength(0);
  });
  it('focus mode on another project: CI failure is not notified', async () => {
    local.settings = { focusKeys: ['claude-code-web:/code/project/other'] };
    let n = 0;
    responder = (url) => url.includes('/actions/runs')
      ? { status: 200, body: { workflow_runs: [{ status: 'completed', conclusion: n++ ? 'failure' : 'success', run_started_at: '2026-12-15T09:00:00Z', updated_at: `2026-12-15T09:1${n}:00Z` }] } }
      : { status: 200, body: url.endsWith('/app') ? { default_branch: 'main' } : [] };
    await pollGithub();
    await pollGithub(true);
    expect(notes).toHaveLength(0);
  });
});
