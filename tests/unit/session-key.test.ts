import { isConcreteSession, sessionKeyFromUrl } from '../../src/core/session-key';

describe('sessionKeyFromUrl', () => {
  it('extracts session ids and ignores query/hash', () => {
    expect(sessionKeyFromUrl('https://claude.ai/code/session_ABC123?x=1#y')).toBe('claude-code-web:session_ABC123');
    expect(sessionKeyFromUrl('https://claude.ai/code/session_ABC123/')).toBe('claude-code-web:session_ABC123');
  });
  it('keeps different sessions distinct', () => {
    expect(sessionKeyFromUrl('https://claude.ai/code/session_A')).not.toBe(sessionKeyFromUrl('https://claude.ai/code/session_B'));
    expect(sessionKeyFromUrl('https://claude.ai/code/project/p1?thread=t1')).not.toBe(sessionKeyFromUrl('https://claude.ai/code/project/p1?thread=t2'));
  });
  it('rejects other hosts and non-code pages', () => {
    expect(sessionKeyFromUrl('https://evil.example/code/session_A')).toBeNull();
    expect(sessionKeyFromUrl('https://claude.ai/chat/123')).toBeNull();
    expect(sessionKeyFromUrl('not a url')).toBeNull();
  });
  it('flags the landing page as not concrete', () => {
    expect(isConcreteSession('https://claude.ai/code')).toBe(false);
    expect(isConcreteSession('https://claude.ai/code/session_A')).toBe(true);
  });
});
