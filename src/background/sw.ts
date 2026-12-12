import { alertGroup, applyObservation, cleanTitle, type NotifyState } from '../core/reducer';
import { sessionKeyFromUrl } from '../core/session-key';
import type { AlertRecord, ContentMessage, DetectorDiagnostics, Observation, SessionRecord, SessionState, Settings } from '../core/types';
import { soundFor } from '../offscreen/tones';
import { deliveryFor } from '../core/alert-policy';
import { itemsFor, recommend, safeUrl, type QueueItem } from '../core/workspace';
import { playSound } from './sound';
import { CHECK_PERIOD_MINUTES, checkForUpdate, type UpdateState } from './update-check';
import { getSettings, withState, type PersistedState } from './storage';

const HEARTBEAT_LOST_MS = 5 * 60_000;
const MAX_RENOTIFY = 5;
const diagByTab = new Map<number, DetectorDiagnostics>();

// ---------- alerts ----------

const TITLE: Record<NotifyState, string> = {
  completed: '작업 완료',
  needs_approval: '승인 요청',
  needs_input: '응답 필요',
  error: '오류 발생',
  limit_reached: '한도 도달',
};

/**
 * A thread page (…/project/chan_X?thread=T) and the sidebar entry for its project
 * (…/project/chan_X) describe the same event from two keys. Collapse alerts of the
 * same kind for one project within a short window. Trade-off: two different threads
 * of one project finishing within 15s of each other produce one alert (the panel still
 * shows both states).
 */
// Both paths report one event within seconds (each has a ~3s confirm delay). Keep the window short so
// an older alert on the other key can never swallow a genuinely new event.
const CROSS_KEY_WINDOW_MS = 15_000;

function raiseAlert(s: PersistedState, settings: Settings, session: SessionRecord, state: NotifyState, now: number): AlertRecord | null {
  const group = alertGroup(session.sessionKey, state);
  const last = s.lastAlertAt[group] ?? 0;
  const lastKey = s.lastAlertKey?.[group];
  s.lastAlertAt[group] = now;
  s.lastAlertKey = { ...(s.lastAlertKey ?? {}), [group]: session.sessionKey };
  // Only collapse when the *other* key of the pair already announced it; a repeat on the
  // same key is a new event (the reducer already dedupes same-key repeats).
  if (now - last < CROSS_KEY_WINDOW_MS && lastKey !== undefined && lastKey !== session.sessionKey) return null;
  const alert: AlertRecord = { id: `ad:${session.sessionKey}:${now}`, sessionKey: session.sessionKey, state, at: now, label: session.label, read: false, renotifyCount: 0 };
  s.alerts.push(alert);
  void showSystemAlert(alert, settings, false);
  return alert;
}

async function showSystemAlert(alert: AlertRecord, settings: Settings, isRepeat: boolean, force = false) {
  const d = force ? { system: true, sound: settings.soundEnabled } : deliveryFor(settings, alert.sessionKey, alert.state, Date.now());
  if (!d.system) return;
  const state = alert.state as NotifyState;
  const needsAction = state === 'needs_approval' || state === 'needs_input';
  await chrome.notifications.create(alert.id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `${isRepeat ? '[다시 알림] ' : ''}${TITLE[state]} · ${alert.label}`,
    message: (needsAction ? 'Claude Code가 사용자를 기다리고 있습니다. 클릭하면 세션으로 이동합니다.' : '클릭하면 세션으로 이동합니다.') + (await queuedHint(alert.sessionKey, state)),
    priority: needsAction ? 2 : 1,
    requireInteraction: needsAction,
    silent: d.sound, // our own sound replaces the OS default when enabled
  });
  if (d.sound) await playSound(soundFor(state), settings.volume).catch(() => {});
}

/** "대기열 N개" hint on completion alerts: the next instruction is ready to go. */
async function queuedHint(sessionKey: string, state: NotifyState): Promise<string> {
  if (state !== 'completed') return '';
  const q = ((await chrome.storage.local.get('queue')).queue as QueueItem[] | undefined) ?? [];
  const n = itemsFor(q, sessionKey).length;
  return n ? ` 다음 지시문 ${n}개가 대기열에 준비되어 있습니다.` : '';
}

async function refreshBadge(s: PersistedState) {
  const unread = s.alerts.filter((a) => !a.read);
  const urgent = unread.some((a) => a.state !== 'completed');
  await chrome.action.setBadgeText({ text: unread.length ? String(Math.min(unread.length, 99)) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: urgent ? '#d93025' : '#1a73e8' });
}

// ---------- observations ----------

async function handleObservation(obs: Observation, url: string, title: string, tabId?: number, windowId?: number, remote = false) {
  const sessionKey = sessionKeyFromUrl(url);
  if (!sessionKey) return;
  await withState(async (s, settings) => {
    // The tab switched sessions (SPA navigation): the old session lost its tab.
    if (remote) { tabId = undefined; windowId = undefined; }
    if (tabId !== undefined) {
      const prevKey = s.tabs[String(tabId)];
      if (prevKey && prevKey !== sessionKey) markDisconnected(s, prevKey, 'tab-navigated-away', obs.at);
      s.tabs[String(tabId)] = sessionKey;
    }
    const res = applyObservation(s.sessions[sessionKey], { sessionKey, url, title, tabId, windowId }, obs, settings, s.lastNotified[sessionKey] ?? null);
    s.sessions[sessionKey] = res.session;
    s.lastNotified[sessionKey] = res.lastNotified;
    s.heartbeats[sessionKey] = obs.at;
    if (res.alert) raiseAlert(s, settings, res.session, res.alert, obs.at);
    // Only real progress resolves an attention alert; unknown (reload, freeze) is not a resolution.
    if (res.changed && (res.session.state === 'working' || res.session.state === 'idle' || res.session.state === 'disconnected')) resolveAlerts(s, sessionKey);
    await refreshBadge(s);
  });
}

/** Sidebar entries seen by any Claude Code tab: refresh liveness and re-sync unknown ones. */
async function handleRemoteHeartbeat(entries: Array<{ url: string; name: string; state: SessionState }>, usage: string | null) {
  const now = Date.now();
  const resync = await withState((s) => {
    if (usage) s.usage = { label: usage, at: now };
    const out: typeof entries = [];
    for (const e of entries) {
      const key = sessionKeyFromUrl(e.url);
      if (!key) continue;
      s.heartbeats[key] = now;
      const sess = s.sessions[key];
      if (sess && (sess.state === 'unknown' || sess.state === 'disconnected') && e.state !== 'unknown') out.push(e);
    }
    return out;
  });
  for (const e of resync) {
    await handleObservation({ state: e.state, source: 'dom-rule', confidence: 'medium', evidence: 'sidebar:resync', at: now }, e.url, e.name, undefined, undefined, true);
  }
}

/** When the session leaves an attention state, its alerts are resolved (no more re-notify). */
function resolveAlerts(s: PersistedState, sessionKey: string) {
  for (const a of s.alerts) if (a.sessionKey === sessionKey && !a.read && a.state !== 'completed') a.renotifyCount = MAX_RENOTIFY;
}

function markDisconnected(s: PersistedState, key: string, evidence: string, at: number) {
  const sess = s.sessions[key];
  if (!sess || sess.state === 'disconnected') return;
  // Never turn a disconnect into "completed": the state is simply disconnected.
  s.sessions[key] = { ...sess, state: 'disconnected', confidence: 'high', evidence, source: 'lifecycle', stateSince: at, tabId: undefined };
}

type PanelMessage = { type: string; target?: string; sessionKey?: string; kind?: 'completed' | 'attention' | 'error' };

chrome.runtime.onMessage.addListener((raw: unknown, sender, reply) => {
  const msg = raw as ContentMessage | PanelMessage;
  if ((msg as PanelMessage).target === 'offscreen') return false;
  const tabId = sender.tab?.id;
  const windowId = sender.tab?.windowId;
  switch (msg.type) {
    case 'observation': {
      const m = msg as Extract<ContentMessage, { type: 'observation' }>;
      void handleObservation(m.obs, m.url, m.title, tabId, windowId, m.remote === true);
      return false;
    }
    case 'heartbeat': {
      const m = msg as Extract<ContentMessage, { type: 'heartbeat' }>;
      if (tabId !== undefined) diagByTab.set(tabId, m.diag);
      const key = sessionKeyFromUrl(m.url);
      void handleRemoteHeartbeat(m.remote ?? [], m.usage);
      if (!key) return false;
      void withState((s) => {
        s.heartbeats[key] = Date.now();
        if (tabId !== undefined) s.tabs[String(tabId)] = key;
        const sess = s.sessions[key];
        if (sess) { sess.lastSeenAt = Date.now(); sess.label = cleanTitle(m.title) || sess.label; sess.tabId = tabId; sess.windowId = windowId; }
        if (!sess || m.diag.derived === 'unknown' || sess.state === 'disconnected') return sess?.state === 'disconnected' && m.diag.derived !== 'unknown';
        if (sess.state === m.diag.derived || (sess.state === 'completed' && m.diag.derived === 'idle')) return false;
        // Signals disagree (e.g. a page notification said "done" but the page still shows work): trust the live page.
        return true;
      }).then((resync) => {
        // Re-sync after heartbeat loss, browser/SW restart or disagreeing signals, using the page's current view.
        if (resync) void handleObservation({ state: m.diag.derived, source: 'dom-rule', confidence: 'medium', evidence: 'heartbeat-resync', at: Date.now() }, m.url, m.title, tabId, windowId);
      });
      return false;
    }
    case 'panel:get':
      void withState((s) => s).then(async (s) => reply({ state: s, settings: await getSettings(), diag: Object.fromEntries(diagByTab) }));
      return true;
    case 'panel:focus':
      void focusSession(String((msg as PanelMessage).sessionKey)).then(() => reply({ ok: true }));
      return true;
    case 'panel:test-sound':
      void getSettings().then((st) => playSound((msg as PanelMessage).kind ?? 'completed', st.volume)).then(() => reply({ ok: true }));
      return true;
    case 'panel:test-notification':
      void getSettings().then((st) =>
        showSystemAlert({ id: `ad:test:${Date.now()}`, sessionKey: 'test', state: 'needs_approval', at: Date.now(), label: '테스트', read: false, renotifyCount: 0 }, st, false, true),
      ).then(() => reply({ ok: true }));
      return true;
    case 'panel:check-update':
      void runUpdateCheck(true).then((u) => reply(u));
      return true;
    case 'panel:open-link':
      void openLink(String((msg as PanelMessage & { url?: string }).url ?? '')).then((r) => reply(r));
      return true;
    case 'panel:mark-all-read':
      void withState(async (s) => { for (const a of s.alerts) a.read = true; await refreshBadge(s); }).then(() => reply({ ok: true }));
      return true;
    case 'panel:forget':
      void withState((s) => {
        const key = String((msg as PanelMessage).sessionKey);
        delete s.sessions[key]; delete s.lastNotified[key]; delete s.heartbeats[key];
        s.alerts = s.alerts.filter((a) => a.sessionKey !== key);
      }).then(() => reply({ ok: true }));
      return true;
  }
  return false;
});

// ---------- focusing the source session ----------

async function focusSession(sessionKey: string) {
  const { sess } = await withState(async (s) => {
    const sess = s.sessions[sessionKey];
    for (const a of s.alerts) if (a.sessionKey === sessionKey) a.read = true;
    if (sess) sess.acknowledged = true; // seen != resolved: state is left untouched
    await refreshBadge(s);
    return { sess };
  });
  if (!sess) return;
  const tab = await findTabFor(sess);
  if (tab?.id !== undefined) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    const created = await chrome.tabs.create({ url: sess.url });
    if (created.windowId !== undefined) await chrome.windows.update(created.windowId, { focused: true });
  }
}

/** Reuse an existing tab for this exact session instead of opening a duplicate. */
async function findTabFor(sess: SessionRecord): Promise<chrome.tabs.Tab | undefined> {
  if (sess.tabId !== undefined) {
    const t = await chrome.tabs.get(sess.tabId).catch(() => undefined);
    if (t?.url && sessionKeyFromUrl(t.url) === sess.sessionKey) return t;
  }
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/code*' });
  return tabs.find((t) => t.url && sessionKeyFromUrl(t.url) === sess.sessionKey);
}

chrome.notifications.onClicked.addListener((id) => {
  void chrome.notifications.clear(id);
  if (!id.startsWith('ad:') || id.startsWith('ad:test:') || id.startsWith('ad:update:')) return;
  const key = id.slice(3, id.lastIndexOf(':'));
  void focusSession(key);
});

// ---------- tab lifecycle ----------

chrome.tabs.onRemoved.addListener((tabId) => {
  void withState((s) => {
    const key = s.tabs[String(tabId)];
    delete s.tabs[String(tabId)];
    diagByTab.delete(tabId);
    if (key && !Object.values(s.tabs).includes(key)) markDisconnected(s, key, 'tab-closed', Date.now());
  });
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.discarded) {
    void withState((s) => {
      const key = s.tabs[String(tabId)];
      if (key) markDisconnected(s, key, 'tab-discarded', Date.now());
    });
  }
});

// ---------- periodic checks (re-notify, heartbeat loss) ----------

chrome.alarms.create('tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'tick') return;
  void withState(async (s, settings) => {
    const now = Date.now();
    for (const [key, sess] of Object.entries(s.sessions)) {
      const hb = s.heartbeats[key] ?? 0;
      if (sess.state !== 'disconnected' && sess.state !== 'unknown' && now - hb > HEARTBEAT_LOST_MS) {
        s.sessions[key] = { ...sess, state: 'unknown', confidence: 'high', evidence: 'heartbeat-lost', source: 'lifecycle', stateSince: now };
      }
    }
    if (settings.renotifyMinutes > 0) {
      for (const al of s.alerts) {
        const sess = s.sessions[al.sessionKey];
        if (al.read || al.state === 'completed' || al.renotifyCount >= MAX_RENOTIFY) continue;
        if (sess?.state === 'unknown') continue; // can't tell yet: keep the reminder alive
        if (!sess || sess.state !== al.state) { al.renotifyCount = MAX_RENOTIFY; continue; } // resolved
        const last = al.at + (al.renotifyCount + 1) * settings.renotifyMinutes * 60_000;
        if (now >= last) {
          al.renotifyCount++;
          await showSystemAlert(al, settings, true);
        }
      }
    }
    await refreshBadge(s);
  });
});

// ---------- startup / install ----------

async function onStartup() {
  // After a browser restart previous tabs are gone; their sessions are re-confirmed when content scripts report in.
  await withState(async (s) => {
    s.tabs = {};
    const now = Date.now();
    for (const [key, sess] of Object.entries(s.sessions)) {
      if (sess.state !== 'disconnected') s.sessions[key] = { ...sess, state: 'unknown', confidence: 'high', evidence: 'browser-restarted', source: 'lifecycle', stateSince: now, tabId: undefined };
    }
    await refreshBadge(s);
  });
}
chrome.runtime.onStartup.addListener(() => void onStartup());
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  // Inject into already-open Claude Code tabs so the user doesn't need to reload them.
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/code*' });
  for (const t of tabs) {
    if (t.id === undefined) continue;
    await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content/claude-main.js'], world: 'MAIN' }).catch(() => {});
    await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content/claude-isolated.js'] }).catch(() => {});
  }
});

// ---------- update check (public GitHub Releases, every 6h + manual) ----------

async function runUpdateCheck(manual: boolean): Promise<UpdateState> {
  const current = chrome.runtime.getManifest().version;
  const prev = (await chrome.storage.local.get('update')).update as UpdateState | undefined;
  const result = await checkForUpdate(current);
  const next: UpdateState = { ...result, notifiedVersion: prev?.notifiedVersion };
  // A failed check keeps the last known release so the banner doesn't flicker.
  if (!result.latest && prev?.latest) { next.latest = prev.latest; next.available = prev.available && prev.current === current; }
  if (next.available && next.latest && next.notifiedVersion !== next.latest.version && !manual) {
    next.notifiedVersion = next.latest.version;
    await chrome.notifications.create(`ad:update:${next.latest.version}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `AgentDock ${next.latest.version} 업데이트 가능`,
      message: `현재 ${current}. 클릭하면 릴리스 페이지와 업데이트 방법을 엽니다. 설정과 기록은 유지됩니다.`,
      priority: 0,
    });
  }
  await chrome.storage.local.set({ update: next });
  return next;
}

chrome.alarms.create('update-check', { periodInMinutes: CHECK_PERIOD_MINUTES, delayInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'update-check') void runUpdateCheck(false); });
chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith('ad:update:')) return;
  void chrome.notifications.clear(id);
  void chrome.storage.local.get('update').then((r) => {
    const u = r.update as UpdateState | undefined;
    if (u?.latest?.url) void chrome.tabs.create({ url: u.latest.url });
  });
});

// ---------- quick switch: open linked services, reusing the tab AgentDock opened ----------

/**
 * Without the broad "tabs" permission we cannot read other sites' tab URLs, so we
 * remember which tab we opened for each link (session storage: cleared on browser
 * restart, when tab ids change) and re-activate it while it is still open.
 */
async function openLink(raw: string): Promise<{ ok: boolean; reused?: boolean }> {
  const url = safeUrl(raw);
  if (!url) return { ok: false };
  const store = (await chrome.storage.session.get('openedTabs')).openedTabs as Record<string, number> | undefined;
  const opened = store ?? {};
  const prev = opened[url];
  if (prev !== undefined) {
    const t = await chrome.tabs.get(prev).catch(() => undefined);
    if (t?.id !== undefined) {
      await chrome.tabs.update(t.id, { active: true });
      if (t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
      return { ok: true, reused: true };
    }
  }
  // Claude Code links: reuse any open tab of the same session (host permission allows reading claude.ai URLs).
  const key = sessionKeyFromUrl(url);
  if (key) {
    const tabs = await chrome.tabs.query({ url: 'https://claude.ai/code*' });
    const t = tabs.find((x) => x.url && sessionKeyFromUrl(x.url) === key);
    if (t?.id !== undefined) {
      await chrome.tabs.update(t.id, { active: true });
      if (t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
      return { ok: true, reused: true };
    }
  }
  const created = await chrome.tabs.create({ url });
  if (created.id !== undefined) await chrome.storage.session.set({ openedTabs: { ...opened, [url]: created.id } });
  return { ok: true, reused: false };
}

// ---------- keyboard: jump to the most urgent session ----------

chrome.commands?.onCommand.addListener((cmd) => {
  if (cmd !== 'next-attention') return;
  void withState((s) => s).then(async (s) => {
    const queue = ((await chrome.storage.local.get('queue')).queue as QueueItem[] | undefined) ?? [];
    const top = recommend(Object.values(s.sessions), queue, Date.now(), 1)[0];
    if (top) await focusSession(top.sessionKey);
  });
});
