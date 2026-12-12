// @vitest-environment jsdom
import { DomStateTracker, deriveState, evaluateRules } from '../../src/adapters/claude-code-web/detector';

function page(html: string) {
  document.body.innerHTML = `<main>${html}</main>`;
  return deriveState(evaluateRules(document));
}

describe('DOM rules', () => {
  it('idle page', () => expect(page('<button>Send</button>').state).toBe('idle'));
  it('stop button => working', () => expect(page('<button aria-label="Stop">■</button>').state).toBe('working'));
  it('Korean stop label => working', () => expect(page('<button>중지</button>').state).toBe('working'));
  it('hidden stop button is ignored', () => expect(page('<button aria-label="Stop" hidden>■</button>').state).toBe('idle'));
  it('approval beats working', () => expect(page('<button aria-label="Stop"></button><button>Allow</button><button>Deny</button>').state).toBe('needs_approval'));
  it('words inside conversation text do not match approval', () => expect(page('<p>Please allow me to explain</p>').state).toBe('idle'));
  it('limit banner', () => expect(page('<div role="alert">Usage limit reached. Your limit will reset at 5 PM</div>').state).toBe('limit_reached'));
  it('error alert', () => expect(page('<div role="alert">Something went wrong</div>').state).toBe('error'));
});

describe('DomStateTracker', () => {
  const W = { state: 'working' as const, ruleId: 'stop-button' };
  const I = { state: 'idle' as const, ruleId: 'no-rule-matched' };
  const A = { state: 'needs_approval' as const, ruleId: 'approval-buttons' };

  it('page that loads idle is idle, not completed', () => {
    const t = new DomStateTracker();
    expect(t.update(I, { minWorkingMs: 3000, now: 0 })?.state).toBe('idle');
  });
  it('working -> idle after long enough => completed', () => {
    const t = new DomStateTracker();
    t.update(W, { minWorkingMs: 3000, now: 0 });
    expect(t.update(I, { minWorkingMs: 3000, now: 5000 })).toMatchObject({ state: 'completed', evidence: 'working-ended' });
  });
  it('flicker shorter than threshold is not a completion', () => {
    const t = new DomStateTracker();
    t.update(W, { minWorkingMs: 3000, now: 0 });
    expect(t.update(I, { minWorkingMs: 3000, now: 500 })).toMatchObject({ state: 'idle', confidence: 'low' });
  });
  it('emits nothing when state does not change', () => {
    const t = new DomStateTracker();
    t.update(W, { minWorkingMs: 0, now: 0 });
    expect(t.update(W, { minWorkingMs: 0, now: 10 })).toBeNull();
  });
  it('approval -> working -> idle still counts the full working time', () => {
    const t = new DomStateTracker();
    t.update(W, { minWorkingMs: 3000, now: 0 });
    t.update(A, { minWorkingMs: 3000, now: 1000 });
    t.update(W, { minWorkingMs: 3000, now: 2000 });
    expect(t.update(I, { minWorkingMs: 3000, now: 6000 })?.state).toBe('completed');
  });
  it('work, short flicker, more work, finish => one completion', () => {
    const t = new DomStateTracker();
    t.update(W, { minWorkingMs: 3000, now: 0 });
    t.update(I, { minWorkingMs: 3000, now: 1000 }); // flicker: too short
    t.update(W, { minWorkingMs: 3000, now: 1100 });
    expect(t.update(I, { minWorkingMs: 3000, now: 4000 })?.state).toBe('completed');
  });
  it('completion waits for confirmMs; a pause between steps is not a completion', () => {
    const t = new DomStateTracker();
    const o = (now: number) => ({ minWorkingMs: 0, confirmMs: 3000, now });
    t.update(W, o(0));
    expect(t.update(I, o(5000))).toBeNull(); // idle seen, pending
    expect(t.pending).toBe(true);
    expect(t.update(W, o(6000))).toBeNull(); // work resumed: still working, nothing emitted
    expect(t.pending).toBe(false);
    expect(t.update(I, o(9000))).toBeNull();
    expect(t.update(I, o(12500))?.state).toBe('completed');
  });
  it('completed is sticky while idle', () => {
    const t = new DomStateTracker();
    t.update(W, { minWorkingMs: 0, now: 0 });
    t.update(I, { minWorkingMs: 0, now: 10 });
    expect(t.update(I, { minWorkingMs: 0, now: 20 })).toBeNull();
  });
});

describe('DomStateTracker reply gate (background wakes)', () => {
  const W = { state: 'working' as const, ruleId: 'stop-button' };
  const I = { state: 'idle' as const, ruleId: 'no-rule-matched' };
  const o = (now: number, reply: string | null) => ({ minWorkingMs: 0, confirmMs: 0, now, reply });
  it('run without a new reply ends idle, run with a new reply completes', () => {
    const t = new DomStateTracker();
    t.update(I, o(0, '3:a'));
    expect(t.update(W, o(10, '3:a'))?.state).toBe('working');
    expect(t.update(I, o(5000, '3:a'))).toMatchObject({ state: 'idle', evidence: 'working-ended-no-new-reply' });
    expect(t.update(W, o(6000, '3:a'))?.state).toBe('working');
    expect(t.update(I, o(9000, '4:b'))).toMatchObject({ state: 'completed', evidence: 'working-ended-new-reply' });
  });
  it('run already in progress at page load is not gated (never miss a completion)', () => {
    const t = new DomStateTracker();
    t.update(W, o(0, '4:b'));
    expect(t.update(I, o(9000, '4:b'))?.state).toBe('completed');
  });
  it('pages without reply headings keep the run-ended behaviour', () => {
    const t = new DomStateTracker();
    t.update(I, o(0, null));
    t.update(W, o(10, null));
    expect(t.update(I, o(9000, null))?.state).toBe('completed');
  });
});

describe('DomStateTracker run boundaries', () => {
  it('a too-short run followed by a long idle gap does not merge into the next run', () => {
    const t = new DomStateTracker();
    const o = (now: number, reply: string | null) => ({ minWorkingMs: 1000, confirmMs: 300, now, reply });
    t.update({ state: 'idle', ruleId: 'x' }, o(0, null));
    t.update({ state: 'working', ruleId: 's' }, o(100, null));
    expect(t.update({ state: 'idle', ruleId: 'x' }, o(500, null))?.evidence).toBe('working-ended-too-short');
    t.update({ state: 'working', ruleId: 's' }, o(10_000, '1:a')); // new run, baseline 1:a
    t.update({ state: 'idle', ruleId: 'x' }, o(12_000, '1:a'));
    expect(t.update({ state: 'idle', ruleId: 'x' }, o(12_400, '1:a'))).toMatchObject({ state: 'idle', evidence: 'working-ended-no-new-reply' });
  });
});

describe('threadScope', () => {
  it('scopes to the thread pane, excluding the project chat beside it', async () => {
    const { threadScope } = await import('../../src/adapters/claude-code-web/rules');
    document.body.innerHTML = `
      <div id="app">
        <section id="chat"><div contenteditable="true"><p data-placeholder="Claude에게 질문하거나 작업을 시작하세요..."></p></div><button aria-label="중지"></button></section>
        <aside id="pane"><button aria-label="Archive this thread"></button><div id="msgs"><article><h3>Claude 응답: x</h3></article></div><div contenteditable="true"><p data-placeholder="이 스레드의 방향을 지시하세요..."></p></div></aside>
      </div>`;
    expect(threadScope(document)?.id).toBe('pane');
    document.body.innerHTML = '<main></main>';
    expect(threadScope(document)).toBeNull();
    // thread composer but no project composer: boundary unknown -> null, never the whole page
    document.body.innerHTML = '<main><div contenteditable="true" data-placeholder="이 스레드의 방향을 지시하세요"></div></main>';
    expect(threadScope(document)).toBeNull();
  });
});
