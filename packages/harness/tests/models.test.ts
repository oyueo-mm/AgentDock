/** Model routing (virtual). No test names a concrete Claude version: a new release must only touch config.json. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildFirePayload, renderSummary, resolveModel, schedule, validateConfig, type Decision, type HarnessConfig, type ModelPolicy, type Queue, type QueueTask } from '../src/index.js';
import { buildConfig } from '../src/install/plan.js';

const root = new URL('../../../', import.meta.url);
const cfg = JSON.parse(readFileSync(new URL('.harness/config.json', root), 'utf8')) as HarnessConfig;
const models = cfg.models!;
const task: QueueTask = { id: 't1', title: 'T', goal: 'G', acceptance: ['a'], deps: [], resources: [], risk: 'low', kind: 'tests', allowedPaths: ['a/'], requiredChecks: ['guard'] };
const queue: Queue = { version: 1, tasks: [task] };
const start: Decision = { action: 'start', taskId: 't1', attempt: 1, branch: 'b' };
const review: Decision = { action: 'review', taskId: 't1', pr: 1, branch: 'b', headSha: 's' };
const fix = (round: number): Decision => ({ action: 'fix', taskId: 't1', pr: 1, branch: 'b', headSha: 's', failingChecks: ['check'], round });
const tier = (d: Decision, t: Partial<QueueTask> = {}) => resolveModel(d, { ...task, ...t }, cfg)?.tier;
const withModels = (m: unknown): HarnessConfig => ({ ...cfg, models: m as ModelPolicy });

describe('committed model policy', () => {
  it('low-risk work and the first fix run on standard; review, risky work and repeated fixes on high', () => {
    expect(tier(start)).toBe('standard');
    expect(tier(fix(1))).toBe('standard');
    expect(tier(fix(2))).toBe('high');
    expect(tier(review)).toBe('high');
    expect(tier(start, { risk: 'critical' })).toBe('high');
    expect(tier(start, { kind: 'security' })).toBe('high');
    expect(tier(start, { kind: undefined })).toBe('standard');
  });

  it('decisions without an AI run have no model', () => {
    expect(resolveModel({ action: 'none', reason: 'x' }, task, cfg)).toBeNull();
    expect(resolveModel({ action: 'merge', taskId: 't1', pr: 1, branch: 'b', headSha: 's' }, task, cfg)).toBeNull();
  });
});

describe('adding a model', () => {
  it('a new release is one id change; a new tier is config only', () => {
    const next = withModels({ ...models, tiers: { ...models.tiers, high: 'claude-next-9' } });
    expect(validateConfig(next)).toEqual([]);
    expect(resolveModel(review, task, next)).toEqual({ tier: 'high', id: 'claude-next-9' });
    expect(resolveModel(start, task, next)).toEqual(resolveModel(start, task, cfg));
    const light = withModels({ ...models, tiers: { ...models.tiers, light: 'claude-small-9' }, routes: [{ when: { kind: ['docs'], action: ['start'] }, tier: 'light' }, ...models.routes] });
    expect(validateConfig(light)).toEqual([]);
    expect(resolveModel(start, { ...task, kind: 'docs' }, light)?.tier).toBe('light');
    expect(resolveModel(review, { ...task, kind: 'docs' }, light)?.tier).toBe('high');
  });

  it('payload and summary carry the choice; without a policy the payload is unchanged', () => {
    const body = (c: HarnessConfig) => JSON.parse(/```json\n([\s\S]*)\n```/.exec(buildFirePayload(review, queue, c, 'o/r')!)![1]!);
    expect(body(cfg).model).toEqual({ tier: 'high', id: models.tiers.high });
    expect(body({ ...cfg, models: undefined })).not.toHaveProperty('model');
    const res = { decision: review, statuses: [], notices: [], dispatchesLast24h: 0 };
    expect(renderSummary(res, false, resolveModel(review, task, cfg))).toContain(models.tiers.high);
    expect(renderSummary(res, false)).not.toContain('모델:');
  });

  it('the installer copies the policy it is given', () => {
    expect(buildConfig({ repo: 'o/r', models }).models).toEqual(models);
    expect(buildConfig({ repo: 'o/r' })).not.toHaveProperty('models');
  });
});

describe('validation', () => {
  it.each([
    ['not an object', 'x', /must have tiers/],
    ['unknown default', { ...models, default: 'nope' }, /unknown tier nope/],
    ['inherited property as tier', { ...models, default: 'constructor' }, /unknown tier constructor/],
    ['bad id', { ...models, tiers: { ...models.tiers, high: 'Opus 5' } }, /bad model id/],
    ['tier name unusable in a secret name', { ...models, tiers: { ...models.tiers, 'x-y': 'claude-a' } }, /bad tier name/],
    ['route to unknown tier', { ...models, routes: [{ when: { risk: ['low'] }, tier: 'nope' }] }, /unknown tier nope/],
    ['empty when', { ...models, routes: [{ when: {}, tier: 'high' }] }, /must not be empty/],
    ['misspelled condition', { ...models, routes: [{ when: { actions: ['review'] }, tier: 'high' }] }, /unknown condition actions/],
    ['unknown action', { ...models, routes: [{ when: { action: ['merge'] }, tier: 'high' }] }, /when.action/],
    ['bad round', { ...models, routes: [{ when: { minRound: 0 }, tier: 'high' }] }, /minRound/],
  ])('rejects %s', (_n, m, re) => {
    expect(validateConfig(withModels(m)).join('\n')).toMatch(re);
  });

  it('the scheduler fails closed on a broken policy', () => {
    const approval = { version: 1 as const, id: 'e1', approvedAt: '2026-12-22T00:00:00Z', expiresAt: '2026-12-23T00:00:00Z', maxDispatches: 2, goalTasks: [] };
    const facts = { now: '2026-12-22T01:00:00Z', stop: false, branches: [], pulls: [] };
    expect(schedule(queue, cfg, facts, approval).decision.action).toBe('start');
    expect(schedule(queue, withModels({ ...models, default: 'nope' }), facts, approval).decision).toMatchObject({ action: 'none', reason: expect.stringContaining('unknown tier') });
  });
});

describe('dispatch workflow picks the tier\'s scheduled task', () => {
  it.each(['.github/workflows/harness-dispatch.yml', 'packages/harness/templates/workflows/harness-dispatch.yml'])('%s', (p) => {
    const y = readFileSync(new URL(p, root), 'utf8');
    expect(y).toContain('tier: ${{ steps.plan.outputs.tier }}');
    expect(y.match(/secrets\[format\('HARNESS_ROUTINE_FIRE_URL_\{0\}', needs\.plan\.outputs\.tier\)\]/g)).toHaveLength(2);
    expect(y.match(/secrets\[format\('HARNESS_ROUTINE_TOKEN_\{0\}', needs\.plan\.outputs\.tier\)\]/g)).toHaveLength(2);
  });
});
