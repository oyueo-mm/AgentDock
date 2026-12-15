// @vitest-environment jsdom
import { deriveState, evaluateRules } from '../../src/adapters/claude-code-web/detector';
import { rulesWithOverrides, CLAUDE_CODE_WEB_RULES } from '../../src/adapters/claude-code-web/rules';
import { parseSidebar } from '../../src/adapters/claude-code-web/sidebar';
import { addPhrase, buttonRegex, cleanOverrides, emptyOverrides, removePhrase, statusMatches } from '../../src/core/label-overrides';

describe('label overrides: validation', () => {
  it('adds plain phrases, rejects short/long/duplicate/too many/commas in statuses', () => {
    let o = emptyOverrides();
    const r = addPhrase(o, 'stop', '  작업\n멈추기 ');
    expect(r.ok && r.overrides.stop).toEqual(['작업 멈추기']);
    if (r.ok) o = r.overrides;
    expect(addPhrase(o, 'stop', '작업 멈추기').ok).toBe(false);
    expect(addPhrase(o, 'stop', 'x').ok).toBe(false);
    expect(addPhrase(o, 'stop', 'x'.repeat(41)).ok).toBe(false);
    expect(addPhrase(o, 'running', 'Alpha, 진행').ok).toBe(false);
    expect(addPhrase(o, 'nope' as never, '진행').ok).toBe(false);
    expect(addPhrase(o, 'approval', '확인').ok).toBe(false); // generic button words are refused
    expect(addPhrase(o, 'stop', 'Cancel').ok).toBe(false);
    expect(addPhrase(o, 'running', '완료').ok).toBe(true); // statuses are exact-match, so allowed
    for (let i = 0; i < 9; i++) { const x = addPhrase(o, 'stop', `멈춤${i}`); if (x.ok) o = x.overrides; }
    expect(addPhrase(o, 'stop', '하나 더').ok).toBe(false);
    expect(removePhrase(o, 'stop', '작업 멈추기').stop).toHaveLength(9);
  });
  it('cleanOverrides drops junk from storage', () => {
    expect(cleanOverrides({ stop: ['ok!', 5, 'a'], running: 'x', evil: ['y'] })).toEqual({ ...emptyOverrides(), stop: ['ok!'] });
    expect(cleanOverrides(null)).toEqual(emptyOverrides());
  });
  it('phrases are literal, never regular expressions', () => {
    const re = buttonRegex(['.*', 'a(b'])!;
    expect(re.test('anything')).toBe(false);
    expect(re.test('.* now')).toBe(true);
    expect(re.test('a(b')).toBe(true);
    expect(statusMatches(['진행 중'], ' 진행   중 ')).toBe(true);
    expect(statusMatches(['진행 중'], '진행 중입니다')).toBe(false);
  });
});

describe('label overrides: detection', () => {
  const page = (html: string, o = emptyOverrides()) => {
    document.body.innerHTML = `<main>${html}</main>`;
    const rules = rulesWithOverrides(o);
    return deriveState(evaluateRules(document, rules), rules);
  };
  it('no overrides = built-in rules unchanged', () => {
    expect(rulesWithOverrides(emptyOverrides())).toBe(CLAUDE_CODE_WEB_RULES);
    expect(page('<button>작업 멈추기</button>').state).toBe('idle');
  });
  it('an added stop label marks working, with its own rule id', () => {
    const o = { ...emptyOverrides(), stop: ['작업 멈추기'] };
    expect(page('<button>작업 멈추기</button>', o)).toEqual({ state: 'working', ruleId: 'custom-stop' });
    expect(page('<p>작업 멈추기</p>', o).state).toBe('idle'); // conversation text never matches
  });
  it('an added approval label beats working; built-ins still work', () => {
    const o = { ...emptyOverrides(), approval: ['실행 허락'] };
    expect(page('<button>중지</button><button>실행 허락</button>', o).state).toBe('needs_approval');
    expect(page('<button>Allow</button>', o).ruleId).toBe('approval-buttons');
  });
  it('sidebar: added statuses map to signals, marked +custom; built-ins win', () => {
    document.body.innerHTML = `<nav>
      <a href="/code/project/chan_A" aria-label="Alpha, 처리하는 중"></a>
      <a href="/code/project/chan_B" aria-label="Beta, 답변 필요"></a>
      <a href="/code/project/chan_C" aria-label="Gamma, 새 메시지"></a>
      <a href="/code/project/chan_D" aria-label="Delta, 실행 중"></a></nav>`;
    const before = parseSidebar(document);
    expect(before.map((e) => e.state)).toEqual(['idle', 'idle', 'idle', 'working']);
    const o = { ...emptyOverrides(), running: ['처리하는 중'], waiting: ['답변 필요'], unread: ['새 메시지'] };
    const e = parseSidebar(document, 'https://claude.ai', o);
    expect(e.map((x) => [x.name, x.signal.kind, x.evidence])).toEqual([
      ['Alpha', 'running', 'sidebar:running+custom'],
      ['Beta', 'waiting', 'sidebar:waiting-for-user+custom'],
      ['Gamma', 'unread', 'sidebar:unread+custom'],
      ['Delta', 'running', 'sidebar:running'],
    ]);
  });
});
