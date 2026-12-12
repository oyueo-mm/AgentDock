import { alertGroup, applyObservation, cleanTitle } from '../../src/core/reducer';
import { DEFAULT_SETTINGS, type Observation, type SessionRecord } from '../../src/core/types';

const meta = { sessionKey: 'k', url: 'https://claude.ai/code/session_k', title: 'Fix bug - Claude' };
const obs = (state: Observation['state'], at: number, confidence: Observation['confidence'] = 'medium'): Observation => ({ state, at, confidence, source: 'dom-rule', evidence: 't' });

function run(states: Array<Observation['state'] | Observation>) {
  let sess: SessionRecord | undefined;
  let last: Observation['state'] | null = null;
  const alerts: string[] = [];
  states.forEach((s, i) => {
    const r = applyObservation(sess, meta, typeof s === 'string' ? obs(s, i) : s, DEFAULT_SETTINGS, last);
    sess = r.session;
    last = r.lastNotified;
    if (r.alert) alerts.push(r.alert);
  });
  return { sess: sess!, alerts };
}

describe('applyObservation', () => {
  it('alerts once per completion', () => {
    expect(run(['working', 'completed', 'completed']).alerts).toEqual(['completed']);
  });
  it('page notification + DOM signal for the same completion => one alert', () => {
    expect(run(['working', { ...obs('completed', 5), source: 'page-notification', confidence: 'high' }, 'completed']).alerts).toEqual(['completed']);
  });
  it('approval surviving a reload (unknown in between) does not re-alert', () => {
    expect(run(['working', 'needs_approval', 'unknown', 'needs_approval']).alerts).toEqual(['needs_approval']);
  });
  it('a new round of work can alert again', () => {
    expect(run(['working', 'completed', 'working', 'completed']).alerts).toEqual(['completed', 'completed']);
  });
  it('low-confidence observations never alert', () => {
    expect(run([obs('completed', 1, 'low')]).alerts).toEqual([]);
  });
  it('disconnected never alerts and is not completed', () => {
    const r = run(['working', 'disconnected']);
    expect(r.alerts).toEqual([]);
    expect(r.sess.state).toBe('disconnected');
  });
  it('attention states start unacknowledged', () => {
    expect(run(['working', 'needs_approval']).sess.acknowledged).toBe(false);
  });
  it('respects per-state settings', () => {
    const r = applyObservation(undefined, meta, obs('completed', 1), { ...DEFAULT_SETTINGS, notifyOn: { ...DEFAULT_SETTINGS.notifyOn, completed: false } }, null);
    expect(r.alert).toBeNull();
  });
  it('idle after completed keeps completed', () => {
    expect(run(['working', 'completed', 'idle']).sess.state).toBe('completed');
  });
  it('idle after completed keeps the dedupe marker (no duplicate from a late tab)', () => {
    expect(run(['working', 'completed', 'idle', 'completed']).alerts).toEqual(['completed']);
  });
  it('thread page and its project sidebar entry share an alert group', () => {
    expect(alertGroup('claude-code-web:/code/project/chan_X?thread=T', 'needs_approval')).toBe(alertGroup('claude-code-web:/code/project/chan_X', 'needs_input'));
    expect(alertGroup('claude-code-web:/code/project/chan_X', 'completed')).not.toBe(alertGroup('claude-code-web:/code/project/chan_X', 'needs_input'));
    expect(alertGroup('claude-code-web:session_A', 'completed')).not.toBe(alertGroup('claude-code-web:session_B', 'completed'));
  });
  it('cleans titles', () => {
    expect(cleanTitle('Fix bug - Claude')).toBe('Fix bug');
    expect(cleanTitle('Refactor | Claude Code')).toBe('Refactor');
  });
});

describe('applyObservation with an upstream alert decision', () => {
  it('alerts exactly as decided, ignoring same-key dedupe, and idle can replace completed', async () => {
    const { applyObservation } = await import('../../src/core/reducer');
    const { DEFAULT_SETTINGS } = await import('../../src/core/types');
    const meta = { sessionKey: 'k', url: 'u', title: 't' };
    const base = { source: 'dom-rule' as const, confidence: 'medium' as const, evidence: 'e' };
    let r = applyObservation(undefined, meta, { ...base, state: 'completed', at: 1, alert: 'completed' }, DEFAULT_SETTINGS, null);
    expect(r.alert).toBe('completed');
    r = applyObservation(r.session, meta, { ...base, state: 'idle', at: 2, alert: null }, DEFAULT_SETTINGS, r.lastNotified);
    expect(r.session.state).toBe('idle');
    r = applyObservation(r.session, meta, { ...base, state: 'needs_input', at: 3, alert: null }, DEFAULT_SETTINGS, null);
    expect(r.alert).toBeNull();
    r = applyObservation(r.session, meta, { ...base, state: 'completed', at: 4, alert: 'completed' }, { ...DEFAULT_SETTINGS, notifyOn: { ...DEFAULT_SETTINGS.notifyOn, completed: false } }, null);
    expect(r.alert).toBeNull();
  });
});
