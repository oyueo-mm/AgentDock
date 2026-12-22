import type { Decision, HarnessConfig, ModelChoice, Queue } from './types.js';
import { autoMergeEligible } from './scheduler.js';
import { resolveModel } from './models.js';

/**
 * Builds the `text` sent to the scheduled task's /fire endpoint.
 * The saved routine prompt (docs/harness/routine-prompt.md) tells the session to act
 * only on the JSON block below. Task text comes from queue.json on the base branch
 * (user-reviewed). Only check *names* from CI are included, never CI log text.
 */
export function buildFirePayload(decision: Decision, queue: Queue, cfg: HarnessConfig, repo: string): string | null {
  if (decision.action === 'none' || decision.action === 'merge') return null;
  const task = queue.tasks.find((t) => t.id === decision.taskId);
  if (!task) throw new Error(`unknown task ${decision.taskId}`);
  const model = resolveModel(decision, task, cfg);
  const body = {
    harness: 1,
    repo,
    baseBranch: cfg.baseBranch,
    action: decision.action,
    branch: decision.branch,
    ...(model ? { model } : {}),
    ...(decision.action === 'fix'
      ? { pr: decision.pr, headSha: decision.headSha, failingChecks: decision.failingChecks, round: decision.round }
      : decision.action === 'review'
        ? {
            pr: decision.pr,
            headSha: decision.headSha,
            reviewRefPass: `harness-review/${task.id}/${decision.headSha}-pass`,
            reviewRefFail: `harness-review/${task.id}/${decision.headSha}-fail`,
          }
        : { attempt: decision.attempt }),
    task: {
      id: task.id,
      title: task.title,
      goal: task.goal,
      acceptance: task.acceptance,
      requiredChecks: task.requiredChecks,
      risk: task.risk,
      resources: task.resources,
      kind: task.kind,
      allowedPaths: task.allowedPaths,
    },
    autoMergeAllowed: autoMergeEligible(task, cfg),
  };
  return ['HARNESS_TASK', '```json', JSON.stringify(body, null, 2), '```'].join('\n');
}

export function renderSummary(
  result: {
    decision: Decision;
    statuses: { id: string; state: string; reason: string }[];
    notices: string[];
    dispatchesLast24h: number;
    experiment?: { id: string | null; state: string; reason: string; used: number; max: number | null };
  },
  live: boolean,
  model: ModelChoice | null = null,
): string {
  const d = result.decision;
  const head =
    d.action === 'none'
      ? `**결정: 실행 없음** — ${d.reason}`
      : d.action === 'start'
        ? `**결정: 시작** \`${d.taskId}\` → 브랜치 \`${d.branch}\``
        : d.action === 'merge'
          ? `**결정: 병합** \`${d.taskId}\` PR #${d.pr} @ \`${d.headSha.slice(0, 7)}\``
          : d.action === 'review'
            ? `**결정: 독립 검증** \`${d.taskId}\` PR #${d.pr} @ \`${d.headSha.slice(0, 7)}\``
            : `**결정: 수정** \`${d.taskId}\` PR #${d.pr} (라운드 ${d.round}, 실패: ${d.failingChecks.join(', ')})`;
  const rows = result.statuses.map((s) => `| \`${s.id}\` | ${s.state} | ${s.reason.replaceAll('|', '\\|')} |`);
  return [
    `## Harness ${live ? 'LIVE' : 'Dry Run'}`,
    head,
    ...(model ? [`모델: \`${model.id}\` (등급 \`${model.tier}\`)`] : []),
    `최근 24시간 디스패치: ${result.dispatchesLast24h}`,
    ...(result.experiment
      ? [`실험: \`${result.experiment.id ?? '없음'}\` — **${result.experiment.state}** (${result.experiment.used}${result.experiment.max === null ? '회, 제한 없음' : `/${result.experiment.max}회`}) ${result.experiment.reason}`]
      : []),
    '',
    '| 작업 | 상태 | 근거 |',
    '| --- | --- | --- |',
    ...rows,
    ...(result.notices.length ? ['', '### 확인 필요', ...result.notices.map((n) => `- ${n}`)] : []),
  ].join('\n');
}
