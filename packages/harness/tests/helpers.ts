import { WorkflowEngine, type EngineEvent, type ExecutorInfo, type ProjectConfig, type TaskSpec } from '../src/index.js';

export const EXECUTORS: ExecutorInfo[] = [
  { id: 'fake-agent', supported: true, canCancel: true },
  { id: 'fake-ci', supported: true, canCancel: false },
  { id: 'claude-web-dom', supported: false, reason: '공식 실행 인터페이스 없음 (DOM 입력 자동화 금지)', canCancel: false },
];

export function setup(opts: { globalMax?: number } = {}) {
  let now = 1_000_000;
  let seq = 0;
  const clock = () => now;
  const options = { clock, executors: EXECUTORS, globalMaxConcurrency: opts.globalMax ?? 10 };
  const engine = new WorkflowEngine(options);
  return {
    engine,
    options,
    advance: (ms: number) => (now += ms),
    eid: () => `e${++seq}`,
  };
}

type ProjectInput = Omit<ProjectConfig, 'limits'> & { limits?: Partial<ProjectConfig['limits']> };
export function project(id: string, over: Partial<ProjectInput> = {}): ProjectInput {
  return {
    id,
    name: id,
    repo: `owner/${id}`,
    allowedExecutors: ['fake-agent', 'fake-ci', 'claude-web-dom'],
    mode: 'autonomous',
    automationConfirmed: true,
    autoMerge: true,
    autoDeploy: false,
    ...over,
  };
}

export function task(id: string, projectId: string, over: Partial<TaskSpec> = {}): TaskSpec {
  return {
    id,
    projectId,
    title: id,
    kind: 'implement',
    deps: [],
    resources: [],
    risk: 'low',
    executor: 'fake-agent',
    requiredChecks: ['unit'],
    ...over,
  };
}

type Dist<T> = T extends unknown ? Omit<T, 'eventId'> : never;
export function ev(id: string, e: Dist<EngineEvent>): EngineEvent {
  return { ...e, eventId: id } as EngineEvent;
}

/** Drive a dispatched run to a verified pass. */
export function finishAndPass(
  s: ReturnType<typeof setup>,
  runId: string,
  projectId: string,
  sha: string,
  checks: string[] = ['unit'],
) {
  s.engine.handleEvent(
    ev(s.eid(), {
      type: 'run.finished',
      source: 'executor',
      runId,
      projectId,
      outcome: 'success',
      headSha: sha,
      usage: { tokens: 100, costUsd: 0.01 },
    }),
  );
  return s.engine.handleEvent(
    ev(s.eid(), {
      type: 'verification.result',
      source: 'ci',
      runId,
      projectId,
      evidence: { commitSha: sha, source: 'ci', checks: checks.map((name) => ({ name, status: 'pass' as const })) },
    }),
  );
}
