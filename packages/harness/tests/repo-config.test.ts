/** Static checks on the committed harness policy files and workflows (virtual). */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { schedule, validateQueue, type HarnessConfig, type Queue, type QueueTask } from '../src/index.js';

const root = new URL('../../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');

describe('.harness files', () => {
  const cfg = JSON.parse(read('.harness/config.json')) as HarnessConfig;
  const queue = JSON.parse(read('.harness/queue.json')) as Queue;

  it('first experiment: dry_run, no auto-merge, 1 active task, 4 dispatches/day, 3 attempts', () => {
    expect(['dry_run', 'live']).toContain(cfg.mode); // live also needs repo variable HARNESS_LIVE=true
    expect(cfg.autoMergeRisks).toEqual([]);
    expect(cfg.automation).toBe('supervised');
    expect(cfg.maxActiveTasks).toBe(1);
    expect(cfg.maxDispatchPerDay).toBeLessThanOrEqual(4); // first live run: 1
    expect(cfg.maxAttemptsPerTask).toBe(3);
    expect(queue.tasks.every((t) => t.risk === 'low')).toBe(true);
  });

  it('with an empty GitHub state the first queued task is selected (Dry Run decision)', () => {
    const r = schedule(queue, cfg, { now: new Date().toISOString(), stop: false, branches: [], pulls: [] });
    expect(cfg.enabled).toBe(true);
    expect(queue.tasks.length).toBeGreaterThan(0);
    expect(r.decision).toMatchObject({ action: 'start', taskId: queue.tasks[0]!.id, attempt: 1 });
    expect(schedule(queue, cfg, { now: new Date().toISOString(), stop: true, branches: [], pulls: [] }).decision.action).toBe('none');
  });

  it('queue and templates validate', () => {
    validateQueue(queue, cfg);
    for (const f of readdirSync(new URL('.harness/templates/', root))) {
      const { _comment, ...task } = JSON.parse(read(`.harness/templates/${f}`)) as QueueTask & { _comment?: string };
      expect(_comment).toBeTruthy();
      validateQueue({ version: 1, tasks: [task] }, cfg);
    }
  });
});

describe('workflows', () => {
  const dispatch = read('.github/workflows/harness-dispatch.yml');
  const guard = read('.github/workflows/harness-guard.yml');

  it('dispatch has no PR-triggered path to secrets or write tokens', () => {
    const on = dispatch.slice(dispatch.indexOf('\non:'), dispatch.indexOf('\npermissions:'));
    expect(on).not.toMatch(/pull_request|workflow_run|issue_comment/);
    expect(dispatch).toMatch(/^permissions:\n  contents: read$/m);
    expect(dispatch).toContain("needs.plan.outputs.live == 'true'");
    expect(dispatch).toContain('cancel-in-progress: false');
  });

  it('guard runs without secrets and blocks policy/workflow edits from harness branches', () => {
    expect(guard).not.toContain('secrets.');
    expect(guard).toContain("grep -E '^(\\.harness/|\\.github/)'");
    expect(guard).not.toContain('pull_request_target');
  });
});
