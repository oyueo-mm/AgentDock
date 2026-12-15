import type { BranchFact, CommitFact, GitHubFacts, PullFact, ReviewFact } from './types.js';

/**
 * Read-only GitHub REST collector (needs only contents/pull-requests/checks/statuses: read).
 * Uses the workflow's GITHUB_TOKEN; no Claude credentials are involved.
 */
export interface CollectOptions {
  repo: string; // owner/name
  token: string;
  branchPrefix: string;
  baseBranch: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}

export async function collectFacts(o: CollectOptions): Promise<GitHubFacts> {
  const f = o.fetchImpl ?? fetch;
  const api = o.apiBase ?? 'https://api.github.com';
  const get = async <T>(path: string, allow404 = false): Promise<T | null> => {
    const res = await f(`${api}${path}`, {
      headers: { authorization: `Bearer ${o.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
    return (await res.json()) as T;
  };
  const r = `/repos/${o.repo}`;

  const refs = (await get<{ ref: string; object: { sha: string } }[]>(`${r}/git/matching-refs/heads/${o.branchPrefix}`)) ?? [];
  const branches: BranchFact[] = [];
  for (const ref of refs) {
    const c = await get<{ commit: { committer: { date: string } } }>(`${r}/commits/${ref.object.sha}`);
    branches.push({ name: ref.ref.replace(/^refs\/heads\//, ''), sha: ref.object.sha, date: c!.commit.committer.date });
  }

  type Pull = {
    number: number;
    state: 'open' | 'closed';
    merged_at: string | null;
    closed_at?: string | null;
    created_at: string;
    head: { ref: string; repo: { full_name: string } | null };
  };
  const pulls: PullFact[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = (await get<Pull[]>(`${r}/pulls?state=all&base=${encodeURIComponent(o.baseBranch)}&per_page=100&page=${page}`))!;
    for (const p of batch) {
      if (!p.head.ref.startsWith(o.branchPrefix)) continue;
      const sameRepo = p.head.repo?.full_name?.toLowerCase() === o.repo.toLowerCase();
      const commits: CommitFact[] = [];
      if (sameRepo) {
        const cs = (await get<{ sha: string }[]>(`${r}/pulls/${p.number}/commits?per_page=100`))!;
        for (const c of cs) commits.push(await commitFact(get, r, c.sha));
      }
      let files: string[] | undefined;
      if (sameRepo && p.state === 'open') {
        files = [];
        for (let fp = 1; fp <= 30; fp++) {
          const fb = (await get<{ filename: string; previous_filename?: string }[]>(`${r}/pulls/${p.number}/files?per_page=100&page=${fp}`))!;
          for (const x of fb) files.push(x.filename, ...(x.previous_filename ? [x.previous_filename] : []));
          if (fb.length < 100) break;
        }
      }
      pulls.push({ number: p.number, state: p.state, merged: p.merged_at !== null, headRef: p.head.ref, sameRepo, createdAt: p.created_at, mergedAt: p.merged_at, closedAt: p.closed_at ?? null, commits, ...(files ? { files } : {}) });
    }
    if (batch.length < 100) break;
  }

  const reviewRefs = (await get<{ ref: string; object: { sha: string } }[]>(`${r}/git/matching-refs/heads/${REVIEW_PREFIX}`)) ?? [];
  const reviews = parseReviewRefs(reviewRefs);
  const stateRefs = (await get<{ ref: string }[]>(`${r}/git/matching-refs/heads/harness-state/`)) ?? [];
  const endedExperiments = stateRefs.flatMap((x) => {
    const m = /^refs\/heads\/harness-state\/([a-z0-9][a-z0-9-]{0,47})\/([a-z_]+)$/.exec(x.ref);
    return m ? [{ id: m[1]!, state: m[2]! }] : [];
  });

  const stopFile = await get(`${r}/contents/.harness/STOP?ref=${encodeURIComponent(o.baseBranch)}`, true);
  return { now: (o.now ?? new Date()).toISOString(), stop: stopFile !== null, branches, pulls, reviews, endedExperiments };
}

export const REVIEW_PREFIX = 'harness-review/';

/**
 * Review verdict refs: `refs/heads/harness-review/<task>/<40-hex sha>-<pass|fail>` whose target is that same sha.
 * A ref whose target differs from the sha in its name is ignored (verdict must be bound to the reviewed commit).
 */
export function parseReviewRefs(refs: { ref: string; object: { sha: string } }[]): ReviewFact[] {
  const out: ReviewFact[] = [];
  for (const x of refs) {
    const m = /^refs\/heads\/harness-review\/([a-z0-9][a-z0-9-]{0,47})\/([0-9a-f]{40})-(pass|fail)$/.exec(x.ref);
    if (!m || m[2] !== x.object.sha) continue;
    out.push({ taskId: m[1]!, sha: m[2]!, verdict: m[3] as 'pass' | 'fail' });
  }
  // fail wins over pass for the same commit
  return out.sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === 'fail' ? -1 : 1));
}

async function commitFact(
  get: <T>(path: string) => Promise<T | null>,
  r: string,
  sha: string,
): Promise<CommitFact> {
  const runs = (await get<{ check_runs: { name: string; conclusion: string | null; started_at: string | null }[] }>(
    `${r}/commits/${sha}/check-runs?per_page=100`,
  ))!;
  // newest first so re-runs win in `verdict`
  const checks = runs.check_runs
    .slice()
    .sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))
    .map((c) => ({ name: c.name, conclusion: c.conclusion }));
  // newest first (GitHub order); the latest status per context wins. An `error` marker means the fire failed.
  const statuses = (await get<{ context: string; state: string; created_at: string }[]>(`${r}/commits/${sha}/statuses?per_page=100`))!;
  const latest = (ctx: string) => statuses.find((s) => s.context === ctx);
  const marker = (ctx: string) => {
    const s = latest(ctx);
    return s && s.state !== 'error' ? s.created_at : null;
  };
  const merge = latest('harness/merge');
  return {
    sha,
    checks,
    dispatchedAt: marker('harness/dispatch'),
    reviewDispatchedAt: marker('harness/review-dispatch'),
    mergeFailedAt: merge && merge.state === 'failure' ? merge.created_at : null,
  };
}
