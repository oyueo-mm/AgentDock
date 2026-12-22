/**
 * Policy caps the committed harness files may never exceed. Pure, dependency-free so that the
 * scheduler itself enforces them at plan time (fail closed), not only CI at PR time.
 */
import { validateModels } from './models.js';
import type { Experiment, HarnessConfig } from './types.js';

/**
 * Upper bounds the committed policy may never exceed (same as the multi-repo installer).
 * The two run-count limits may also be null = no limit, which the user has to write explicitly.
 * Work per task stays bounded either way: attempts, fix rounds and one review per commit.
 */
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

export const EXP_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const RISKS = ['low', 'high', 'critical'];
export const KINDS = ['docs', 'tests', 'improvement', 'feature', 'security', 'config'];
/** Kinds that change behaviour or trust boundaries: never auto-merged regardless of config. */
const NEVER_AUTO_MERGE_KINDS = ['feature', 'security', 'config'];

export const isInt = (v: unknown, min: number, max: number): boolean => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
export const isIso = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[0-9:.]+(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v));

export function validateConfig(cfg: HarnessConfig): string[] {
  const e: string[] = [];
  if (typeof cfg.enabled !== 'boolean') e.push('enabled must be a boolean');
  if (!['dry_run', 'live'].includes(cfg.mode)) e.push('mode must be dry_run or live');
  if (!['supervised', 'autonomous'].includes(cfg.automation)) e.push('automation must be supervised or autonomous');
  if (typeof cfg.baseBranch !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(cfg.baseBranch)) e.push('baseBranch is invalid');
  if (typeof cfg.branchPrefix !== 'string' || !/^[a-z0-9-]+\/$/.test(cfg.branchPrefix)) e.push('branchPrefix must look like "harness/"');
  if (!isInt(cfg.maxActiveTasks, 1, POLICY_CAPS.maxActiveTasks)) e.push(`maxActiveTasks must be 1..${POLICY_CAPS.maxActiveTasks}`);
  if (cfg.maxDispatchPerDay !== null && !isInt(cfg.maxDispatchPerDay, 0, POLICY_CAPS.maxDispatchPerDay)) e.push(`maxDispatchPerDay must be 0..${POLICY_CAPS.maxDispatchPerDay} or null (no limit)`);
  if (!isInt(cfg.maxAttemptsPerTask, 1, POLICY_CAPS.maxAttemptsPerTask)) e.push(`maxAttemptsPerTask must be 1..${POLICY_CAPS.maxAttemptsPerTask}`);
  if (!isInt(cfg.maxFixRounds, 0, POLICY_CAPS.maxFixRounds)) e.push(`maxFixRounds must be 0..${POLICY_CAPS.maxFixRounds}`);
  if (!(typeof cfg.claimLeaseHours === 'number' && cfg.claimLeaseHours > 0 && cfg.claimLeaseHours <= 72)) e.push('claimLeaseHours must be in (0, 72]');
  if (!Array.isArray(cfg.autoMergeRisks) || cfg.autoMergeRisks.some((r) => !RISKS.includes(r))) e.push('autoMergeRisks has an unknown risk');
  else if (cfg.autoMergeRisks.some((r) => r !== 'low')) e.push('autoMergeRisks may only contain "low"');
  if (cfg.autoMergeKinds !== undefined && !Array.isArray(cfg.autoMergeKinds)) e.push('autoMergeKinds must be an array');
  for (const k of Array.isArray(cfg.autoMergeKinds) ? cfg.autoMergeKinds : []) {
    if (!KINDS.includes(k)) e.push(`autoMergeKinds: unknown kind ${k}`);
    else if (NEVER_AUTO_MERGE_KINDS.includes(k)) e.push(`autoMergeKinds may not contain ${k}`);
  }
  if (cfg.requireReview === false && Array.isArray(cfg.autoMergeKinds) && cfg.autoMergeKinds.length > 0) e.push('requireReview=false is not allowed while auto-merge is on');
  if (cfg.protectedPaths !== undefined && !Array.isArray(cfg.protectedPaths)) e.push('protectedPaths must be an array');
  for (const p of Array.isArray(cfg.protectedPaths) ? cfg.protectedPaths : []) {
    if (typeof p !== 'string' || p === '' || p.startsWith('/') || p.split('/').includes('..')) e.push(`protectedPaths: unsafe entry "${String(p)}"`);
  }
  if (cfg.models !== undefined) e.push(...validateModels(cfg.models, RISKS, KINDS));
  return e;
}

/** Cap violations of an experiment approval (shape errors are reported by validateExperimentFile / evaluateExperiment). */
export function experimentCapErrors(exp: Experiment): string[] {
  const e: string[] = [];
  const hours = (Date.parse(exp.expiresAt) - Date.parse(exp.approvedAt)) / 3_600_000;
  if (hours > POLICY_CAPS.experimentMaxHours) e.push(`approval may last at most ${POLICY_CAPS.experimentMaxHours}h`);
  if (exp.maxDispatches !== null && !isInt(exp.maxDispatches, 1, POLICY_CAPS.experimentMaxDispatches)) e.push(`maxDispatches must be 1..${POLICY_CAPS.experimentMaxDispatches} or null (no limit)`);
  return e;
}
