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
  private commit(task: string): PullFact['commits'][number] {
    const run = this.workerRuns.get(task) ?? 0;
    this.workerRuns.set(task, run + 1);
    const outcome = this.scripts[task]!.ci[Math.min(run, this.scripts[task]!.ci.length - 1)]!;
    const required = this.queue.tasks.find((t) => t.id === task)!.requiredChecks;
    return { sha: this.sha(), checks: required.map((name) => ({ name, conclusion: outcome })), dispatchedAt: null };
  }

  /** One Dispatch run: plan, then act like the merge/dispatch/record jobs and the sessions they start. */
  tick(): SchedulerResult {
    this.facts.now = this.iso();
    const r = schedule(this.queue, this.cfg, this.facts, this.experiment);
    this.trace.push({ at: this.iso(), decision: r.decision, experiment: r.experiment?.state });
    const d = r.decision;
    if (d.action === 'start') {
      this.facts.branches.push({ name: d.branch, sha: this.sha(), date: this.iso() }); // atomic claim
      // the worker session opens a PR a few minutes later
      this.facts.pulls.push({
        number: ++this.prNo, state: 'open', merged: false, headRef: d.branch, sameRepo: true, createdAt: this.iso(),
        commits: [this.commit(d.taskId)], files: this.scripts[d.taskId]!.files ?? ['docs/x.md'],
      });
    } else if (d.action === 'fix') {
      const pr = this.facts.pulls.find((p) => p.number === d.pr)!;
      pr.commits.at(-1)!.dispatchedAt = this.iso(); // harness/dispatch marker on the failing head
      pr.commits.push(this.commit(d.taskId)); // worker pushes a fix commit
    } else if (d.action === 'review') {
      const pr = this.facts.pulls.find((p) => p.number === d.pr)!;
      const head = pr.commits.at(-1)!;
      head.reviewDispatchedAt = this.iso();
      const n = this.reviewRuns.get(d.taskId) ?? 0;
      this.reviewRuns.set(d.taskId, n + 1);
      const verdicts = this.scripts[d.taskId]!.reviews ?? ['pass'];
      this.facts.reviews!.push({ taskId: d.taskId, sha: head.sha, verdict: verdicts[Math.min(n, verdicts.length - 1)]! });
    } else if (d.action === 'merge') {
      const pr = this.facts.pulls.find((p) => p.number === d.pr)!;
      if (pr.commits.at(-1)!.sha !== d.headSha) throw new Error('sha guard: head moved');
      Object.assign(pr, { state: 'closed', merged: true });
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
      if (r.decision.action !== 'merge') this.now += minutes * 60_000;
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
