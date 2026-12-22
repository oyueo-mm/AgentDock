/** Multi-project overview (virtual repos, no network). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderFleet, summarizeFleet, type Experiment, type FleetRepo, type HarnessConfig, type Queue } from '../src/index.js';
import { planInstall } from '../src/install/plan.js';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const assets = { dispatchTemplate: read('templates/workflows/harness-dispatch.yml'), guardTemplate: read('templates/workflows/harness-guard.yml'), cli: '// cli', workerPrompt: 'prompt' };
/** What the installer writes for a new repo (disabled skeleton). */
const installed = (repo: string): FleetRepo => {
  const files = planInstall({ repo }, assets);
  const json = <T>(p: string) => JSON.parse(files.find((f) => f.path === p)!.content) as T;
  return { repo, cfg: json<HarnessConfig>('.harness/config.json'), queue: json<Queue>('.harness/queue.json'), experiment: null, stop: false };
};
const NOW = '2026-12-20T00:00:00Z';
const liveCfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({
  enabled: true, mode: 'live', automation: 'autonomous', baseBranch: 'main', branchPrefix: 'harness/',
  maxActiveTasks: 1, maxDispatchPerDay: 3, maxAttemptsPerTask: 3, maxFixRounds: 3, claimLeaseHours: 6,
  autoMergeRisks: ['low'], autoMergeKinds: ['docs'], requireReview: true, ...over,
});
const queue: Queue = { version: 1, tasks: [{ id: 'a', title: 'a', goal: 'a', acceptance: ['ok'], deps: [], resources: [], risk: 'low', requiredChecks: ['guard'], kind: 'docs', allowedPaths: ['docs/'] }] };
const exp = (over: Partial<Experiment> = {}): Experiment => ({ version: 1, id: 'e1', approvedAt: '2026-12-19T00:00:00Z', expiresAt: '2026-12-21T00:00:00Z', maxDispatches: 4, goalTasks: ['a'], ...over });
const facts = { now: NOW, stop: false, branches: [], pulls: [], reviews: [], endedExperiments: [] };

describe('fleet overview', () => {
  it('installer skeletons are listed as disabled and use none of the shared budget', () => {
    const s = summarizeFleet([installed('acme/YachtLab'), installed('acme/SnapPrompt'), { repo: 'acme/MJU', cfg: null, queue: null, experiment: null, stop: false }], 4);
    expect(s.rows.map((r) => r.run)).toEqual(['disabled', 'disabled', 'not_installed']);
    expect(s.runnableDailyCap).toBe(0);
    expect(s.problems).toEqual([]);
  });

  it('classifies stop, dry run, missing approval, ended approval and live', () => {
    const s = summarizeFleet(
      [
        { repo: 'o/stop', cfg: liveCfg(), queue, experiment: exp(), stop: true },
        { repo: 'o/dry', cfg: liveCfg({ mode: 'dry_run' }), queue, experiment: exp(), stop: false },
        { repo: 'o/var', cfg: liveCfg(), queue, experiment: exp(), stop: false, liveVar: false },
        { repo: 'o/noexp', cfg: liveCfg(), queue, experiment: null, stop: false },
        { repo: 'o/ended', cfg: liveCfg(), queue, experiment: exp({ expiresAt: '2026-12-19T12:00:00Z' }), stop: false, facts },
        { repo: 'o/live', cfg: liveCfg(), queue, experiment: exp(), stop: false, facts },
      ],
      4,
    );
    expect(s.rows.map((r) => r.run)).toEqual(['stopped', 'dry_run', 'live_var_off', 'not_approved', 'approval_ended', 'live']);
    expect(s.rows.at(-1)).toMatchObject({ canDispatch: true, experiment: { state: 'active', used: 0, max: 4 }, tasks: { ready: 1 } });
    expect(s.runnableDailyCap).toBe(3);
  });

  it('flags runnable repos whose caps together exceed the account budget', () => {
    const s = summarizeFleet(
      [
        { repo: 'o/a', cfg: liveCfg(), queue, experiment: exp(), stop: false },
        { repo: 'o/b', cfg: liveCfg({ maxDispatchPerDay: 2 }), queue, experiment: exp(), stop: false },
      ],
      4,
    );
    expect(s.runnableDailyCap).toBe(5);
    expect(s.problems.join('\n')).toMatch(/allow 5 AI runs\/day, above the account budget 4/);
    expect(renderFleet(s)).toContain('문제:');
  });

  it('invalid policy files are reported and never counted as runnable', () => {
    const s = summarizeFleet([{ repo: 'o/bad', cfg: liveCfg({ maxDispatchPerDay: 9 }), queue, experiment: exp(), stop: false }, { repo: 'o/bad', cfg: null, queue: null, experiment: null, stop: false }], 20);
    expect(s.rows[0]!.canDispatch).toBe(false);
    expect(s.problems.join('\n')).toMatch(/maxDispatchPerDay must be 0\.\.4/);
    expect(s.problems.join('\n')).toMatch(/listed twice/);
  });

  it('malformed files are reported, not thrown; an over-cap approval is a problem even without facts', () => {
    const dup: Queue = { version: 1, tasks: [queue.tasks[0]!, queue.tasks[0]!] };
    const bad = { ...liveCfg(), autoMergeRisks: 'low', maxDispatchPerDay: 'x' } as unknown as HarnessConfig;
    const s = summarizeFleet(
      [
        { repo: 'o/dup', cfg: liveCfg(), queue: dup, experiment: exp(), stop: false, facts },
        { repo: 'o/cfg', cfg: bad, queue, experiment: exp(), stop: false },
        { repo: 'o/exp', cfg: liveCfg(), queue, experiment: exp({ maxDispatches: 999 }), stop: false },
      ],
      20,
    );
    const p = s.problems.join('\n');
    expect(p).toMatch(/o\/dup: queue: duplicate task id a/);
    expect(p).toMatch(/o\/cfg: config: autoMergeRisks/);
    expect(p).toMatch(/o\/exp: experiment: maxDispatches must be 1\.\.20/);
    expect(s.rows.every((r) => !r.canDispatch)).toBe(true);
    expect(s.rows[1]!.dailyCap).toBe(4); // malformed cap counted at the hard maximum
  });

  it('a repo without a daily limit is shown as such and left out of the budget sum', () => {
    const s = summarizeFleet([{ repo: 'o/free', cfg: liveCfg({ maxDispatchPerDay: null }), queue, experiment: exp({ maxDispatches: null }), stop: false, facts }], 0);
    expect(s.rows[0]).toMatchObject({ dailyCap: null, canDispatch: true });
    expect(s.runnableDailyCap).toBe(0);
    expect(s.problems).toEqual([]);
    expect(renderFleet(s)).toContain('하루 제한 없는 저장소(합계에서 제외): o/free');
  });

  it('the committed AgentDock policy is stopped and valid', () => {
    const root = new URL('../../../', import.meta.url);
    const j = <T>(p: string) => JSON.parse(readFileSync(new URL(p, root), 'utf8')) as T;
    const s = summarizeFleet([{ repo: 'oyueo-mm/AgentDock', cfg: j('.harness/config.json'), queue: j('.harness/queue.json'), experiment: null, stop: true }], 4);
    expect(s.rows[0]!.run).toBe('stopped');
    expect(s.problems).toEqual([]);
  });
});
