/**
 * Static validation of the harness policy files, and a generator for a new experiment approval.
 * Pure functions: no network, no clock unless passed in. Used by CI (`harness-cli validate`)
 * so a malformed config/queue/experiment is rejected at PR time, not at dispatch time.
 */
import { validateQueue } from './scheduler.js';
import { ALWAYS_PROTECTED } from './scope.js';
import type { Experiment, HarnessConfig, Queue } from './types.js';

/** Upper bounds the committed policy may never exceed (same as the multi-repo installer). */
export const POLICY_CAPS = {
  maxDispatchPerDay: 4,
  maxActiveTasks: 2,
  maxAttemptsPerTask: 5,
  maxFixRounds: 5,
  /** A single approval may not run longer than this. */
  experimentMaxHours: 7 * 24,
  /** A single approval may not allow more AI runs than this. */
  experimentMaxDispatches: 20,
} as const;

const EXP_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const RISKS = ['low', 'high', 'critical'];
const KINDS = ['docs', 'tests', 'improvement', 'feature', 'security', 'config'];
/** Kinds that change behaviour or trust boundaries: never auto-merged regardless of config. */
const NEVER_AUTO_MERGE_KINDS = ['feature', 'security', 'config'];

const isInt = (v: unknown, min: number, max: number): boolean => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isIso = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v));

export function validateConfig(cfg: HarnessConfig): string[] {
  const e: string[] = [];
  if (typeof cfg.enabled !== 'boolean') e.push('enabled must be a boolean');
  if (!['dry_run', 'live'].includes(cfg.mode)) e.push('mode must be dry_run or live');
  if (!['supervised', 'autonomous'].includes(cfg.automation)) e.push('automation must be supervised or autonomous');
  if (typeof cfg.baseBranch !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(cfg.baseBranch)) e.push('baseBranch is invalid');
  if (typeof cfg.branchPrefix !== 'string' || !/^[a-z0-9-]+\/$/.test(cfg.branchPrefix)) e.push('branchPrefix must look like "harness/"');
  if (!isInt(cfg.maxActiveTasks, 1, POLICY_CAPS.maxActiveTasks)) e.push(`maxActiveTasks must be 1..${POLICY_CAPS.maxActiveTasks}`);
  if (!isInt(cfg.maxDispatchPerDay, 0, POLICY_CAPS.maxDispatchPerDay)) e.push(`maxDispatchPerDay must be 0..${POLICY_CAPS.maxDispatchPerDay}`);
  if (!isInt(cfg.maxAttemptsPerTask, 1, POLICY_CAPS.maxAttemptsPerTask)) e.push(`maxAttemptsPerTask must be 1..${POLICY_CAPS.maxAttemptsPerTask}`);
  if (!isInt(cfg.maxFixRounds, 0, POLICY_CAPS.maxFixRounds)) e.push(`maxFixRounds must be 0..${POLICY_CAPS.maxFixRounds}`);
  if (!(typeof cfg.claimLeaseHours === 'number' && cfg.claimLeaseHours > 0 && cfg.claimLeaseHours <= 72)) e.push('claimLeaseHours must be in (0, 72]');
  if (!Array.isArray(cfg.autoMergeRisks) || cfg.autoMergeRisks.some((r) => !RISKS.includes(r))) e.push('autoMergeRisks has an unknown risk');
  else if (cfg.autoMergeRisks.some((r) => r !== 'low')) e.push('autoMergeRisks may only contain "low"');
  for (const k of cfg.autoMergeKinds ?? []) {
    if (!KINDS.includes(k)) e.push(`autoMergeKinds: unknown kind ${k}`);
    else if (NEVER_AUTO_MERGE_KINDS.includes(k)) e.push(`autoMergeKinds may not contain ${k}`);
  }
  if (cfg.requireReview === false && (cfg.autoMergeKinds ?? []).length > 0) e.push('requireReview=false is not allowed while auto-merge is on');
  for (const p of cfg.protectedPaths ?? []) {
    if (typeof p !== 'string' || p === '' || p.startsWith('/') || p.split('/').includes('..')) e.push(`protectedPaths: unsafe entry "${String(p)}"`);
  }
  return e;
}

export function validateQueueFile(queue: Queue, cfg: HarnessConfig): string[] {
  if (queue?.version !== 1 || !Array.isArray(queue.tasks)) return ['queue.version must be 1 with a tasks array'];
  const ids = new Set(queue.tasks.map((t) => t.id));
  const e: string[] = [];
  for (const t of queue.tasks) for (const d of t.deps ?? []) if (!ids.has(d)) e.push(`task ${t.id}: unknown dependency ${d}`);
  // The scheduler's own check (ids, duplicates, cycles) stops at the first problem; unknown deps are listed above.
  if (e.length === 0) {
    try {
      validateQueue(queue, cfg);
    } catch (err) {
      return [err instanceof Error ? err.message : String(err)];
    }
  }
  for (const t of queue.tasks) {
    if (t.kind !== undefined && !KINDS.includes(t.kind)) e.push(`task ${t.id}: unknown kind ${t.kind}`);
    if (typeof t.title !== 'string' || !t.title.trim()) e.push(`task ${t.id}: title is empty`);
    if (typeof t.goal !== 'string' || !t.goal.trim()) e.push(`task ${t.id}: goal is empty`);
    if (!Array.isArray(t.acceptance) || t.acceptance.length === 0) e.push(`task ${t.id}: acceptance must not be empty`);
    for (const a of t.allowedPaths ?? []) {
      if (a === '' || a.startsWith('/') || a.split('/').includes('..')) e.push(`task ${t.id}: unsafe allowedPaths entry "${a}"`);
      const prot = [...ALWAYS_PROTECTED, ...(cfg.protectedPaths ?? [])].find((p) => a === p || a.startsWith(p) || (a.endsWith('/') && p.startsWith(a)));
      if (prot) e.push(`task ${t.id}: allowedPaths "${a}" overlaps protected path "${prot}"`);
    }
  }
  return e;
}

/** Same shape rules the scheduler enforces (→ `invalid`), plus the approval caps and goal tasks being queued. */
export function validateExperimentFile(exp: Experiment, queue: Queue): string[] {
  const e: string[] = [];
  if (exp.version !== 1) e.push('version must be 1');
  if (typeof exp.id !== 'string' || !EXP_ID_RE.test(exp.id)) e.push('id must match a-z0-9- (max 48)');
  if (!isIso(exp.approvedAt)) e.push('approvedAt must be an ISO time');
  if (!isIso(exp.expiresAt)) e.push('expiresAt must be an ISO time');
  if (isIso(exp.approvedAt) && isIso(exp.expiresAt)) {
    const hours = (Date.parse(exp.expiresAt) - Date.parse(exp.approvedAt)) / 3_600_000;
    if (hours <= 0) e.push('expiresAt must be after approvedAt');
    else if (hours > POLICY_CAPS.experimentMaxHours) e.push(`approval may last at most ${POLICY_CAPS.experimentMaxHours}h`);
  }
  if (!isInt(exp.maxDispatches, 1, POLICY_CAPS.experimentMaxDispatches)) e.push(`maxDispatches must be 1..${POLICY_CAPS.experimentMaxDispatches}`);
  if (!Array.isArray(exp.goalTasks)) e.push('goalTasks must be an array');
  else {
    const ids = new Set(queue.tasks.map((t) => t.id));
    for (const g of exp.goalTasks) if (!ids.has(g)) e.push(`goal task ${g} is not in the queue`);
  }
  return e;
}

export interface NewExperimentInput {
  id: string;
  /** Approval start (ISO). */
  approvedAt: string;
  hours: number;
  maxDispatches: number;
  goalTasks: string[];
}

/** Builds a new approval; throws with every problem listed if it would not validate. */
export function newExperiment(input: NewExperimentInput, queue: Queue): Experiment {
  const start = Date.parse(input.approvedAt);
  if (Number.isNaN(start)) throw new Error('approvedAt must be an ISO time');
  const exp: Experiment = {
    version: 1,
    id: input.id,
    approvedAt: new Date(start).toISOString(),
    expiresAt: new Date(start + input.hours * 3_600_000).toISOString(),
    maxDispatches: input.maxDispatches,
    goalTasks: input.goalTasks,
  };
  const errs = validateExperimentFile(exp, queue);
  if (errs.length) throw new Error(errs.join('; '));
  return exp;
}
