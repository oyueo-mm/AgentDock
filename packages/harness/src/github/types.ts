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
  /** Claims + fix dispatches in the last 24h. Proxy for subscription usage, which is not measurable. */
  maxDispatchPerDay: number;
  maxAttemptsPerTask: number;
  maxFixRounds: number;
  /** A claim branch with no PR older than this is treated as an abandoned attempt. */
  claimLeaseHours: number;
  /** Risks for which the routine may enable GitHub auto-merge (required checks still gate it). */
  autoMergeRisks: Risk[];
}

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
}

export type HarnessTaskState =
  | 'pending'
  | 'blocked'
  | 'awaiting_approval'
  | 'ready'
  | 'running'
  | 'verifying'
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
}

export type Decision =
  | { action: 'none'; reason: string }
  | { action: 'start'; taskId: string; attempt: number; branch: string }
  | { action: 'fix'; taskId: string; pr: number; branch: string; headSha: string; failingChecks: string[]; round: number }
  /** Merge exactly the verified head commit (REST merge with sha guard). No AI involved. */
  | { action: 'merge'; taskId: string; pr: number; branch: string; headSha: string };

export interface SchedulerResult {
  decision: Decision;
  statuses: TaskStatus[];
  notices: string[];
  dispatchesLast24h: number;
}
