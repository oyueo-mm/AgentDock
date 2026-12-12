import type { Observation, SessionRecord, SessionState, Settings } from './types';

export const NOTIFY_STATES = ['completed', 'needs_approval', 'needs_input', 'error', 'limit_reached'] as const;
export type NotifyState = (typeof NOTIFY_STATES)[number];

export function isNotifyState(s: SessionState): s is NotifyState {
  return (NOTIFY_STATES as readonly string[]).includes(s);
}

export interface ApplyResult {
  session: SessionRecord;
  changed: boolean;
  /** Set when a new alert should be raised. */
  alert: NotifyState | null;
}

export interface SessionMeta {
  sessionKey: string;
  url: string;
  title: string;
  tabId?: number;
  windowId?: number;
}

/** States after which the same alert may legitimately fire again. */
const RESETS_NOTIFIED: SessionState[] = ['working', 'idle'];

export function applyObservation(
  prev: SessionRecord | undefined,
  meta: SessionMeta,
  obs: Observation,
  settings: Settings,
  lastNotified: SessionState | null,
): ApplyResult & { lastNotified: SessionState | null } {
  const base: SessionRecord = prev ?? {
    sessionKey: meta.sessionKey,
    adapter: 'claude-code-web',
    url: meta.url,
    label: meta.title || meta.sessionKey,
    state: 'unknown',
    confidence: 'low',
    evidence: 'new',
    source: 'lifecycle',
    stateSince: obs.at,
    lastSeenAt: obs.at,
    acknowledged: true,
  };
  const session: SessionRecord = {
    ...base,
    url: meta.url,
    label: cleanTitle(meta.title) || base.label,
    tabId: meta.tabId ?? base.tabId,
    windowId: meta.windowId ?? base.windowId,
    lastSeenAt: Math.max(base.lastSeenAt, obs.at),
  };

  // "completed" stays until new work starts; an idle page after completion is the same thing,
  // and must not clear the dedupe marker (a late "completed" from another tab would re-alert).
  if (obs.alert === undefined && obs.state === 'idle' && session.state === 'completed') {
    return { session, changed: false, alert: null, lastNotified };
  }

  let notified = lastNotified;
  if (RESETS_NOTIFIED.includes(obs.state)) notified = null;

  const changed = session.state !== obs.state;
  if (changed) {
    session.state = obs.state;
    session.stateSince = obs.at;
    session.acknowledged = !isNotifyState(obs.state);
  }
  session.confidence = obs.confidence;
  session.evidence = obs.evidence;
  session.source = obs.source;

  let alert: NotifyState | null = null;
  if (obs.alert !== undefined) {
    // Decided upstream by event generation; settings still apply.
    if (obs.alert && obs.confidence !== 'low' && settings.enabled && settings.notifyOn[obs.alert]) {
      alert = obs.alert;
      notified = obs.alert;
    }
  } else if (
    isNotifyState(obs.state) &&
    obs.state !== notified &&
    obs.confidence !== 'low' &&
    settings.enabled &&
    settings.notifyOn[obs.state]
  ) {
    alert = obs.state;
    notified = obs.state;
  }
  return { session, changed, alert, lastNotified: notified };
}

/** claude.ai titles look like "Session name - Claude"; keep the useful part. */
export function cleanTitle(title: string): string {
  return title.replace(/\s*[|\-–—]\s*Claude(\s+Code)?\s*$/i, '').trim().slice(0, 80);
}

export const STATE_LABEL_KO: Record<SessionState, string> = {
  working: '작업 중',
  needs_approval: '승인 대기',
  needs_input: '응답 대기',
  completed: '완료',
  error: '오류',
  idle: '대기',
  limit_reached: '한도 도달',
  disconnected: '연결 끊김',
  unknown: '확인 불가',
};

/** Alerts in the same group describe the same event (thread page vs its project's sidebar entry). */
export function alertGroup(sessionKey: string, state: NotifyState): string {
  const project = sessionKey.replace(/\?thread=.*$/, '');
  const kind = state === 'completed' ? 'completed' : state === 'error' || state === 'limit_reached' ? 'problem' : 'attention';
  return `${project}|${kind}`;
}
