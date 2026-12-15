import { projectKeyOf } from '../core/alert-policy';
import { MAX_TILES } from '../core/layout';
import type { SessionRecord, SessionState } from '../core/types';

const RANK: Partial<Record<SessionState, number>> = { needs_approval: 0, needs_input: 0, error: 1, limit_reached: 1, working: 2, completed: 3, idle: 4 };

/** Projects worth looking at side by side: waiting ones first, then working, then most recently seen. */
export function pickForTiling(sessions: SessionRecord[]): string[] {
  const best = new Map<string, SessionRecord>();
  for (const s of sessions) {
    if (s.state === 'disconnected' || !s.url) continue;
    const k = projectKeyOf(s.sessionKey);
    const cur = best.get(k);
    // Prefer the project page itself for the URL; its state already reflects all threads.
    if (!cur || (s.sessionKey === k && cur.sessionKey !== k)) best.set(k, s);
  }
  return [...best.values()]
    .sort((a, b) => (RANK[a.state] ?? 5) - (RANK[b.state] ?? 5) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
    .slice(0, MAX_TILES)
    .map((s) => s.url);
}

/** Ask the service worker to tile; the panel supplies the screen it is on. */
export async function tile(urls: string[]): Promise<string> {
  const sc = window.screen as Screen & { availLeft?: number; availTop?: number };
  const area = { left: sc.availLeft ?? 0, top: sc.availTop ?? 0, width: sc.availWidth, height: sc.availHeight };
  const r = (await chrome.runtime.sendMessage({ type: 'panel:tile', urls: urls.slice(0, MAX_TILES), area })) as { tiled?: number; opened?: number; unplaced?: number; error?: string };
  if (r?.error === 'screen') return '화면 크기를 알 수 없어 배치하지 못했습니다.';
  if (r?.error === 'empty') return '나란히 놓을 Claude 페이지가 없습니다.';
  if (r?.error) return `배치하지 못했습니다: ${r.error.slice(0, 80)}`;
  return `${r.tiled}개 창을 나란히 놓았습니다${r.opened ? ` (새로 연 페이지 ${r.opened}개)` : ''}. 탭은 새로 고치지 않았습니다.${r.unplaced ? ` ${r.unplaced}개는 화면 밖이라 크기를 맞추지 못했습니다.` : ''}`;
}
