import type { SidebarSignal } from './project-signal';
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
  /**
   * Set by the service worker when the alert decision was already made elsewhere
   * (sidebar signal generations): the alert state to raise, or null for none.
   * Undefined = the reducer decides (same-key dedupe).
   */
  alert?: 'completed' | 'needs_approval' | 'needs_input' | 'error' | 'limit_reached' | null;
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
  /** Why it fired (rule/signal, counts). Never page or conversation text. */
  reason?: string;
  /** Exact thread to open on click, when known. */
  targetUrl?: string;
  /** Recorded without a system notification because the user was already looking at it. */
  suppressed?: 'viewing';
  /** When the attention request ended (for response-time statistics); -1 = not counted. */
  resolvedAt?: number;
  /** The user reported this alert as wrong (kept locally, never sent). */
  feedback?: { kind: string; at: number };
}

export interface UsageSnapshot {
  /** Verbatim text of claude.ai's usage button. Not converted to tokens. */
  label: string;
  at: number;
}

export interface Settings {
  enabled: boolean;
  volume: number; // 0..1
  soundEnabled: boolean;
  renotifyMinutes: number; // 0 = off
  doNotDisturb: boolean;
  /** Alerts paused until this epoch ms (0 = not paused). Still recorded. */
  pausedUntil: number;
  /** Per project/session alert mode; threads inherit their project's. */
  alertModes: Record<string, 'all' | 'attention' | 'off'>;
  /** Ignore completions that follow very short working periods (ms). */
  minWorkingMsForCompletion: number;
  /** Idle must persist this long after work before it counts as completed (ms). */
  completionConfirmMs: number;
  notifyOn: Record<'completed' | 'needs_approval' | 'needs_input' | 'error' | 'limit_reached', boolean>;
  /** Skip the system notification/sound when the user is already looking at that thread/project. */
  skipWhenViewing: boolean;
  /** How many times an unresolved approval request is repeated (1..10). */
  renotifyMax: number;
  /** Focus mode: when non-empty, only these project keys raise system alerts/sounds (others are recorded). */
  focusKeys: string[];
  /** User-chosen display names, by project key. */
  projectNames: Record<string, string>;
  /** User-made project groups: project key -> group name. */
  projectGroups: Record<string, string>;
  /** Panel colours: follow the OS, or fixed light/dark. */
  theme: 'system' | 'light' | 'dark';
  /** Compact panel: one line per session, extra tools hidden (alerts unchanged). */
  compact: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  volume: 0.6,
  soundEnabled: true,
  renotifyMinutes: 3,
  doNotDisturb: false,
  pausedUntil: 0,
  alertModes: {},
  minWorkingMsForCompletion: 3000,
  completionConfirmMs: 3000,
  notifyOn: { completed: true, needs_approval: true, needs_input: true, error: true, limit_reached: true },
  skipWhenViewing: true,
  renotifyMax: 5,
  focusKeys: [],
  projectNames: {},
  projectGroups: {},
  theme: 'system',
  compact: false,
};

/** Messages content script -> service worker. */
export type ContentMessage =
  /** remote=true: the session is not the one shown in the sending tab (seen in the sidebar). */
  | { type: 'observation'; url: string; title: string; obs: Observation; remote?: boolean; signal?: SidebarSignal }
  /** The user submitted the thread/session composer (trusted event). Carries no text. */
  | { type: 'user-submit'; url: string }
  | {
      type: 'heartbeat'; url: string; title: string; diag: DetectorDiagnostics;
      remote: Array<{ url: string; name: string; state: SessionState; signal?: SidebarSignal }>;
      usage: string | null;
      /** Threads listed in the open project page's thread pane (names only, for alert labels/targets). */
      threads?: ThreadInfo[];
    };

export interface ThreadInfo {
  url: string;
  name: string;
  group: 'running' | 'waiting' | 'review' | 'idle' | 'other';
  unread: boolean;
}

export interface DetectorDiagnostics {
  /** rule id -> currently matching? */
  rules: Record<string, boolean>;
  derived: SessionState;
  notificationHookInstalled: boolean;
  pageNotificationsSeen: number;
  unclassifiedNotifications?: number;
  /** Where the page detector looked: whole page, the thread pane, or nothing (pane not found). */
  scope?: string;
  notificationPermission: string;
  sidebarEntries: number;
  sidebarStates: Record<string, number>;
  pageDetector: boolean;
  url: string;
}

export const ATTENTION_STATES: SessionState[] = ['needs_approval', 'needs_input', 'error', 'limit_reached'];
