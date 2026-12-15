/**
 * Read-only harness report: the shared data format for the extension's dashboard and timeline,
 * plus the dependency graph, next-task recommendation, stall analysis and daily/weekly summaries.
 *
 * Everything here is INFERRED FROM GITHUB (branches, PRs, check results, commit statuses, refs).
 * It says nothing about what a Claude session is actually doing right now; consumers must label
 * it as GitHub-inferred and keep it apart from live Claude state (`source: 'github'`).
 * Pure: no network, the clock comes from `facts.now`.
 */
import { parseBranch, schedule } from './scheduler.js';
import type { Decision, Experiment, ExperimentStatus, GitHubFacts, HarnessConfig, HarnessTaskState, Queue, TaskStatus } from './types.js';

export const REPORT_VERSION = 1;

export type TimelineKind =
  | 'claimed'
  | 'pr_opened'
  | 'fix_dispatched'
  | 'review_dispatched'
  | 'merge_failed'
  | 'merged'
  | 'closed_unmerged';

export interface TimelineEvent {
  at: string;
  kind: TimelineKind;
  taskId: string;
  pr?: number;
  sha?: string;
  branch?: string;
  /** Always 'github': derived from GitHub history, not from a live Claude session. */
  source: 'github';
}

export type StallOwner = 'user' | 'harness' | 'ci' | 'worker';

export interface Stall {
  taskId: string;
  state: HarnessTaskState;
  /** Latest GitHub event for the task (null when none, e.g. never started). */
  since: string | null;
  hours: number | null;
  cause: string;
  owner: StallOwner;
  action: string;
}

export interface Recommendation {
  taskId: string | null;
  why: string;
  /** Other tasks that could start now, best first. */
  alsoReady: string[];
}

export type RunState = 'stopped' | 'disabled' | 'dry_run' | 'not_approved' | 'approval_ended' | 'live';

export interface HarnessReport {
  version: typeof REPORT_VERSION;
  source: 'github';
  repo: string;
  generatedAt: string;
  run: { state: RunState; reason: string };
  /** What the scheduler would do next (computed, not executed). */
  decision: Decision;
  experiment: ExperimentStatus | null;
  budget: { usedLast24h: number; dailyCap: number; fleet: { allow: boolean; reason: string } | null };
  tasks: (TaskStatus & { title: string; deps: string[]; lastEventAt: string | null })[];
  recommendation: Recommendation;
  stalls: Stall[];
  timeline: TimelineEvent[];
  /** Mermaid flowchart of the task dependency graph with states. */
  graph: string;
}

const H = 3600_000;
/** A task waiting longer than this in a state someone else must move is reported as stalled. */
export const STALL_HOURS: Partial<Record<HarnessTaskState, number>> = {
  running: 2,
  verifying: 1,
  reviewing: 2,
  needs_fix: 1,
  awaiting_merge: 12,
  awaiting_approval: 24,
  unknown: 0,
  failed: 0,
  blocked: 0,
};

export function buildTimeline(cfg: HarnessConfig, facts: GitHubFacts): TimelineEvent[] {
  const ev: TimelineEvent[] = [];
  const push = (e: Omit<TimelineEvent, 'source'>) => {
    if (e.at && !Number.isNaN(Date.parse(e.at))) ev.push({ ...e, source: 'github' });
  };
  const withPr = new Set<string>();
  for (const pr of facts.pulls) {
    const p = pr.sameRepo ? parseBranch(cfg, pr.headRef) : null;
    if (!p) continue;
    withPr.add(pr.headRef);
    push({ at: pr.createdAt, kind: 'pr_opened', taskId: p.taskId, pr: pr.number, branch: pr.headRef });
    for (const c of pr.commits) {
      if (c.dispatchedAt) push({ at: c.dispatchedAt, kind: 'fix_dispatched', taskId: p.taskId, pr: pr.number, sha: c.sha });
      if (c.reviewDispatchedAt) push({ at: c.reviewDispatchedAt, kind: 'review_dispatched', taskId: p.taskId, pr: pr.number, sha: c.sha });
      if (c.mergeFailedAt) push({ at: c.mergeFailedAt, kind: 'merge_failed', taskId: p.taskId, pr: pr.number, sha: c.sha });
    }
    if (pr.merged && pr.mergedAt) push({ at: pr.mergedAt, kind: 'merged', taskId: p.taskId, pr: pr.number, sha: pr.commits.at(-1)?.sha });
    else if (pr.state === 'closed' && !pr.merged && pr.closedAt) push({ at: pr.closedAt, kind: 'closed_unmerged', taskId: p.taskId, pr: pr.number });
  }
  for (const b of facts.branches) {
    const p = parseBranch(cfg, b.name);
    // A branch's head date is the claim time only until the worker pushes; with a PR, the PR is the better marker.
    if (p && !withPr.has(b.name)) push({ at: b.date, kind: 'claimed', taskId: p.taskId, branch: b.name });
  }
  // Same instant: finishing events before new claims (a merge re-runs Dispatch, which may claim at once).
  const rank: Record<TimelineKind, number> = { pr_opened: 0, fix_dispatched: 1, review_dispatched: 2, merge_failed: 3, merged: 4, closed_unmerged: 5, claimed: 6 };
  return ev.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || rank[a.kind] - rank[b.kind]);
}

/** Transitive dependents of each task (how much finishing it unblocks). */
function dependents(queue: Queue): Map<string, number> {
  const children = new Map<string, string[]>();
  for (const t of queue.tasks) for (const d of t.deps) children.set(d, [...(children.get(d) ?? []), t.id]);
  const out = new Map<string, number>();
  for (const t of queue.tasks) {
    const seen = new Set<string>();
    const stack = [...(children.get(t.id) ?? [])];
    while (stack.length) {
      const c = stack.pop()!;
      if (seen.has(c)) continue;
      seen.add(c);
      stack.push(...(children.get(c) ?? []));
    }
    out.set(t.id, seen.size);
  }
  return out;
}

export function recommendNext(queue: Queue, statuses: TaskStatus[], runReason: string | null): Recommendation {
  const dep = dependents(queue);
  const order = new Map(queue.tasks.map((t, i) => [t.id, i]));
  const ready = statuses
    .filter((s) => s.state === 'ready')
    .sort((a, b) => dep.get(b.id)! - dep.get(a.id)! || order.get(a.id)! - order.get(b.id)!);
  if (ready.length) {
    const top = ready[0]!;
    const n = dep.get(top.id)!;
    const why = `${n > 0 ? `unblocks ${n} task(s)` : 'no dependents'}; earliest in queue among equals${runReason ? ` (harness not running: ${runReason})` : ''}`;
    return { taskId: top.id, why, alsoReady: ready.slice(1).map((s) => s.id) };
  }
  const open = statuses.find((s) => ['needs_fix', 'verifying', 'reviewing', 'running', 'awaiting_merge'].includes(s.state));
  if (open) return { taskId: open.id, why: `finish the open task first (${open.state}: ${open.reason})`, alsoReady: [] };
  const user = statuses.find((s) => s.state === 'unknown' || s.state === 'awaiting_approval');
  if (user) return { taskId: user.id, why: `needs the user (${user.state}: ${user.reason})`, alsoReady: [] };
  const left = statuses.filter((s) => s.state !== 'completed');
  return { taskId: null, why: left.length ? `nothing can start: ${left.map((s) => `${s.id} ${s.state}`).join(', ')}` : 'all tasks completed', alsoReady: [] };
}

function stallFor(s: TaskStatus, lastAt: string | null, nowMs: number, decision: Decision, runReason: string | null): Stall | null {
  const limit = STALL_HOURS[s.state];
  const hours = lastAt ? (nowMs - Date.parse(lastAt)) / H : null;
  const base = { taskId: s.id, state: s.state, since: lastAt, hours: hours === null ? null : Math.round(hours * 10) / 10 };
  const blockedBy = decision.action === 'none' ? decision.reason : null;
  if (s.state === 'ready' || s.state === 'needs_fix' || s.needsReview) {
    // Work the harness would do next but is not doing: say why. (If it is acting this run, not a stall.)
    if (runReason) return { ...base, cause: `harness not running: ${runReason}`, owner: 'user', action: 'approve a new experiment, or leave it stopped' };
    if (blockedBy) return { ...base, cause: blockedBy, owner: 'harness', action: 'waits for budget or a free slot; no action unless it persists' };
    return null;
  }
  if (limit === undefined || (hours !== null && hours < limit)) return null;
  switch (s.state) {
    case 'running':
      return { ...base, cause: `worker has not opened a PR (${s.reason})`, owner: 'worker', action: 'check the scheduled task run; the claim lease expires on its own' };
    case 'verifying':
      return { ...base, cause: `checks pending (${s.reason})`, owner: 'ci', action: 'check CI for a queued or stuck job' };
    case 'reviewing':
      return { ...base, cause: `no review verdict yet (${s.reason})`, owner: 'worker', action: 'check the reviewer run' };
    case 'awaiting_merge':
      return { ...base, cause: s.reason, owner: 'user', action: `review and merge PR #${s.pr}` };
    case 'awaiting_approval':
      return { ...base, cause: s.reason, owner: 'user', action: 'set approved: true in queue.json or drop the task' };
    case 'unknown':
      return { ...base, cause: s.reason, owner: 'user', action: s.pr ? `inspect PR #${s.pr}` : 'inspect the task' };
    case 'failed':
      return { ...base, cause: s.reason, owner: 'user', action: 'rewrite the task or close it' };
    case 'blocked':
      return { ...base, cause: s.reason, owner: 'user', action: 'resolve the dependency first' };
    default:
      return null;
  }
}

const STATE_CLASS: Record<HarnessTaskState, string> = {
  pending: 'wait', blocked: 'bad', awaiting_approval: 'user', ready: 'ready', running: 'run', verifying: 'run', reviewing: 'run',
  needs_fix: 'run', awaiting_merge: 'user', completed: 'done', failed: 'bad', unknown: 'bad',
};

export function dependencyGraph(queue: Queue, statuses: TaskStatus[], next: string | null): string {
  const st = new Map(statuses.map((s) => [s.id, s.state]));
  const id = (t: string) => `t_${t.replace(/-/g, '_')}`;
  const lines = ['flowchart TD'];
  for (const t of queue.tasks) {
    const label = `${t.id}<br/>${st.get(t.id) ?? 'pending'}${t.id === next ? ' ★' : ''}`;
    lines.push(`  ${id(t.id)}["${label}"]:::${STATE_CLASS[st.get(t.id) ?? 'pending']}`);
  }
  for (const t of queue.tasks) for (const d of t.deps) lines.push(`  ${id(d)} --> ${id(t.id)}`);
  lines.push(
    '  classDef done fill:#e6f4ea,stroke:#2e7d32', '  classDef run fill:#e8f0fe,stroke:#1a73e8', '  classDef ready fill:#fff,stroke:#1a73e8,stroke-width:2px',
    '  classDef user fill:#fef7e0,stroke:#b06000', '  classDef bad fill:#fce8e6,stroke:#c5221f', '  classDef wait fill:#f1f3f4,stroke:#80868b',
  );
  return lines.join('\n');
}

export function buildReport(repo: string, queue: Queue, cfg: HarnessConfig, facts: GitHubFacts, experiment: Experiment | null): HarnessReport {
  const r = schedule(queue, cfg, facts, experiment);
  const nowMs = Date.parse(facts.now);
  const timeline = buildTimeline(cfg, facts);
  const last = new Map<string, string>();
  for (const e of timeline) last.set(e.taskId, e.at);

  let run: HarnessReport['run'];
  if (facts.stop) run = { state: 'stopped', reason: 'emergency stop (.harness/STOP) is set' };
  else if (!cfg.enabled) run = { state: 'disabled', reason: 'config.enabled=false' };
  else if (cfg.mode !== 'live') run = { state: 'dry_run', reason: 'config.mode=dry_run' };
  else if (!r.experiment || r.experiment.state === 'not_approved') run = { state: 'not_approved', reason: 'no experiment approval' };
  else if (r.experiment.state !== 'active') run = { state: 'approval_ended', reason: `experiment ${r.experiment.state}: ${r.experiment.reason}` };
  else run = { state: 'live', reason: r.experiment.reason };
  const runReason = run.state === 'live' ? null : run.reason;

  const recommendation = recommendNext(queue, r.statuses, runReason);
  const byId = new Map(queue.tasks.map((t) => [t.id, t]));
  const stalls = r.statuses
    .map((s) => stallFor(s, last.get(s.id) ?? null, nowMs, r.decision, runReason))
    .filter((s): s is Stall => s !== null);
  return {
    version: REPORT_VERSION,
    source: 'github',
    repo,
    generatedAt: facts.now,
    run,
    decision: r.decision,
    experiment: r.experiment ?? null,
    budget: { usedLast24h: r.dispatchesLast24h, dailyCap: cfg.maxDispatchPerDay, fleet: facts.fleet ?? null },
    tasks: r.statuses.map((s) => ({ ...s, title: byId.get(s.id)!.title, deps: byId.get(s.id)!.deps, lastEventAt: last.get(s.id) ?? null })),
    recommendation,
    stalls,
    timeline,
    graph: dependencyGraph(queue, r.statuses, recommendation.taskId),
  };
}

const KIND_KO: Record<TimelineKind, string> = {
  claimed: '착수', pr_opened: 'PR 생성', fix_dispatched: '수정 지시', review_dispatched: '리뷰 지시',
  merge_failed: '병합 실패', merged: '병합', closed_unmerged: '병합 없이 닫힘',
};
const RUN_KO: Record<RunState, string> = {
  stopped: '정지(STOP)', disabled: '꺼짐', dry_run: 'Dry Run', not_approved: '승인 없음', approval_ended: '승인 종료', live: '실행 중',
};

/** Daily (24h) or weekly (168h) development report in Korean Markdown. GitHub-inferred only. */
export function renderPeriodReport(rep: HarnessReport, period: 'daily' | 'weekly'): string {
  const hours = period === 'daily' ? 24 : 168;
  const from = Date.parse(rep.generatedAt) - hours * H;
  const inWin = rep.timeline.filter((e) => Date.parse(e.at) >= from);
  const count = (k: TimelineKind) => inWin.filter((e) => e.kind === k).length;
  const aiRuns = inWin.filter((e) => e.kind === 'claimed' || e.kind === 'pr_opened' || e.kind === 'fix_dispatched' || e.kind === 'review_dispatched');
  const byState = new Map<string, number>();
  for (const t of rep.tasks) byState.set(t.state, (byState.get(t.state) ?? 0) + 1);
  const lines = [
    `# 하네스 ${period === 'daily' ? '일일' : '주간'} 보고서 — ${rep.repo}`,
    '',
    `기준 시각 ${rep.generatedAt} · 최근 ${hours}시간 · GitHub 기록에서 추론(실제 Claude 세션 상태 아님)`,
    '',
    `- 실행 상태: ${RUN_KO[rep.run.state]} — ${rep.run.reason}`,
    `- 병합 ${count('merged')} · PR 생성 ${count('pr_opened')} · 수정 지시 ${count('fix_dispatched')} · 리뷰 지시 ${count('review_dispatched')} · 병합 실패 ${count('merge_failed')}`,
    `- AI 실행 관련 기록 ${aiRuns.length}건 · 최근 24시간 실행 ${rep.budget.usedLast24h}/${rep.budget.dailyCap}${rep.experiment ? ` · 실험 ${rep.experiment.id ?? '-'} ${rep.experiment.used}/${rep.experiment.max}` : ''}`,
    `- 작업 현황: ${[...byState].map(([k, v]) => `${k} ${v}`).join(', ') || '없음'}`,
    `- 다음 추천: ${rep.recommendation.taskId ?? '없음'} — ${rep.recommendation.why}`,
  ];
  if (rep.stalls.length) {
    lines.push('', '## 정체', '', '| 작업 | 상태 | 경과(시간) | 원인 | 담당 | 조치 |', '| --- | --- | --- | --- | --- | --- |');
    const cell = (x: string) => x.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
    for (const s of rep.stalls) lines.push(`| ${s.taskId} | ${s.state} | ${s.hours ?? '-'} | ${cell(s.cause)} | ${s.owner} | ${cell(s.action)} |`);
  }
  if (inWin.length) {
    lines.push('', '## 기록', '');
    for (const e of inWin) lines.push(`- ${e.at} ${KIND_KO[e.kind]} ${e.taskId}${e.pr ? ` #${e.pr}` : ''}${e.sha ? ` ${e.sha.slice(0, 7)}` : ''}`);
  }
  lines.push('', '## 의존 관계', '', '```mermaid', rep.graph, '```');
  return lines.join('\n') + '\n';
}

/**
 * `.harness/status.json` (schema 1) — the small summary the extension dashboard polls via the public
 * contents API. Only ids, states, numbers and times: no titles, bodies, logs, tokens or user data.
 */
export type StatusTaskState = 'queued' | 'running' | 'awaiting_review' | 'awaiting_merge' | 'done' | 'failed' | 'blocked' | 'unknown';
export interface HarnessStatusFile {
  schema: 1;
  source: 'github';
  updatedAt: string;
  mode: 'stopped' | 'dry_run' | 'live';
  run: RunState;
  experiment: { id: string; expiresAt: string | null; maxDispatches: number; used: number; state: string } | null;
  tasks: { id: string; state: StatusTaskState; pr: number | null; dependsOn: string[]; updatedAt: string | null }[];
  budget: { dayLimit: number; usedToday: number; windowResetAt: string | null };
  stalls: { taskId: string; reason: string; since: string | null; owner: StallOwner }[];
  next: string | null;
}

const STATUS_STATE: Record<HarnessTaskState, StatusTaskState> = {
  pending: 'queued', ready: 'queued', awaiting_approval: 'blocked', blocked: 'blocked',
  running: 'running', verifying: 'running', needs_fix: 'running', reviewing: 'awaiting_review',
  awaiting_merge: 'awaiting_merge', completed: 'done', failed: 'failed', unknown: 'unknown',
};
const AI_KINDS = new Set<TimelineKind>(['claimed', 'pr_opened', 'fix_dispatched', 'review_dispatched']);

export function toStatusFile(rep: HarnessReport): HarnessStatusFile {
  const now = Date.parse(rep.generatedAt);
  const inDay = rep.timeline.filter((e) => AI_KINDS.has(e.kind) && Date.parse(e.at) > now - 24 * H).map((e) => Date.parse(e.at));
  // `usedToday` is the scheduler's rolling-24h count; the window frees one run when the oldest leaves it.
  const windowResetAt = rep.budget.usedLast24h > 0 && inDay.length ? new Date(Math.min(...inDay) + 24 * H).toISOString() : null;
  // `live` only when AI runs can actually start; without a valid approval nothing runs → `stopped` (see `run` for why).
  const mode: HarnessStatusFile['mode'] = rep.run.state === 'live' ? 'live' : rep.run.state === 'dry_run' ? 'dry_run' : 'stopped';
  const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 197)}...` : s);
  return {
    schema: 1,
    source: 'github',
    updatedAt: rep.generatedAt,
    mode,
    run: rep.run.state,
    experiment: rep.experiment?.id
      ? { id: rep.experiment.id, expiresAt: rep.experiment.expiresAt, maxDispatches: rep.experiment.max, used: rep.experiment.used, state: rep.experiment.state }
      : null,
    tasks: rep.tasks.slice(0, 50).map((t) => ({ id: t.id, state: STATUS_STATE[t.state], pr: t.pr, dependsOn: t.deps, updatedAt: t.lastEventAt })),
    budget: { dayLimit: rep.budget.dailyCap, usedToday: rep.budget.usedLast24h, windowResetAt },
    stalls: rep.stalls.slice(0, 50).map((s) => ({ taskId: s.taskId, reason: clip(s.cause), since: s.since, owner: s.owner })),
    next: rep.recommendation.taskId,
  };
}

/** The status content that matters for change detection (everything except `updatedAt`). */
export function statusFingerprint(s: HarnessStatusFile): string {
  const { updatedAt: _ignored, ...rest } = s;
  return JSON.stringify(rest);
}
