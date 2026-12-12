import { addItem, checkTarget, filterCommands, itemsFor, moveItem, recommend, safeUrl } from '../../src/core/workspace';
import type { SessionRecord } from '../../src/core/types';

const P = 'claude-code-web:/code/project/chan_A';
const Q = 'claude-code-web:/code/project/chan_B';
const sess = (key: string, state: SessionRecord['state'], since: number, acknowledged = true): SessionRecord => ({
  sessionKey: key, adapter: 'claude-code-web', url: 'https://claude.ai', label: key.slice(-6), state, confidence: 'medium', evidence: '', source: 'dom-rule', stateSince: since, lastSeenAt: since, acknowledged,
});

describe('safeUrl', () => {
  it('accepts http(s) only', () => {
    expect(safeUrl('https://chatgpt.com/c/abc')).toBe('https://chatgpt.com/c/abc');
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl('data:text/html,x')).toBeNull();
    expect(safeUrl('not a url')).toBeNull();
  });
});

describe('queue', () => {
  it('adds, scopes by project (threads included) and reorders', () => {
    let q = addItem([], P, ' first ', 1);
    q = addItem(q, `${P}?thread=t1`, 'second', 2);
    q = addItem(q, Q, 'other', 3);
    q = addItem(q, P, '   ', 4); // empty ignored
    expect(itemsFor(q, P).map((x) => x.text)).toEqual(['first', 'second']);
    const moved = moveItem(q, q[1]!.id, -1);
    expect(moved.map((x) => x.text)).toEqual(['second', 'first', 'other']);
    expect(moveItem(q, q[0]!.id, -1)).toBe(q);
  });
});

describe('checkTarget (wrong-project guard)', () => {
  const known = new Set([P, Q]);
  const item = addItem([], P, 'do it', 1)[0]!;
  it('ok on the same project, even from a thread page', () => expect(checkTarget(item, `${P}?thread=x`, known)).toEqual({ ok: true }));
  it('blocks a different project', () => expect(checkTarget(item, Q, known)).toMatchObject({ ok: false, reason: 'different-project' }));
  it('never assumes when no Claude tab is active', () => expect(checkTarget(item, null, known)).toMatchObject({ ok: false, reason: 'no-active-claude-tab' }));
  it('flags unregistered targets', () => expect(checkTarget(item, P, new Set())).toMatchObject({ ok: false, reason: 'unknown-target' }));
});

describe('recommend', () => {
  it('orders approvals first (longest wait first), then errors, then unseen completions, then queued work', () => {
    const r = recommend(
      [sess(P, 'completed', 50, false), sess(Q, 'needs_approval', 80), sess('k3', 'needs_input', 10), sess('k4', 'error', 5), sess('k5', 'idle', 1)],
      addItem([], 'k5', 'next', 1),
      100,
    );
    expect(r.map((x) => [x.sessionKey, x.why])).toEqual([
      ['k3', 'input'], [Q, 'approval'], ['k4', 'error'], [P, 'unseen-completion'], ['k5', 'ready-for-next'],
    ]);
  });
  it('recommends nothing when everything is just working', () => {
    expect(recommend([sess(P, 'working', 1), sess(Q, 'working', 2)], [], 100)).toEqual([]);
  });
  it('does not treat unknown/disconnected as something to act on', () => {
    expect(recommend([sess(P, 'unknown', 1), sess(Q, 'disconnected', 1)], [], 100)).toEqual([]);
  });
});

describe('filterCommands', () => {
  const cmds = ['Claude 열기 · Alpha', 'ChatGPT 열기 · Alpha', 'GitHub 열기 · Beta', '알림 일시 중지'].map((t, i) => ({ id: String(i), title: t, run: () => {} }));
  it('matches words in any order', () => expect(filterCommands(cmds, 'alpha chatgpt').map((c) => c.title)).toEqual(['ChatGPT 열기 · Alpha']));
  it('prefix first', () => expect(filterCommands(cmds, 'git')[0]?.title).toBe('GitHub 열기 · Beta'));
  it('empty query lists all', () => expect(filterCommands(cmds, '')).toHaveLength(4));
});
