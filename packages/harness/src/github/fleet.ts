/**
 * Multi-project overview: one read-only table of every repository's harness state and budget.
 * All repositories share one subscription, so the sum of the daily caps of repositories that can
 * actually run is checked against the account budget the user set. Nothing here changes any repo
 * or approval: raising a cap or approving an experiment stays a per-repo, user-merged PR.
 */
import { validateConfig } from './policy.js';
import { schedule } from './scheduler.js';
import { validateExperimentFile, validateQueueFile } from './validate.js';
import type { Experiment, ExperimentStatus, GitHubFacts, HarnessConfig, HarnessTaskState, Queue } from './types.js';

export interface FleetRepo {
  repo: string;
  /** null → harness not installed in that repo. */
  cfg: HarnessConfig | null;
  queue: Queue | null;
  experiment: Experiment | null;
  stop: boolean;
  /** Repository variable HARNESS_LIVE as last seen; unknown → undefined. */
  liveVar?: boolean;
  /** Collected GitHub facts, when available (otherwise task/experiment progress is not shown). */
  facts?: GitHubFacts;
}

export type FleetRun =
  | 'not_installed'
  | 'stopped'
  | 'disabled'
  | 'dry_run'
  | 'live_var_off'
  | 'not_approved'
  | 'approval_ended'
  | 'live';

export interface FleetRow {
  repo: string;
  run: FleetRun;
  /** Can this repo start AI runs right now (subject to its caps)? */
  canDispatch: boolean;
  /** null = no daily limit (the user chose so). */
  dailyCap: number | null;
  maxActive: number;
  autoMerge: string;
  experiment?: ExperimentStatus;
  tasks?: Partial<Record<HarnessTaskState, number>>;
  problems: string[];
}

export interface FleetSummary {
  rows: FleetRow[];
  /** Sum of daily caps of repos that can dispatch now. Repos without a limit are listed, not summed. */
  runnableDailyCap: number;
  /** Sum of daily caps of every installed repo (what would be used if all were approved). */
  installedDailyCap: number;
  accountDailyBudget: number;
  problems: string[];
}

export function summarizeFleet(repos: FleetRepo[], accountDailyBudget: number): FleetSummary {
  const rows = repos.map(row);
  const runnableDailyCap = rows.filter((r) => r.canDispatch).reduce((n, r) => n + (r.dailyCap ?? 0), 0);
  const installedDailyCap = rows.reduce((n, r) => n + (r.dailyCap ?? 0), 0);
  const problems: string[] = [];
  const names = new Set<string>();
  for (const r of rows) {
    if (names.has(r.repo)) problems.push(`${r.repo}: listed twice`);
    names.add(r.repo);
    for (const p of r.problems) problems.push(`${r.repo}: ${p}`);
  }
  if (runnableDailyCap > accountDailyBudget) {
    problems.push(`runnable repos allow ${runnableDailyCap} AI runs/day, above the account budget ${accountDailyBudget}; lower a repo's maxDispatchPerDay or stop one`);
  }
  return { rows, runnableDailyCap, installedDailyCap, accountDailyBudget, problems };
}

function row(r: FleetRepo): FleetRow {
  const base: FleetRow = { repo: r.repo, run: 'not_installed', canDispatch: false, dailyCap: 0, maxActive: 0, autoMerge: '-', problems: [] };
  if (!r.cfg) return base;
  const cfg = r.cfg;
  const cfgErrors = validateConfig(cfg).map((m) => `config: ${m}`);
  const kinds = Array.isArray(cfg.autoMergeKinds) ? cfg.autoMergeKinds : [];
  const risks = Array.isArray(cfg.autoMergeRisks) ? cfg.autoMergeRisks : [];
  const out: FleetRow = {
    ...base,
    // A malformed cap is shown as the hard maximum so the budget check errs high.
    dailyCap: cfg.maxDispatchPerDay === null || Number.isInteger(cfg.maxDispatchPerDay) ? cfg.maxDispatchPerDay : 4,
    maxActive: Number.isInteger(cfg.maxActiveTasks) ? cfg.maxActiveTasks : 2,
    autoMerge: cfg.automation === 'autonomous' && kinds.length > 0 ? `${kinds.join('/')} (${risks.join('/')})` : 'off',
    problems: cfgErrors,
  };
  if (!r.queue) out.problems.push('queue.json missing');
  else out.problems.push(...validateQueueFile(r.queue, cfg).map((m) => `queue: ${m}`));
  if (r.experiment && r.queue) out.problems.push(...validateExperimentFile(r.experiment, r.queue).map((m) => `experiment: ${m}`));

  // Only simulate on valid policy files: the scheduler throws on a malformed queue.
  if (r.queue && r.facts && out.problems.length === 0) {
    const res = schedule(r.queue, cfg, r.facts, r.experiment);
    out.experiment = res.experiment;
    out.tasks = {};
    for (const s of res.statuses) out.tasks[s.state] = (out.tasks[s.state] ?? 0) + 1;
  }

  if (r.stop) out.run = 'stopped';
  else if (!cfg.enabled) out.run = 'disabled';
  else if (cfg.mode !== 'live') out.run = 'dry_run';
  else if (r.liveVar === false) out.run = 'live_var_off';
  else if (!r.experiment) out.run = 'not_approved';
  else if (out.experiment && out.experiment.state !== 'active') out.run = 'approval_ended';
  else out.run = 'live';
  // Unknown live variable or unknown experiment progress counts as runnable: the budget check errs high.
  out.canDispatch = out.run === 'live' && out.problems.length === 0;
  if (out.run === 'live' && out.problems.length) out.problems.push('would run but its policy files are invalid (the scheduler refuses)');
  return out;
}

const RUN_LABEL: Record<FleetRun, string> = {
  not_installed: '미설치',
  stopped: '정지(STOP)',
  disabled: '꺼짐(config)',
  dry_run: 'Dry Run',
  live_var_off: 'live, HARNESS_LIVE 꺼짐',
  not_approved: 'live, 승인 없음',
  approval_ended: 'live, 승인 종료',
  live: '실행 가능',
};

export function renderFleet(s: FleetSummary): string {
  const lines = [
    '| 저장소 | 상태 | 하루 | 동시 | 자동 병합 | 실험 | 작업 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of s.rows) {
    const exp = r.experiment ? `${r.experiment.id ?? '-'} ${r.experiment.state} ${r.experiment.used}/${r.experiment.max ?? '제한 없음'}` : '-';
    const tasks = r.tasks ? Object.entries(r.tasks).map(([k, v]) => `${k} ${v}`).join(', ') : '-';
    lines.push(`| ${r.repo} | ${RUN_LABEL[r.run]} | ${r.dailyCap ?? '제한 없음'} | ${r.maxActive} | ${r.autoMerge} | ${exp} | ${tasks} |`);
  }
  lines.push('', `실행 가능한 저장소의 하루 상한 합계: ${s.runnableDailyCap} / 계정 예산 ${s.accountDailyBudget} (설치된 전체 합계 ${s.installedDailyCap})`);
  const unlimited = s.rows.filter((r) => r.canDispatch && r.dailyCap === null).map((r) => r.repo);
  if (unlimited.length) lines.push(`하루 제한 없는 저장소(합계에서 제외): ${unlimited.join(', ')}`);
  if (s.problems.length) lines.push('', '문제:', ...s.problems.map((p) => `- ${p}`));
  return lines.join('\n') + '\n';
}
