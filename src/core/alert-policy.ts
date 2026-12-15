import type { SessionState, Settings } from './types';

/** Per project/session alert mode. Threads inherit their project's mode. */
export type AlertMode = 'all' | 'attention' | 'off';

export function projectKeyOf(sessionKey: string): string {
  return sessionKey.replace(/\?thread=.*$/, '');
}

export function modeFor(settings: Settings, sessionKey: string): AlertMode {
  return settings.alertModes[sessionKey] ?? settings.alertModes[projectKeyOf(sessionKey)] ?? 'all';
}

export interface Delivery {
  /** Record in history / badge. Always true: nothing detected is silently dropped. */
  record: true;
  system: boolean;
  sound: boolean;
  reason: 'ok' | 'dnd' | 'paused' | 'muted' | 'attention-only' | 'unfocused' | 'sound-off';
}

const ATTENTION: SessionState[] = ['needs_approval', 'needs_input'];

export function deliveryFor(settings: Settings, sessionKey: string, state: SessionState, now: number): Delivery {
  const mode = modeFor(settings, sessionKey);
  if (mode === 'off') return { record: true, system: false, sound: false, reason: 'muted' };
  if (settings.focusKeys?.length && !settings.focusKeys.includes(projectKeyOf(sessionKey))) return { record: true, system: false, sound: false, reason: 'unfocused' };
  if (mode === 'attention' && !ATTENTION.includes(state)) return { record: true, system: false, sound: false, reason: 'attention-only' };
  if (settings.doNotDisturb) return { record: true, system: false, sound: false, reason: 'dnd' };
  if (settings.pausedUntil > now) return { record: true, system: false, sound: false, reason: 'paused' };
  return { record: true, system: true, sound: settings.soundEnabled, reason: settings.soundEnabled ? 'ok' : 'sound-off' };
}

export function nextMode(m: AlertMode): AlertMode {
  return m === 'all' ? 'attention' : m === 'attention' ? 'off' : 'all';
}

export const RENOTIFY_MAX_LIMIT = 10;
/** Marks an alert whose reminders are finished (resolved or read); larger than any allowed maximum. */
export const RENOTIFY_DONE = 1000;

export function renotifyLimit(settings: Settings): number {
  const n = Math.round(Number(settings.renotifyMax));
  return Number.isFinite(n) ? Math.min(RENOTIFY_MAX_LIMIT, Math.max(1, n)) : 5;
}

export const NAME_MAX = 60;

/** Clean a user-typed project name: single line, trimmed, bounded. Empty means "use the detected name". */
export function cleanName(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : '';
}

/**
 * Label shown for a session: the user's name for it, or for its project (threads keep their own
 * title after the project name). Falls back to the detected label.
 */
export function displayLabel(settings: Pick<Settings, 'projectNames'>, sessionKey: string, detected: string): string {
  const names = settings.projectNames ?? {};
  const own = names[sessionKey];
  if (own) return own;
  const pk = projectKeyOf(sessionKey);
  const proj = pk !== sessionKey ? names[pk] : undefined;
  return proj ? (detected ? `${proj} · ${detected}` : proj) : detected;
}

export function toggleFocus(settings: Settings, projectKey: string): string[] {
  const keys = settings.focusKeys ?? [];
  return keys.includes(projectKey) ? keys.filter((k) => k !== projectKey) : [...keys, projectKey].slice(0, 50);
}
