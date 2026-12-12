import type { Decision, HarnessConfig, Queue } from './types.js';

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
  const body = {
    harness: 1,
    repo,
    baseBranch: cfg.baseBranch,
    action: decision.action,
    branch: decision.branch,
    ...(decision.action === 'fix'
      ? { pr: decision.pr, headSha: decision.headSha, failingChecks: decision.failingChecks, round: decision.round }
      : { attempt: decision.attempt }),
    task: {
      id: task.id,
      title: task.title,
      goal: task.goal,
      acceptance: task.acceptance,
      requiredChecks: task.requiredChecks,
      risk: task.risk,
      resources: task.resources,
    },
    autoMergeAllowed: cfg.automation === 'autonomous' && cfg.autoMergeRisks.includes(task.risk),
  };
  return ['HARNESS_TASK', '```json', JSON.stringify(body, null, 2), '```'].join('\n');
}

export function renderSummary(
  result: { decision: Decision; statuses: { id: string; state: string; reason: string }[]; notices: string[]; dispatchesLast24h: number },
  live: boolean,
): string {
  const d = result.decision;
  const head =
    d.action === 'none'
      ? `**결정: 실행 없음** — ${d.reason}`
      : d.action === 'start'
        ? `**결정: 시작** \`${d.taskId}\` → 브랜치 \`${d.branch}\``
        : d.action === 'merge'
          ? `**결정: 병합** \`${d.taskId}\` PR #${d.pr} @ \`${d.headSha.slice(0, 7)}\``
          : `**결정: 수정** \`${d.taskId}\` PR #${d.pr} (라운드 ${d.round}, 실패: ${d.failingChecks.join(', ')})`;
  const rows = result.statuses.map((s) => `| \`${s.id}\` | ${s.state} | ${s.reason.replaceAll('|', '\\|')} |`);
  return [
    `## Harness ${live ? 'LIVE' : 'Dry Run'}`,
    head,
    `최근 24시간 디스패치: ${result.dispatchesLast24h}`,
    '',
    '| 작업 | 상태 | 근거 |',
    '| --- | --- | --- |',
    ...rows,
    ...(result.notices.length ? ['', '### 확인 필요', ...result.notices.map((n) => `- ${n}`)] : []),
  ].join('\n');
}
