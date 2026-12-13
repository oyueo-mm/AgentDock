import { describe, expect, it } from 'vitest';
import { buildFirePayload, renderSummary } from '../src/github/payload.js';
import type { Decision, HarnessConfig, Queue, QueueTask } from '../src/github/types.js';

const cfg: HarnessConfig = {
  enabled: true,
  mode: 'live',
  automation: 'autonomous',
  baseBranch: 'main',
  branchPrefix: 'harness/',
  maxActiveTasks: 1,
  maxDispatchPerDay: 4,
  maxAttemptsPerTask: 3,
  maxFixRounds: 3,
  claimLeaseHours: 6,
  autoMergeRisks: ['low'],
  autoMergeKinds: ['tests'],
};

const t1: QueueTask = {
  id: 't1',
  title: 'Title',
  goal: 'Goal',
  acceptance: ['a1'],
  deps: [],
  resources: ['area:x'],
  risk: 'low',
  requiredChecks: ['guard', 'check'],
  kind: 'tests',
  allowedPaths: ['a/b.ts'],
};
const queue: Queue = { version: 1, tasks: [t1] };

function parse(text: string | null) {
  expect(text).not.toBeNull();
  const m = /```json\n([\s\S]*)\n```/.exec(text as string);
  return JSON.parse(m![1]!);
}

describe('buildFirePayload', () => {
  it('returns null for none and merge', () => {
    expect(buildFirePayload({ action: 'none', reason: 'x' }, queue, cfg, 'o/r')).toBeNull();
    expect(buildFirePayload({ action: 'merge', taskId: 't1', pr: 1, branch: 'b', headSha: 'abc' }, queue, cfg, 'o/r')).toBeNull();
  });

  it('throws for a task not in the queue', () => {
    expect(() => buildFirePayload({ action: 'start', taskId: 'nope', attempt: 1, branch: 'b' }, queue, cfg, 'o/r')).toThrow(/unknown task nope/);
  });

  it('start carries attempt and wraps JSON in a HARNESS_TASK block', () => {
    const text = buildFirePayload({ action: 'start', taskId: 't1', attempt: 2, branch: 'harness/t1/a2' }, queue, cfg, 'o/r')!;
    expect(text.startsWith('HARNESS_TASK\n```json\n')).toBe(true);
    expect(text.endsWith('\n```')).toBe(true);
    const p = parse(text);
    expect(p).toMatchObject({ harness: 1, repo: 'o/r', baseBranch: 'main', action: 'start', branch: 'harness/t1/a2', attempt: 2 });
    expect(p.pr).toBeUndefined();
    expect(p.task).toMatchObject({ id: 't1', title: 'Title', goal: 'Goal', acceptance: ['a1'], kind: 'tests', allowedPaths: ['a/b.ts'] });
  });

  it('fix carries pr, headSha, failingChecks and round', () => {
    const d: Decision = { action: 'fix', taskId: 't1', pr: 7, branch: 'b', headSha: 'sha1', failingChecks: ['check'], round: 2 };
    const p = parse(buildFirePayload(d, queue, cfg, 'o/r'));
    expect(p).toMatchObject({ action: 'fix', pr: 7, headSha: 'sha1', failingChecks: ['check'], round: 2 });
    expect(p.attempt).toBeUndefined();
  });

  it('review carries pr, headSha and review refs', () => {
    const d: Decision = { action: 'review', taskId: 't1', pr: 9, branch: 'b', headSha: 'deadbeef' };
    const p = parse(buildFirePayload(d, queue, cfg, 'o/r'));
    expect(p).toMatchObject({
      action: 'review',
      pr: 9,
      headSha: 'deadbeef',
      reviewRefPass: 'harness-review/t1/deadbeef-pass',
      reviewRefFail: 'harness-review/t1/deadbeef-fail',
    });
    expect(p.round).toBeUndefined();
  });

  it('autoMergeAllowed is true only when eligible', () => {
    const d: Decision = { action: 'start', taskId: 't1', attempt: 1, branch: 'b' };
    expect(parse(buildFirePayload(d, queue, cfg, 'o/r')).autoMergeAllowed).toBe(true);
    expect(parse(buildFirePayload(d, queue, { ...cfg, automation: 'supervised' }, 'o/r')).autoMergeAllowed).toBe(false);
    expect(parse(buildFirePayload(d, queue, { ...cfg, autoMergeKinds: ['docs'] }, 'o/r')).autoMergeAllowed).toBe(false);
    const noKind: Queue = { version: 1, tasks: [{ ...t1, kind: undefined }] };
    expect(parse(buildFirePayload(d, noKind, cfg, 'o/r')).autoMergeAllowed).toBe(false);
  });
});

describe('renderSummary', () => {
  const base = {
    decision: { action: 'none', reason: 'idle' } as Decision,
    statuses: [{ id: 't1', state: 'ready', reason: 'a | b' }],
    notices: [] as string[],
    dispatchesLast24h: 3,
  };

  it('uses Dry Run or LIVE title', () => {
    expect(renderSummary(base, false)).toContain('## Harness Dry Run');
    expect(renderSummary(base, true)).toContain('## Harness LIVE');
  });

  it('escapes pipes in table reasons', () => {
    const out = renderSummary(base, false);
    expect(out).toContain('| `t1` | ready | a \\| b |');
    expect(out).toContain('최근 24시간 디스패치: 3');
    expect(out).toContain('**결정: 실행 없음** — idle');
  });

  it('adds the notices section only when notices exist', () => {
    expect(renderSummary(base, false)).not.toContain('확인 필요');
    const out = renderSummary({ ...base, notices: ['n1', 'n2'] }, false);
    expect(out).toContain('### 확인 필요');
    expect(out).toContain('- n1\n- n2');
  });
});
