/**
 * Read-only view of the harness summary file `.harness/status.json` on branch `harness-status`
 * (format owned by the harness: docs/harness/report-format.md, HarnessStatusFile). Only ids, states,
 * numbers and times are kept; anything unexpected is dropped, never trusted.
 */
export type TaskState = 'queued' | 'running' | 'awaiting_review' | 'awaiting_merge' | 'done' | 'failed' | 'blocked' | 'unknown';
const TASK_STATES = new Set<TaskState>(['queued', 'running', 'awaiting_review', 'awaiting_merge', 'done', 'failed', 'blocked', 'unknown']);
const RUNS = new Set(['stopped', 'disabled', 'dry_run', 'not_approved', 'approval_ended', 'live']);
const OWNERS = new Set(['user', 'harness', 'ci', 'worker']);

export interface HarnessTask { id: string; state: TaskState; pr: number | null; dependsOn: string[]; updatedAt: number }
export interface HarnessStatus {
  updatedAt: number;
  mode: 'stopped' | 'dry_run' | 'live';
  run: string;
  experiment: { id: string; expiresAt: number; maxDispatches: number; used: number; state: string } | null;
  tasks: HarnessTask[];
  budget: { dayLimit: number; usedToday: number; windowResetAt: number | null } | null;
  stalls: Array<{ taskId: string; reason: string; since: number; owner: string }>;
  next: string | null;
}

const id = (x: unknown) => (typeof x === 'string' && /^[\w.\-/]{1,100}$/.test(x) ? x : null);
/** Plausible times only (after 2020, at most a day ahead); anything else reads as "unknown" (0). */
const time = (x: unknown) => {
  const t = typeof x === 'string' ? Date.parse(x) : typeof x === 'number' ? x : NaN;
  return Number.isFinite(t) && t > 1_577_836_800_000 && t <= Date.now() + 86_400_000 ? t : 0;
};
const int = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 1e9 ? x : 0);
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : null);
/** Reasons are short machine-written phrases; control characters and length are cut. */
const text = (x: unknown, n: number) => (typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, n) : '');

export function parseHarnessStatus(raw: unknown): HarnessStatus | null {
  const o = obj(raw);
  if (!o || o.schema !== 1) return null;
  const mode = o.mode === 'live' || o.mode === 'dry_run' ? o.mode : 'stopped';
  const run = typeof o.run === 'string' && RUNS.has(o.run) ? o.run : mode;
  const e = obj(o.experiment);
  const b = obj(o.budget);
  const tasks: HarnessTask[] = [];
  for (const t of Array.isArray(o.tasks) ? o.tasks.slice(0, 50) : []) {
    const r = obj(t);
    const tid = r && id(r.id);
    if (!r || !tid) continue;
    tasks.push({
      id: tid,
      state: TASK_STATES.has(r.state as TaskState) ? r.state as TaskState : 'unknown',
      pr: int(r.pr) || null,
      dependsOn: (Array.isArray(r.dependsOn) ? r.dependsOn : []).map(id).filter((x): x is string => !!x).slice(0, 20),
      updatedAt: time(r.updatedAt),
    });
  }
  const stalls = (Array.isArray(o.stalls) ? o.stalls.slice(0, 50) : []).map(obj).filter((s): s is Record<string, unknown> => !!s && !!id(s.taskId))
    .map((s) => ({ taskId: id(s.taskId)!, reason: text(s.reason, 200), since: time(s.since), owner: typeof s.owner === 'string' && OWNERS.has(s.owner) ? s.owner : 'unknown' }));
  return {
    updatedAt: time(o.updatedAt),
    mode,
    run,
    experiment: e && id(e.id) ? { id: id(e.id)!, expiresAt: time(e.expiresAt), maxDispatches: int(e.maxDispatches), used: int(e.used), state: text(e.state, 30) } : null,
    tasks,
    budget: b ? { dayLimit: int(b.dayLimit), usedToday: int(b.usedToday), windowResetAt: time(b.windowResetAt) || null } : null,
    stalls,
    next: id(o.next),
  };
}

export const RUN_LABEL: Record<string, string> = {
  stopped: '정지', disabled: '꺼짐', dry_run: '시험 실행(실제 작업 없음)', not_approved: '승인 없음', approval_ended: '승인 종료', live: '실행 중',
};
export const TASK_LABEL: Record<TaskState, string> = {
  queued: '대기', running: '진행 중', awaiting_review: '검토 대기', awaiting_merge: '병합 대기', done: '완료', failed: '실패', blocked: '막힘', unknown: '확인 필요',
};
