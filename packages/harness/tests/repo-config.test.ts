/** Static checks on the committed harness policy files and workflows (virtual). */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { autoMergeEligible, checkScope, schedule, validateQueue, type HarnessConfig, type Queue, type QueueTask } from '../src/index.js';

const root = new URL('../../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');

describe('.harness files', () => {
  const cfg = JSON.parse(read('.harness/config.json')) as HarnessConfig;
  const queue = JSON.parse(read('.harness/queue.json')) as Queue;

  it('continuous experiment: 1 active task, <=4 dispatches/day, 3 attempts, low-risk docs/tests/improvement only', () => {
    expect(['dry_run', 'live']).toContain(cfg.mode); // live also needs repo variable HARNESS_LIVE=true
    expect(cfg.maxActiveTasks).toBe(1);
    expect(cfg.maxDispatchPerDay).toBeLessThanOrEqual(4);
    expect(cfg.maxAttemptsPerTask).toBe(3);
    expect(cfg.maxFixRounds).toBeLessThanOrEqual(3);
    expect(cfg.autoMergeRisks).toEqual(['low']);
    for (const k of cfg.autoMergeKinds ?? []) expect(['docs', 'tests', 'improvement']).toContain(k);
    expect(cfg.requireReview).not.toBe(false); // independent review on the same commit is mandatory
    expect(queue.tasks.every((t) => t.risk === 'low')).toBe(true);
  });

  it('security, permission, workflow and harness-control files are protected from harness tasks', () => {
    for (const p of [
      'packages/harness/src/github/',
      'scripts/',
      'public/manifest.json',
      'docs/policies/',
      'CLAUDE.md',
      'AGENTS.md',
      'package.json',
      'package-lock.json',
    ]) {
      expect(cfg.protectedPaths).toContain(p);
    }
    for (const t of queue.tasks) {
      if (!autoMergeEligible(t, cfg)) continue;
      expect(t.allowedPaths!.length).toBeGreaterThan(0);
      for (const a of t.allowedPaths!) expect(checkScope([a.endsWith('/') ? `${a}x` : a], t, cfg).ok).toBe(true);
      expect(['security', 'config', 'feature']).not.toContain(t.kind);
    }
  });

  it('with an empty GitHub state the first queued task is selected (Dry Run decision)', () => {
    const r = schedule(queue, cfg, { now: new Date().toISOString(), stop: false, branches: [], pulls: [] });
    expect(cfg.enabled).toBe(true);
    expect(queue.tasks.length).toBeGreaterThan(0);
    const first = queue.tasks.find((t) => t.deps.length === 0 && r.statuses.find((s) => s.id === t.id)!.state === 'ready');
    expect(r.decision).toMatchObject({ action: 'start', taskId: first!.id, attempt: 1 });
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
    // scope check runs base code/config only: the only checkout is the base sha, without credentials
    expect(guard.match(/actions\/checkout/g)).toHaveLength(1);
    expect(guard).toContain('ref: ${{ github.event.pull_request.base.sha }}');
    expect(guard).toContain('persist-credentials: false');
    expect(guard).toMatch(/harness-cli\.mjs scope /);
  });

  it('status summary is published only to the harness-status branch and can never block planning', () => {
    const job = dispatch.slice(dispatch.indexOf('\n  status:'));
    expect(job).toContain('branch=harness-status');
    expect(job).toContain('continue-on-error: true');
    expect(job).not.toMatch(/ref=main|branch=main|heads\/main/);
    expect(job).not.toContain('secrets.');
    expect(dispatch).toContain('--status status.json');
  });

  it('dispatch and merge re-check the approval right before acting; experiment end is recorded', () => {
    expect(dispatch.match(/name: Re-check approval right before acting/g)).toHaveLength(2);
    expect(dispatch.match(/\.enabled == true and \.mode == "live"/g)).toHaveLength(2);
    expect(dispatch.match(/\[ "\$now_sha" = "\$POLICY_SHA" \]/g)).toHaveLength(2); // caps validated at plan time, unchanged at act time
    expect(dispatch).toContain('--experiment .harness/experiment.json');
    expect(dispatch).toContain("if: failure() && steps.merge.outcome == 'failure'");
    expect(dispatch).toContain('refs/heads/harness-state/$EXP_ID/$EXP_STATE');
  });

  it('review markers and verdicts are bound to the dispatched head commit', () => {
    expect(dispatch).toContain('context=harness/review-dispatch');
    expect(dispatch).toContain(`contains(fromJSON('["start","fix","review"]'), needs.plan.outputs.action)`);
    expect(dispatch).toMatch(/-f sha="\$sha" -f merge_method=squash/);
  });
});
