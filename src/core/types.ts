/** Session states (spec §7). `unknown` is used whenever we cannot be sure. */
export type SessionState =
  | 'working'
  | 'needs_approval'
  | 'needs_input'
  | 'completed'
  | 'error'
  | 'idle'
  | 'limit_reached'
  | 'disconnected'
  | 'unknown';

export type Confidence = 'high' | 'medium' | 'low';

/** Where an observation came from. Never contains page/conversation text. */
export type SignalSource =
  | 'page-notification' // claude.ai itself fired a web Notification
  | 'dom-rule' // a DOM rule matched (rule id recorded)
  | 'title' // document.title changed
  | 'lifecycle'; // tab closed / discarded / heartbeat lost / page loaded

export interface Observation {
  state: SessionState;
  source: SignalSource;
  confidence: Confidence;
  /** Rule id or short machine-readable reason, e.g. "stop-button-visible". */
  evidence: string;
  at: number;
}

export interface SessionRecord {
  /** Stable id derived from the session URL, e.g. "claude-code-web:session_abc". */
  sessionKey: string;
  adapter: 'claude-code-web';
  url: string;
  /** Last known tab; may be stale after restart. */
  tabId?: number;
  windowId?: number;
  label: string;
  state: SessionState;
  confidence: Confidence;
  evidence: string;
  source: SignalSource;
  stateSince: number;
  lastSeenAt: number;
  /** User saw the alert (clicked/opened). Not the same as resolved (spec §8). */
  acknowledged: boolean;
}

export interface AlertRecord {
  id: string;
  sessionKey: string;
  state: SessionState;
  at: number;
  label: string;
  read: boolean;
  renotifyCount: number;
}

export interface Settings {
  enabled: boolean;
  volume: number; // 0..1
  soundEnabled: boolean;
  renotifyMinutes: number; // 0 = off
  doNotDisturb: boolean;
  /** Ignore completions that follow very short working periods (ms). */
  minWorkingMsForCompletion: number;
  notifyOn: Record<'completed' | 'needs_approval' | 'needs_input' | 'error' | 'limit_reached', boolean>;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  volume: 0.6,
  soundEnabled: true,
  renotifyMinutes: 3,
  doNotDisturb: false,
  minWorkingMsForCompletion: 3000,
  notifyOn: { completed: true, needs_approval: true, needs_input: true, error: true, limit_reached: true },
};

/** Messages content script -> service worker. */
export type ContentMessage =
  | { type: 'observation'; url: string; title: string; obs: Observation }
  | { type: 'heartbeat'; url: string; title: string; diag: DetectorDiagnostics };

export interface DetectorDiagnostics {
  /** rule id -> currently matching? */
  rules: Record<string, boolean>;
  derived: SessionState;
  notificationHookInstalled: boolean;
  pageNotificationsSeen: number;
  notificationPermission: string;
  url: string;
}

export const ATTENTION_STATES: SessionState[] = ['needs_approval', 'needs_input', 'error', 'limit_reached'];
