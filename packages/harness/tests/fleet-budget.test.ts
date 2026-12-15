/** Shared account budget enforcement across repositories (virtual, no network). */
import { describe, expect, it } from 'vitest';
import { countDispatches, fleetGate, validateFleetConfig, type Experiment, type FleetConfig, type HarnessConfig, type Queue, type QueueTask } from '../src/index.js';
import { SimWorld } from './sim.js';
import { scheduleFor } from '../src/install/plan.js';

const fleet = (over: Partial<FleetConfig> = {}): FleetConfig => ({ version: 1, accountDailyBudget: 4, repos: [{ repo: 'o/a' }, { repo: 'o/b' }], ...over });

describe('fleetGate', () => {
  it('allows while the shared total is under budget', () => {
    expect(fleetGate(fleet(), [{ repo: 'o/a', usedLast24h: 1 }, { repo: 'o/b', usedLast24h: 2 }], 'o/a')).toMatchObject({ allow: true, used: 3, budget: 4 });
  });
  it('denies at the shared budget even when this repo used nothing', () => {
    expect(fleetGate(fleet(), [{ repo: 'o/a', usedLast24h: 0 }, { repo: 'o/b', usedLast24h: 4 }], 'o/a')).toMatchObject({ allow: false, used: 4 });
  });
  it('fails closed when any repo cannot be read, is missing, or the file is bad', () => {
    expect(fleetGate(fleet(), [{ repo: 'o/a', usedLast24h: 0 }, { repo: 'o/b', usedLast24h: null }], 'o/a').reason).toMatch(/could not be read/);
    expect(fleetGate(fleet(), [{ repo: 'o/a', usedLast24h: 0 }], 'o/a').allow).toBe(false);
    expect(fleetGate(fleet(), [{ repo: 'o/a', usedLast24h: 0 }, { repo: 'o/b', usedLast24h: 0 }], 'o/c').reason).toMatch(/not listed/);
    expect(fleetGate(fleet({ accountDailyBudget: 50 }), [], 'o/a').reason).toMatch(/accountDailyBudget must be 0\.\.8/);
  });
  it('per-repo share inside the shared budget', () => {
    const f = fleet({ repos: [{ repo: 'o/a', maxShare: 1 }, { repo: 'o/b' }] });
    expect(fleetGate(f, [{ repo: 'o/a', usedLast24h: 1 }, { repo: 'o/b', usedLast24h: 0 }], 'o/a').reason).toMatch(/share 1\/1/);
    expect(fleetGate(f, [{ repo: 'o/a', usedLast24h: 1 }, { repo: 'o/b', usedLast24h: 0 }], 'o/b').allow).toBe(true);
  });
  it('validates the file', () => {
    expect(validateFleetConfig(fleet())).toEqual([]);
    expect(validateFleetConfig(fleet({ repos: [{ repo: 'o/a' }, { repo: 'O/A' }] }))).toContain('duplicate repo O/A');
    expect(validateFleetConfig(fleet({ repos: [{ repo: 'bad name' }] }))[0]).toMatch(/invalid repo/);
    expect(validateFleetConfig(fleet({ repos: [{ repo: 'o/a', maxShare: 9 }] }))[0]).toMatch(/maxShare/);
    expect(validateFleetConfig(fleet({ repos: [{ repo: 'o/a', baseBranch: 'master', branchPrefix: 'auto/' }] }))).toEqual([]);
    expect(validateFleetConfig(fleet({ repos: [{ repo: 'o/a', branchPrefix: 'auto' }] }))[0]).toMatch(/branchPrefix/);
  });
});

// Two repos, each with its own cap of 4/day, sharing an account budget of 4.
const T0 = '2026-12-20T00:00:00.000Z';
const cfg: HarnessConfig = {
  enabled: true, mode: 'live', automation: 'autonomous', baseBranch: 'main', branchPrefix: 'harness/',
  maxActiveTasks: 1, maxDispatchPerDay: 4, maxAttemptsPerTask: 3, maxFixRounds: 3, claimLeaseHours: 6,
  autoMergeRisks: ['low'], autoMergeKinds: ['docs'], requireReview: true,
};
const task = (id: string, deps: string[] = []): QueueTask => ({
  id, title: id, goal: id, acceptance: ['ok'], deps, resources: [], risk: 'low', requiredChecks: ['check', 'guard'], kind: 'docs', allowedPaths: ['docs/'],
});
const q = (...t: QueueTask[]): Queue => ({ version: 1, tasks: t });
const exp = (goal: string[]): Experiment => ({ version: 1, id: 'fleet-exp', approvedAt: T0, expiresAt: new Date(Date.parse(T0) + 96 * 3600_000).toISOString(), maxDispatches: 20, goalTasks: goal });

/** Runs both repos' Dispatch each tick; before planning, each repo evaluates the shared gate from both repos' history. */
function runFleet(f: FleetConfig | null, steps: number) {
  const worlds = {
    'o/a': new SimWorld(q(task('a1'), task('a2', ['a1']), task('a3', ['a2'])), cfg, { a1: { ci: ['success'] }, a2: { ci: ['success'] }, a3: { ci: ['success'] } }, exp(['a3']), T0),
    'o/b': new SimWorld(q(task('b1'), task('b2', ['b1']), task('b3', ['b2'])), cfg, { b1: { ci: ['success'] }, b2: { ci: ['success'] }, b3: { ci: ['success'] } }, exp(['b3']), T0),
  };
  for (let i = 0; i < steps; i++) {
    for (const [name, w] of Object.entries(worlds)) {
      const usages = Object.entries(worlds).map(([n, o]) => ({ repo: n, usedLast24h: countDispatches(cfg, { ...o.facts, now: new Date(w.now).toISOString() }) }));
      if (f) {
        const g = fleetGate(f, usages, name);
        w.facts.fleet = { allow: g.allow, reason: g.reason };
      }
      w.run(1, 30);
    }
  }
  return worlds;
}
const runs24h = (w: SimWorld, fromH: number) =>
  w.trace.filter((t) => ['start', 'fix', 'review'].includes(t.decision.action) && Date.parse(t.at) >= Date.parse(T0) + fromH * 3600_000 && Date.parse(t.at) < Date.parse(T0) + (fromH + 24) * 3600_000).length;

describe('shared budget in a two-repo simulation', () => {
  it('without the gate both repos together would use 8 runs/day; with it the fleet stays at 4 and merges continue', () => {
    const free = runFleet(null, 40);
    expect(runs24h(free['o/a'], 0) + runs24h(free['o/b'], 0)).toBeGreaterThan(4); // the gap the gate closes
    const w = runFleet(fleet(), 40); // 20h
    const a = runs24h(w['o/a'], 0);
    const b = runs24h(w['o/b'], 0);
    expect(a + b).toBe(4);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    // verified work is still merged while the budget is exhausted
    const merges = [...w['o/a'].actions(), ...w['o/b'].actions()].filter((x) => x.startsWith('merge:'));
    expect(merges.length).toBe(2);
    expect(w['o/a'].trace.at(-1)!.decision).toMatchObject({ action: 'none' });
    expect((w['o/a'].trace.at(-1)!.decision as { reason: string }).reason).toMatch(/shared account budget/);
  });

  it('budget 0 stops every AI run in every repo', () => {
    const w = runFleet(fleet({ accountDailyBudget: 0 }), 6);
    expect(w['o/a'].dispatches() + w['o/b'].dispatches()).toBe(0);
  });
});

describe('installer staggers schedules so fleet repos rarely plan at the same moment', () => {
  it('deterministic per repo, never on :00/:30, spread across minutes', () => {
    const repos = ['acme/YachtLab', 'acme/SnapPrompt', 'acme/MJU-Find', 'oyueo-mm/AgentDock'];
    const crons = repos.map(scheduleFor);
    expect(scheduleFor('acme/YachtLab')).toBe(crons[0]);
    for (const c of crons) {
      const [a, b] = c.split(' ')[0]!.split(',').map(Number);
      expect(a).toBeGreaterThanOrEqual(1);
      expect(a).toBeLessThanOrEqual(29);
      expect(b).toBe(a! + 30);
    }
    // spread across the 29 slots (collisions are possible, which the documented overshoot bound covers)
    const many = new Set(Array.from({ length: 100 }, (_, i) => scheduleFor(`owner/repo-${i}`)));
    expect(many.size).toBeGreaterThanOrEqual(20);
  });
});
