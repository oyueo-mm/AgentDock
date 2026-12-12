import { deliveryFor, modeFor, nextMode } from '../../src/core/alert-policy';
import { DEFAULT_SETTINGS } from '../../src/core/types';
import { soundDecision } from '../../src/offscreen/tones';

const P = 'claude-code-web:/code/project/chan_A';
const T = `${P}?thread=t1`;

describe('deliveryFor', () => {
  it('delivers by default', () => expect(deliveryFor(DEFAULT_SETTINGS, P, 'completed', 0)).toMatchObject({ system: true, sound: true }));
  it('pause blocks system+sound until the time, then resumes', () => {
    const s = { ...DEFAULT_SETTINGS, pausedUntil: 1000 };
    expect(deliveryFor(s, P, 'needs_approval', 999)).toMatchObject({ system: false, reason: 'paused' });
    expect(deliveryFor(s, P, 'needs_approval', 1000)).toMatchObject({ system: true });
  });
  it('threads inherit their project mode', () => {
    const s = { ...DEFAULT_SETTINGS, alertModes: { [P]: 'attention' as const } };
    expect(modeFor(s, T)).toBe('attention');
    expect(deliveryFor(s, T, 'completed', 0)).toMatchObject({ system: false, reason: 'attention-only' });
    expect(deliveryFor(s, T, 'needs_input', 0)).toMatchObject({ system: true });
  });
  it('off records only', () => {
    const s = { ...DEFAULT_SETTINGS, alertModes: { [P]: 'off' as const } };
    expect(deliveryFor(s, P, 'needs_approval', 0)).toEqual({ record: true, system: false, sound: false, reason: 'muted' });
  });
  it('sound toggle keeps the system notification', () => {
    expect(deliveryFor({ ...DEFAULT_SETTINGS, soundEnabled: false }, P, 'completed', 0)).toMatchObject({ system: true, sound: false });
  });
  it('mode cycle', () => expect([nextMode('all'), nextMode('attention'), nextMode('off')]).toEqual(['attention', 'off', 'all']));
});

describe('soundDecision (no overlapping sounds)', () => {
  it('plays when idle', () => expect(soundDecision(null, 'completed', 0)).toBe('play'));
  it('skips an equal or lower priority sound while one plays', () => {
    expect(soundDecision({ kind: 'completed', at: 0 }, 'completed', 500)).toBe('skip');
    expect(soundDecision({ kind: 'attention', at: 0 }, 'error', 500)).toBe('skip');
  });
  it('a more urgent sound replaces the current one', () => expect(soundDecision({ kind: 'completed', at: 0 }, 'attention', 300)).toBe('replace'));
  it('plays again after the window', () => expect(soundDecision({ kind: 'attention', at: 0 }, 'completed', 1200)).toBe('play'));
});
