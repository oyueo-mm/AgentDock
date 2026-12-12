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
