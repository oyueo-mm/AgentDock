import { backupFileName, buildBackup, claudeUrl, parseBackup, planRestore, type BackupData } from '../../src/core/backup';

const P = 'claude-code-web:/code/project/chan_FAKE';
const q = (id: string, text = 't', extra = {}) => ({ id, targetKey: P, text, createdAt: 1, updatedAt: 1, ...extra });
const png = 'data:image/png;base64,iVBORw0KGgo=';
const data = (over: Partial<BackupData> = {}): BackupData => ({ settings: {}, queue: [], links: {}, workspaces: [], images: {}, ...over });
const roundtrip = (d: BackupData) => parseBackup(JSON.stringify(buildBackup(d, '0.9.1', new Date('2026-12-13T00:00:00Z'))));

describe('backup file', () => {
  it('round-trips settings, queue, links, workspaces and images', () => {
    const d = data({
      settings: { volume: 0.3, skipWhenViewing: false, notifyOn: { completed: false, needs_approval: true, needs_input: true, error: true, limit_reached: true }, alertModes: { [P]: 'attention' } },
      queue: [q('qa1', '지시문', { images: 1 }), q('qa2')],
      links: { [P]: { github: 'https://github.com/x/y', custom: [{ label: 'doc', url: 'https://example.com/d' }] } },
      workspaces: [{ id: 'wabc', name: '오전', createdAt: 5, urls: ['https://claude.ai/code/project/chan_FAKE'] }],
      images: { qa1: [png] },
    });
    const r = roundtrip(d);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toEqual(d);
    expect(r.meta.appVersion).toBe('0.9.1');
    expect(backupFileName(new Date(2026, 11, 13, 9, 5))).toBe('agentdock-backup-20261213-0905.json');
  });
  it('rejects other files and versions', () => {
    expect(parseBackup('nope')).toEqual({ ok: false, reason: 'JSON 파일이 아닙니다' });
    expect(parseBackup('{"format":"x"}').ok).toBe(false);
    expect(parseBackup('{"format":"agentdock-backup","version":2}').ok).toBe(false);
  });
  it('drops anything unsafe or unknown instead of trusting the file', () => {
    const r = parseBackup(JSON.stringify({
      format: 'agentdock-backup', version: 1,
      settings: { volume: 7, enabled: 'yes', pausedUntil: 999, evil: 1, alertModes: { a: 'all', b: 'boom' } },
      queue: [q('qa1'), q('qa1'), q('bad id'), { ...q('qa3'), targetKey: 'https://evil' }, q('qa4', '   '), q('qa5', 'x', { images: 3 })],
      links: { [P]: { github: 'javascript:alert(1)', chatgpt: 'https://chatgpt.com/g', custom: [{ label: 'x', url: 'file:///etc' }] }, other: { github: 'https://x.y' } },
      workspaces: [{ id: 'w1', name: 'a', urls: ['https://evil.com/', 'http://claude.ai/x', 'https://claude.ai/code/x'] }, { id: 'w2', name: 'b', urls: ['https://evil.com'] }],
      images: { qa1: ['data:image/svg+xml;base64,AAAA', png], nope: [png] },
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.settings).toEqual({ volume: 1, alertModes: { a: 'all' } });
    const b = parseBackup(JSON.stringify({ format: 'agentdock-backup', version: 1, settings: { completionConfirmMs: 9e12, minWorkingMsForCompletion: -5, renotifyMinutes: 1e6, __proto__: { enabled: false } } }));
    expect(b.ok && b.data.settings).toEqual({ completionConfirmMs: 30_000, minWorkingMsForCompletion: 0, renotifyMinutes: 60 });
    expect(({} as Record<string, unknown>).enabled).toBeUndefined();
    expect(r.data.queue.map((x) => x.id)).toEqual(['qa1', 'qa5']);
    expect(r.data.queue[1]!.images).toBeUndefined(); // images not in the file → text only
    expect(r.data.queue[0]!.images).toBe(1);
    expect(r.data.links).toEqual({ [P]: { chatgpt: 'https://chatgpt.com/g', custom: [] } });
    expect(r.data.workspaces).toEqual([{ id: 'w1', name: 'a', createdAt: 0, urls: ['https://claude.ai/code/x'] }]);
    expect(r.data.images).toEqual({ qa1: [png] });
    expect(claudeUrl('https://claude.ai.evil.com/')).toBeNull();
    expect(claudeUrl('https://claude.ai/logout')).toBeNull();
    expect(claudeUrl('https://claude.ai/settings/billing')).toBeNull();
    expect(claudeUrl('https://claude.ai/code/session_x')).toBe('https://claude.ai/code/session_x');
    expect(claudeUrl('https://claude.ai/project/abc')).toBe('https://claude.ai/project/abc');
  });
});

describe('restore plan', () => {
  const cur = data({ settings: { volume: 0.5 }, queue: [q('qa1', 'mine')], links: { [P]: { github: 'https://github.com/mine', custom: [] } }, workspaces: [{ id: 'w1', name: 'm', createdAt: 1, urls: ['https://claude.ai/a'] }] });
  const bak = data({ settings: { volume: 0.2, soundEnabled: false }, queue: [q('qa1', 'theirs'), q('qa2', 'new', { images: 1 })], links: { [P]: { github: 'https://github.com/theirs', custom: [] }, 'claude-code-web:/code/project/chan_B': { custom: [] } }, workspaces: [{ id: 'w1', name: 't', createdAt: 1, urls: ['https://claude.ai/b'] }, { id: 'w2', name: 'n', createdAt: 2, urls: ['https://claude.ai/c'] }], images: { qa2: [png] } });
  it('merge keeps what is here and adds only what is missing', () => {
    const p = planRestore(cur, bak, 'merge');
    expect(p.queue.map((x) => `${x.id}:${x.text}`)).toEqual(['qa1:mine', 'qa2:new']);
    expect(p.links[P]!.github).toBe('https://github.com/mine');
    expect(Object.keys(p.links)).toHaveLength(2);
    expect(p.workspaces.map((w) => w.name)).toEqual(['m', 'n']);
    expect(p.settings).toEqual({ volume: 0.5, soundEnabled: false });
    expect(p.summary.settings).toBe(true);
    const modes = planRestore(data({ settings: { alertModes: { x: 'off' } } }), data({ settings: { alertModes: { x: 'all', y: 'attention' } } }), 'merge');
    expect(modes.settings.alertModes).toEqual({ x: 'off', y: 'attention' });
    expect(p.imageIds).toEqual(['qa2']);
    expect(p.summary).toMatchObject({ queueAdded: 1, queueKept: 1, links: 1, workspaces: 1, images: 1 });
  });
  it('replace makes the backup the state', () => {
    const p = planRestore(cur, bak, 'replace');
    expect(p.queue.map((x) => x.text)).toEqual(['theirs', 'new']);
    expect(p.settings).toEqual(bak.settings);
    expect(p.workspaces).toEqual(bak.workspaces);
  });
});

describe('v0.11.0 settings in backups', () => {
  it('keeps valid focus keys, names and renotify limit; drops the rest', () => {
    const r = parseBackup(JSON.stringify({
      format: 'agentdock-backup', version: 1,
      settings: { renotifyMax: 50, focusKeys: [P, 'https://evil', P, 3], projectNames: { [P]: ' 결제\n서비스 ', other: 'x', [`${P}2`]: '   ' } },
    }));
    expect(r.ok && r.data.settings).toEqual({ renotifyMax: 10, focusKeys: [P], projectNames: { [P]: '결제 서비스' } });
  });
  it('merge keeps current names per key and adds the backup\'s other names', () => {
    const Q = `${P}_2`;
    const cur = data({ settings: { projectNames: { [P]: '내 이름' } } });
    const bk = data({ settings: { projectNames: { [P]: '옛 이름', [Q]: '다른' } } });
    const plan = planRestore(cur, bk, 'merge');
    expect(plan.settings.projectNames).toEqual({ [P]: '내 이름', [Q]: '다른' });
    expect(plan.summary.settings).toBe(true);
  });
});

describe('v0.14.0 groups in backups', () => {
  it('validates and merges groups per key', () => {
    const r = parseBackup(JSON.stringify({ format: 'agentdock-backup', version: 1, settings: { projectGroups: { [P]: ' 업무\n', bad: 'x', [`${P}2`]: '' } } }));
    expect(r.ok && r.data.settings).toEqual({ projectGroups: { [P]: '업무' } });
    const plan = planRestore(data({ settings: { projectGroups: { [P]: '현재' } } }), data({ settings: { projectGroups: { [P]: '옛', [`${P}_2`]: '다른' } } }), 'merge');
    expect(plan.settings.projectGroups).toEqual({ [P]: '현재', [`${P}_2`]: '다른' });
  });
});
