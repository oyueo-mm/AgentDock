import type { ProjectSignalState } from './project-signal';
import type { AlertRecord, DetectorDiagnostics, SessionRecord, Settings } from './types';

/**
 * "This alert was wrong" / "I missed an alert" reports. Everything here stays on the device; the
 * user copies the text and decides where to paste it. Built only from rule ids, signal kinds,
 * counts and relative times: no project/thread names, URLs, session keys or page text.
 */
export type FeedbackKind = 'nothing-to-do' | 'wrong-state' | 'wrong-target' | 'duplicate' | 'missed';

export const FEEDBACK_LABEL: Record<FeedbackKind, string> = {
  'nothing-to-do': '할 일 없음',
  'wrong-state': '상태가 틀림',
  'wrong-target': '다른 스레드로 이동',
  duplicate: '중복 알림',
  missed: '알림을 놓침',
};

export interface Feedback {
  kind: FeedbackKind;
  at: number;
}

function kindOf(key: string): 'thread' | 'project' | 'session' | 'other' {
  if (key.includes('?thread=')) return 'thread';
  if (key.includes('/code/project/')) return 'project';
  if (key.includes('session_')) return 'session';
  return 'other';
}

const secs = (now: number, t: number | undefined) => (t === undefined ? null : Math.round((now - t) / 1000));

/** Reason strings are produced by the extension itself, but keep only the safe vocabulary anyway. */
function safeReason(r: string | undefined): string | null {
  if (!r) return null;
  return r.replace(/https?:\/\/\S+/g, '[url]').replace(/claude-code-web:\S+/g, '[key]').slice(0, 120);
}

export interface ReportInput {
  version: string;
  now: number;
  kind: FeedbackKind;
  alert?: AlertRecord;
  session?: SessionRecord;
  signal?: ProjectSignalState;
  /** Alerts of the same session around this one (for duplicates/misses). */
  related: AlertRecord[];
  diag: DetectorDiagnostics[];
  settings: Settings;
}

export function buildReport(i: ReportInput): string {
  const r = {
    report: 'agentdock-alert-feedback/v1',
    version: i.version,
    feedback: i.kind,
    target: i.alert ? kindOf(i.alert.sessionKey) : i.session ? kindOf(i.session.sessionKey) : null,
    alert: i.alert && {
      state: i.alert.state,
      ageSec: secs(i.now, i.alert.at),
      reason: safeReason(i.alert.reason),
      hadThreadTarget: !!i.alert.targetUrl,
      suppressed: i.alert.suppressed ?? null,
      renotifyCount: i.alert.renotifyCount,
      read: i.alert.read,
    },
    session: i.session && {
      state: i.session.state,
      evidence: safeReason(i.session.evidence),
      source: i.session.source,
      confidence: i.session.confidence,
      stateAgeSec: secs(i.now, i.session.stateSince),
      lastSeenSec: secs(i.now, i.session.lastSeenAt),
    },
    signal: i.signal && {
      last: i.signal.last,
      waitingAnnounced: i.signal.waitingAnnounced,
      unreadAnnounced: i.signal.unreadAnnounced,
      lastAgeSec: secs(i.now, i.signal.lastAt),
      reporters: Object.values(i.signal.reporters ?? {}).map((x) => ({ kind: x.kind, ageSec: secs(i.now, x.at) })),
    },
    nearby: i.related.slice(-10).map((a) => ({ state: a.state, ageSec: secs(i.now, a.at), reason: safeReason(a.reason), suppressed: a.suppressed ?? null })),
    tabs: i.diag.map((d) => ({
      rules: d.rules,
      derived: d.derived,
      scope: d.scope ?? null,
      pageDetector: d.pageDetector,
      hook: d.notificationHookInstalled,
      pageNotifications: d.pageNotificationsSeen,
      unclassifiedNotifications: d.unclassifiedNotifications ?? 0,
      permission: d.notificationPermission,
      sidebarEntries: d.sidebarEntries,
      sidebarStates: d.sidebarStates,
    })),
    settings: {
      completionConfirmMs: i.settings.completionConfirmMs,
      minWorkingMsForCompletion: i.settings.minWorkingMsForCompletion,
      renotifyMinutes: i.settings.renotifyMinutes,
      skipWhenViewing: i.settings.skipWhenViewing,
      notifyOn: i.settings.notifyOn,
    },
  };
  return JSON.stringify(r, null, 1);
}
