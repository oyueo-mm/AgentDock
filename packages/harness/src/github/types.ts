import type { Risk } from '../types.js';

/** `.harness/config.json` — changed only by the user through a reviewed PR. */
export interface HarnessConfig {
  /** Master switch. false → scheduler never dispatches (Dry Run summary only). */
  enabled: boolean;
  /** dry_run: compute + report only. live: claim + fire (also needs repo variable HARNESS_LIVE=true). */
  mode: 'dry_run' | 'live';
  automation: 'supervised' | 'autonomous';
  baseBranch: string;
  /** Claim branches are `${branchPrefix}${taskId}/a${n}`. */
  branchPrefix: string;
  maxActiveTasks: number;
  /** Claims + fix dispatches in the last 24h. Proxy for subscription usage, which is not measurable. null = no daily limit (explicit; a missing value is invalid). */
  maxDispatchPerDay: number | null;
  maxAttemptsPerTask: number;
  maxFixRounds: number;
  /** A claim branch with no PR older than this is treated as an abandoned attempt. */
  claimLeaseHours: number;
  /** Risks eligible for auto-merge (required checks + independent review still gate it). */
  autoMergeRisks: Risk[];
  /** Task kinds eligible for auto-merge. Missing → none. */
  autoMergeKinds?: TaskKindTag[];
  /** Require an independent AI review verdict on the exact head commit before auto-merge. Default true. */
  requireReview?: boolean;
  /** Paths a harness task may never change (prefix match). Enforced by Guard. */
  protectedPaths?: string[];
  /** Which model each AI run should use. Missing → the default scheduled task, whatever model it is set to. */
  models?: ModelPolicy;
}

export interface ModelRoute {
  /** All given conditions must hold. `minRound` matches fix rounds only. */
  when: { action?: ('start' | 'fix' | 'review')[]; risk?: Risk[]; kind?: TaskKindTag[]; minRound?: number };
  tier: string;
}

export interface ModelPolicy {
  /** Tier name → model id. A new model release changes only the id here. */
  tiers: Record<string, string>;
  /** First match wins. */
  routes: ModelRoute[];
  /** Tier used when no route matches. */
  default: string;
}

export interface ModelChoice {
  tier: string;
  id: string;
}

export type TaskKindTag = 'docs' | 'tests' | 'improvement' | 'feature' | 'security' | 'config';

/** One entry of `.harness/queue.json`. Text here is user-authored (reviewed on main). */
export interface QueueTask {
  id: string;
  title: string;
  goal: string;
  acceptance: string[];
  deps: string[];
  /** Lock keys, e.g. "file:src/core/queue.ts", "area:sidepanel". */
  resources: string[];
  risk: Risk;
  /** GitHub check-run names that must succeed on the PR head commit. */
  requiredChecks: string[];
  /** User pre-approval for tasks the automation level would otherwise hold. */
  approved?: boolean;
  /** Category used by the auto-merge policy. Missing → never auto-merged. */
  kind?: TaskKindTag;
  /** Path patterns the task may change: exact path, or prefix ending in "/". Enforced by Guard. */
  allowedPaths?: string[];
}

export interface Queue {
  version: 1;
  tasks: QueueTask[];
}

export interface CheckFact {
  name: string;
  /** GitHub check-run conclusion; null while running. */
  conclusion: string | null;
}

export interface CommitFact {
  sha: string;
  checks: CheckFact[];
  /** ISO time a `harness/dispatch` commit status was set on this commit (fix round dispatched). */
  dispatchedAt: string | null;
  /** ISO time a `harness/review-dispatch` status was set (independent review dispatched). Errored markers are ignored. */
  reviewDispatchedAt?: string | null;
  /** ISO time the merge job reported a failed auto-merge of this commit (`harness/merge` failure). */
  mergeFailedAt?: string | null;
}

/** Review verdict published by the reviewer session as ref `harness-review/<task>/<sha>-<verdict>` pointing at <sha>. */
export interface ReviewFact {
  taskId: string;
  sha: string;
  verdict: 'pass' | 'fail';
}

export interface PullFact {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  headRef: string;
  /** Head repo == base repo. Fork PRs are ignored entirely. */
  sameRepo: boolean;
  createdAt: string;
  /** Oldest → newest. Last entry is the head commit. */
  commits: CommitFact[];
  /** Changed files (new and previous names) of an open same-repo harness PR. Collected by the trusted plan job. */
  files?: string[];
}

export interface BranchFact {
  name: string;
  sha: string;
  /** Committer date of the branch head (claim time for a fresh claim). */
  date: string;
}

/** Everything the scheduler needs, collected read-only from GitHub. */
export interface GitHubFacts {
  now: string;
  /** `.harness/STOP` exists on the base branch, or repo variable HARNESS_STOP is set. */
  stop: boolean;
  branches: BranchFact[];
  pulls: PullFact[];
  reviews?: ReviewFact[];
  /** Experiments whose end was recorded (`harness-state/<id>/<state>` refs). An ended id never restarts. */
  endedExperiments?: { id: string; state: string }[];
}

export type HarnessTaskState =
  | 'pending'
  | 'blocked'
  | 'awaiting_approval'
  | 'ready'
  | 'running'
  | 'verifying'
  | 'reviewing'
  | 'needs_fix'
  | 'awaiting_merge'
  | 'completed'
  | 'failed'
  | 'unknown';

export interface TaskStatus {
  id: string;
  state: HarnessTaskState;
  /** Highest attempt number seen (next attempt = attempts + 1). */
  attempts: number;
  failedAttempts: number;
  reason: string;
  pr: number | null;
  branch: string | null;
  headSha: string | null;
  fixRounds: number;
  failingChecks: string[];
  /** Checks passed and auto-merge policy wants an independent review that has not been dispatched. */
  needsReview: boolean;
  /** An open harness PR exists for this task (counts as active whatever the state). */
  prOpen: boolean;
}

export type Decision =
  | { action: 'none'; reason: string }
  | { action: 'start'; taskId: string; attempt: number; branch: string }
  | { action: 'fix'; taskId: string; pr: number; branch: string; headSha: string; failingChecks: string[]; round: number }
  /** Independent review of the exact head commit by a fresh session. Counts as a dispatch. */
  | { action: 'review'; taskId: string; pr: number; branch: string; headSha: string }
  /** Merge exactly the verified head commit (REST merge with sha guard). No AI involved. */
  | { action: 'merge'; taskId: string; pr: number; branch: string; headSha: string };

export interface SchedulerResult {
  decision: Decision;
  statuses: TaskStatus[];
  notices: string[];
  dispatchesLast24h: number;
  /** Present when the run was evaluated against `.harness/experiment.json`. */
  experiment?: ExperimentStatus;
}

/**
 * `.harness/experiment.json` — the user's approval for one bounded run of automation.
 * Changed only by a user-reviewed PR. A new approval = a new `id` (and `approvedAt`).
 */
export interface Experiment {
  version: 1;
  id: string;
  /** ISO time the user approved. Only dispatches at/after this count toward this experiment. */
  approvedAt: string;
  /** ISO time after which nothing is dispatched or merged. */
  expiresAt: string;
  /** Total AI runs (start + fix + review) for the whole experiment, independent of the daily cap. null = no limit (explicit; a missing value is invalid). */
  maxDispatches: number | null;
  /** The experiment ends (goal_reached) once all these tasks are completed. Empty → no goal stop. */
  goalTasks: string[];
}

export type ExperimentState = 'active' | 'not_approved' | 'not_started' | 'expired' | 'exhausted' | 'goal_reached' | 'invalid';

export interface ExperimentStatus {
  id: string | null;
  state: ExperimentState;
  reason: string;
  used: number;
  max: number | null;
  expiresAt: string | null;
}
