// @vitest-environment jsdom
import { parseSidebar, parseThreadPane, parseUsage, SidebarTracker } from '../../src/adapters/claude-code-web/sidebar';

// Synthetic sidebar mirroring the structure observed on claude.ai/code (names are fake).
const SIDEBAR = `
<nav>
  <a href="/code/project/chan_AAA" aria-label="Alpha, 실행 중"><span>Alpha</span></a>
  <a href="/code/project/chan_BBB" aria-label="Beta, 1개 스레드가 내 응답을 기다리고 있습니다"><span>Beta</span></a>
  <a href="/code/project/chan_CCC"><span>Gamma</span></a>
  <a href="/code/session_DDD"><span>Delta task</span> 클라우드 · 병합됨 · 풀 리퀘스트 2개</a>
  <a href="/code/project/chan_AAA?thread=cmsg_X">thread link is ignored</a>
</nav>
<button aria-label="사용량: 주간 · 모든 모델: 49%, (월) 오후 2:00에 초기화, 자동으로 압축됩니다"></button>`;

describe('parseSidebar', () => {
  beforeEach(() => { document.body.innerHTML = SIDEBAR; });
  it('reads project/session states from link labels', () => {
    const e = parseSidebar(document);
    expect(e.map((x) => [x.url, x.kind, x.name, x.state])).toEqual([
      ['https://claude.ai/code/project/chan_AAA', 'project', 'Alpha', 'working'],
      ['https://claude.ai/code/project/chan_BBB', 'project', 'Beta', 'needs_input'],
      ['https://claude.ai/code/project/chan_CCC', 'project', 'Gamma', 'idle'],
      ['https://claude.ai/code/session_DDD', 'session', 'Delta task', 'idle'],
    ]);
  });
  it('recognises English guesses', () => {
    document.body.innerHTML = '<a href="/code/project/chan_E" aria-label="Eps, running"></a><a href="/code/project/chan_F" aria-label="Phi, 2 threads waiting for your response"></a>';
    expect(parseSidebar(document).map((x) => x.state)).toEqual(['working', 'needs_input']);
  });
  it('reads the usage label verbatim minus the compaction note', () => {
    expect(parseUsage(document)).toBe('사용량: 주간 · 모든 모델: 49%, (월) 오후 2:00에 초기화');
  });
});

describe('signals', () => {
  it('parses waiting count, running, unread and none', () => {
    document.body.innerHTML = `
      <a href="/code/project/chan_A" aria-label="A, 3개 스레드가 내 응답을 기다리고 있습니다"></a>
      <a href="/code/project/chan_B" aria-label="B, 실행 중"></a>
      <a href="/code/project/chan_C" aria-label="C, 읽지 않은 메시지"></a>
      <a href="/code/project/chan_D" aria-label="D"></a>
      <a href="/code/session_E" aria-label="Plan, 4 진행 중인 일 클라우드 · 병합됨"></a>`;
    expect(parseSidebar(document).map((x) => x.signal)).toEqual([
      { kind: 'waiting', count: 3 }, { kind: 'running' }, { kind: 'unread' }, { kind: 'none' }, { kind: 'none' },
    ]);
    expect(parseSidebar(document)[2]!.name).toBe('C');
  });
  it('names with commas: status is the whole suffix after the last comma', () => {
    document.body.innerHTML = `
      <a href="/code/project/chan_A" aria-label="Alpha, running tests, 실행 중"></a>
      <a href="/code/project/chan_B" aria-label="Beta, unread inbox tool"></a>`;
    const e = parseSidebar(document);
    expect(e.map((x) => [x.name, x.signal.kind])).toEqual([['Alpha, running tests', 'running'], ['Beta, unread inbox tool', 'none']]);
  });
});

describe('SidebarTracker', () => {
  const e = (signal: import('../../src/core/project-signal').SidebarSignal) => [{ url: 'u', kind: 'project' as const, name: 'n', state: 'idle' as const, signal, evidence: 'e' }];
  it('reports raw signal changes only, never synthesises completion', () => {
    const t = new SidebarTracker();
    expect(t.diff(e({ kind: 'running' })).map((c) => c.signal.kind)).toEqual(['running']);
    expect(t.diff(e({ kind: 'running' }))).toEqual([]);
    expect(t.diff(e({ kind: 'none' })).map((c) => [c.signal.kind, c.state])).toEqual([['none', 'idle']]);
    expect(t.diff(e({ kind: 'waiting', count: 1 }))).toHaveLength(1);
    expect(t.diff(e({ kind: 'waiting', count: 1 }))).toEqual([]);
    expect(t.diff(e({ kind: 'waiting', count: 2 }))).toHaveLength(1);
  });
});

describe('parseThreadPane', () => {
  it('reads grouped thread links with unread flags, ignores links outside groups', () => {
    document.body.innerHTML = `
      <div role="group"><h3>진행 중 · 1</h3><a href="/code/project/chan_A?thread=t1">Run thing</a></div>
      <div role="group"><h3>내 답변 대기 중 · 1</h3><a href="/code/project/chan_A?thread=t2">Pick a plan 읽지 않음</a><a href="/code/project/chan_A?thread=t2">Pick a plan subtitle text</a></div>
      <div role="group"><h3>검토 준비 완료 · 1</h3><a href="/code/project/chan_A?thread=t3">Fix bug</a></div>
      <article><a href="/code/project/chan_A?thread=t9">mention in a message</a></article>`;
    expect(parseThreadPane(document)).toEqual([
      { url: 'https://claude.ai/code/project/chan_A?thread=t1', name: 'Run thing', group: 'running', unread: false },
      { url: 'https://claude.ai/code/project/chan_A?thread=t2', name: 'Pick a plan', group: 'waiting', unread: true },
      { url: 'https://claude.ai/code/project/chan_A?thread=t3', name: 'Fix bug', group: 'review', unread: false },
    ]);
  });
});
