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

import { cleanName, displayLabel, renotifyLimit, toggleFocus } from '../../src/core/alert-policy';

describe('v0.11.0 focus mode, names, renotify limit', () => {
  const P = 'claude-code-web:/code/project/p1';
  const Q = 'claude-code-web:/code/project/p2';
  const base = { ...DEFAULT_SETTINGS };
  it('focus mode: only focused projects (and their threads) alert; others are still recorded', () => {
    const s = { ...base, focusKeys: [P] };
    expect(deliveryFor(s, `${P}?thread=t1`, 'needs_approval', 0).system).toBe(true);
    const other = deliveryFor(s, Q, 'needs_approval', 0);
    expect(other).toMatchObject({ record: true, system: false, sound: false, reason: 'unfocused' });
    expect(deliveryFor(base, Q, 'needs_approval', 0).system).toBe(true);
  });
  it('muted beats focus; focus does not unmute', () => {
    expect(deliveryFor({ ...base, focusKeys: [P], alertModes: { [P]: 'off' } }, P, 'completed', 0).reason).toBe('muted');
  });
  it('toggleFocus adds and removes', () => {
    const on = toggleFocus(base, P);
    expect(on).toEqual([P]);
    expect(toggleFocus({ ...base, focusKeys: on }, P)).toEqual([]);
  });
  it('displayLabel: own name, project name before thread title, else detected', () => {
    const s = { projectNames: { [P]: '결제 서비스' } };
    expect(displayLabel(s, P, 'p1 repo')).toBe('결제 서비스');
    expect(displayLabel(s, `${P}?thread=t1`, '로그인 버그')).toBe('결제 서비스 · 로그인 버그');
    expect(displayLabel(s, Q, 'p2')).toBe('p2');
    expect(displayLabel({ projectNames: undefined as never }, Q, 'p2')).toBe('p2');
  });
  it('cleanName strips control chars and bounds length', () => {
    expect(cleanName('  a\nb\tc  ')).toBe('a b c');
    expect(cleanName('x'.repeat(100))).toHaveLength(60);
    expect(cleanName(5)).toBe('');
  });
  it('renotifyLimit clamps to 1..10', () => {
    expect(renotifyLimit({ ...base, renotifyMax: 0 })).toBe(1);
    expect(renotifyLimit({ ...base, renotifyMax: 99 })).toBe(10);
    expect(renotifyLimit({ ...base, renotifyMax: NaN })).toBe(5);
    expect(renotifyLimit(base)).toBe(5);
  });
});

import { cycleGroupMode, groupMembers, groupSessions, toggleGroupFocus } from '../../src/core/alert-policy';

describe('v0.14.0 project groups', () => {
  const A = 'claude-code-web:/code/project/a';
  const B = 'claude-code-web:/code/project/b';
  const C = 'claude-code-web:session_c';
  const s = { ...DEFAULT_SETTINGS, projectGroups: { [A]: '업무', [B]: '업무' } };
  it('groups sessions (threads follow their project), ungrouped first', () => {
    const g = groupSessions(s, [{ sessionKey: C }, { sessionKey: `${A}?thread=t` }, { sessionKey: B }]);
    expect(g.map((x) => [x.group, x.items.map((i) => i.sessionKey)])).toEqual([[null, [C]], ['업무', [`${A}?thread=t`, B]]]);
    expect(groupMembers(s, '업무')).toEqual([A, B]);
  });
  it('group ★ focuses all, then unfocuses all', () => {
    const f = toggleGroupFocus(s, '업무');
    expect(f).toEqual([A, B]);
    expect(toggleGroupFocus({ ...s, focusKeys: f }, '업무')).toEqual([]);
    expect(toggleGroupFocus({ ...s, focusKeys: [A, C] }, '업무').sort()).toEqual([A, B, C].sort());
  });
  it('group 🔔 cycles every member from the first member\'s mode; thread overrides follow', () => {
    const m1 = cycleGroupMode({ ...s, alertModes: { [`${A}?thread=t`]: 'off' } }, '업무');
    expect(m1).toEqual({ [A]: 'attention', [B]: 'attention' });
    const m2 = cycleGroupMode({ ...s, alertModes: m1 }, '업무');
    expect(m2).toEqual({ [A]: 'off', [B]: 'off' });
    expect(cycleGroupMode({ ...s, alertModes: m2 }, '업무')).toEqual({});
  });
});

describe('v0.14.0 group order', () => {
  it('a group holding the most urgent session comes before ungrouped ones', () => {
    const A = 'claude-code-web:/code/project/a';
    const s = { ...DEFAULT_SETTINGS, projectGroups: { [A]: 'Z묶음' } };
    // Input is already priority-sorted (approval first).
    const g = groupSessions(s, [{ sessionKey: A }, { sessionKey: 'claude-code-web:session_x' }]);
    expect(g.map((x) => x.group)).toEqual(['Z묶음', null]);
  });
});
