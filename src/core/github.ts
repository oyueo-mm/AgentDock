import { parseHarnessStatus, type HarnessStatus } from './harness-status';
/**
 * Public GitHub repository status (v0.15.0, user-approved 2026-12-15): unauthenticated, read-only
 * GETs of the official REST API, only for repositories the user linked to a project AND switched on.
 * No token, cookie or login; private/missing repositories (404) are not retried for a long time.
 * Everything here is pure: parsing, the call budget and the derived, clearly "GitHub-inferred" status.
 */
export const GH_API = 'https://api.github.com';
export const GH_ORIGIN_PERMISSION = 'https://api.github.com/*';
export const MAX_REPOS = 5;
/** Fast-changing data (PRs, CI) and slow data (repo info, release, deployment). */
export const FAST_MS = 15 * 60_000;
export const SLOW_MS = 2 * 60 * 60_000;
/** Keep this many unauthenticated calls (60/hour per IP) for the release check and the user's own use. */
export const RESERVE = 15;
export const NOT_FOUND_RETRY_MS = 24 * 60 * 60_000;
export const LONG_CI_MS = 60 * 60_000;

export interface RepoRef { owner: string; repo: string }

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/** owner/repo from a github.com link the user registered; null for anything else. */
export function parseRepo(url: string | undefined): RepoRef | null {
  if (!url) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.username || u.password) return null;
  const [owner, repo0] = u.pathname.split('/').filter(Boolean);
  const repo = repo0?.replace(/\.git$/, '');
  if (!owner || !repo || !NAME.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null;
  return { owner, repo };
}
export const repoId = (r: RepoRef) => `${r.owner}/${r.repo}`.toLowerCase();

export type Kind = 'repo' | 'pulls' | 'runs' | 'release' | 'deploy' | 'harness' | 'hstatus';
export const FAST_KINDS: Kind[] = ['pulls', 'runs'];
export const SLOW_KINDS: Kind[] = ['repo', 'release', 'deploy'];

export function pathFor(kind: Kind, r: RepoRef, defaultBranch?: string): string {
  const base = `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;
  switch (kind) {
    case 'repo': return base;
    case 'pulls': return `${base}/pulls?state=open&per_page=20`;
    case 'runs': return `${base}/actions/runs?per_page=1${defaultBranch ? `&branch=${encodeURIComponent(defaultBranch)}` : ''}`;
    case 'release': return `${base}/releases?per_page=1`;
    case 'deploy': return `${base}/deployments?per_page=1`;
    case 'hstatus': return `${base}/contents/.harness/status.json?ref=harness-status`;
    case 'harness': return `${base}/contents/.harness${defaultBranch ? `?ref=${encodeURIComponent(defaultBranch)}` : ''}`;
  }
}

/** Only the few fields we show are kept (no titles, bodies, authors). */
export interface RepoData {
  private?: boolean;
  defaultBranch?: string;
  pushedAt?: number;
  prs?: { open: number; draft: number; harness: number; oldestReadyAt?: number };
  ci?: { status: 'queued' | 'in_progress' | 'completed' | string; conclusion: string | null; startedAt: number; updatedAt: number; url?: string };
  release?: { tag: string; at: number; prerelease: boolean } | null;
  deploy?: { environment: string; at: number } | null;
  /** AgentDock harness control files on the default branch (names only). null = no .harness folder. */
  harness?: { stopped: boolean; experiment: boolean } | null;
  /** Harness summary file (branch harness-status). null = none published. */
  hstatus?: HarnessStatus | null;
}

/** What changed between two looks, kept as a short per-repository history for the timeline. */
export interface GithubEvent { at: number; kind: 'ci' | 'release' | 'deploy' | 'push' | 'pr'; text: string; level: 'bad' | 'ok' | 'info'; url?: string }
export const MAX_EVENTS = 60;

const t = (x: unknown) => (typeof x === 'string' ? Date.parse(x) || 0 : 0);
const str = (x: unknown, n: number) => (typeof x === 'string' ? x.slice(0, n) : '');

/** Pick the shown fields from an API response. Unknown shapes give nothing (never throw). */
export function extract(kind: Kind, body: unknown): Partial<RepoData> {
  const o = body as Record<string, unknown> | unknown[] | null;
  if (kind === 'repo' && o && !Array.isArray(o)) return { private: o.private === true, defaultBranch: str(o.default_branch, 100) || undefined, pushedAt: t(o.pushed_at) };
  if (kind === 'pulls' && Array.isArray(o)) {
    const prs = o.filter((p): p is Record<string, unknown> => !!p && typeof p === 'object');
    const ready = prs.filter((p) => p.draft !== true);
    const head = (p: Record<string, unknown>) => str((p.head as Record<string, unknown> | undefined)?.ref, 200);
    return { prs: { open: prs.length, draft: prs.length - ready.length, harness: prs.filter((p) => head(p).startsWith('harness/')).length, oldestReadyAt: ready.length ? Math.min(...ready.map((p) => t(p.created_at) || Infinity)) : undefined } };
  }
  if (kind === 'runs' && o && !Array.isArray(o)) {
    const r = (Array.isArray(o.workflow_runs) ? o.workflow_runs[0] : undefined) as Record<string, unknown> | undefined;
    if (!r) return { ci: undefined };
    const url = str(r.html_url, 300);
    return { ci: { status: str(r.status, 20), conclusion: typeof r.conclusion === 'string' ? r.conclusion.slice(0, 20) : null, startedAt: t(r.run_started_at) || t(r.created_at), updatedAt: t(r.updated_at), url: url.startsWith('https://github.com/') ? url : undefined } };
  }
  if (kind === 'release' && Array.isArray(o)) {
    const r = o[0] as Record<string, unknown> | undefined;
    return { release: r ? { tag: str(r.tag_name, 60), at: t(r.published_at) || t(r.created_at), prerelease: r.prerelease === true } : null };
  }
  if (kind === 'hstatus') return { hstatus: parseHarnessStatus(o) };
  if (kind === 'harness') {
    if (!Array.isArray(o)) return {};
    const names = new Set(o.map((f) => (f && typeof f === 'object' ? str((f as Record<string, unknown>).name, 100) : '')));
    return { harness: { stopped: names.has('STOP'), experiment: names.has('experiment.json') } };
  }
  if (kind === 'deploy' && Array.isArray(o)) {
    const d = o[0] as Record<string, unknown> | undefined;
    return { deploy: d ? { environment: str(d.environment, 60), at: t(d.created_at) } : null };
  }
  return {};
}

export interface RepoCache {
  data: RepoData;
  etags: Partial<Record<Kind, string>>;
  fetchedAt: Partial<Record<Kind, number>>;
  /** Set when the repository is private or missing: stop asking until then. */
  pausedUntil?: number;
  error?: string;
  /** Recent changes seen by this extension (timeline); nothing older than what it observed itself. */
  events?: GithubEvent[];
}

export interface Budget { remaining: number; resetAt: number; backoffUntil: number; failures: number }
export const freshBudget = (): Budget => ({ remaining: 60, resetAt: 0, backoffUntil: 0, failures: 0 });

/** May we spend one more call now? */
export function canCall(b: Budget, now: number): boolean {
  if (now < b.backoffUntil) return false;
  if (b.resetAt && now >= b.resetAt) return true; // a new hour
  return b.remaining > RESERVE;
}

/** Update the budget from a response (headers are what GitHub reports for this IP). */
export function afterResponse(b: Budget, now: number, status: number, remaining: number | null, resetSec: number | null): Budget {
  const next: Budget = { ...b, remaining: remaining ?? b.remaining, resetAt: resetSec ? resetSec * 1000 : b.resetAt };
  if (status === 403 || status === 429 || status >= 500 || status === 0) {
    const failures = b.failures + 1;
    const wait = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(failures, 6)); // 2,4,…,60 min
    next.failures = failures;
    next.backoffUntil = Math.max(now + wait, status === 403 || status === 429 ? next.resetAt : 0);
  } else {
    next.failures = 0;
    next.backoffUntil = 0;
  }
  return next;
}

/** Which calls are due for this repository now (fast data first). */
export function dueKinds(c: RepoCache | undefined, now: number): Kind[] {
  if (c?.pausedUntil && now < c.pausedUntil) return [];
  const due = (k: Kind, every: number) => now - (c?.fetchedAt[k] ?? 0) >= every;
  const out: Kind[] = [];
  if (due('repo', SLOW_MS)) out.push('repo'); // first: the default branch scopes the CI call
  for (const k of FAST_KINDS) if (due(k, FAST_MS)) out.push(k);
  for (const k of ['release', 'deploy'] as Kind[]) if (due(k, SLOW_MS)) out.push(k);
  if (due('harness', SLOW_MS)) out.push('harness');
  // The summary only exists where a .harness folder does; a missing one is looked for rarely.
  if (c?.data.harness && due('hstatus', c.data.hstatus === null ? SLOW_MS : FAST_MS)) out.push('hstatus');
  return out;
}

export type Signal = 'ci-failed' | 'ci-running' | 'ci-stalled' | 'ci-ok' | 'merge-waiting' | 'harness-pr' | 'private';

export interface Derived { signals: Signal[]; summary: string; level: 'bad' | 'busy' | 'wait' | 'ok' | 'none' }

const ago = (ms: number) => { const m = Math.round(ms / 60_000); return m < 60 ? `${m}분 전` : m < 48 * 60 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };

/** GitHub-inferred status for one repository. Never used as the Claude session's own state. */
export function derive(c: RepoCache | undefined, now: number): Derived {
  if (!c) return { signals: [], summary: '조회 전', level: 'none' };
  if (c.data.private || (c.pausedUntil && now < c.pausedUntil && c.error === 'not-found')) return { signals: ['private'], summary: '공개 저장소가 아니거나 없음 (조회 중지)', level: 'none' };
  const sig: Signal[] = [];
  const parts: string[] = [];
  const ci = c.data.ci;
  if (ci) {
    if (ci.status === 'completed') {
      const bad = ci.conclusion === 'failure' || ci.conclusion === 'timed_out' || ci.conclusion === 'startup_failure';
      sig.push(bad ? 'ci-failed' : 'ci-ok');
      parts.push(bad ? 'CI 실패' : ci.conclusion === 'success' ? 'CI 성공' : `CI ${ci.conclusion ?? '완료'}`);
    } else if (now - ci.startedAt > LONG_CI_MS) {
      sig.push('ci-stalled');
      parts.push(`CI ${Math.round((now - ci.startedAt) / 60_000)}분째 진행 (정체?)`);
    } else {
      sig.push('ci-running');
      parts.push('CI 진행 중');
    }
  }
  const p = c.data.prs;
  if (p && p.open) {
    const ready = p.open - p.draft;
    if (ready > 0) { sig.push('merge-waiting'); parts.push(`병합 대기 PR ${ready}`); }
    if (p.draft) parts.push(`초안 ${p.draft}`);
    if (p.harness) { sig.push('harness-pr'); parts.push(`하네스 PR ${p.harness}`); }
  }
  const h = c.data.harness;
  if (h) parts.push(h.stopped ? '하네스 정지' : h.experiment ? '하네스 실험 승인 있음' : '하네스 설치됨');
  if (c.data.pushedAt) parts.push(`최근 푸시 ${ago(now - c.data.pushedAt)}`);
  if (c.data.release) parts.push(`릴리스 ${c.data.release.tag}`);
  if (c.data.deploy) parts.push(`배포 ${c.data.deploy.environment} ${ago(now - c.data.deploy.at)}`);
  const level = sig.includes('ci-failed') || sig.includes('ci-stalled') ? 'bad' : sig.includes('ci-running') ? 'busy' : sig.includes('merge-waiting') ? 'wait' : parts.length ? 'ok' : 'none';
  return { signals: sig, summary: parts.join(' · ') || '정보 없음', level };
}

/** A CI failure worth one notification: the latest default-branch run newly finished as failed. */
export function newFailure(before: RepoData | undefined, after: RepoData): boolean {
  const a = after.ci;
  if (!a || a.status !== 'completed' || !(a.conclusion === 'failure' || a.conclusion === 'timed_out' || a.conclusion === 'startup_failure')) return false;
  const b = before?.ci;
  return !!b && (b.updatedAt !== a.updatedAt || b.conclusion !== a.conclusion);
}

export interface GithubStore { budget: Budget; repos: Record<string, RepoCache>; /** Start repository of the next poll (fair share of the call budget). */ rotate?: number }

const CI_TEXT: Record<string, string> = { success: 'CI 성공', failure: 'CI 실패', timed_out: 'CI 시간 초과', cancelled: 'CI 취소', startup_failure: 'CI 시작 실패' };

/** Events implied by a new look at the repository (first look gives none: there is no "before"). */
export function githubEvents(before: RepoData | undefined, after: RepoData, now: number): GithubEvent[] {
  if (!before || !Object.keys(before).length) return [];
  const out: GithubEvent[] = [];
  const a = after.ci; const b = before.ci;
  // Only fields seen in both looks: a partial or private-then-public first look must not replay old history.
  if (a && b && a.status === 'completed' && (b.updatedAt !== a.updatedAt || b.status !== 'completed')) {
    const bad = a.conclusion === 'failure' || a.conclusion === 'timed_out' || a.conclusion === 'startup_failure';
    out.push({ at: a.updatedAt || now, kind: 'ci', text: Object.hasOwn(CI_TEXT, a.conclusion ?? '') ? CI_TEXT[a.conclusion!]! : 'CI 완료', level: bad ? 'bad' : a.conclusion === 'success' ? 'ok' : 'info', url: a.url });
  } else if (a && b && a.status !== 'completed' && b.startedAt !== a.startedAt) {
    out.push({ at: a.startedAt || now, kind: 'ci', text: 'CI 시작', level: 'info', url: a.url });
  }
  if (after.release && before.release !== undefined && after.release.tag !== before.release?.tag) out.push({ at: after.release.at || now, kind: 'release', text: `릴리스 ${after.release.tag}`, level: 'ok' });
  if (after.deploy && before.deploy !== undefined && after.deploy.at !== before.deploy?.at) out.push({ at: after.deploy.at || now, kind: 'deploy', text: `배포 ${after.deploy.environment}`, level: 'info' });
  if (after.pushedAt && before.pushedAt && after.pushedAt !== before.pushedAt) out.push({ at: after.pushedAt, kind: 'push', text: '새 푸시', level: 'info' });
  const pa = after.prs; const pb = before.prs;
  if (pa && pb && pa.open !== pb.open) out.push({ at: now, kind: 'pr', text: `열린 PR ${pb.open} → ${pa.open}`, level: 'info' });
  return out;
}

export function appendEvents(list: GithubEvent[] | undefined, add: GithubEvent[]): GithubEvent[] {
  return [...(list ?? []), ...add].sort((x, y) => x.at - y.at).slice(-MAX_EVENTS);
}
