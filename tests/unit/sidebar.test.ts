// @vitest-environment jsdom
import { parseSidebar, parseUsage, SidebarTracker } from '../../src/adapters/claude-code-web/sidebar';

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

describe('SidebarTracker', () => {
  const entry = (state: 'working' | 'idle' | 'needs_input') => [{ url: 'u', kind: 'project' as const, name: 'n', state, evidence: 'e' }];
  it('first sighting reported, running -> idle is completed, then quiet', () => {
    const t = new SidebarTracker();
    expect(t.diff(entry('working')).map((c) => c.state)).toEqual(['working']);
    expect(t.diff(entry('working'))).toEqual([]);
    expect(t.diff(entry('idle')).map((c) => c.state)).toEqual(['completed']);
    expect(t.diff(entry('idle'))).toEqual([]);
  });
  it('running blinking off briefly is not a completion', () => {
    const t = new SidebarTracker();
    t.diff(entry('working'), 0, 3000);
    expect(t.diff(entry('idle'), 1000, 3000)).toEqual([]);
    expect(t.diff(entry('working'), 1500, 3000)).toEqual([]);
    expect(t.diff(entry('idle'), 2000, 3000)).toEqual([]);
    expect(t.diff(entry('idle'), 5100, 3000).map((c) => c.state)).toEqual(['completed']);
  });
  it('waiting -> idle is not a completion', () => {
    const t = new SidebarTracker();
    t.diff(entry('needs_input'));
    expect(t.diff(entry('idle')).map((c) => c.state)).toEqual(['idle']);
  });
});
