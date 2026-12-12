import { describe, expect, it } from 'vitest';
import { TRANSITIONS, assertTransition, canTransition, IllegalTransitionError, topoSort, DagError } from '../src/index.js';

describe('state machine', () => {
  it('unknown can never become passed/completed directly', () => {
    expect(canTransition('unknown', 'passed')).toBe(false);
    expect(canTransition('unknown', 'completed')).toBe(false);
    expect(() => assertTransition('unknown', 'completed')).toThrow(IllegalTransitionError);
  });
  it('terminal states have no exits; running cannot skip to completed', () => {
    expect(TRANSITIONS.completed).toEqual([]);
    expect(TRANSITIONS.cancelled).toEqual([]);
    expect(canTransition('running', 'completed')).toBe(false);
    expect(canTransition('failed', 'ready')).toBe(false); // must go through retrying
  });
  it('covers all 13 required states', () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual(
      ['awaiting_approval', 'awaiting_input', 'cancelled', 'completed', 'failed', 'passed', 'paused', 'pending', 'ready', 'retrying', 'running', 'unknown', 'verifying'],
    );
  });
});

describe('topoSort', () => {
  it('orders deterministically', () => {
    expect(topoSort(new Map([['c', ['a', 'b']], ['a', []], ['b', ['a']]]))).toEqual(['a', 'b', 'c']);
  });
  it('detects self-loops', () => {
    expect(() => topoSort(new Map([['a', ['a']]]))).toThrow(DagError);
  });
});
