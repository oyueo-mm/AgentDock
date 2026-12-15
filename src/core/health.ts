import type { SessionRecord } from './types';

/** Last time any Claude Code page reported in, and last time one could see the sidebar project list. */
export interface WatchInfo { pageAt: number; sidebarAt: number }

export interface HealthHint {
  id: 'no-tab' | 'no-sidebar' | 'unknown' | 'long-run';
  level: 'warn' | 'info';
  text: string;
  sessionKey?: string;
}

/** Background tabs may send heartbeats only once a minute (Chrome timer throttling): allow 3. */
export const WATCH_STALE_MS = 3 * 60_000;
export const LONG_RUN_MS = 60 * 60_000;

const mins = (ms: number) => Math.round(ms / 60_000);

/**
 * Plain hints about why alerts might not arrive. Never changes a session's state: it only reads.
 * Order: the most fundamental problem first (no page = nothing is watched at all).
 */
export function healthHints(watch: WatchInfo | undefined, sessions: SessionRecord[], now: number, label: (s: SessionRecord) => string = (s) => s.label): HealthHint[] {
  const out: HealthHint[] = [];
  const pageFresh = !!watch && now - watch.pageAt <= WATCH_STALE_MS;
  if (!pageFresh) {
    out.push({ id: 'no-tab', level: 'warn', text: '응답하는 Claude Code 탭이 없어 감지가 멈춰 있습니다. 탭이 열려 있다면 새로 고침하고(절전된 탭은 감지하지 않음), 없다면 claude.ai/code 탭을 하나 열어 두세요(최소화해도 됩니다).' });
    return out; // everything else follows from this
  }
  if (!watch || now - watch.sidebarAt > WATCH_STALE_MS) {
    out.push({ id: 'no-sidebar', level: 'info', text: '사이드바의 프로젝트 목록을 읽지 못하고 있어 다른 프로젝트는 감시되지 않습니다. 사이드바가 닫혀 있다면 펼쳐 두세요(탭 하나로 모든 프로젝트 감시).' });
  }
  const unknown = sessions.filter((s) => s.state === 'unknown');
  if (unknown.length) {
    out.push({ id: 'unknown', level: 'info', text: `상태를 확인할 수 없는 항목 ${unknown.length}개: 해당 프로젝트 탭을 한 번 열면 다시 맞춥니다. 확인 불가는 완료로 처리하지 않습니다.` });
  }
  const long = sessions
    .filter((s) => s.state === 'working' && now - s.stateSince > LONG_RUN_MS)
    .sort((a, b) => a.stateSince - b.stateSince)
    .slice(0, 3);
  for (const s of long) {
    out.push({ id: 'long-run', level: 'info', sessionKey: s.sessionKey, text: `'${label(s)}' 작업 중 ${mins(now - s.stateSince)}분째: 멈추거나 승인을 기다리는지 한 번 확인해 보세요.` });
  }
  return out;
}
