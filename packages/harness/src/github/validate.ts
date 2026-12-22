/**
 * Static validation of the harness policy files, and a generator for a new experiment approval.
 * Pure functions: no network, no clock unless passed in. Used by CI (`harness-cli validate`)
 * so a malformed config/queue/experiment is rejected at PR time, not at dispatch time.
 */
import { validateQueue } from './scheduler.js';
import { ALWAYS_PROTECTED } from './scope.js';
import { EXP_ID_RE, experimentCapErrors, isIso, KINDS } from './policy.js';
import type { Experiment, HarnessConfig, Queue } from './types.js';

export { POLICY_CAPS, validateConfig } from './policy.js';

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
      // A parent of a protected path (e.g. "docs/" vs "docs/policies/") is fine: checkScope tests protection first.
      const prot = [...ALWAYS_PROTECTED, ...(cfg.protectedPaths ?? [])].find((p) => a === p || (p.endsWith('/') && a.startsWith(p)));
      if (prot) e.push(`task ${t.id}: allowedPaths "${a}" lies inside protected path "${prot}"`);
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
  if (isIso(exp.approvedAt) && isIso(exp.expiresAt) && Date.parse(exp.expiresAt) <= Date.parse(exp.approvedAt)) {
    e.push('expiresAt must be after approvedAt');
  }
  e.push(...experimentCapErrors(exp));
  if (!Array.isArray(exp.goalTasks)) e.push('goalTasks must be an array');
  else if (Array.isArray(queue?.tasks)) {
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
  /** null = no limit. */
  maxDispatches: number | null;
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
