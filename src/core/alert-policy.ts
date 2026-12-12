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
  reason: 'ok' | 'dnd' | 'paused' | 'muted' | 'attention-only' | 'sound-off';
}

const ATTENTION: SessionState[] = ['needs_approval', 'needs_input'];

export function deliveryFor(settings: Settings, sessionKey: string, state: SessionState, now: number): Delivery {
  const mode = modeFor(settings, sessionKey);
  if (mode === 'off') return { record: true, system: false, sound: false, reason: 'muted' };
  if (mode === 'attention' && !ATTENTION.includes(state)) return { record: true, system: false, sound: false, reason: 'attention-only' };
  if (settings.doNotDisturb) return { record: true, system: false, sound: false, reason: 'dnd' };
  if (settings.pausedUntil > now) return { record: true, system: false, sound: false, reason: 'paused' };
  return { record: true, system: true, sound: settings.soundEnabled, reason: settings.soundEnabled ? 'ok' : 'sound-off' };
}

export function nextMode(m: AlertMode): AlertMode {
  return m === 'all' ? 'attention' : m === 'attention' ? 'off' : 'all';
}
