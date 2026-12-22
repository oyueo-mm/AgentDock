import type { WatchInfo } from '../core/health';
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
  /** v0.11.0: alerts stopped under the old fixed limit (count 5) were moved to RENOTIFY_DONE. */
  renotifyMigrated?: boolean;
  /** Last report from any Claude Code page, and from one that could see the sidebar (health hints). */
  watch?: WatchInfo;
  usage?: UsageSnapshot;
  /** Per project/session sidebar signal generations (alert identity across tabs, reloads and updates). */
  projectSignals?: Record<string, ProjectSignalState>;
  /** Local log of the user's "wrong alert" / "missed alert" reports (no names or URLs). */
  feedbackLog?: Array<{ kind: string; at: number; state?: string; reason?: string }>;
  /** Local daily productivity aggregates — kept under its own storage key 'stats' (see withState). */
  stats?: Stats;
  statsPrunedDay?: string;
}

/** Set by code that changed s.stats inside withState, so the separate 'stats' key is written. */
let statsDirty = false;
export function touchStats() { statsDirty = true; }

/** Project name for statistics: the project's own label, not the thread name in the alert. */
export function statLabel(s: PersistedState, sessionKey: string): string {
  return s.sessions[projectKeyOf(sessionKey)]?.label ?? s.sessions[sessionKey]?.label ?? '';
}

/** Fresh objects per call: callbacks mutate the state in place, so shared defaults would leak between calls. */
const emptyState = (): PersistedState => ({ sessions: {}, lastNotified: {}, alerts: [], tabs: {}, heartbeats: {}, lastAlertAt: {} });
const MAX_ALERTS = 200;

/** Serialise all writes so concurrent events can't lose updates after SW restarts. */
let chain: Promise<unknown> = Promise.resolve();

export function withState<T>(fn: (s: PersistedState, settings: Settings) => T | Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const r = await chrome.storage.local.get(['state', 'settings', 'stats']);
    const s: PersistedState = { ...emptyState(), ...(r.state as Partial<PersistedState> | undefined) };
    // Stats live under their own key so the frequent state writes don't rewrite 90 days of data.
    // (Older builds kept them inside state: picked up once and moved.)
    statsDirty = !r.stats && !!s.stats;
    s.stats = (r.stats as Stats | undefined) ?? s.stats ?? {};
    const settings = mergeSettings(r.settings as Partial<Settings> | undefined);
    const out = await fn(s, settings);
    const now = Date.now();
    const stats = s.stats ?? {};
    if (sweepResponses(s.alerts, s.sessions, stats, now, (k) => statLabel(s, k))) statsDirty = true;
    const today = new Date(now).toDateString();
    let out2 = stats;
    if (s.statsPrunedDay !== today) { out2 = pruneStats(stats, now); s.statsPrunedDay = today; statsDirty = true; }
    if (s.alerts.length > MAX_ALERTS) s.alerts = s.alerts.slice(-MAX_ALERTS);
    delete s.stats;
    await chrome.storage.local.set((statsDirty ? { state: s, stats: out2 } : { state: s }) as Record<string, unknown>);
    statsDirty = false;
    return out;
  });
  chain = run.catch(() => {});
  return run;
}

export function mergeSettings(p?: Partial<Settings>): Settings {
  return { ...DEFAULT_SETTINGS, ...p, notifyOn: { ...DEFAULT_SETTINGS.notifyOn, ...(p?.notifyOn ?? {}) }, alertModes: { ...(p?.alertModes ?? {}) }, focusKeys: Array.isArray(p?.focusKeys) ? [...p.focusKeys] : [], projectNames: { ...(p?.projectNames ?? {}) }, projectGroups: { ...(p?.projectGroups ?? {}) } };
}

export async function getSettings(): Promise<Settings> {
  const r = await chrome.storage.local.get('settings');
  return mergeSettings(r.settings as Partial<Settings> | undefined);
}
