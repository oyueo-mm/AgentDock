import { topoSort } from '../dag.js';
import { checkScope } from './scope.js';
import { evaluateExperiment } from './experiment.js';
import { validateConfig } from './policy.js';
import type {
  Experiment,
  CommitFact,
  Decision,
  GitHubFacts,
  HarnessConfig,
  PullFact,
  Queue,
  QueueTask,
  SchedulerResult,
  TaskStatus,
} from './types.js';

/**
 * Stateless, deterministic scheduler for the cloud plane.
 * GitHub is the source of truth: claim branches, PRs and check runs on the PR head
 * commit. No LLM calls, no writes. Same inputs → same decision.
 */

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const OK = new Set(['success', 'skipped', 'neutral']);
const BAD = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);
const DAY_MS = 24 * 3600_000;

export class QueueError extends Error {}

export function validateQueue(queue: Queue, cfg: HarnessConfig): void {
  if (queue.version !== 1) throw new QueueError('queue.version must be 1');
  const ids = new Set<string>();
  for (const t of queue.tasks) {
    if (!ID_RE.test(t.id)) throw new QueueError(`invalid task id "${t.id}" (a-z0-9-, max 48)`);
    if (ids.has(t.id)) throw new QueueError(`duplicate task id ${t.id}`);
    ids.add(t.id);
    if (t.requiredChecks.length === 0) throw new QueueError(`task ${t.id}: requiredChecks must not be empty`);
    if (!['low', 'high', 'critical'].includes(t.risk)) throw new QueueError(`task ${t.id}: bad risk`);
  }
  topoSort(new Map(queue.tasks.map((t) => [t.id, t.deps])));
  if (!cfg.branchPrefix.endsWith('/')) throw new QueueError('branchPrefix must end with "/"');
}

export function branchFor(cfg: HarnessConfig, taskId: string, attempt: number): string {
  return `${cfg.branchPrefix}${taskId}/a${attempt}`;
}

export function parseBranch(cfg: HarnessConfig, name: string): { taskId: string; attempt: number } | null {
  if (!name.startsWith(cfg.branchPrefix)) return null;
  const m = /^([a-z0-9][a-z0-9-]{0,47})\/a([1-9][0-9]{0,3})$/.exec(name.slice(cfg.branchPrefix.length));
  return m ? { taskId: m[1]!, attempt: Number(m[2]) } : null;
}

type CheckVerdict = { kind: 'pass' } | { kind: 'fail'; failing: string[] } | { kind: 'pending' };

/** Evidence = required check runs on that exact commit. Missing → pending, never pass. */
export function verdict(commit: CommitFact | undefined, required: string[]): CheckVerdict {
  if (!commit) return { kind: 'pending' };
  const failing: string[] = [];
  let pending = false;
  for (const name of required) {
    // Several runs with the same name (re-runs): the latest one wins; we get them newest-first.
    const run = commit.checks.find((c) => c.name === name);
    if (!run || run.conclusion === null) pending = true;
    else if (BAD.has(run.conclusion)) failing.push(name);
    else if (!OK.has(run.conclusion)) pending = true;
  }
  if (failing.length) return { kind: 'fail', failing };
  return pending ? { kind: 'pending' } : { kind: 'pass' };
}

interface Attempt {
  n: number;
  branch: string;
  branchDate: string | null;
  pr: PullFact | null;
}

/** Auto-merge needs: autonomous, allowed risk, allowed task kind, and a declared path scope (enforced by Guard). */
export function autoMergeEligible(t: QueueTask, cfg: HarnessConfig): boolean {
  return (
    cfg.automation === 'autonomous' &&
    cfg.autoMergeRisks.includes(t.risk) &&
    t.kind !== undefined &&
    (cfg.autoMergeKinds ?? []).includes(t.kind) &&
    (t.allowedPaths?.length ?? 0) > 0 &&
    t.requiredChecks.includes('guard')
  );
}

function needsApproval(t: QueueTask, cfg: HarnessConfig): boolean {
  if (t.approved) return false;
  // autonomous only widens what may be MERGED automatically; starting high/critical work always needs approval
  return t.risk === 'critical' || t.risk === 'high';
}

export function deriveStatuses(queue: Queue, cfg: HarnessConfig, facts: GitHubFacts): TaskStatus[] {
  const now = Date.parse(facts.now);
  const attempts = new Map<string, Map<number, Attempt>>();
  const get = (taskId: string, n: number, branch: string): Attempt => {
    const m = attempts.get(taskId) ?? new Map<number, Attempt>();
    attempts.set(taskId, m);
    const a = m.get(n) ?? { n, branch, branchDate: null, pr: null };
    m.set(n, a);
    return a;
  };
  for (const b of facts.branches) {
    const p = parseBranch(cfg, b.name);
    if (p) get(p.taskId, p.attempt, b.name).branchDate = b.date;
  }
  for (const pr of facts.pulls) {
    if (!pr.sameRepo) continue; // fork PRs can never claim or complete harness tasks
    const p = parseBranch(cfg, pr.headRef);
    if (!p) continue;
    const a = get(p.taskId, p.attempt, pr.headRef);
    // Prefer the open/merged PR if several exist for one branch.
    if (!a.pr || (a.pr.state === 'closed' && !a.pr.merged)) a.pr = pr;
  }

  const byId = new Map<string, TaskStatus>();
  for (const t of queue.tasks) {
    const list = [...(attempts.get(t.id)?.values() ?? [])].sort((x, y) => x.n - y.n);
    const st: TaskStatus = {
      id: t.id,
      state: 'pending',
      attempts: list.at(-1)?.n ?? 0, // highest attempt number seen
      failedAttempts: 0,
      reason: '',
      pr: null,
      branch: null,
      headSha: null,
      fixRounds: 0,
      failingChecks: [],
      needsReview: false,
      prOpen: false,
    };
    let live: TaskStatus['state'] | null = null;
    for (const a of list) {
      const pr = a.pr;
      if (pr?.merged) {
        const v = verdict(pr.commits.at(-1), t.requiredChecks);
        Object.assign(st, { pr: pr.number, branch: a.branch, headSha: pr.commits.at(-1)?.sha ?? null });
        if (v.kind === 'pass') {
          live = 'completed';
          st.reason = `merged #${pr.number} with passing checks`;
        } else {
          live = 'unknown';
          st.reason = `merged #${pr.number} without passing evidence for ${t.requiredChecks.join(',')}`;
        }
        break;
      }
      if (pr && pr.state === 'open') {
        const head = pr.commits.at(-1);
        const v = verdict(head, t.requiredChecks);
        const fixRounds = pr.commits.filter((c) => c.dispatchedAt !== null).length;
        Object.assign(st, { pr: pr.number, branch: a.branch, headSha: head?.sha ?? null, fixRounds, prOpen: true });
        // Trusted scope check (base-branch code over collected file list). A workflow-file change in the PR
        // could fake the Guard check, so the plan job re-checks the boundary itself.
        const scope = pr.files ? checkScope(pr.files, t, cfg) : null;
        if (scope && !scope.ok) {
          live = 'failed';
          st.reason = `PR #${pr.number} changes files outside its scope: ${scope.violations.map((x) => x.path).join(', ')}`;
          continue;
        }
        if (head?.mergeFailedAt) {
          live = 'unknown';
          st.reason = `auto-merge of ${head.sha.slice(0, 7)} failed; user action needed`;
          continue;
        }
        // Only verdicts for a review the workflow actually dispatched on this exact head count.
        const review = head?.reviewDispatchedAt
          ? (facts.reviews ?? []).find((r) => r.taskId === t.id && r.sha === head.sha)
          : undefined;
        // A review "fail" on the head commit is treated like a failing required check.
        const failing = v.kind === 'fail' ? v.failing : review?.verdict === 'fail' && v.kind === 'pass' ? ['review'] : null;
        if (failing) {
          if (head?.dispatchedAt) {
            // A fix round that never pushed within the lease is stuck. Re-dispatching on the same head would not
            // count as a new round (the marker is per commit), so fail closed instead of looping.
            const stuck = now - Date.parse(head.dispatchedAt) >= cfg.claimLeaseHours * 3600_000;
            live = stuck ? 'unknown' : 'running';
            st.reason = stuck
              ? `fix round ${fixRounds} on #${pr.number} pushed no commit within ${cfg.claimLeaseHours}h; user action needed`
              : `fix round ${fixRounds} in progress on #${pr.number}`;
          } else if (fixRounds >= cfg.maxFixRounds) {
            live = 'failed';
            st.reason = `PR #${pr.number} still failing after ${fixRounds} fix rounds`;
          } else {
            live = 'needs_fix';
            st.failingChecks = failing;
            st.reason = `PR #${pr.number} failing: ${failing.join(',')}`;
          }
        } else if (v.kind === 'pending') {
          live = 'verifying';
          st.reason = `PR #${pr.number} checks pending`;
        } else if (autoMergeEligible(t, cfg) && !scope) {
          live = 'unknown';
          st.reason = `PR #${pr.number} changed files were not collected; cannot auto-merge`;
        } else if (!autoMergeEligible(t, cfg) || cfg.requireReview === false || review?.verdict === 'pass') {
          live = 'awaiting_merge';
          st.reason = review ? `PR #${pr.number} checks + independent review passed` : `PR #${pr.number} verified, waiting for merge`;
        } else if (head?.reviewDispatchedAt) {
          const age = now - Date.parse(head.reviewDispatchedAt);
          live = age < cfg.claimLeaseHours * 3600_000 ? 'reviewing' : 'unknown';
          st.reason = live === 'reviewing' ? `independent review in progress on ${head.sha.slice(0, 7)}` : `review on ${head.sha.slice(0, 7)} produced no verdict`;
        } else {
          live = 'verifying';
          st.needsReview = true;
          st.reason = `PR #${pr.number} checks passed, independent review needed`;
        }
        continue;
      }
      if (pr) {
        st.failedAttempts++; // closed without merge
        continue;
      }
      // claim branch, no PR yet
      const age = a.branchDate ? now - Date.parse(a.branchDate) : Infinity;
      if (age < cfg.claimLeaseHours * 3600_000) {
        live = 'running';
        Object.assign(st, { branch: a.branch, reason: `claimed ${a.branch}` });
      } else {
        st.failedAttempts++; // lease expired without a PR
      }
    }
    if (live) st.state = live;
    else if (st.failedAttempts >= cfg.maxAttemptsPerTask) {
      st.state = 'failed';
      st.reason = `${st.failedAttempts} attempts without a merged, verified PR`;
    }
    byId.set(t.id, st);
  }

  // Dependencies, in topological order so blocked propagates.
  const order = topoSort(new Map(queue.tasks.map((t) => [t.id, t.deps])));
  const taskById = new Map(queue.tasks.map((t) => [t.id, t]));
  for (const id of order) {
    const st = byId.get(id)!;
    if (st.state !== 'pending') continue;
    const t = taskById.get(id)!;
    const deps = t.deps.map((d) => byId.get(d)!);
    const bad = deps.find((d) => d.state === 'failed' || d.state === 'unknown' || d.state === 'blocked');
    if (bad) {
      st.state = 'blocked';
      st.reason = `dependency ${bad.id} is ${bad.state}`;
    } else if (deps.every((d) => d.state === 'completed')) {
      if (needsApproval(t, cfg)) {
        st.state = 'awaiting_approval';
        st.reason = `risk=${t.risk} needs "approved": true in queue.json`;
      } else {
        st.state = 'ready';
        st.reason = 'dependencies completed';
      }
    } else {
      st.reason = `waiting for ${deps.filter((d) => d.state !== 'completed').map((d) => d.id).join(',')}`;
    }
  }
  return queue.tasks.map((t) => byId.get(t.id)!);
}

export function countDispatches(cfg: HarnessConfig, facts: GitHubFacts): number {
  const since = Date.parse(facts.now) - DAY_MS;
  const claims = new Set<string>();
  for (const b of facts.branches) if (parseBranch(cfg, b.name) && Date.parse(b.date) >= since) claims.add(b.name);
  for (const pr of facts.pulls) {
    if (pr.sameRepo && parseBranch(cfg, pr.headRef) && Date.parse(pr.createdAt) >= since) claims.add(pr.headRef);
  }
  let fixes = 0;
  for (const pr of facts.pulls) {
    if (!pr.sameRepo || !parseBranch(cfg, pr.headRef)) continue;
    for (const c of pr.commits) {
      if (c.dispatchedAt && Date.parse(c.dispatchedAt) >= since) fixes++;
      if (c.reviewDispatchedAt && Date.parse(c.reviewDispatchedAt) >= since) fixes++;
    }
  }
  return claims.size + fixes;
}

/**
 * `experiment`: undefined = no approval gate (library/tests only); null = no approval file (CLI) → nothing runs.
 */
export function schedule(queue: Queue, cfg: HarnessConfig, facts: GitHubFacts, experiment?: Experiment | null): SchedulerResult {
  validateQueue(queue, cfg);
  const statuses = deriveStatuses(queue, cfg, facts);
  const notices = statuses
    .filter((s) => ['failed', 'unknown', 'awaiting_approval'].includes(s.state))
    .map((s) => `${s.id}: ${s.state} — ${s.reason}`);
  const dispatchesLast24h = countDispatches(cfg, facts);
  const exp = experiment === undefined ? undefined : evaluateExperiment(experiment, cfg, facts, statuses);
  const result = (decision: Decision): SchedulerResult => ({ decision, statuses, notices, dispatchesLast24h, ...(exp ? { experiment: exp } : {}) });

  if (!cfg.enabled) return result({ action: 'none', reason: 'disabled (config.enabled=false)' });
  if (facts.stop) return result({ action: 'none', reason: 'emergency stop is set' });
  // Production path (an approval gate is applied): fail closed if the committed config exceeds the policy caps.
  // CI's `validate` should have caught it; this is the backstop. Library/unit use (experiment undefined) is unaffected.
  const cfgErrors = experiment === undefined ? [] : validateConfig(cfg);
  if (cfgErrors.length) return result({ action: 'none', reason: `config exceeds policy caps: ${cfgErrors.join('; ')}` });
  // Approval gate. An exhausted experiment may still merge work it already paid for (merging uses no AI);
  // every other non-active state stops dispatches AND merges.
  if (exp && exp.state !== 'active' && exp.state !== 'exhausted') {
    return result({ action: 'none', reason: `experiment ${exp.state}: ${exp.reason}` });
  }

  // Merging a verified PR costs no AI usage, so it is not subject to the daily dispatch cap.
  const taskById = new Map(queue.tasks.map((t) => [t.id, t]));
  for (const s of statuses) {
    if (s.state !== 'awaiting_merge') continue;
    if (autoMergeEligible(taskById.get(s.id)!, cfg)) {
      return result({ action: 'merge', taskId: s.id, pr: s.pr!, branch: s.branch!, headSha: s.headSha! });
    }
    notices.push(`${s.id}: PR #${s.pr} 검증 통과, 사용자 병합 대기 (자동 병합 정책 밖)`);
  }
  if (exp && exp.state === 'exhausted') return result({ action: 'none', reason: `experiment exhausted: ${exp.reason}` });
  if (dispatchesLast24h >= cfg.maxDispatchPerDay) {
    return result({ action: 'none', reason: `daily dispatch cap ${cfg.maxDispatchPerDay} reached` });
  }
  if (facts.fleet && !facts.fleet.allow) {
    return result({ action: 'none', reason: `shared account budget: ${facts.fleet.reason}` });
  }

  // Finish what is open before starting anything new.
  const fix = statuses.find((s) => s.state === 'needs_fix');
  if (fix) {
    return result({
      action: 'fix',
      taskId: fix.id,
      pr: fix.pr!,
      branch: fix.branch!,
      headSha: fix.headSha!,
      failingChecks: fix.failingChecks,
      round: fix.fixRounds + 1,
    });
  }

  const review = statuses.find((s) => s.needsReview);
  if (review) {
    return result({ action: 'review', taskId: review.id, pr: review.pr!, branch: review.branch!, headSha: review.headSha! });
  }

  const ACTIVE = new Set(['running', 'verifying', 'reviewing', 'needs_fix', 'awaiting_merge']);
  const active = statuses.filter((s) => ACTIVE.has(s.state) || s.prOpen);
  if (active.length >= cfg.maxActiveTasks) {
    return result({ action: 'none', reason: `max active tasks ${cfg.maxActiveTasks} (${active.map((s) => s.id).join(',')})` });
  }
  const held = new Set(active.flatMap((s) => taskById.get(s.id)!.resources));
  for (const s of statuses) {
    if (s.state !== 'ready') continue;
    const t = taskById.get(s.id)!;
    if (t.resources.some((r) => held.has(r))) continue;
    const attempt = s.attempts + 1;
    return result({ action: 'start', taskId: s.id, attempt, branch: branchFor(cfg, s.id, attempt) });
  }
  return result({ action: 'none', reason: 'no ready task' });
}
