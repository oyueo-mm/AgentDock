export type SoundKind = 'completed' | 'attention' | 'error';

/** [frequencyHz, startSec, durationSec] — synthesised so no audio assets are shipped. */
export const TONES: Record<SoundKind, Array<[number, number, number]>> = {
  completed: [[660, 0, 0.14], [880, 0.16, 0.22]], // two rising notes
  attention: [[988, 0, 0.1], [988, 0.15, 0.1], [988, 0.3, 0.1], [1319, 0.45, 0.25]], // urgent triple + high
  error: [[440, 0, 0.2], [330, 0.22, 0.3]], // falling
};

export function soundFor(state: string): SoundKind {
  if (state === 'completed') return 'completed';
  if (state === 'error' || state === 'limit_reached') return 'error';
  return 'attention';
}

/** Higher wins when sounds collide. */
const PRIORITY: Record<SoundKind, number> = { completed: 1, error: 2, attention: 3 };
/** Longest tone is ~0.7s; treat anything started within this window as still playing. */
export const OVERLAP_WINDOW_MS = 1200;

/**
 * Several alerts can land at once (e.g. three projects finish together). Play one
 * sound per burst: a new sound is skipped while another is playing, unless it is
 * more urgent, in which case it replaces the current one.
 */
export function soundDecision(last: { kind: SoundKind; at: number } | null, kind: SoundKind, now: number): 'play' | 'skip' | 'replace' {
  if (!last || now - last.at >= OVERLAP_WINDOW_MS) return 'play';
  return PRIORITY[kind] > PRIORITY[last.kind] ? 'replace' : 'skip';
}
