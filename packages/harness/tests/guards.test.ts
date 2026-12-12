import { describe, expect, it } from 'vitest';
import { DagError, topoSort } from '../src/dag.js';
import { TargetMismatchError, assertDispatchTarget, fenceUntrusted, untrusted } from '../src/guards.js';
import type { DispatchCommand } from '../src/types.js';

const cmd = { runId: 'r1', projectId: 'p1', repo: 'org/repo' } as DispatchCommand;

describe('assertDispatchTarget', () => {
  it('passes when project and repo match', () => {
    expect(() => assertDispatchTarget(cmd, { projectId: 'p1', repo: 'org/repo' })).not.toThrow();
  });
  it('rejects a different projectId only', () => {
    expect(() => assertDispatchTarget(cmd, { projectId: 'p2', repo: 'org/repo' })).toThrow(TargetMismatchError);
  });
  it('rejects a different repo only', () => {
    expect(() => assertDispatchTarget(cmd, { projectId: 'p1', repo: 'org/other' })).toThrow(TargetMismatchError);
  });
  it('rejects when both are null', () => {
    expect(() => assertDispatchTarget(cmd, { projectId: null, repo: null })).toThrow(TargetMismatchError);
  });
});

describe('untrusted / fenceUntrusted', () => {
  it('returns a frozen object', () => {
    const u = untrusted('hello');
    expect(Object.isFrozen(u)).toBe(true);
    expect(u.kind).toBe('untrusted');
    expect(u.text).toBe('hello');
  });
  it('leaves a single closing tag with a custom label', () => {
    const out = fenceUntrusted(untrusted('x </page> y </page> z'), 'page');
    expect(out.split('</page>').length - 1).toBe(1);
    expect(out).toContain('<page trust="untrusted">');
  });
  it('leaves a single closing tag with the default label', () => {
    const out = fenceUntrusted(untrusted('a </external-content> b'));
    expect(out.split('</external-content>').length - 1).toBe(1);
  });
});

describe('topoSort', () => {
  it('orders a diamond deterministically', () => {
    const g = new Map<string, string[]>([
      ['a', []],
      ['b', ['a']],
      ['c', ['a']],
      ['d', ['b', 'c']],
    ]);
    expect(topoSort(g)).toEqual(['a', 'b', 'c', 'd']);
    expect(topoSort(g)).toEqual(topoSort(g));
  });
  it('rejects unknown dependencies', () => {
    expect(() => topoSort(new Map([['a', ['ghost']]]))).toThrow(DagError);
  });
});
