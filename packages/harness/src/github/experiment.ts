import type { Experiment, ExperimentStatus, GitHubFacts, HarnessConfig, TaskStatus } from './types.js';
import { parseBranch } from './scheduler.js';
import { experimentCapErrors } from './policy.js';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Dispatches (claims + fix rounds + reviews) at or after `sinceMs`. Derived from GitHub history, so it never "recovers". */
export function countDispatchesSince(cfg: HarnessConfig, facts: GitHubFacts, sinceMs: number): number {
  const claims = new Set<string>();
  for (const b of facts.branches) if (parseBranch(cfg, b.name) && Date.parse(b.date) >= sinceMs) claims.add(b.name);
  for (const pr of facts.pulls) {
    if (pr.sameRepo && parseBranch(cfg, pr.headRef) && Date.parse(pr.createdAt) >= sinceMs) claims.add(pr.headRef);
  }
  let rounds = 0;
  for (const pr of facts.pulls) {
    if (!pr.sameRepo || !parseBranch(cfg, pr.headRef)) continue;
    for (const c of pr.commits) {
      if (c.dispatchedAt && Date.parse(c.dispatchedAt) >= sinceMs) rounds++;
      if (c.reviewDispatchedAt && Date.parse(c.reviewDispatchedAt) >= sinceMs) rounds++;
    }
  }
  return claims.size + rounds;
}

/**
 * Evaluates the user's experiment approval. Every terminal state is derived from immutable
 * history (dispatch markers since approval, merged PRs, the clock), so it persists by itself:
 * the rolling 24h window recovering never re-activates an exhausted experiment. Only a new
 * experiment.json (new id + approvedAt) merged by the user starts a new one.
 */
export function evaluateExperiment(
  exp: Experiment | null,
  cfg: HarnessConfig,
  facts: GitHubFacts,
  statuses: TaskStatus[],
): ExperimentStatus {
  const base = { id: exp?.id ?? null, used: 0, max: exp ? exp.maxDispatches : 0, expiresAt: exp?.expiresAt ?? null };
  if (!exp) return { ...base, state: 'not_approved', reason: 'no .harness/experiment.json (no approved experiment)' };
  const approved = Date.parse(exp.approvedAt);
  const expires = Date.parse(exp.expiresAt);
  if (
    exp.version !== 1 ||
    !ID_RE.test(exp.id) ||
    Number.isNaN(approved) ||
    Number.isNaN(expires) ||
    expires <= approved ||
    (exp.maxDispatches !== null && (!Number.isInteger(exp.maxDispatches) || exp.maxDispatches < 0)) ||
    !Array.isArray(exp.goalTasks)
  ) {
    return { ...base, state: 'invalid', reason: 'experiment.json is malformed' };
  }
  const ended = (facts.endedExperiments ?? []).find((e) => e.id === exp.id);
  if (ended) {
    return { ...base, state: 'invalid', reason: `experiment ${exp.id} already ended (${ended.state}); approve a new id to resume` };
  }
  const caps = experimentCapErrors(exp);
  if (caps.length) return { ...base, state: 'invalid', reason: `experiment.json exceeds policy caps: ${caps.join('; ')}` };
  const now = Date.parse(facts.now);
  const used = countDispatchesSince(cfg, facts, approved);
  const st = { ...base, used };
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const unknownGoal = exp.goalTasks.find((g) => !byId.has(g));
  if (unknownGoal) return { ...st, state: 'invalid', reason: `goal task ${unknownGoal} is not in the queue` };
  if (exp.goalTasks.length > 0 && exp.goalTasks.every((g) => byId.get(g)!.state === 'completed')) {
    return { ...st, state: 'goal_reached', reason: `all goal tasks completed (${exp.goalTasks.join(',')})` };
  }
  if (now < approved) return { ...st, state: 'not_started', reason: `approval starts at ${exp.approvedAt}` };
  if (now >= expires) return { ...st, state: 'expired', reason: `approval expired at ${exp.expiresAt}` };
  if (exp.maxDispatches !== null && used >= exp.maxDispatches) {
    return { ...st, state: 'exhausted', reason: `experiment budget used: ${used}/${exp.maxDispatches} dispatches` };
  }
  return { ...st, state: 'active', reason: `${exp.maxDispatches === null ? `${used} dispatches used (no limit)` : `${used}/${exp.maxDispatches} dispatches used`}, expires ${exp.expiresAt}` };
}
