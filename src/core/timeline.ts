/**
 * Per-project timeline: Claude alerts (observed in the page) next to GitHub and harness events
 * (inferred from the public API). Each item says where it came from; inferred ones are marked so the
 * dashboard never presents a GitHub guess as the Claude session's real state.
 */
import { projectKeyOf } from './alert-policy';
import type { RepoCache } from './github';
import { TASK_LABEL } from './harness-status';
import type { AlertRecord } from './types';

export interface TimelineItem {
  at: number;
  source: 'claude' | 'github' | 'harness';
  text: string;
  level: 'bad' | 'wait' | 'ok' | 'info';
  /** true = inferred from GitHub, not observed in Claude. */
  inferred: boolean;
  url?: string;
}

const ALERT: Record<string, [string, TimelineItem['level']]> = {
  completed: ['완료', 'ok'], needs_approval: ['승인 요청', 'wait'], needs_input: ['응답 대기', 'wait'], error: ['오류', 'bad'], limit_reached: ['한도 도달', 'bad'],
};
const TASK_LEVEL: Record<string, TimelineItem['level']> = { failed: 'bad', blocked: 'bad', unknown: 'wait', awaiting_review: 'wait', awaiting_merge: 'wait', done: 'ok' };

export function projectTimeline(projectKey: string, src: { alerts: AlertRecord[]; repo?: RepoCache; limit?: number }): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const a of src.alerts) {
    if (projectKeyOf(a.sessionKey) !== projectKey) continue;
    const [what, level] = ALERT[a.state] ?? [a.state, 'info'];
    items.push({ at: a.at, source: 'claude', text: `${what} · ${a.label}`, level, inferred: false });
  }
  for (const e of src.repo?.events ?? []) items.push({ at: e.at, source: 'github', text: e.text, level: e.level, inferred: true, url: e.url });
  const h = src.repo?.data.hstatus;
  if (h) {
    for (const t of h.tasks) if (t.updatedAt) items.push({ at: t.updatedAt, source: 'harness', text: `작업 ${t.id}: ${TASK_LABEL[t.state]}${t.pr ? ` (PR #${t.pr})` : ''}`, level: TASK_LEVEL[t.state] ?? 'info', inferred: true });
    for (const s of h.stalls) if (s.since) items.push({ at: s.since, source: 'harness', text: `정체 ${s.taskId}: ${s.reason}`, level: 'bad', inferred: true });
  }
  return items.sort((x, y) => y.at - x.at).slice(0, src.limit ?? 40);
}
