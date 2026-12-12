/** Static checks on the committed harness policy files and workflows (virtual). */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { schedule, validateQueue, type HarnessConfig, type Queue, type QueueTask } from '../src/index.js';

const root = new URL('../../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');

describe('.harness files', () => {
  const cfg = JSON.parse(read('.harness/config.json')) as HarnessConfig;
  const queue = JSON.parse(read('.harness/queue.json')) as Queue;

  it('ship disabled and in dry_run by default', () => {
    expect(cfg.enabled).toBe(false);
    expect(cfg.mode).toBe('dry_run');
    expect(cfg.autoMergeRisks).toEqual([]);
    expect(schedule(queue, cfg, { now: new Date().toISOString(), stop: false, branches: [], pulls: [] }).decision.action).toBe('none');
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
