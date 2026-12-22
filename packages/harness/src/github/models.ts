/**
 * Model routing: which model tier an AI run should use. Pure and data-driven — tiers, model ids and
 * routes live in `.harness/config.json` (`models`), so a new model release is a config edit, not a
 * code change. No list of known models is kept here on purpose.
 *
 * The scheduled-task /fire API has no model field: the model is a setting of each saved scheduled
 * task. The dispatch workflow therefore picks the scheduled task registered for the tier (secrets
 * HARNESS_ROUTINE_FIRE_URL_<TIER> / HARNESS_ROUTINE_TOKEN_<TIER>) and falls back to the default one.
 */
import type { Decision, HarnessConfig, ModelChoice, ModelPolicy, QueueTask } from './types.js';

const FIRE_ACTIONS = ['start', 'fix', 'review'];
/** Also the suffix of the tier's secret names, so no "-". */
const TIER_RE = /^[a-z][a-z0-9_]{0,23}$/;
const MODEL_RE = /^[a-z0-9][a-z0-9.-]{2,63}$/;
const WHEN_KEYS = ['action', 'risk', 'kind', 'minRound'];

/** First matching route wins; no match → default tier. null when no AI run happens or no policy is configured. */
export function resolveModel(decision: Decision, task: QueueTask, cfg: HarnessConfig): ModelChoice | null {
  const policy = cfg.models;
  if (!policy || decision.action === 'none' || decision.action === 'merge') return null;
  const route = policy.routes.find(({ when }) => {
    if (when.action && !when.action.includes(decision.action)) return false;
    if (when.risk && !when.risk.includes(task.risk)) return false;
    if (when.kind && (task.kind === undefined || !when.kind.includes(task.kind))) return false;
    if (when.minRound !== undefined && !(decision.action === 'fix' && decision.round >= when.minRound)) return false;
    return true;
  });
  const tier = route?.tier ?? policy.default;
  if (!Object.hasOwn(policy.tiers, tier)) throw new Error(`model tier ${tier} is not defined`);
  return { tier, id: policy.tiers[tier]! };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `risks`/`kinds` are passed in so this file stays free of a cycle with policy.ts. */
export function validateModels(models: ModelPolicy, risks: string[], kinds: string[]): string[] {
  if (!isObject(models) || !isObject(models.tiers) || !Array.isArray(models.routes)) return ['models must have tiers, routes and default'];
  const e: string[] = [];
  for (const [tier, id] of Object.entries(models.tiers)) {
    if (!TIER_RE.test(tier)) e.push(`models.tiers: bad tier name "${tier}" (a-z0-9_)`);
    if (typeof id !== 'string' || !MODEL_RE.test(id)) e.push(`models.tiers.${tier}: bad model id "${String(id)}"`);
  }
  const known = (t: unknown) => typeof t === 'string' && Object.hasOwn(models.tiers, t);
  if (!known(models.default)) e.push(`models.default: unknown tier ${String(models.default)}`);
  models.routes.forEach((r, i) => {
    const at = `models.routes[${i}]`;
    if (!isObject(r) || !isObject(r.when)) {
      e.push(`${at} must have when and tier`);
      return;
    }
    if (!known(r.tier)) e.push(`${at}: unknown tier ${String(r.tier)}`);
    // An empty or misspelled condition would silently match every run.
    if (Object.keys(r.when).length === 0) e.push(`${at}.when must not be empty (use default)`);
    for (const k of Object.keys(r.when)) if (!WHEN_KEYS.includes(k)) e.push(`${at}.when: unknown condition ${k}`);
    const list = (key: 'action' | 'risk' | 'kind', allowed: string[]) => {
      const v: unknown = r.when[key];
      if (v === undefined) return;
      if (!Array.isArray(v) || v.length === 0 || v.some((x) => !allowed.includes(x as string))) e.push(`${at}.when.${key} must be a non-empty list of ${allowed.join('/')}`);
    };
    list('action', FIRE_ACTIONS);
    list('risk', risks);
    list('kind', kinds);
    const round = r.when.minRound;
    if (round !== undefined && (!Number.isInteger(round) || round < 1)) e.push(`${at}.when.minRound must be an integer >= 1`);
  });
  return e;
}
