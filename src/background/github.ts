import { deliveryFor } from '../core/alert-policy';
import {
  afterResponse, appendEvents, canCall, dueKinds, githubEvents, extract, freshBudget, GH_API, GH_ORIGIN_PERMISSION, MAX_REPOS, newFailure, NOT_FOUND_RETRY_MS,
  parseRepo, pathFor, repoId, type GithubStore, type RepoCache, type RepoRef,
} from '../core/github';
import type { ProjectLinks } from '../core/workspace';
import { getSettings } from './storage';
import { playSound } from './sound';


/** The only URL shape this module fetches: the official API host plus a path built by pathFor(). */
const ghUrl = (path: string) => GH_API + path;

let running: Promise<void> | null = null;

/** Repositories the user linked to a project and switched on, at most MAX_REPOS, with their projects. */
export function watchedRepos(links: Record<string, ProjectLinks>): Array<{ ref: RepoRef; id: string; projects: string[] }> {
  const by = new Map<string, { ref: RepoRef; id: string; projects: string[] }>();
  for (const [pk, l] of Object.entries(links)) {
    if (!l?.watchGithub) continue;
    const ref = parseRepo(l.github);
    if (!ref) continue;
    const id = repoId(ref);
    if (!by.has(id) && by.size >= MAX_REPOS) continue;
    const e = by.get(id) ?? { ref, id, projects: [] };
    e.projects.push(pk);
    by.set(id, e);
  }
  return [...by.values()];
}

export async function githubAllowed(): Promise<boolean> {
  try { return await chrome.permissions.contains({ origins: [GH_ORIGIN_PERMISSION] }); } catch { return false; }
}

let forceAgain = false;

/** Single flight. A forced refresh that arrives mid-poll runs once more right after (a newly saved repo). */
export function pollGithub(force = false): Promise<void> {
  if (running) { if (force) forceAgain = true; return running; }
  running = poll(force).finally(() => {
    running = null;
    if (forceAgain) { forceAgain = false; void pollGithub(true); }
  });
  return running;
}

/** Permission taken back: forget everything fetched so nothing stale is shown. */
export async function forgetGithub() {
  await chrome.storage.local.remove('github');
}

async function poll(force: boolean) {
  if (!(await githubAllowed())) return;
  const r = await chrome.storage.local.get(['links', 'github']);
  const links = (r.links as Record<string, ProjectLinks> | undefined) ?? {};
  const store: GithubStore = (r.github as GithubStore | undefined) ?? { budget: freshBudget(), repos: {} };
  const watched = watchedRepos(links);
  // Forget repositories no longer watched (nothing is kept about them).
  for (const id of Object.keys(store.repos)) if (!watched.some((w) => w.id === id)) delete store.repos[id];
  const failures: Array<{ projects: string[]; url?: string; repo: string }> = [];
  // Rotate the starting repository so a tight call budget is shared fairly across polls.
  const start = watched.length ? (store.rotate ?? 0) % watched.length : 0;
  store.rotate = start + 1;
  const order = [...watched.slice(start), ...watched.slice(0, start)];
  let stop = false;
  for (const w of order) {
    if (stop) break;
    const cache: RepoCache = store.repos[w.id] ?? { data: {}, etags: {}, fetchedAt: {} };
    const before = structuredClone(cache.data);
    let kinds = dueKinds(cache, Date.now());
    if (force && !(cache.pausedUntil && Date.now() < cache.pausedUntil)) kinds = [...new Set([...kinds, 'pulls', 'runs'] as const)];
    for (const kind of kinds) {
      const now = Date.now();
      if (!canCall(store.budget, now)) { stop = true; break; }
      let status = 0;
      let remaining: number | null = null;
      let reset: number | null = null;
      try {
        // The harness summary file is read as its raw JSON (no base64 wrapper).
        const headers: Record<string, string> = { Accept: kind === 'hstatus' ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' };
        const tag = cache.etags[kind];
        if (tag) headers['If-None-Match'] = tag;
        const res = await fetch(ghUrl(pathFor(kind, w.ref, cache.data.defaultBranch)), { method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers });
        status = res.status;
        remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN);
        reset = Number(res.headers.get('x-ratelimit-reset') ?? NaN);
        if (!Number.isFinite(remaining)) remaining = null;
        if (!Number.isFinite(reset)) reset = null;
        if (status === 200) {
          // A bad body (too big, not JSON) is this file's problem, not the network's: record it and move on
          // without backing off, so one broken file in a linked repository can't stop the other checks.
          const cap = kind === 'hstatus' ? 256_000 : 2_000_000;
          let parsed: unknown;
          try {
            if (Number(res.headers.get('content-length') ?? 0) > cap) throw new Error('too large');
            const body = await res.text();
            if (body.length > cap) throw new Error('too large');
            parsed = JSON.parse(body);
          } catch {
            parsed = undefined;
            void res.body?.cancel().catch(() => {});
          }
          cache.fetchedAt[kind] = now;
          if (parsed === undefined) {
            cache.error = `bad response (${kind})`;
            if (kind === 'hstatus') cache.data.hstatus = null;
          } else {
            Object.assign(cache.data, extract(kind, parsed));
            const et = res.headers.get('etag');
            if (et && et.length < 200) cache.etags[kind] = et;
            cache.error = undefined;
          }
        } else if (status === 304) {
          cache.fetchedAt[kind] = now; // unchanged; unauthenticated 304s still count against the limit
        } else if (status === 404 && (kind === 'harness' || kind === 'hstatus')) {
          cache.data[kind] = null; // no harness folder / summary: normal, not a missing repository
          cache.fetchedAt[kind] = now;
        } else if (status === 404 || status === 451) {
          // Private, missing or blocked: we never authenticate, so stop asking for a day.
          cache.pausedUntil = now + NOT_FOUND_RETRY_MS;
          cache.error = 'not-found';
          cache.data = {};
          cache.etags = {};
        } else {
          cache.error = `HTTP ${status}`;
        }
      } catch (e) {
        status = 0;
        cache.error = String(e).slice(0, 80);
      }
      store.budget = afterResponse(store.budget, now, status, remaining, reset);
      if (cache.data.private) { cache.pausedUntil = now + NOT_FOUND_RETRY_MS; cache.data = { private: true }; cache.etags = {}; }
      if (status === 0 || status === 403 || status === 429 || status >= 500) { stop = true; break; }
      if (cache.error === 'not-found' || cache.data.private) break;
    }
    cache.events = appendEvents(cache.events, githubEvents(before, cache.data, Date.now()));
    store.repos[w.id] = cache;
    if (newFailure(before, cache.data)) failures.push({ projects: w.projects, url: cache.data.ci?.url, repo: `${w.ref.owner}/${w.ref.repo}` });
  }
  await chrome.storage.local.set({ github: store });
  for (const f of failures) await notifyFailure(f);
}

/** One notification per new default-branch CI failure, following focus mode, project mode, DND and pause. */
async function notifyFailure(f: { projects: string[]; url?: string; repo: string }) {
  const settings = await getSettings();
  const now = Date.now();
  const pk = f.projects.find((p) => deliveryFor(settings, p, 'error', now).system);
  if (!pk) return;
  const d = deliveryFor(settings, pk, 'error', now);
  const id = `adgh:${f.repo}:${now}`;
  if (f.url) await chrome.storage.session.set({ [id]: f.url });
  await chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `CI 실패 · ${f.repo}`,
    message: 'GitHub에서 확인한 상태입니다(기본 브랜치 최근 실행). 클릭하면 실행 기록을 엽니다.',
    priority: 1,
    silent: d.sound,
  });
  if (d.sound) await playSound('error', settings.volume).catch(() => {});
}

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith('adgh:')) return;
  void chrome.notifications.clear(id);
  void chrome.storage.session.get(id).then((r) => {
    const url = r[id] as string | undefined;
    if (url?.startsWith('https://github.com/')) void chrome.tabs.create({ url });
    void chrome.storage.session.remove(id);
  });
});
chrome.notifications.onClosed?.addListener((id) => { if (id.startsWith('adgh:')) void chrome.storage.session.remove(id); });
chrome.permissions.onRemoved?.addListener((p) => { if (p.origins?.includes(GH_ORIGIN_PERMISSION)) void forgetGithub(); });
