import { buildReport } from '../../src/core/report';
import { DEFAULT_SETTINGS, type AlertRecord, type SessionRecord } from '../../src/core/types';

const key = 'claude-code-web:/code/project/chan_SECRETPROJECT';
const alert: AlertRecord = { id: `ad:${key}:1`, sessionKey: key, state: 'needs_input', at: 1000, label: 'Secret Project · Private thread', read: false, renotifyCount: 0, reason: '사이드바: 응답 대기 스레드 0→1개', targetUrl: 'https://claude.ai/code/project/chan_SECRETPROJECT?thread=cmsg_PRIVATE' };
const session: SessionRecord = { sessionKey: key, adapter: 'claude-code-web', url: 'https://claude.ai/code/project/chan_SECRETPROJECT', label: 'Secret Project', state: 'needs_input', confidence: 'medium', evidence: 'sidebar:waiting-for-user', source: 'dom-rule', stateSince: 900, lastSeenAt: 2000, acknowledged: false };

describe('buildReport', () => {
  it('contains the grounds but no names, URLs or keys', () => {
    const text = buildReport({
      version: '0.6.1', now: 5000, kind: 'nothing-to-do', alert, session,
      signal: { waitingAnnounced: 1, unreadAnnounced: false, lastAt: 1000, last: 'waiting', reporters: { 'tab:7': { kind: 'waiting', at: 1000 } } },
      related: [alert],
      diag: [{ rules: { 'stop-button': false }, derived: 'idle', notificationHookInstalled: true, pageNotificationsSeen: 0, notificationPermission: 'granted', sidebarEntries: 3, sidebarStates: { idle: 3 }, pageDetector: false, url: 'https://claude.ai/code/project/chan_SECRETPROJECT', scope: 'document' }],
      settings: DEFAULT_SETTINGS,
    });
    for (const secret of ['SECRET', 'Secret', 'Private', 'PRIVATE', 'chan_', 'cmsg_', 'https://', 'tab:7']) expect(text).not.toContain(secret);
    const r = JSON.parse(text);
    expect(r.feedback).toBe('nothing-to-do');
    expect(r.target).toBe('project');
    expect(r.alert.reason).toBe('사이드바: 응답 대기 스레드 0→1개');
    expect(r.alert.hadThreadTarget).toBe(true);
    expect(r.signal.reporters).toEqual([{ kind: 'waiting', ageSec: 4 }]);
  });
});
