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
  /** Last signal per reporting tab, so one lagging tab can't declare the project caught up. */
  reporters?: Record<string, { kind: SidebarSignal['kind']; at: number }>;
  /** When the waiting count last went down (the sidebar already reflected an answer). */
  lastDecreaseAt?: number;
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

/** Reporters older than this no longer count (tab closed, navigated, frozen). */
export const REPORTER_TTL_MS = 2 * 60_000;

export interface SignalOptions {
  /** Which tab reported it. */
  reporter?: string;
  /** The reporter is the tab the user is looking at: its "no status" wins over other tabs. */
  authoritative?: boolean;
  /** Treat a first sighting as a baseline (shortly after install/update) instead of a new event. */
  baselineFirstSighting?: boolean;
}

export function applySidebarSignal(prev: ProjectSignalState | undefined, sig: SidebarSignal, at: number, opts: SignalOptions = {}): SignalResult {
  const reporter = opts.reporter ?? 'default';
  if (!prev && opts.baselineFirstSighting !== false) {
    // First sighting (fresh install, update from a version without generations, new device):
    // take what is already there as the baseline instead of replaying it as new alerts.
    const base: ProjectSignalState = {
      waitingAnnounced: sig.kind === 'waiting' ? sig.count : 0,
      unreadAnnounced: sig.kind === 'unread',
      lastAt: at,
      last: sig.kind,
      reporters: { [reporter]: { kind: sig.kind, at } },
    };
    return { next: base, applied: true, alert: null };
  }
  const p = prev ?? { ...EMPTY_SIGNAL_STATE };
  if (at < p.lastAt) return { next: p, applied: false, alert: null };
  const reporters: NonNullable<ProjectSignalState['reporters']> = {};
  for (const [k, v] of Object.entries(p.reporters ?? {})) if (at - v.at <= REPORTER_TTL_MS) reporters[k] = v;
  reporters[reporter] = { kind: sig.kind, at };
  const next: ProjectSignalState = { ...p, lastAt: at, last: sig.kind, reporters };
  let alert: SignalResult['alert'] = null;
  switch (sig.kind) {
    case 'running':
      break; // says nothing about what is waiting (it hides the other labels)
    case 'waiting':
      if (sig.count > p.waitingAnnounced) {
        alert = { state: 'needs_input', eventId: `waiting:${sig.count}`, reason: `응답 대기 스레드 ${p.waitingAnnounced}→${sig.count}개` };
      }
      // A decrease means the user answered some; a later rise is a new request.
      if (sig.count < p.waitingAnnounced) next.lastDecreaseAt = at;
      next.waitingAnnounced = sig.count;
      break;
    case 'unread':
      if (!p.unreadAnnounced) alert = { state: 'completed', eventId: `unread:${at}`, reason: '읽지 않은 새 응답' };
      next.unreadAnnounced = true;
      break;
    case 'none': {
      // Nothing running, waiting or unread: the user has caught up with this project, unless another
      // live tab still shows waiting/unread (a lagging sidebar must not reset the generation).
      const contradicted = !opts.authoritative && Object.entries(reporters).some(([k, v]) => k !== reporter && (v.kind === 'waiting' || v.kind === 'unread'));
      if (!contradicted) {
        next.waitingAnnounced = 0;
        next.unreadAnnounced = false;
      }
      break;
    }
  }
  return { next, applied: true, alert };
}

/**
 * The user sent something from a thread of this project (composer submit; never inferred from a run
 * starting, which background wakes also do). That thread's unread episode is over, and if it was
 * waiting, one waiting thread was answered, unless the sidebar already showed the count going down.
 */
export function acknowledgeSubmit(prev: ProjectSignalState | undefined, threadWasWaiting: boolean, at: number): ProjectSignalState | undefined {
  if (!prev) return prev;
  const recentlyDecreased = prev.lastDecreaseAt !== undefined && at - prev.lastDecreaseAt < 60_000;
  return {
    ...prev,
    unreadAnnounced: false,
    waitingAnnounced: threadWasWaiting && !recentlyDecreased ? Math.max(0, prev.waitingAnnounced - 1) : prev.waitingAnnounced,
  };
}

/**
 * The user opened the project from an alert or the panel. Ends the unread episode only when no live
 * tab still shows unread (other threads may still be unread; clearing would re-alert on next load).
 */
export function acknowledgeOpen(prev: ProjectSignalState | undefined, now: number): ProjectSignalState | undefined {
  if (!prev) return prev;
  const stillUnread = Object.values(prev.reporters ?? {}).some((r) => r.kind === 'unread' && now - r.at <= REPORTER_TTL_MS);
  return stillUnread ? prev : { ...prev, unreadAnnounced: false };
}

/** Heartbeats keep a reporter alive (diff only sends changes) without moving the event clock. */
export function refreshReporter(prev: ProjectSignalState | undefined, reporter: string, kind: SidebarSignal['kind'], now: number): ProjectSignalState | undefined {
  if (!prev) return prev;
  return { ...prev, reporters: { ...(prev.reporters ?? {}), [reporter]: { kind, at: now } } };
}

/** Session state shown in the panel for a sidebar signal. */
export function stateForSignal(sig: SidebarSignal): 'working' | 'needs_input' | 'completed' | 'idle' {
  return sig.kind === 'running' ? 'working' : sig.kind === 'waiting' ? 'needs_input' : sig.kind === 'unread' ? 'completed' : 'idle';
}
