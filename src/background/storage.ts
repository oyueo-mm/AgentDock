import type { AlertRecord, SessionRecord, SessionState, Settings, UsageSnapshot } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';
import type { ProjectSignalState } from '../core/project-signal';
import { projectKeyOf } from '../core/alert-policy';
import { pruneStats, sweepResponses, type Stats } from '../core/stats';

export interface PersistedState {
  sessions: Record<string, SessionRecord>;
  lastNotified: Record<string, SessionState | null>;
  alerts: AlertRecord[];
  /** tabId -> sessionKey currently shown in that tab. */
  tabs: Record<string, string>;
  /** sessionKey -> last heartbeat time. */
  heartbeats: Record<string, number>;
  lastAlertAt: Record<string, number>;
  lastAlertKey?: Record<string, string>;
  usage?: UsageSnapshot;
  /** Per project/session sidebar signal generations (alert identity across tabs, reloads and updates). */
  projectSignals?: Record<string, ProjectSignalState>;
  /** Local log of the user's "wrong alert" / "missed alert" reports (no names or URLs). */
  feedbackLog?: Array<{ kind: string; at: number; state?: string; reason?: string }>;
  /** Local daily productivity aggregates (alerts by kind/hour/project, response times). */
  stats?: Stats;
  statsPrunedDay?: string;
}

/** Project name for statistics: the project's own label, not the thread name in the alert. */
export function statLabel(s: PersistedState, sessionKey: string): string {
  return s.sessions[projectKeyOf(sessionKey)]?.label ?? s.sessions[sessionKey]?.label ?? '';
}

const EMPTY: PersistedState = { sessions: {}, lastNotified: {}, alerts: [], tabs: {}, heartbeats: {}, lastAlertAt: {} };
const MAX_ALERTS = 200;

/** Serialise all writes so concurrent events can't lose updates after SW restarts. */
let chain: Promise<unknown> = Promise.resolve();

export function withState<T>(fn: (s: PersistedState, settings: Settings) => T | Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const r = await chrome.storage.local.get(['state', 'settings']);
    const s: PersistedState = { ...EMPTY, ...(r.state as Partial<PersistedState> | undefined) };
    const settings = mergeSettings(r.settings as Partial<Settings> | undefined);
    const out = await fn(s, settings);
    const now = Date.now();
    s.stats ??= {};
    sweepResponses(s.alerts, s.sessions, s.stats, now, (k) => statLabel(s, k));
    const today = new Date(now).toDateString();
    if (s.statsPrunedDay !== today) { s.stats = pruneStats(s.stats, now); s.statsPrunedDay = today; }
    if (s.alerts.length > MAX_ALERTS) s.alerts = s.alerts.slice(-MAX_ALERTS);
    await chrome.storage.local.set({ state: s });
    return out;
  });
  chain = run.catch(() => {});
  return run;
}

export function mergeSettings(p?: Partial<Settings>): Settings {
  return { ...DEFAULT_SETTINGS, ...p, notifyOn: { ...DEFAULT_SETTINGS.notifyOn, ...(p?.notifyOn ?? {}) }, alertModes: { ...(p?.alertModes ?? {}) } };
}

export async function getSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get('settings');
  return mergeSettings(r.settings as Partial<Settings> | undefined);
}
