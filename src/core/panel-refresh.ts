/**
 * Which storage changes need the side panel to re-render. Every Claude Code tab sends a heartbeat
 * every 15 s and the worker stores its time; re-reading and rebuilding the whole panel for that alone
 * cost CPU and reset hover/focus. Liveness-only fields are refreshed by the panel's own 30 s timer.
 */
const LIVENESS = ['heartbeats', 'projectSignals', 'watch', 'tabs'] as const;
/** Keys the panel never shows (it reads them elsewhere or not at all). */
const IGNORED_KEYS = new Set(['stats', 'snapAckLedger']);

function strip(state: unknown): string {
  if (!state || typeof state !== 'object') return JSON.stringify(state ?? null);
  const s = { ...(state as Record<string, unknown>) };
  for (const k of LIVENESS) delete s[k];
  // Page heartbeats also stamp each session's lastSeenAt.
  if (s.sessions && typeof s.sessions === 'object') {
    s.sessions = Object.fromEntries(Object.entries(s.sessions as Record<string, unknown>).map(([k, v]) =>
      [k, v && typeof v === 'object' ? { ...(v as Record<string, unknown>), lastSeenAt: undefined } : v]));
  }
  if (s.usage && typeof s.usage === 'object') s.usage = { ...(s.usage as Record<string, unknown>), at: undefined };
  return JSON.stringify(s);
}

export function panelNeedsRefresh(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>): boolean {
  for (const [key, c] of Object.entries(changes)) {
    if (IGNORED_KEYS.has(key)) continue;
    if (key === 'state' && strip(c.oldValue) === strip(c.newValue)) continue;
    return true;
  }
  return false;
}
