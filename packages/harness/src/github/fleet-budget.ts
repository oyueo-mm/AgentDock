/**
 * Shared account budget across repositories — enforcement, not just a warning.
 *
 * Every repository's harness runs on the same subscription. Each repo already caps itself
 * (`maxDispatchPerDay`), but the sum can exceed what the user wants to spend in a day. When a repo
 * lists itself in `.harness/fleet.json`, its plan job counts the AI runs of the last 24h in every
 * listed repo (read-only, from GitHub history: claim branches, fix/review markers) and refuses to
 * dispatch when the shared budget is used up. The gate fails closed: a repo it cannot read counts
 * as "budget unknown" and nothing is dispatched. Merges of already-verified work still run.
 *
 * The gate never raises anything: it can only refuse. Changing the budget or the repo list is a
 * user-reviewed PR to fleet.json, like every other policy file.
 */
import { POLICY_CAPS, isInt } from './policy.js';

export interface FleetConfig {
  version: 1;
  /** AI runs per rolling 24h across all listed repos. */
  accountDailyBudget: number;
  repos: {
    repo: string;
    /** Optional per-repo ceiling inside the shared budget. */
    maxShare?: number;
    /** That repo's harness settings, needed to count its runs. Default: the reading repo's own. */
    baseBranch?: string;
    branchPrefix?: string;
  }[];
}

export interface FleetUsage {
  repo: string;
  /** AI runs (claims + fix + review) in the last 24h; null = could not be read. */
  usedLast24h: number | null;
}

export interface FleetGateResult {
  allow: boolean;
  reason: string;
  used: number | null;
  budget: number;
}

/** Hard ceiling for the account budget: every repo at its own hard cap would still be bounded by this. */
export const FLEET_MAX_ACCOUNT_BUDGET = 8;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export function validateFleetConfig(f: FleetConfig): string[] {
  const e: string[] = [];
  if (f?.version !== 1) e.push('version must be 1');
  if (!isInt(f?.accountDailyBudget, 0, FLEET_MAX_ACCOUNT_BUDGET)) e.push(`accountDailyBudget must be 0..${FLEET_MAX_ACCOUNT_BUDGET}`);
  if (!Array.isArray(f?.repos) || f.repos.length === 0) return [...e, 'repos must be a non-empty array'];
  const seen = new Set<string>();
  for (const r of f.repos) {
    if (typeof r?.repo !== 'string' || !REPO_RE.test(r.repo)) e.push(`invalid repo "${String(r?.repo)}"`);
    else if (seen.has(r.repo.toLowerCase())) e.push(`duplicate repo ${r.repo}`);
    else seen.add(r.repo.toLowerCase());
    if (r.baseBranch !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(r.baseBranch)) e.push(`${r.repo}: invalid baseBranch`);
    if (r.branchPrefix !== undefined && !/^[a-z0-9-]+\/$/.test(r.branchPrefix)) e.push(`${r.repo}: invalid branchPrefix`);
    if (r.maxShare !== undefined && !isInt(r.maxShare, 0, POLICY_CAPS.maxDispatchPerDay)) e.push(`${r.repo}: maxShare must be 0..${POLICY_CAPS.maxDispatchPerDay}`);
  }
  return e;
}

/**
 * Decides whether `thisRepo` may start one more AI run now. Pure: usages are collected by the caller.
 * Order: malformed config → not listed → any repo unreadable → total budget → this repo's share.
 */
export function fleetGate(f: FleetConfig, usages: FleetUsage[], thisRepo: string): FleetGateResult {
  const budget = Number.isInteger(f?.accountDailyBudget) ? f.accountDailyBudget : 0;
  const deny = (reason: string, used: number | null = null): FleetGateResult => ({ allow: false, reason, used, budget });
  const errors = validateFleetConfig(f);
  if (errors.length) return deny(`fleet.json invalid: ${errors.join('; ')}`);
  const me = f.repos.find((r) => r.repo.toLowerCase() === thisRepo.toLowerCase());
  if (!me) return deny(`${thisRepo} is not listed in fleet.json`);
  const byRepo = new Map(usages.map((u) => [u.repo.toLowerCase(), u.usedLast24h]));
  let used = 0;
  for (const r of f.repos) {
    const u = byRepo.get(r.repo.toLowerCase());
    if (u === undefined || u === null || !Number.isInteger(u) || u < 0) return deny(`usage of ${r.repo} could not be read (fail closed)`);
    used += u;
  }
  if (used >= budget) return deny(`${used}/${budget} AI runs used across ${f.repos.length} repos in the last 24h`, used);
  const mine = byRepo.get(me.repo.toLowerCase())!;
  if (me.maxShare !== undefined && mine >= me.maxShare) return deny(`${me.repo} used its share ${mine}/${me.maxShare}`, used);
  return { allow: true, reason: `${used}/${budget} used across ${f.repos.length} repos`, used, budget };
}
