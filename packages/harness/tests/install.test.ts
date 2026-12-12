/** Multi-repo installer — VIRTUAL verification (temp dirs only, no network, no other repos). */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildConfig, DEFAULT_PROTECTED, HARD_CAPS, InstallError, planInstall } from '../src/install/plan.js';

const pkg = new URL('../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, pkg), 'utf8');
const assets = () => ({
  dispatchTemplate: read('templates/workflows/harness-dispatch.yml'),
  guardTemplate: read('templates/workflows/harness-guard.yml'),
  cli: '// cli',
  workerPrompt: 'prompt',
});

describe('installer plan', () => {
  it('installs disabled: dry_run, supervised, no auto-merge, review required, protected defaults', () => {
    const cfg = buildConfig({ repo: 'o/r' });
    expect(cfg).toMatchObject({ enabled: false, mode: 'dry_run', automation: 'supervised', autoMergeRisks: [], autoMergeKinds: [], requireReview: true });
    expect(cfg.maxDispatchPerDay).toBe(1);
    expect(cfg.maxActiveTasks).toBe(1);
    for (const p of DEFAULT_PROTECTED) expect(cfg.protectedPaths).toContain(p);
  });

  it('enforces per-repo budget hard caps and rejects unsafe input', () => {
    expect(() => buildConfig({ repo: 'o/r', maxDispatchPerDay: HARD_CAPS.maxDispatchPerDay + 1 })).toThrow(InstallError);
    expect(() => buildConfig({ repo: 'o/r', maxActiveTasks: 0 })).toThrow(InstallError);
    expect(() => buildConfig({ repo: 'o/r', protect: ['../x'] })).toThrow(InstallError);
    expect(() => planInstall({ repo: "o/r'; rm -rf /" }, assets())).toThrow(InstallError);
    expect(() => planInstall({ repo: 'o/r', checks: ['$(x)'] }, assets())).toThrow(InstallError);
  });

  it('binds the dispatch workflow to the target repo and keeps guard required', () => {
    const files = planInstall({ repo: 'acme/YachtLab', checks: ['test'] }, assets());
    const dispatch = files.find((f) => f.path === '.github/workflows/harness-dispatch.yml')!.content;
    expect(dispatch).toContain("if: github.repository == 'acme/YachtLab'");
    expect(dispatch).not.toContain('__REPO__');
    expect(dispatch).not.toContain('__BASE__');
    expect(dispatch).toContain('branches: [main]');
    const dev = planInstall({ repo: 'acme/YachtLab', baseBranch: 'develop' }, assets()).find((f) => f.path.endsWith('harness-dispatch.yml'))!.content;
    expect(dev).toContain('branches: [develop]');
    expect(dev).toContain('--ref develop');
    expect(dev).toContain('git/ref/heads/develop');
    expect(dev).not.toMatch(/\bmain\b/);
    expect(() => planInstall({ repo: 'o/r', baseBranch: '-x' }, assets())).toThrow(InstallError);
    const ex = JSON.parse(files.find((f) => f.path === '.harness/templates/docs-task.json')!.content);
    expect(ex.requiredChecks).toEqual(['guard', 'test']);
    expect(JSON.parse(files.find((f) => f.path === '.harness/queue.json')!.content).tasks).toEqual([]);
  });

  it('templates keep the safety properties of AgentDock\'s own workflows', () => {
    const t = assets();
    const own = (p: string) => readFileSync(new URL(`../../.github/workflows/${p}`, pkg), 'utf8');
    for (const line of [
      'cancel-in-progress: false',
      "needs.plan.outputs.live == 'true'",
      'context=harness/review-dispatch',
      '-f sha="$sha" -f merge_method=squash',
      'context=harness/merge',
    ]) {
      expect(own('harness-dispatch.yml')).toContain(line);
      expect(t.dispatchTemplate).toContain(line);
    }
    const on = t.dispatchTemplate.slice(t.dispatchTemplate.indexOf('\non:'), t.dispatchTemplate.indexOf('\npermissions:'));
    expect(on).not.toMatch(/pull_request|workflow_run|issue_comment/);
    for (const line of ['ref: ${{ github.event.pull_request.base.sha }}', 'persist-credentials: false', "grep -E '^(\\.harness/|\\.github/)'"]) {
      expect(own('harness-guard.yml')).toContain(line);
      expect(t.guardTemplate).toContain(line);
    }
    expect(t.guardTemplate).not.toContain('secrets.');
    expect(t.guardTemplate).not.toContain('pull_request_target');
    expect(t.dispatchTemplate + t.guardTemplate).not.toContain('packages/harness');
  });
});

describe('installer end-to-end (built CLI, temp dir)', () => {
  it('writes the skeleton, refuses to overwrite, and the installed CLI plans "none" while disabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-install-'));
    const bin = new URL('dist/harness-install.mjs', pkg).pathname;
    execFileSync('node', [bin, '--target', dir, '--repo', 'acme/demo', '--check', 'test'], { encoding: 'utf8' });
    expect(() => execFileSync('node', [bin, '--target', dir, '--repo', 'acme/demo'], { stdio: 'pipe' })).toThrow();
    const prompt = readFileSync(join(dir, '.harness/routine-prompt.md'), 'utf8');
    expect(prompt).toContain('acme/demo 저장소');
    expect(prompt).not.toContain('---');
    writeFileSync(join(dir, 'facts.json'), JSON.stringify({ now: new Date().toISOString(), stop: false, branches: [], pulls: [] }));
    execFileSync(
      'node',
      [join(dir, '.harness/bin/harness-cli.mjs'), 'plan', '--config', '.harness/config.json', '--queue', '.harness/queue.json',
        '--facts', 'facts.json', '--out', 'd.json', '--summary', 's.md', '--live'],
      { cwd: dir, env: { ...process.env, GITHUB_REPOSITORY: 'acme/demo' } },
    );
    const d = JSON.parse(readFileSync(join(dir, 'd.json'), 'utf8'));
    expect(d.decision.action).toBe('none');
    expect(d.live).toBe(false); // dry_run config ignores --live
    expect(d.payload).toBeNull();

    // --force updates workflows/bin but keeps the repo's own config and queue
    writeFileSync(join(dir, '.harness/queue.json'), '{"version":1,"tasks":[],"mine":true}\n');
    execFileSync('node', [bin, '--target', dir, '--repo', 'acme/demo', '--force'], { encoding: 'utf8' });
    expect(readFileSync(join(dir, '.harness/queue.json'), 'utf8')).toContain('"mine":true');
  });

  it('refuses to write through a symlink that points outside the target', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-install-'));
    const outside = mkdtempSync(join(tmpdir(), 'harness-outside-'));
    symlinkSync(outside, join(dir, '.harness'));
    mkdirSync(join(dir, '.github'));
    const bin = new URL('dist/harness-install.mjs', pkg).pathname;
    expect(() => execFileSync('node', [bin, '--target', dir, '--repo', 'acme/demo'], { stdio: 'pipe' })).toThrow();
    expect(() => readFileSync(join(outside, 'config.json'))).toThrow();
  });
});
