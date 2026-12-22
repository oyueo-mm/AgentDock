/** Policy-file validation and the experiment approval generator (virtual, no network). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { newExperiment, validateConfig, validateExperimentFile, validateQueueFile, type Experiment, type HarnessConfig, type Queue } from '../src/index.js';
import { buildConfig } from '../src/install/plan.js';

const root = new URL('../../../', import.meta.url);
const read = <T>(p: string) => JSON.parse(readFileSync(new URL(p, root), 'utf8')) as T;
const cfg = read<HarnessConfig>('.harness/config.json');
const queue = read<Queue>('.harness/queue.json');
const goal = queue.tasks[0]!.id;
const exp = (o: Partial<Experiment> = {}): Experiment => ({
  version: 1, id: 'exp-2', approvedAt: '2026-12-16T00:00:00Z', expiresAt: '2026-12-18T00:00:00Z', maxDispatches: 4, goalTasks: [goal], ...o,
});

describe('validateConfig', () => {
  it('accepts the committed config and the installer default', () => {
    expect(validateConfig(cfg)).toEqual([]);
    expect(validateConfig(buildConfig({ repo: 'acme/app' }))).toEqual([]);
  });
  it('rejects raised caps, risky auto-merge and disabled review', () => {
    expect(validateConfig({ ...cfg, maxDispatchPerDay: 5 })).toContain('maxDispatchPerDay must be 0..4 or null (no limit)');
    expect(validateConfig({ ...cfg, maxDispatchPerDay: null })).toEqual([]);
    expect(validateConfig({ ...cfg, maxDispatchPerDay: undefined } as never)).toContain('maxDispatchPerDay must be 0..4 or null (no limit)');
    expect(validateConfig({ ...cfg, maxActiveTasks: 3 })).toContain('maxActiveTasks must be 1..2');
    expect(validateConfig({ ...cfg, autoMergeRisks: ['low', 'high'] })).toContain('autoMergeRisks may only contain "low"');
    expect(validateConfig({ ...cfg, autoMergeKinds: ['security'] })).toContain('autoMergeKinds may not contain security');
    expect(validateConfig({ ...cfg, requireReview: false })).toContain('requireReview=false is not allowed while auto-merge is on');
    expect(validateConfig({ ...cfg, mode: 'go' as never })).toContain('mode must be dry_run or live');
    expect(validateConfig({ ...cfg, protectedPaths: ['../x'] })[0]).toMatch(/unsafe entry/);
  });
});

describe('validateQueueFile', () => {
  it('accepts the committed queue', () => expect(validateQueueFile(queue, cfg)).toEqual([]));
  it('rejects unknown deps, empty acceptance and allowedPaths that reach protected files', () => {
    const t = { ...queue.tasks[0]!, id: 'x', deps: ['nope'], acceptance: [], allowedPaths: ['.github/workflows/', 'scripts/a.mjs', 'packages/'] };
    const errs = validateQueueFile({ version: 1, tasks: [t] }, cfg);
    expect(errs).toContain('task x: unknown dependency nope');
    expect(errs).toContain('task x: acceptance must not be empty');
    expect(errs.filter((e) => e.includes('inside protected path'))).toHaveLength(2); // "packages/" is a parent: allowed
    expect(validateQueueFile({ version: 1, tasks: [{ ...queue.tasks[0]!, allowedPaths: ['docs/'] }] }, cfg)).toEqual([]);
  });
  it('reports scheduler-level errors (cycles, bad ids)', () => {
    expect(validateQueueFile({ version: 1, tasks: [{ ...queue.tasks[0]!, id: 'Bad' }] }, cfg)[0]).toMatch(/invalid task id/);
  });
});

describe('experiment approvals', () => {
  it('accepts a bounded approval and rejects unbounded ones', () => {
    expect(validateExperimentFile(exp(), queue)).toEqual([]);
    expect(validateExperimentFile(exp({ expiresAt: '2026-12-30T00:00:00Z' }), queue)).toContain('approval may last at most 168h');
    expect(validateExperimentFile(exp({ maxDispatches: null }), queue)).toEqual([]);
    expect(validateExperimentFile(exp({ maxDispatches: undefined } as never), queue)).toContain('maxDispatches must be 1..20 or null (no limit)');
    expect(validateExperimentFile(exp({ maxDispatches: 0 }), queue)).toContain('maxDispatches must be 1..20 or null (no limit)');
    expect(validateExperimentFile(exp({ maxDispatches: 100 }), queue)).toContain('maxDispatches must be 1..20 or null (no limit)');
    expect(validateExperimentFile(exp({ expiresAt: '2026-12-15T00:00:00Z' }), queue)).toContain('expiresAt must be after approvedAt');
    expect(validateExperimentFile(exp({ goalTasks: ['ghost'] }), queue)).toContain('goal task ghost is not in the queue');
    expect(validateExperimentFile(exp({ id: 'Exp 2' }), queue)).toContain('id must match a-z0-9- (max 48)');
    expect(validateExperimentFile(exp({ approvedAt: '2026-12-16T00:00:00' }), queue)).toContain('approvedAt must be an ISO time'); // no timezone
  });
  it('newExperiment computes expiry from hours and refuses invalid input', () => {
    const e = newExperiment({ id: 'exp-3', approvedAt: '2026-12-16T09:00:00+09:00', hours: 24, maxDispatches: 3, goalTasks: [goal] }, queue);
    expect(e).toEqual({ version: 1, id: 'exp-3', approvedAt: '2026-12-16T00:00:00.000Z', expiresAt: '2026-12-17T00:00:00.000Z', maxDispatches: 3, goalTasks: [goal] });
    expect(() => newExperiment({ id: 'exp-3', approvedAt: '2026-12-16T00:00:00Z', hours: 500, maxDispatches: 50, goalTasks: [] }, queue)).toThrow(/168h.*maxDispatches/);
  });
});
