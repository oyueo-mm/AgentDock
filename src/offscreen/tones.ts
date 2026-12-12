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
