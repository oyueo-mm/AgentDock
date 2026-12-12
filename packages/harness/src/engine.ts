import { topoSort, DagError } from './dag.js';
import { ACTIVE, assertTransition } from './state-machine.js';
import type {
  Actor,
  AuditEntry,
  DispatchCommand,
  EngineEvent,
  EngineSnapshot,
  EventResult,
  ExecutorInfo,
  Notification,
  ProjectConfig,
  ProjectLimits,
  Task,
  TaskSpec,
  TaskState,
  UsageRecord,
} from './types.js';

export class PolicyError extends Error {}

/** State is JSON-only by design (persistable to chrome.storage / files). */
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export const DEFAULT_LIMITS: ProjectLimits = {
  maxConcurrency: 2,
  maxRetriesPerError: 3,
  maxAttemptsTotal: 8,
  tokenBudget: null,
  costBudgetUsd: null,
  runTimeoutMs: 60 * 60_000,
  leaseMs: 5 * 60_000,
};

export interface EngineOptions {
  clock: () => number;
  executors: ExecutorInfo[];
  globalMaxConcurrency: number;
}

export interface TickResult {
  dispatch: DispatchCommand[];
}

export interface EmergencyStopReport {
  activeRuns: { taskId: string; runId: string | null; executor: string; canCancel: boolean }[];
}

const MAX_EVENT_IDS = 5000;
const MAX_UNTRUSTED = 200;
const NEEDS_CHECKS = new Set(['implement', 'fix']);
const RELEASE_KINDS = new Set(['merge', 'deploy']);
/** Failure classes that halt the whole project instead of retrying. */
const HALTING = new Set(['security', 'budget', 'permission', 'policy']);

/**
 * Deterministic workflow engine. Pure in-memory state + injected clock; no I/O,
 * no LLM calls. Callers persist `snapshot()` and feed events from adapters.
 */
export class WorkflowEngine {
  private s: EngineSnapshot;
  private eventIdSet: Set<string>;
  private notifications: Notification[] = [];
  private readonly executors: Map<string, ExecutorInfo>;

  constructor(
    private readonly opts: EngineOptions,
    snapshot?: EngineSnapshot,
  ) {
    this.executors = new Map(opts.executors.map((e) => [e.id, e]));
    this.s = snapshot
      ? clone(snapshot)
      : {
          version: 1,
          projects: {},
          tasks: {},
          taskOrder: [],
          processedEventIds: [],
          usage: {},
          halted: {},
          emergencyStop: false,
          audit: [],
          untrustedLog: [],
        };
    this.eventIdSet = new Set(this.s.processedEventIds);
  }

  /** Restore after service-worker / browser restart. In-flight runs become `unknown`. */
  static restore(opts: EngineOptions, snapshot: EngineSnapshot): WorkflowEngine {
    const e = new WorkflowEngine(opts, snapshot);
    for (const t of e.orderedTasks()) {
      if (t.state === 'running' || t.state === 'awaiting_input') {
        e.move(t, 'unknown', 'engine', 'restart: run state not observable');
        e.notify('needs_reconcile', t, '재시작 후 실행 상태 확인 필요');
      }
    }
    return e;
  }

  snapshot(): EngineSnapshot {
    return clone(this.s);
  }

  // ───────────────────────── configuration (user only) ─────────────────────────

  addProject(cfg: Omit<ProjectConfig, 'limits'> & { limits?: Partial<ProjectLimits> }, actor: Actor): void {
    this.requireUser(actor, 'addProject');
    if (this.s.projects[cfg.id]) throw new PolicyError(`project ${cfg.id} exists`);
    const project: ProjectConfig = { ...cfg, limits: { ...DEFAULT_LIMITS, ...cfg.limits } };
    // Supervised/autonomous need an explicit scope confirmation before acting automatically.
    if (project.mode === 'manual' || project.mode === 'assisted') project.automationConfirmed = false;
    this.s.projects[cfg.id] = project;
    this.s.usage[cfg.id] = { tokens: 0, costUsd: 0, unmeasuredRuns: 0 };
    this.audit(actor, 'project.add', cfg.id, null, `${cfg.repo} mode=${cfg.mode}`);
  }

  /** User confirms scope + limits for supervised/autonomous (instruction §3). */
  confirmAutomation(projectId: string, actor: Actor, acknowledged: { limits: ProjectLimits }): void {
    this.requireUser(actor, 'confirmAutomation');
    const p = this.project(projectId);
    if (JSON.stringify(acknowledged.limits) !== JSON.stringify(p.limits)) {
      throw new PolicyError('acknowledged limits differ from configured limits');
    }
    p.automationConfirmed = true;
    this.audit(actor, 'automation.confirm', projectId, null, p.mode);
  }

  addTasks(specs: TaskSpec[], actor: Actor): void {
    this.requireUser(actor, 'addTasks');
    for (const sp of specs) {
      const p = this.s.projects[sp.projectId];
      if (!p) throw new PolicyError(`task ${sp.id}: project ${sp.projectId} is not registered`);
      if (this.s.tasks[sp.id]) throw new PolicyError(`task ${sp.id} exists`);
      if (!p.allowedExecutors.includes(sp.executor)) {
        throw new PolicyError(`task ${sp.id}: executor ${sp.executor} not allowed for ${p.id}`);
      }
      if (NEEDS_CHECKS.has(sp.kind) && sp.requiredChecks.length === 0) {
        throw new PolicyError(`task ${sp.id}: ${sp.kind} needs at least one required check`);
      }
    }
    const graph = new Map<string, string[]>();
    for (const t of this.orderedTasks()) graph.set(t.id, t.deps);
    for (const sp of specs) graph.set(sp.id, sp.deps);
    topoSort(graph); // throws DagError on cycle / missing dep
    for (const sp of specs) {
      for (const d of sp.deps) {
        const dp = this.s.tasks[d]?.projectId ?? specs.find((x) => x.id === d)?.projectId;
        if (dp !== sp.projectId) throw new DagError(`task ${sp.id}: cross-project dependency ${d}`);
      }
    }
    for (const sp of specs) {
      this.s.tasks[sp.id] = {
        ...sp,
        deps: [...sp.deps],
        resources: [...sp.resources],
        requiredChecks: [...sp.requiredChecks],
        state: 'pending',
        pausedFrom: null,
        attempt: 0,
        errorCounts: {},
        currentRunId: null,
        runStartedAt: null,
        lastHeartbeatAt: null,
        headSha: null,
        checks: {},
        lastFailure: null,
        blockedReason: null,
        approvalGranted: false,
      };
      this.s.taskOrder.push(sp.id);
      this.audit(actor, 'task.add', sp.projectId, sp.id, sp.kind);
    }
  }

  // ───────────────────────────────── scheduling ─────────────────────────────────

  /** Deterministic scheduling pass. Returns commands for the caller to execute. */
  tick(): TickResult {
    const now = this.opts.clock();
    const dispatch: DispatchCommand[] = [];

    // 1. Leases / timeouts → unknown (never success, never blind retry).
    for (const t of this.orderedTasks()) {
      if (t.state !== 'running') continue;
      const p = this.project(t.projectId);
      if (t.runStartedAt !== null && now - t.runStartedAt > p.limits.runTimeoutMs) {
        this.move(t, 'unknown', 'engine', 'run timeout');
        this.notify('needs_reconcile', t, '실행 시간 초과: 상태 확인 필요');
      } else if (t.lastHeartbeatAt !== null && now - t.lastHeartbeatAt > p.limits.leaseMs) {
        this.move(t, 'unknown', 'engine', 'lease expired (no heartbeat)');
        this.notify('needs_reconcile', t, '연결 끊김: 상태 확인 필요');
      }
    }

    // 2. Dependencies → ready.
    for (const t of this.orderedTasks()) {
      if (t.state !== 'pending') continue;
      const deps = t.deps.map((d) => this.task(d));
      if (deps.some((d) => d.state === 'cancelled' || d.state === 'failed')) {
        t.blockedReason = 'dependency_failed';
        continue;
      }
      if (deps.every((d) => d.state === 'completed')) {
        t.blockedReason = null;
        this.move(t, 'ready', 'engine', 'dependencies completed');
      }
    }

    if (this.s.emergencyStop) return { dispatch };

    // 3. Dispatch ready tasks under policy, concurrency and locks.
    const held = new Set<string>();
    const activeByProject = new Map<string, number>();
    let activeGlobal = 0;
    for (const t of this.orderedTasks()) {
      if (!ACTIVE.has(t.state)) continue;
      t.resources.forEach((r) => held.add(r));
      activeByProject.set(t.projectId, (activeByProject.get(t.projectId) ?? 0) + 1);
      activeGlobal++;
    }

    for (const t of this.orderedTasks()) {
      if (t.state !== 'ready') continue;
      const p = this.project(t.projectId);
      const halt = this.s.halted[p.id];
      if (halt) {
        t.blockedReason = `project_halted:${halt}`;
        continue;
      }
      const ex = this.executors.get(t.executor);
      if (!ex || !ex.supported) {
        t.blockedReason = `executor_unsupported:${ex?.reason ?? 'unknown executor'}`;
        continue;
      }
      if (p.mode === 'manual') {
        t.blockedReason = 'manual_mode';
        continue;
      }
      if (RELEASE_KINDS.has(t.kind)) {
        const gate = this.releaseGate(t);
        if (gate) {
          t.blockedReason = gate;
          continue;
        }
      }
      if (this.needsApproval(t, p) && !t.approvalGranted) {
        this.move(t, 'awaiting_approval', 'engine', 'policy requires user approval');
        this.notify('approval_required', t, `승인 필요: ${t.title}`);
        continue;
      }
      if (activeGlobal >= this.opts.globalMaxConcurrency || (activeByProject.get(p.id) ?? 0) >= p.limits.maxConcurrency) {
        t.blockedReason = 'concurrency_limit';
        continue;
      }
      const conflict = t.resources.find((r) => held.has(r));
      if (conflict) {
        t.blockedReason = `resource_locked:${conflict}`;
        continue;
      }

      t.attempt++;
      t.currentRunId = `${t.id}#${t.attempt}`;
      t.runStartedAt = now;
      t.lastHeartbeatAt = now;
      t.headSha = null;
      t.checks = {};
      t.blockedReason = null;
      this.move(t, 'running', 'engine', `dispatch ${t.currentRunId}`);
      t.resources.forEach((r) => held.add(r));
      activeByProject.set(p.id, (activeByProject.get(p.id) ?? 0) + 1);
      activeGlobal++;
      dispatch.push({
        runId: t.currentRunId,
        idempotencyKey: t.currentRunId,
        taskId: t.id,
        projectId: p.id,
        repo: p.repo,
        executor: t.executor,
        kind: t.kind,
        attempt: t.attempt,
        resources: [...t.resources],
        previousFailure: t.lastFailure,
      });
    }
    return { dispatch };
  }

  // ─────────────────────────────────── events ───────────────────────────────────

  handleEvent(ev: EngineEvent): EventResult {
    if (this.eventIdSet.has(ev.eventId)) return { accepted: false, reason: 'duplicate_event' };
    const res = this.apply(ev);
    // Rejected events are also remembered so a replay can't succeed later by accident.
    this.rememberEvent(ev.eventId);
    if (!res.accepted) this.audit(ev.source, `event.rejected:${ev.type}`, null, null, res.reason);
    return res;
  }

  private apply(ev: EngineEvent): EventResult {
    switch (ev.type) {
      case 'approval.decided': {
        if (ev.source !== 'user') return this.injectionBlocked(ev.source, 'approval requires user');
        const t = this.s.tasks[ev.taskId];
        if (!t || t.state !== 'awaiting_approval') return { accepted: false, reason: 'not_awaiting_approval' };
        if (ev.approved) {
          t.approvalGranted = true;
          this.move(t, 'ready', 'user', 'approved');
        } else {
          this.move(t, 'cancelled', 'user', 'approval denied');
        }
        return { accepted: true };
      }
      case 'input.provided': {
        if (ev.source !== 'user') return this.injectionBlocked(ev.source, 'input must come from user');
        const t = this.s.tasks[ev.taskId];
        if (!t || t.state !== 'awaiting_input') return { accepted: false, reason: 'not_awaiting_input' };
        t.lastHeartbeatAt = this.opts.clock();
        this.move(t, 'running', 'user', 'input provided');
        return { accepted: true };
      }
      case 'policy.change': {
        if (ev.source !== 'user') return this.injectionBlocked(ev.source, 'policy change requires user');
        const p = this.s.projects[ev.projectId];
        if (!p) return { accepted: false, reason: 'unknown_project' };
        const widened = ev.patch.mode !== undefined && ev.patch.mode !== p.mode;
        Object.assign(p, ev.patch, { limits: { ...p.limits, ...ev.patch.limits } });
        if (widened || ev.patch.limits) p.automationConfirmed = false; // re-confirm scope
        this.audit('user', 'policy.change', p.id, null, JSON.stringify(ev.patch));
        return { accepted: true };
      }
      case 'reconcile.result': {
        if (ev.source === 'external') return this.injectionBlocked(ev.source, 'reconcile from untrusted source');
        const t = this.s.tasks[ev.taskId];
        if (!t || t.state !== 'unknown') return { accepted: false, reason: 'not_unknown' };
        return this.reconcile(t, ev.observed, ev.headSha);
      }
      default:
        return this.applyRunEvent(ev);
    }
  }

  private applyRunEvent(
    ev: Extract<EngineEvent, { runId: string }>,
  ): EventResult {
    if (ev.source === 'external' || ev.source === 'user') {
      return this.injectionBlocked(ev.source, `run events must come from executor/ci/evaluator`);
    }
    const t = this.orderedTasks().find((x) => x.currentRunId === ev.runId);
    if (!t) return { accepted: false, reason: 'stale_or_unknown_run' };
    if (t.projectId !== ev.projectId) {
      this.notify('project_mismatch', t, `다른 프로젝트 이벤트 차단: ${ev.projectId}`);
      return { accepted: false, reason: 'project_mismatch' };
    }
    const now = this.opts.clock();
    switch (ev.type) {
      case 'run.started':
      case 'run.heartbeat':
        if (t.state !== 'running') return { accepted: false, reason: `not_running:${t.state}` };
        t.lastHeartbeatAt = now;
        return { accepted: true };
      case 'run.lost':
        if (t.state !== 'running' && t.state !== 'awaiting_input') return { accepted: false, reason: 'not_running' };
        this.move(t, 'unknown', ev.source, 'connection lost');
        this.notify('needs_reconcile', t, '연결 끊김: 상태 확인 필요');
        return { accepted: true };
      case 'run.finished':
        return this.onFinished(t, ev);
      case 'verification.result':
        return this.onVerification(t, ev);
    }
  }

  private onFinished(t: Task, ev: Extract<EngineEvent, { type: 'run.finished' }>): EventResult {
    if (ev.source !== 'executor') return { accepted: false, reason: 'finish_must_come_from_executor' };
    if (t.state !== 'running') return { accepted: false, reason: `not_running:${t.state}` };
    if (ev.output) this.storeUntrusted(t, ev.runId, ev.output);
    this.recordUsage(t, ev.usage);

    if (ev.outcome === 'needs_input') {
      this.move(t, 'awaiting_input', 'executor', 'needs input');
      this.notify('input_required', t, `입력 필요: ${t.title}`);
      return { accepted: true };
    }
    if (ev.outcome === 'error') {
      this.fail(t, ev.errorSignature ?? 'unspecified', ev.failureClass ?? 'retryable', 'executor', ev.errorSignature ?? 'error');
      return { accepted: true };
    }
    // success: a completion message alone is never verification.
    if (t.requiredChecks.length === 0) {
      this.move(t, 'passed', 'executor', 'no required checks');
      this.move(t, 'completed', 'engine', 'policy satisfied');
      return { accepted: true };
    }
    if (!ev.headSha) {
      this.move(t, 'unknown', 'executor', 'success claimed without commit evidence');
      this.notify('needs_reconcile', t, '완료 보고에 커밋 정보가 없어 확인 필요');
      return { accepted: true };
    }
    t.headSha = ev.headSha;
    this.move(t, 'verifying', 'executor', `awaiting checks on ${ev.headSha}`);
    return { accepted: true };
  }

  private onVerification(t: Task, ev: Extract<EngineEvent, { type: 'verification.result' }>): EventResult {
    // Independent verification only: the implementing executor cannot grade itself.
    if (ev.source !== 'ci' && ev.source !== 'evaluator') return { accepted: false, reason: 'verifier_not_independent' };
    if (t.state !== 'verifying') return { accepted: false, reason: `not_verifying:${t.state}` };
    if (ev.evidence.commitSha !== t.headSha) return { accepted: false, reason: 'evidence_sha_mismatch' };
    for (const c of ev.evidence.checks) {
      if (t.requiredChecks.includes(c.name)) t.checks[c.name] = c;
    }
    const failed = Object.values(t.checks).filter((c) => c.status === 'fail');
    if (failed.length > 0) {
      const sig = `verify:${failed.map((c) => c.name).sort().join(',')}`;
      const detail = failed.map((c) => `${c.name}: ${c.detail ?? 'failed'}`).join('\n');
      this.fail(t, sig, 'retryable', ev.source, detail);
      return { accepted: true };
    }
    if (t.requiredChecks.every((n) => t.checks[n]?.status === 'pass')) {
      this.move(t, 'passed', ev.source, `all checks pass on ${t.headSha}`);
      this.move(t, 'completed', 'engine', 'policy satisfied');
    }
    return { accepted: true };
  }

  private reconcile(t: Task, observed: 'running' | 'finished' | 'not_found' | 'unknowable', headSha?: string): EventResult {
    const now = this.opts.clock();
    switch (observed) {
      case 'running':
        t.lastHeartbeatAt = now;
        this.move(t, 'running', 'executor', 'reconciled: still running');
        return { accepted: true };
      case 'finished':
        if (t.requiredChecks.length > 0 && !headSha) return { accepted: false, reason: 'finished_without_commit' };
        t.headSha = headSha ?? null;
        if (t.requiredChecks.length === 0) {
          // Without checks there is nothing to verify, but we still won't auto-complete an unknown.
          this.notify('needs_user_check', t, '완료로 보이나 검증 항목이 없어 사용자 확인 필요');
          return { accepted: false, reason: 'needs_user_check' };
        }
        this.move(t, 'verifying', 'executor', `reconciled: finished at ${headSha}`);
        return { accepted: true };
      case 'not_found':
        this.fail(t, 'run_lost', 'retryable', 'executor', 'run not found after reconcile');
        return { accepted: true };
      case 'unknowable':
        this.notify('needs_user_check', t, '실행 상태를 확인할 수 없음: 사용자 확인 필요');
        return { accepted: true };
    }
  }

  // ─────────────────────────────── user controls ────────────────────────────────

  pause(taskId: string, actor: Actor): void {
    this.requireUser(actor, 'pause');
    const t = this.task(taskId);
    if (!['pending', 'ready', 'awaiting_approval', 'retrying'].includes(t.state)) {
      throw new PolicyError(`cannot pause in ${t.state}; external runs cannot be paused mid-flight`);
    }
    t.pausedFrom = t.state;
    this.move(t, 'paused', actor, 'user pause');
  }

  resume(taskId: string, actor: Actor): void {
    this.requireUser(actor, 'resume');
    const t = this.task(taskId);
    if (t.state !== 'paused') throw new PolicyError('not paused');
    this.move(t, t.pausedFrom === 'pending' ? 'pending' : 'ready', actor, 'user resume');
    t.pausedFrom = null;
  }

  cancel(taskId: string, actor: Actor): void {
    this.requireUser(actor, 'cancel');
    const t = this.task(taskId);
    this.move(t, 'cancelled', actor, 'user cancel');
    t.currentRunId = null;
  }

  /** Blocks all further dispatch. Any actor may stop; only the user may release. */
  emergencyStop(actor: Actor): EmergencyStopReport {
    this.s.emergencyStop = true;
    this.audit(actor, 'emergency.stop', null, null, '');
    const activeRuns = this.orderedTasks()
      .filter((t) => ACTIVE.has(t.state))
      .map((t) => ({
        taskId: t.id,
        runId: t.currentRunId,
        executor: t.executor,
        canCancel: this.executors.get(t.executor)?.canCancel ?? false,
      }));
    this.notifications.push({
      type: 'emergency_stop',
      projectId: null,
      taskId: null,
      message: `긴급 정지: 진행 중 ${activeRuns.length}건 (중단 가능 ${activeRuns.filter((r) => r.canCancel).length}건)`,
    });
    return { activeRuns };
  }

  releaseEmergencyStop(actor: Actor): void {
    this.requireUser(actor, 'releaseEmergencyStop');
    this.s.emergencyStop = false;
    this.audit(actor, 'emergency.release', null, null, '');
  }

  /** Clear a budget/security halt after the user reviewed it. */
  clearHalt(projectId: string, actor: Actor): void {
    this.requireUser(actor, 'clearHalt');
    delete this.s.halted[projectId];
    this.audit(actor, 'halt.clear', projectId, null, '');
  }

  // ─────────────────────────────────── queries ──────────────────────────────────

  getTask(id: string): Readonly<Task> {
    return clone(this.task(id));
  }
  getUsage(projectId: string): Readonly<UsageRecord> {
    return { ...this.s.usage[projectId]! };
  }
  haltReason(projectId: string): string | null {
    return this.s.halted[projectId] ?? null;
  }
  isEmergencyStopped(): boolean {
    return this.s.emergencyStop;
  }
  getAudit(): readonly AuditEntry[] {
    return this.s.audit;
  }
  drainNotifications(): Notification[] {
    const n = this.notifications;
    this.notifications = [];
    return n;
  }

  // ─────────────────────────────────── internals ────────────────────────────────

  private needsApproval(t: Task, p: ProjectConfig): boolean {
    if (t.requiresApproval || t.risk === 'critical') return true;
    const effective = p.automationConfirmed ? p.mode : 'assisted';
    switch (effective) {
      case 'manual':
      case 'assisted':
        return true;
      case 'supervised':
        return t.risk !== 'low' || RELEASE_KINDS.has(t.kind);
      case 'autonomous':
        return (t.kind === 'merge' && !p.autoMerge) || (t.kind === 'deploy' && !p.autoDeploy);
    }
  }

  /** Merge/deploy only when every dependency completed with passing evidence. */
  private releaseGate(t: Task): string | null {
    if (t.deps.length === 0) return 'release_without_verified_dependencies';
    for (const d of t.deps.map((x) => this.task(x))) {
      if (d.state !== 'completed') return `dependency_not_completed:${d.id}`;
      for (const n of d.requiredChecks) {
        if (d.checks[n]?.status !== 'pass') return `dependency_check_missing:${d.id}:${n}`;
      }
    }
    return null;
  }

  private fail(t: Task, signature: string, cls: string, actor: Actor, detail: string): void {
    this.move(t, 'failed', actor, `${signature}`);
    t.lastFailure = detail.slice(0, 2000);
    t.currentRunId = null;
    const p = this.project(t.projectId);
    if (HALTING.has(cls)) {
      this.s.halted[p.id] = cls;
      this.notify('halted', t, `${cls} 실패로 프로젝트 자동화 중지 (우회하지 않음)`);
      return;
    }
    const count = (t.errorCounts[signature] ?? 0) + 1;
    t.errorCounts[signature] = count;
    if (count > p.limits.maxRetriesPerError) {
      this.notify('retry_limit', t, `같은 오류 ${count}회: 중단 (${signature})`);
      return;
    }
    if (t.attempt >= p.limits.maxAttemptsTotal) {
      this.notify('attempt_limit', t, `총 시도 ${t.attempt}회 초과: 중단`);
      return;
    }
    this.move(t, 'retrying', 'engine', `retry ${count}/${p.limits.maxRetriesPerError} for ${signature}`);
    this.move(t, 'ready', 'engine', 'requeued with failure context');
    this.notify(signature.startsWith('verify:') ? 'auto_fix_scheduled' : 'retry_scheduled', t, `재시도 예정: ${signature}`);
  }

  private recordUsage(t: Task, usage: { tokens: number | null; costUsd: number | null } | null): void {
    const u = this.s.usage[t.projectId]!;
    const p = this.project(t.projectId);
    if (!usage || usage.tokens === null) u.unmeasuredRuns++;
    else u.tokens += usage.tokens;
    if (usage?.costUsd != null) u.costUsd += usage.costUsd;
    const over =
      (p.limits.tokenBudget !== null && u.tokens >= p.limits.tokenBudget) ||
      (p.limits.costBudgetUsd !== null && u.costUsd >= p.limits.costBudgetUsd);
    if (over && !this.s.halted[p.id]) {
      this.s.halted[p.id] = 'budget';
      this.notify('budget_exceeded', t, `예산 상한 도달: tokens=${u.tokens}, cost=$${u.costUsd.toFixed(2)}`);
      this.audit('engine', 'budget.halt', p.id, t.id, '');
    }
  }

  private storeUntrusted(t: Task, runId: string, text: string): void {
    this.s.untrustedLog.push({ taskId: t.id, runId, text: text.slice(0, 4000) });
    if (this.s.untrustedLog.length > MAX_UNTRUSTED) this.s.untrustedLog.shift();
  }

  private injectionBlocked(source: Actor, why: string): EventResult {
    this.notifications.push({ type: 'untrusted_action_blocked', projectId: null, taskId: null, message: why });
    return { accepted: false, reason: `untrusted_source:${source}` };
  }

  private requireUser(actor: Actor, op: string): void {
    if (actor !== 'user') throw new PolicyError(`${op} requires user (got ${actor})`);
  }

  private move(t: Task, to: TaskState, actor: Actor, reason: string): void {
    assertTransition(t.state, to);
    const from = t.state;
    t.state = to;
    if (to === 'cancelled') t.currentRunId = null;
    this.audit(actor, `task.${from}→${to}`, t.projectId, t.id, reason);
  }

  private notify(type: string, t: Task, message: string): void {
    this.notifications.push({ type, projectId: t.projectId, taskId: t.id, message });
  }

  private audit(actor: Actor, action: string, projectId: string | null, taskId: string | null, detail: string): void {
    this.s.audit.push({ seq: this.s.audit.length + 1, at: this.opts.clock(), actor, action, projectId, taskId, detail });
  }

  private rememberEvent(id: string): void {
    this.eventIdSet.add(id);
    this.s.processedEventIds.push(id);
    if (this.s.processedEventIds.length > MAX_EVENT_IDS) {
      const old = this.s.processedEventIds.shift()!;
      this.eventIdSet.delete(old);
    }
  }

  private orderedTasks(): Task[] {
    return this.s.taskOrder.map((id) => this.s.tasks[id]!);
  }
  private task(id: string): Task {
    const t = this.s.tasks[id];
    if (!t) throw new PolicyError(`unknown task ${id}`);
    return t;
  }
  private project(id: string): ProjectConfig {
    const p = this.s.projects[id];
    if (!p) throw new PolicyError(`unknown project ${id}`);
    return p;
  }
}
