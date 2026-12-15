/**
 * Virtual GitHub world for end-to-end harness simulations (no network).
 * It plays the roles the real system splits across GitHub Actions, the scheduled-task worker,
 * the reviewer session and CI, applying each scheduler decision the way the workflows do.
 */
import { schedule, type Decision, type Experiment, type GitHubFacts, type HarnessConfig, type PullFact, type Queue, type SchedulerResult } from '../src/index.js';

export type CiOutcome = 'success' | 'failure';
/** Per task: CI outcome of the commit produced by each worker run (start, fix 1, fix 2, …) and reviewer verdicts in order. */
export interface TaskScript {
  ci: CiOutcome[];
  reviews?: ('pass' | 'fail')[];
  files?: string[];
  /** Asynchrony, in minutes after the dispatch (default 0 = within the same run). */
  workerDelayMin?: number;
  ciDelayMin?: number;
  reviewDelayMin?: number;
  /** Faults. Worker run indices (0 = start, 1 = first fix, …) that never push anything (crash, lost fire). */
  workerLost?: number[];
  /** Review run indices that never publish a verdict. */
  reviewLost?: number[];
  /** The merge job fails (e.g. branch protection, head moved): records `harness/merge` failure on the head. */
  mergeFails?: boolean;
}

export interface SimStep {
  at: string;
  decision: Decision;
  experiment?: string;
}

export class SimWorld {
  now: number;
  facts: GitHubFacts;
  private prNo = 100;
  private shaNo = 0;
  private workerRuns = new Map<string, number>();
  private reviewRuns = new Map<string, number>();
  readonly trace: SimStep[] = [];
  readonly ended: string[] = [];
  /** Effects of sessions/CI still running: applied once the clock reaches `at`. */
  private pending: { at: number; apply: () => void }[] = [];

  constructor(
    private queue: Queue,
    private cfg: HarnessConfig,
    private scripts: Record<string, TaskScript>,
    private experiment: Experiment | null | undefined,
    start: string,
  ) {
    this.now = Date.parse(start);
    this.facts = { now: start, stop: false, branches: [], pulls: [], reviews: [], endedExperiments: [] };
  }

  private sha(): string {
    return (++this.shaNo).toString(16).padStart(40, '0');
  }
  private iso(): string {
    return new Date(this.now).toISOString();
  }
  private later(delayMin: number | undefined, apply: () => void): void {
    if (!delayMin) apply();
    else this.pending.push({ at: this.now + delayMin * 60_000, apply });
  }
  /** Applies every effect that has finished by now (sessions pushing, CI completing, verdicts landing). */
  settle(): void {
    const due = this.pending.filter((p) => p.at <= this.now).sort((a, b) => a.at - b.at);
    this.pending = this.pending.filter((p) => p.at > this.now);
    for (const p of due) p.apply();
  }
  /** Worker run for `task`; returns null if this run is scripted to be lost. */
  private workerRun(task: string): number | null {
    const run = this.workerRuns.get(task) ?? 0;
    this.workerRuns.set(task, run + 1);
    return this.scripts[task]!.workerLost?.includes(run) ? null : run;
  }
  private commit(task: string, run: number): PullFact['commits'][number] {
    const sc = this.scripts[task]!;
    const outcome = sc.ci[Math.min(run, sc.ci.length - 1)]!;
    const required = this.queue.tasks.find((t) => t.id === task)!.requiredChecks;
    const c: PullFact['commits'][number] = { sha: this.sha(), checks: required.map((name) => ({ name, conclusion: sc.ciDelayMin ? null : outcome })), dispatchedAt: null };
    if (sc.ciDelayMin) this.later(sc.ciDelayMin, () => c.checks.forEach((k) => (k.conclusion = outcome)));
    return c;
  }

  /** One Dispatch run: plan, then act like the merge/dispatch/record jobs and the sessions they start. */
  tick(): SchedulerResult {
    this.settle();
    this.facts.now = this.iso();
    const r = schedule(this.queue, this.cfg, this.facts, this.experiment);
    this.trace.push({ at: this.iso(), decision: r.decision, experiment: r.experiment?.state });
    const d = r.decision;
    if (d.action === 'start') {
      this.facts.branches.push({ name: d.branch, sha: this.sha(), date: this.iso() }); // atomic claim
      const run = this.workerRun(d.taskId);
      const sc = this.scripts[d.taskId]!;
      if (run !== null) {
        this.later(sc.workerDelayMin, () =>
          this.facts.pulls.push({
            number: ++this.prNo, state: 'open', merged: false, headRef: d.branch, sameRepo: true, createdAt: this.iso(),
            commits: [this.commit(d.taskId, run)], files: sc.files ?? ['docs/x.md'],
          }),
        );
      }
    } else if (d.action === 'fix') {
      const pr = this.facts.pulls.find((p) => p.number === d.pr)!;
      pr.commits.at(-1)!.dispatchedAt = this.iso(); // harness/dispatch marker on the failing head
      const run = this.workerRun(d.taskId);
      if (run !== null) this.later(this.scripts[d.taskId]!.workerDelayMin, () => pr.commits.push(this.commit(d.taskId, run)));
    } else if (d.action === 'review') {
      const pr = this.facts.pulls.find((p) => p.number === d.pr)!;
      const head = pr.commits.at(-1)!;
      head.reviewDispatchedAt = this.iso();
      const n = this.reviewRuns.get(d.taskId) ?? 0;
      this.reviewRuns.set(d.taskId, n + 1);
      const sc = this.scripts[d.taskId]!;
      const verdicts = sc.reviews ?? ['pass'];
      if (!sc.reviewLost?.includes(n)) {
        this.later(sc.reviewDelayMin, () => this.facts.reviews!.push({ taskId: d.taskId, sha: head.sha, verdict: verdicts[Math.min(n, verdicts.length - 1)]! }));
      }
    } else if (d.action === 'merge') {
      const pr = this.facts.pulls.find((p) => p.number === d.pr)!;
      if (pr.commits.at(-1)!.sha !== d.headSha) throw new Error('sha guard: head moved');
      if (this.scripts[d.taskId]!.mergeFails) pr.commits.at(-1)!.mergeFailedAt = this.iso();
      else Object.assign(pr, { state: 'closed', merged: true, mergedAt: this.iso(), closedAt: this.iso() });
    }
    const s = r.experiment;
    if (s && ['expired', 'exhausted', 'goal_reached'].includes(s.state) && s.id && !this.ended.includes(s.id)) {
      this.ended.push(s.id);
      // record job: ref harness-state/<id>/<state>, collected on the next run like the live workflow
      this.facts.endedExperiments!.push({ id: s.id, state: s.state as 'expired' | 'exhausted' | 'goal_reached' });
    }
    return r;
  }

  /** Runs Dispatch every `minutes` until `steps` runs passed. Merges re-run Dispatch immediately, like the merge job. */
  run(steps: number, minutes = 30): this {
    for (let i = 0; i < steps; i++) {
      const r = this.tick();
      const merged = r.decision.action === 'merge' && !this.scripts[r.decision.taskId]?.mergeFails;
      if (!merged) this.now += minutes * 60_000;
    }
    return this;
  }

  actions(): string[] {
    return this.trace.map((t) => (t.decision.action === 'none' ? 'none' : `${t.decision.action}:${t.decision.taskId}`));
  }
  dispatches(): number {
    return this.trace.filter((t) => ['start', 'fix', 'review'].includes(t.decision.action)).length;
  }
}
