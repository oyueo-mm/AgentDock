/**
 * Multi-project overview: one read-only table of every repository's harness state and budget.
 * All repositories share one subscription, so the sum of the daily caps of repositories that can
 * actually run is checked against the account budget the user set. Nothing here changes any repo
 * or approval: raising a cap or approving an experiment stays a per-repo, user-merged PR.
 */
import { validateConfig } from './policy.js';
import { schedule } from './scheduler.js';
import { validateQueueFile } from './validate.js';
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
  dailyCap: number;
  maxActive: number;
  autoMerge: string;
  experiment?: ExperimentStatus;
  tasks?: Partial<Record<HarnessTaskState, number>>;
  problems: string[];
}

export interface FleetSummary {
  rows: FleetRow[];
  /** Sum of daily caps of repos that can dispatch now. */
  runnableDailyCap: number;
  /** Sum of daily caps of every installed repo (what would be used if all were approved). */
  installedDailyCap: number;
  accountDailyBudget: number;
  problems: string[];
}

export function summarizeFleet(repos: FleetRepo[], accountDailyBudget: number): FleetSummary {
  const rows = repos.map(row);
  const runnableDailyCap = rows.filter((r) => r.canDispatch).reduce((n, r) => n + r.dailyCap, 0);
  const installedDailyCap = rows.reduce((n, r) => n + r.dailyCap, 0);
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
  const out: FleetRow = {
    ...base,
    dailyCap: cfg.maxDispatchPerDay,
    maxActive: cfg.maxActiveTasks,
    autoMerge:
      cfg.automation === 'autonomous' && (cfg.autoMergeKinds ?? []).length > 0
        ? `${(cfg.autoMergeKinds ?? []).join('/')} (${cfg.autoMergeRisks.join('/')})`
        : 'off',
    problems: [...validateConfig(cfg).map((m) => `config: ${m}`)],
  };
  if (!r.queue) out.problems.push('queue.json missing');
  else out.problems.push(...validateQueueFile(r.queue, cfg).map((m) => `queue: ${m}`));

  if (r.queue && r.facts) {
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
    const exp = r.experiment ? `${r.experiment.id ?? '-'} ${r.experiment.state} ${r.experiment.used}/${r.experiment.max}` : '-';
    const tasks = r.tasks ? Object.entries(r.tasks).map(([k, v]) => `${k} ${v}`).join(', ') : '-';
    lines.push(`| ${r.repo} | ${RUN_LABEL[r.run]} | ${r.dailyCap} | ${r.maxActive} | ${r.autoMerge} | ${exp} | ${tasks} |`);
  }
  lines.push('', `실행 가능한 저장소의 하루 상한 합계: ${s.runnableDailyCap} / 계정 예산 ${s.accountDailyBudget} (설치된 전체 합계 ${s.installedDailyCap})`);
  if (s.problems.length) lines.push('', '문제:', ...s.problems.map((p) => `- ${p}`));
  return lines.join('\n') + '\n';
}
