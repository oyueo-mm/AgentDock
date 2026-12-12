/** Task lifecycle states (instruction §5). `unknown` never auto-resolves to success. */
export type TaskState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'verifying'
  | 'passed'
  | 'failed'
  | 'retrying'
  | 'paused'
  | 'cancelled'
  | 'completed'
  | 'unknown';

/** Automation levels (instruction §3). Default for new projects: supervised (but unconfirmed). */
export type AutomationMode = 'manual' | 'assisted' | 'supervised' | 'autonomous';

export type Risk = 'low' | 'high' | 'critical';

/**
 * Who produced an event. Only `user` may approve, change policy, or resume.
 * `external` = page text, documents, PR comments, model output — always untrusted data.
 */
export type Actor = 'user' | 'engine' | 'executor' | 'evaluator' | 'ci' | 'external';

/** Non-retryable classes must never be worked around (instruction §7). */
export type FailureClass = 'retryable' | 'security' | 'budget' | 'permission' | 'policy';

export type TaskKind =
  | 'plan'
  | 'implement'
  | 'static_check'
  | 'test'
  | 'review'
  | 'preview'
  | 'browser_verify'
  | 'fix'
  | 'merge'
  | 'deploy'
  | 'record';

export interface ProjectLimits {
  /** Max tasks in running/verifying/awaiting_input for this project. */
  maxConcurrency: number;
  /** Retries allowed for the same error signature (default 3). */
  maxRetriesPerError: number;
  /** Hard cap on dispatches per task regardless of error signature (stall/loop guard). */
  maxAttemptsTotal: number;
  /** null = no cap configured. Usage that cannot be measured is counted as `unmeasured`. */
  tokenBudget: number | null;
  costBudgetUsd: number | null;
  /** Wall-clock limit for one run. */
  runTimeoutMs: number;
  /** No heartbeat for this long → state becomes `unknown` (never success). */
  leaseMs: number;
}

export interface ProjectConfig {
  id: string;
  name: string;
  /** e.g. "owner/repo". Executors must refuse a dispatch whose observed target differs. */
  repo: string;
  allowedExecutors: string[];
  mode: AutomationMode;
  /** User has reviewed scope + limits for supervised/autonomous. Until then behaves as assisted. */
  automationConfirmed: boolean;
  autoMerge: boolean;
  autoDeploy: boolean;
  limits: ProjectLimits;
}

export interface TaskSpec {
  id: string;
  projectId: string;
  title: string;
  kind: TaskKind;
  deps: string[];
  /** Lock keys, e.g. "branch:owner/repo#feat-x", "file:owner/repo#src/a.ts". */
  resources: string[];
  risk: Risk;
  executor: string;
  /** Check names that must pass on the produced commit before the task can complete. */
  requiredChecks: string[];
  requiresApproval?: boolean;
}

export interface CheckResult {
  name: string;
  status: 'pass' | 'fail';
  detail?: string;
}

export interface Evidence {
  commitSha: string;
  checks: CheckResult[];
  source: 'ci' | 'evaluator' | 'browser';
}

export interface Task extends TaskSpec {
  state: TaskState;
  /** State to return to on resume. */
  pausedFrom: TaskState | null;
  /** Number of dispatches so far. */
  attempt: number;
  errorCounts: Record<string, number>;
  currentRunId: string | null;
  runStartedAt: number | null;
  lastHeartbeatAt: number | null;
  /** Commit the current run reported. Evidence for any other SHA is rejected. */
  headSha: string | null;
  checks: Record<string, CheckResult>;
  lastFailure: string | null;
  blockedReason: string | null;
  approvalGranted: boolean;
}

export interface ExecutorInfo {
  id: string;
  /** false → tasks assigned to it are blocked with `reason` shown in UI. */
  supported: boolean;
  reason?: string;
  /** Can an in-flight run be stopped by us? Shown on emergency stop. */
  canCancel: boolean;
}

export interface DispatchCommand {
  runId: string;
  /** Same as runId: executors must drop a second command with a key they already accepted. */
  idempotencyKey: string;
  taskId: string;
  projectId: string;
  repo: string;
  executor: string;
  kind: TaskKind;
  attempt: number;
  resources: string[];
  /** Previous failure summary for fix attempts. Untrusted text, passed as data only. */
  previousFailure: string | null;
}

interface EventBase {
  eventId: string;
  source: Actor;
}

export type EngineEvent = EventBase &
  (
    | { type: 'run.started'; runId: string; projectId: string }
    | { type: 'run.heartbeat'; runId: string; projectId: string }
    | {
        type: 'run.finished';
        runId: string;
        projectId: string;
        outcome: 'success' | 'error' | 'needs_input';
        headSha?: string;
        errorSignature?: string;
        failureClass?: FailureClass;
        usage: { tokens: number | null; costUsd: number | null } | null;
        /** Model/tool output. Stored as untrusted data, never interpreted. */
        output?: string;
      }
    | { type: 'verification.result'; runId: string; projectId: string; evidence: Evidence }
    | { type: 'approval.decided'; taskId: string; approved: boolean }
    | { type: 'input.provided'; taskId: string }
    | { type: 'run.lost'; runId: string; projectId: string }
    | {
        type: 'reconcile.result';
        taskId: string;
        observed: 'running' | 'finished' | 'not_found' | 'unknowable';
        headSha?: string;
      }
    | { type: 'policy.change'; projectId: string; patch: Partial<Omit<ProjectConfig, 'id'>> }
  );

export type EventResult = { accepted: true } | { accepted: false; reason: string };

export interface Notification {
  type: string;
  projectId: string | null;
  taskId: string | null;
  message: string;
}

export interface AuditEntry {
  seq: number;
  at: number;
  actor: Actor;
  action: string;
  projectId: string | null;
  taskId: string | null;
  detail: string;
}

export interface UsageRecord {
  tokens: number;
  costUsd: number;
  /** Runs whose usage could not be measured. Shown as "확인 불가", never as 0. */
  unmeasuredRuns: number;
}

export interface EngineSnapshot {
  version: 1;
  projects: Record<string, ProjectConfig>;
  tasks: Record<string, Task>;
  taskOrder: string[];
  processedEventIds: string[];
  usage: Record<string, UsageRecord>;
  halted: Record<string, string>;
  emergencyStop: boolean;
  audit: AuditEntry[];
  untrustedLog: { taskId: string; runId: string; text: string }[];
}
