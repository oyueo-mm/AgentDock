import fixture from '../fixtures/ideadock-backup-v2.json';
import { draftFor, githubRepo, IdeaDockFormatError, matchProjects, parseIdeaDockBackup } from '../../src/core/ideadock';

const P = 'claude-code-web:/code/project/chan_A';

describe('githubRepo', () => {
  it('normalises GitHub repo URLs and rejects others', () => {
    expect(githubRepo('https://github.com/Example/Fake-App/tree/main')).toBe('example/fake-app');
    expect(githubRepo('https://www.github.com/a/b.git')).toBe('a/b');
    expect(githubRepo('https://github.com/onlyowner')).toBeNull();
    expect(githubRepo('https://gitlab.com/a/b')).toBeNull();
    expect(githubRepo('javascript:alert(1)')).toBeNull();
  });
});

describe('parseIdeaDockBackup', () => {
  it('keeps open ideas and open improvements only, drops body/images', () => {
    const r = parseIdeaDockBackup(fixture, 5);
    expect(r.total).toBe(4);
    expect(r.importedAt).toBe(5);
    expect(r.items.map((i) => i.id)).toEqual(['i1', 'i2']);
    expect(r.items[0]).toEqual({ id: 'i1', title: '가상 앱 개선', repos: ['example/fake-app'], improvements: [{ id: 'm1', text: '로그인 화면 문구 정리' }] });
    expect(JSON.stringify(r)).not.toContain('본문');
    expect(JSON.stringify(r)).not.toContain('AAAA');
  });

  it('accepts v1, a bare array and { ideas }', () => {
    const ideas = fixture.sources[0]!.ideas;
    expect(parseIdeaDockBackup({ ...fixture, schema: 'ideadock-migration-v1' }, 0).items).toHaveLength(2);
    expect(parseIdeaDockBackup(ideas, 0).items).toHaveLength(2);
    expect(parseIdeaDockBackup({ ideas }, 0).items).toHaveLength(2);
  });

  it('rejects unknown or broken files', () => {
    expect(() => parseIdeaDockBackup({ schema: 'ideadock-migration-v9', sources: [] }, 0)).toThrow(IdeaDockFormatError);
    expect(() => parseIdeaDockBackup({ foo: 1 }, 0)).toThrow(IdeaDockFormatError);
    expect(() => parseIdeaDockBackup('x', 0)).toThrow(IdeaDockFormatError);
    expect(() => parseIdeaDockBackup([{ title: 'no id' }], 0)).toThrow(IdeaDockFormatError);
    expect(() => parseIdeaDockBackup({ schema: 'ideadock-migration-v2' }, 0)).toThrow(IdeaDockFormatError);
  });
});

describe('matchProjects / draftFor', () => {
  const { items } = parseIdeaDockBackup(fixture, 0);
  it('matches by the project GitHub link, case-insensitively', () => {
    expect(matchProjects(items[0]!, { [P]: { github: 'https://github.com/example/fake-app', custom: [] } })).toEqual([P]);
    expect(matchProjects(items[0]!, { [P]: { github: 'https://github.com/example/other', custom: [] } })).toEqual([]);
    expect(matchProjects(items[1]!, { [P]: { github: 'https://github.com/example/fake-app', custom: [] } })).toEqual([]);
  });
  it('drafts carry the idea title', () => {
    expect(draftFor(items[0]!, 'm1')).toBe('[IdeaDock · 가상 앱 개선] 로그인 화면 문구 정리');
    expect(draftFor(items[0]!)).toBe('[IdeaDock · 가상 앱 개선]\n- 로그인 화면 문구 정리');
  });
});
