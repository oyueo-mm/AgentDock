import type { NotifyState } from './reducer';

/**
 * Event identity for sidebar (background project) signals.
 *
 * Observed on claude.ai/code (2026-12-12, Claude in Chrome): a project's sidebar
 * label flips between "실행 중" and no status many times an hour when its threads
 * are woken by PR/CI events and go back to sleep without writing anything to the
 * user. Treating "running ended" as "completed", or every reappearance of
 * "N개 스레드가 내 응답을 기다리고 있습니다" as a new request, produced most of the
 * false/repeated alerts. So an alert is raised only for a *new generation* of a signal:
 *  - waiting: the waiting-thread count rose above the count already announced;
 *  - unread:  a new unread episode began (the user had read the project in between);
 *  - running ending on its own is never an alert.
 * The state is persisted in the service worker, so reloads, extra tabs, reconnects
 * and extension updates replay nothing.
 */
export type SidebarSignal =
  | { kind: 'running' }
  | { kind: 'waiting'; count: number }
  | { kind: 'unread' }
  | { kind: 'none' };

export interface ProjectSignalState {
  /** Waiting-thread count already announced (or acknowledged by a decrease). */
  waitingAnnounced: number;
  /** The current unread episode was already announced. */
  unreadAnnounced: boolean;
  /** Page time of the newest applied signal; older ones are stale and ignored. */
  lastAt: number;
  last: SidebarSignal['kind'];
}

export const EMPTY_SIGNAL_STATE: ProjectSignalState = { waitingAnnounced: 0, unreadAnnounced: false, lastAt: 0, last: 'none' };

export interface SignalResult {
  next: ProjectSignalState;
  /** Applied (not stale). */
  applied: boolean;
  alert: { state: NotifyState; eventId: string; reason: string } | null;
}

export function applySidebarSignal(prev: ProjectSignalState | undefined, sig: SidebarSignal, at: number): SignalResult {
  const p = prev ?? EMPTY_SIGNAL_STATE;
  if (at < p.lastAt) return { next: p, applied: false, alert: null };
  const next: ProjectSignalState = { ...p, lastAt: at, last: sig.kind };
  let alert: SignalResult['alert'] = null;
  switch (sig.kind) {
    case 'running':
      break; // says nothing about what is waiting (it hides the other labels)
    case 'waiting':
      if (sig.count > p.waitingAnnounced) {
        alert = { state: 'needs_input', eventId: `waiting:${sig.count}`, reason: `응답 대기 스레드 ${p.waitingAnnounced}→${sig.count}개` };
      }
      // A decrease means the user answered some; a later rise is a new request.
      next.waitingAnnounced = sig.count;
      break;
    case 'unread':
      if (!p.unreadAnnounced) alert = { state: 'completed', eventId: `unread:${at}`, reason: '읽지 않은 새 응답' };
      next.unreadAnnounced = true;
      break;
    case 'none':
      // Nothing running, waiting or unread: the user has caught up with this project.
      next.waitingAnnounced = 0;
      next.unreadAnnounced = false;
      break;
  }
  return { next, applied: true, alert };
}

/** Session state shown in the panel for a sidebar signal. */
export function stateForSignal(sig: SidebarSignal): 'working' | 'needs_input' | 'completed' | 'idle' {
  return sig.kind === 'running' ? 'working' : sig.kind === 'waiting' ? 'needs_input' : sig.kind === 'unread' ? 'completed' : 'idle';
}
