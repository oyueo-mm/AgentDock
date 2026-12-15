import { alertGroup, applyObservation, cleanTitle, type NotifyState } from '../core/reducer';
import { sessionKeyFromUrl } from '../core/session-key';
import type { AlertRecord, ContentMessage, DetectorDiagnostics, Observation, SessionRecord, SessionState, Settings, ThreadInfo } from '../core/types';
import { acknowledgeOpen, acknowledgeSubmit, applySidebarSignal, refreshReporter, stateForSignal, type SidebarSignal } from '../core/project-signal';
import { projectKeyOf } from '../core/alert-policy';
import { buildReport, FEEDBACK_LABEL, type FeedbackKind } from '../core/report';
import { soundFor } from '../offscreen/tones';
import { deliveryFor, displayLabel, renotifyLimit, RENOTIFY_DONE } from '../core/alert-policy';
import { itemsFor, recommend, safeUrl, type QueueItem } from '../core/workspace';
import { playSound } from './sound';
import { CHECK_PERIOD_MINUTES, checkForUpdate, type UpdateState } from './update-check';
import { checkLocalUpdate, confirmLocalUpdate, finishLocalUpdate } from './local-update';
import { claudeUrl } from '../core/backup';
import { pollGithub } from './github';
import { cleanArea, MAX_TILES, tileLayout } from '../core/layout';
import { recordAlert } from '../core/stats';
import { getSettings, statLabel, touchStats, withState, type PersistedState } from './storage';

const HEARTBEAT_LOST_MS = 5 * 60_000;
const diagByTab = new Map<number, DetectorDiagnostics>();
/** Latest thread pane per project key (names only), from whichever tab shows that project. */
const threadsByProject = new Map<string, ThreadInfo[]>();
const threadsReady = chrome.storage.session.get('threads').then((r) => {
  for (const [k, v] of Object.entries((r.threads as Record<string, ThreadInfo[]> | undefined) ?? {})) if (!threadsByProject.has(k)) threadsByProject.set(k, v);
}).catch(() => {});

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

function raiseAlert(s: PersistedState, settings: Settings, session: SessionRecord, state: NotifyState, now: number, reason: string): AlertRecord | null {
  const group = alertGroup(session.sessionKey, state);
  const last = s.lastAlertAt[group] ?? 0;
  const lastKey = s.lastAlertKey?.[group];
  s.lastAlertAt[group] = now;
  s.lastAlertKey = { ...(s.lastAlertKey ?? {}), [group]: session.sessionKey };
  // Only collapse when the *other* key of the pair already announced it; a repeat on the
  // same key is a new event (the reducer already dedupes same-key repeats).
  if (now - last < CROSS_KEY_WINDOW_MS && lastKey !== undefined && lastKey !== session.sessionKey) return null;
  const target = threadTarget({ ...session, label: displayLabel(settings, session.sessionKey, session.label) }, state);
  const alert: AlertRecord = {
    id: `ad:${session.sessionKey}:${now}`, sessionKey: session.sessionKey, state, at: now,
    label: target.label, read: false, renotifyCount: 0, reason, targetUrl: target.url,
  };
  s.alerts.push(alert);
  recordAlert((s.stats ??= {}), state, displayLabel(settings, projectKeyOf(session.sessionKey), statLabel(s, session.sessionKey)), now);
  touchStats();
  void showSystemAlert(alert, settings, false);
  return alert;
}

/**
 * Name the exact thread when the project's thread pane is known: the one unread thread in the
 * matching group. With several candidates the alert names the count instead of guessing one.
 */
function threadTarget(session: SessionRecord, state: NotifyState): { label: string; url?: string } {
  if (session.sessionKey !== projectKeyOf(session.sessionKey) || !session.sessionKey.includes('/code/project/')) {
    return { label: session.label, url: session.url };
  }
  const threads = threadsByProject.get(session.sessionKey) ?? [];
  const groups: Array<ThreadInfo['group']> = state === 'needs_input' || state === 'needs_approval' ? ['waiting'] : ['review', 'waiting', 'idle', 'other'];
  const c = threads.filter((t) => t.unread && groups.includes(t.group));
  if (c.length === 1) return { label: `${session.label} · ${c[0]!.name}`, url: c[0]!.url };
  if (c.length > 1) return { label: `${session.label} · 스레드 ${c.length}개` };
  return { label: session.label };
}

async function showSystemAlert(alert: AlertRecord, settings: Settings, isRepeat: boolean, force = false) {
  const d = force ? { system: true, sound: settings.soundEnabled } : deliveryFor(settings, alert.sessionKey, alert.state, Date.now());
  if (!d.system) return;
  if (!force && settings.skipWhenViewing && (await isViewing(alert))) {
    alert.suppressed = 'viewing';
    void withState((s) => { const a = s.alerts.find((x) => x.id === alert.id); if (a) a.suppressed = 'viewing'; });
    return;
  }
  const state = alert.state as NotifyState;
  const needsAction = state === 'needs_approval' || state === 'needs_input';
  const why = alert.reason ? ` 근거: ${alert.reason}.` : '';
  await chrome.notifications.create(alert.id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `${isRepeat ? '[다시 알림] ' : ''}${TITLE[state]} · ${alert.label}`,
    message: (needsAction ? 'Claude Code가 사용자를 기다리고 있습니다. 클릭하면 이동합니다.' : '클릭하면 이동합니다.') + why + (await queuedHint(alert.sessionKey, state)),
    priority: needsAction ? 2 : 1,
    requireInteraction: needsAction,
    silent: d.sound, // our own sound replaces the OS default when enabled
  });
  if (d.sound) await playSound(soundFor(state), settings.volume).catch(() => {});
}

const BASELINE_WINDOW_MS = 10 * 60_000;

/** The active tab in the focused window (id, and session key if it is a Claude Code page). */
async function activeTab(): Promise<{ id: number; key: string | null } | null> {
  try {
    const win = await chrome.windows.getLastFocused();
    if (!win.focused) return null;
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    if (tab?.id === undefined) return null;
    return { id: tab.id, key: tab.url ? sessionKeyFromUrl(tab.url) : null };
  } catch {
    return null;
  }
}

async function activeKey(): Promise<string | null> {
  return (await activeTab())?.key ?? null;
}

/** The user is looking at this thread (or at the project page the event belongs to) right now. */
async function isViewing(alert: AlertRecord): Promise<boolean> {
  const key = await activeKey();
  if (!key) return false;
  const targetKey = alert.targetUrl ? sessionKeyFromUrl(alert.targetUrl) : null;
  return key === alert.sessionKey || (targetKey !== null && key === targetKey);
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

async function handleObservation(obs: Observation, url: string, title: string, tabId?: number, windowId?: number, remote = false, signal?: SidebarSignal) {
  const sessionKey = sessionKeyFromUrl(url);
  if (!sessionKey) return;
  await threadsReady; // after a service-worker restart, thread names must be back before labelling alerts
  const reporter = tabId !== undefined ? `tab:${tabId}` : 'default';
  const active = signal ? await activeTab() : null;
  const authoritative = active !== null && tabId !== undefined && active.id === tabId;
  const installedAt = signal ? (((await chrome.storage.local.get('installedAt')).installedAt as number | undefined) ?? 0) : 0;
  const baselineFirstSighting = Date.now() - installedAt < BASELINE_WINDOW_MS;
  await withState(async (s, settings) => {
    // The tab switched sessions (SPA navigation): the old session lost its tab.
    if (remote) { tabId = undefined; windowId = undefined; }
    if (tabId !== undefined) {
      const prevKey = s.tabs[String(tabId)];
      if (prevKey && prevKey !== sessionKey) markDisconnected(s, prevKey, 'tab-navigated-away', obs.at);
      s.tabs[String(tabId)] = sessionKey;
    }
    const prev = s.sessions[sessionKey];
    let reason = obs.evidence;
    if (signal) {
      // Sidebar: the alert is decided by signal generation, persisted across tabs/reloads/updates.
      const r = applySidebarSignal(s.projectSignals?.[sessionKey], signal, obs.at, { reporter, authoritative, baselineFirstSighting });
      if (!r.applied) { s.heartbeats[sessionKey] = Math.max(s.heartbeats[sessionKey] ?? 0, obs.at); return; }
      s.projectSignals = { ...(s.projectSignals ?? {}), [sessionKey]: r.next };
      // The user caught up with this project: whatever comes next is a new event, so the
      // thread/project pairing window must not swallow it.
      if (signal.kind === 'none' && !r.next.unreadAnnounced && r.next.waitingAnnounced === 0) for (const k of ['completed', 'attention', 'problem']) delete s.lastAlertAt[`${sessionKey}|${k}`];
      // A session open in a tab is tracked by its own page detector (finer: approvals, replies);
      // its sidebar row must not overwrite that state or alert a second time.
      if (!sessionKey.includes('/code/project/') && Object.values(s.tabs).includes(sessionKey)) {
        s.heartbeats[sessionKey] = Math.max(s.heartbeats[sessionKey] ?? 0, obs.at);
        return;
      }
      obs = { ...obs, state: stateForSignal(signal), alert: r.alert?.state ?? null };
      if (r.alert) reason = `사이드바: ${r.alert.reason}`;
    } else if (prev && tabId !== undefined && prev.tabId !== undefined && tabId !== prev.tabId && obs.at < prev.stateSince) {
      // Another tab showing the same session reports something older than the current state
      // (throttled background tab): never let it reverse the state.
      s.heartbeats[sessionKey] = Math.max(s.heartbeats[sessionKey] ?? 0, obs.at);
      return;
    } else {
      reason = REASON[obs.evidence] ?? obs.evidence;
    }
    const res = applyObservation(prev, { sessionKey, url, title, tabId, windowId }, obs, settings, s.lastNotified[sessionKey] ?? null);
    s.sessions[sessionKey] = res.session;
    s.lastNotified[sessionKey] = res.lastNotified;
    s.heartbeats[sessionKey] = obs.at;
    if (res.alert) raiseAlert(s, settings, res.session, res.alert, obs.at, reason);
    // Only real progress resolves an attention alert; unknown (reload, freeze) is not a resolution.
    if (res.changed && (res.session.state === 'working' || res.session.state === 'idle' || res.session.state === 'disconnected')) resolveAlerts(s, sessionKey);
    await refreshBadge(s);
  });
}

/** Human-readable alert grounds (no page text). */
const REASON: Record<string, string> = {
  'working-ended-new-reply': '실행이 끝나고 새 응답이 표시됨',
  'working-ended': '실행 종료 (응답 확인 불가)',
  'approval-buttons': '승인 버튼 표시',
  'custom-approval': '승인 버튼 표시 (사용자 추가 문구)',
  'limit-banner': '한도 배너 표시',
  'error-alert': '오류 표시',
};

/** Sidebar entries seen by any Claude Code tab: refresh liveness and re-sync unknown ones. */
async function handleRemoteHeartbeat(entries: Array<{ url: string; name: string; state: SessionState; signal?: SidebarSignal }>, usage: string | null, tabId?: number) {
  const now = Date.now();
  const resync = await withState((s) => {
    if (usage) s.usage = { label: usage, at: now };
    // Health hints: a Claude Code page is reporting; it sees the sidebar if it listed any project.
    s.watch = { pageAt: now, sidebarAt: entries.length ? now : (s.watch?.sidebarAt ?? 0) };
    const out: typeof entries = [];
    for (const e of entries) {
      const key = sessionKeyFromUrl(e.url);
      if (!key) continue;
      s.heartbeats[key] = now;
      if (e.signal && tabId !== undefined) {
        const fresh = refreshReporter(s.projectSignals?.[key], `tab:${tabId}`, e.signal.kind, now);
        if (fresh) s.projectSignals = { ...(s.projectSignals ?? {}), [key]: fresh };
      }
      const sess = s.sessions[key];
      if (sess && (sess.state === 'unknown' || sess.state === 'disconnected') && e.state !== 'unknown') out.push(e);
    }
    return out;
  });
  for (const e of resync) {
    // State only: a re-sync never alerts and never advances signal generations (its timestamp is the
    // worker's, so it must not make a page's in-flight signal look stale).
    await handleObservation({ state: e.state, source: 'dom-rule', confidence: 'low', evidence: 'sidebar:resync', at: now, alert: null }, e.url, e.name, undefined, undefined, true);
  }
}

/** When the session leaves an attention state, its alerts are resolved (no more re-notify). */
function resolveAlerts(s: PersistedState, sessionKey: string) {
  for (const a of s.alerts) if (a.sessionKey === sessionKey && !a.read && a.state !== 'completed') a.renotifyCount = RENOTIFY_DONE;
}

function markDisconnected(s: PersistedState, key: string, evidence: string, at: number) {
  const sess = s.sessions[key];
  if (!sess || sess.state === 'disconnected') return;
  // Never turn a disconnect into "completed": the state is simply disconnected.
  s.sessions[key] = { ...sess, state: 'disconnected', confidence: 'high', evidence, source: 'lifecycle', stateSince: at, tabId: undefined };
}

type PanelMessage = { type: string; target?: string; sessionKey?: string; targetUrl?: string; kind?: 'completed' | 'attention' | 'error' };

chrome.runtime.onMessage.addListener((raw: unknown, sender, reply) => {
  const msg = raw as ContentMessage | PanelMessage;
  if ((msg as PanelMessage).target === 'offscreen') return false;
  const tabId = sender.tab?.id;
  const windowId = sender.tab?.windowId;
  switch (msg.type) {
    case 'observation': {
      const m = msg as Extract<ContentMessage, { type: 'observation' }>;
      void handleObservation(m.obs, m.url, m.title, tabId, windowId, m.remote === true, m.signal);
      return false;
    }
    case 'user-submit': {
      // The user sent something from this thread's composer (trusted input event; no text is sent).
      const m = msg as Extract<ContentMessage, { type: 'user-submit' }>;
      const key = sessionKeyFromUrl(m.url);
      if (!key) return false;
      void withState((s) => {
        const pk = projectKeyOf(key);
        const st = s.sessions[key]?.state;
        const ack = acknowledgeSubmit(s.projectSignals?.[pk], st === 'needs_input' || st === 'needs_approval', Date.now());
        if (ack) s.projectSignals = { ...(s.projectSignals ?? {}), [pk]: ack };
      });
      return false;
    }
    case 'heartbeat': {
      const m = msg as Extract<ContentMessage, { type: 'heartbeat' }>;
      if (tabId !== undefined) diagByTab.set(tabId, m.diag);
      const key = sessionKeyFromUrl(m.url);
      // Group by the project each thread link belongs to (the pane lists one project's threads).
      const byProject = new Map<string, ThreadInfo[]>();
      for (const t of (m.threads ?? []).slice(0, 200)) {
        const tk = sessionKeyFromUrl(t.url);
        if (tk) byProject.set(projectKeyOf(tk), [...(byProject.get(projectKeyOf(tk)) ?? []), t]);
      }
      for (const [pk, list] of byProject) threadsByProject.set(pk, list);
      // Survive service-worker restarts (session storage: memory only, cleared with the browser).
      if (byProject.size) void chrome.storage.session.set({ threads: Object.fromEntries(threadsByProject) });
      void handleRemoteHeartbeat(m.remote ?? [], m.usage, tabId);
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
      void focusSession(String((msg as PanelMessage).sessionKey), (msg as PanelMessage).targetUrl).then(() => reply({ ok: true }));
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
    case 'panel:local-update':
      void checkLocalUpdate().then((s) => reply(s));
      return true;
    case 'panel:local-update-confirm':
      void confirmLocalUpdate(String((msg as PanelMessage & { version?: string }).version ?? '')).then((s) => reply(s));
      return true;
    case 'panel:github-refresh': {
      if (!sender.url?.startsWith(chrome.runtime.getURL('sidepanel/'))) return false; // panel only
      void pollGithub(!!(msg as PanelMessage & { force?: boolean }).force).then(() => reply({ ok: true }), () => reply({ ok: false }));
      return true;
    }
    case 'panel:tile': {
      const m = msg as PanelMessage & { urls?: unknown; area?: unknown };
      if (!sender.url?.startsWith(chrome.runtime.getURL('sidepanel/'))) return false; // panel only
      void tileWindows(Array.isArray(m.urls) ? m.urls : [], m.area).then(reply, (e) => reply({ error: String(e?.message ?? e) }));
      return true;
    }
    case 'panel:open-workspace': {
      const m = msg as PanelMessage & { urls?: unknown; newWindow?: boolean };
      if (!sender.url?.startsWith(chrome.runtime.getURL('sidepanel/'))) return false; // panel only
      void openWorkspace(Array.isArray(m.urls) ? m.urls : [], !!m.newWindow).then((r) => reply(r));
      return true;
    }
    case 'panel:open-link':
      void openLink(String((msg as PanelMessage & { url?: string }).url ?? '')).then((r) => reply(r));
      return true;
    case 'panel:report': {
      // "Wrong alert" / "missed alert": mark it locally and hand back privacy-safe grounds to copy.
      const m = msg as PanelMessage & { alertId?: string; feedback?: FeedbackKind };
      // Only the extension's own panel may report (never a web page's content script).
      if (!sender.url?.startsWith(chrome.runtime.getURL('sidepanel/'))) return false;
      const kind = m.feedback;
      if (!kind || !(kind in FEEDBACK_LABEL)) { reply({ ok: false }); return false; }
      void withState(async (s, settings) => {
        const now = Date.now();
        const alert = m.alertId ? s.alerts.find((a) => a.id === m.alertId) : undefined;
        if (alert) alert.feedback = { kind, at: now };
        s.feedbackLog = [...(s.feedbackLog ?? []), { kind, at: now, state: alert?.state, reason: alert?.reason }].slice(-100);
        const key = alert?.sessionKey;
        return buildReport({
          version: chrome.runtime.getManifest().version,
          now,
          kind,
          alert,
          session: key ? s.sessions[key] : undefined,
          signal: key ? s.projectSignals?.[projectKeyOf(key)] : undefined,
          related: key ? s.alerts.filter((a) => projectKeyOf(a.sessionKey) === projectKeyOf(key)) : s.alerts,
          diag: [...diagByTab.values()],
          settings,
        });
      }).then((text) => reply({ ok: true, text }));
      return true;
    }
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

/**
 * Reopen a saved workspace: claude.ai pages only. A page already open in some tab is reused (never
 * navigated away); the rest open as new tabs, or together in one new window.
 */
async function openWorkspace(raw: unknown[], newWindow: boolean): Promise<{ reused: number; opened: number }> {
  const urls = [...new Set(raw.map(claudeUrl).filter((u): u is string => !!u))].slice(0, 50);
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
  const keyOf = (u: string) => sessionKeyFromUrl(u) ?? u;
  const openKeys = new Map(tabs.filter((t) => t.url).map((t) => [keyOf(t.url!), t]));
  const missing = urls.filter((u) => !openKeys.has(keyOf(u)));
  const reused = urls.length - missing.length;
  if (missing.length && newWindow) await chrome.windows.create({ url: missing, focused: true });
  else for (const [i, u] of missing.entries()) await chrome.tabs.create({ url: u, active: i === 0 });
  if (!missing.length && urls.length) {
    const t = openKeys.get(keyOf(urls[0]!));
    if (t?.id !== undefined) {
      await chrome.tabs.update(t.id, { active: true });
      if (t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
    }
  }
  return { reused, opened: missing.length };
}

/**
 * Put up to 4 Claude pages side by side, one window each, on the screen the panel is on.
 * Open tabs are reused (a tab that shares its window with others is moved into its own window,
 * never reloaded or navigated); missing pages open in new windows.
 */
async function tileWindows(raw: unknown[], rawArea: unknown): Promise<{ tiled: number; opened: number; unplaced: number } | { error: string }> {
  const area = cleanArea(rawArea);
  if (!area) return { error: 'screen' };
  const keyOf = (u: string) => sessionKeyFromUrl(u) ?? u;
  const seen = new Set<string>();
  const urls = raw.map(claudeUrl).filter((u): u is string => !!u && !seen.has(keyOf(u)) && !!seen.add(keyOf(u))).slice(0, MAX_TILES);
  if (!urls.length) return { error: 'empty' };
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
  const byKey = new Map(tabs.filter((t) => t.url).map((t) => [keyOf(t.url!), t]));
  const rects = tileLayout(urls.length, area);
  const used = new Set<number>();
  let opened = 0;
  let unplaced = 0;
  for (const [i, u] of urls.entries()) {
    const rect = rects[i]!;
    const t = byKey.get(keyOf(u));
    let windowId: number | undefined;
    try {
      if (t?.id !== undefined && t.windowId !== undefined) {
        const siblings = await chrome.tabs.query({ windowId: t.windowId });
        // Keep the tab's own window if it is alone there and not already used by an earlier tile.
        if (siblings.length === 1 && !used.has(t.windowId)) windowId = t.windowId;
        else windowId = (await chrome.windows.create({ tabId: t.id, focused: false }))?.id;
      } else {
        windowId = (await chrome.windows.create({ url: u, focused: false }))?.id;
        opened++;
      }
    } catch {
      unplaced++; // e.g. the tab is being dragged: skip it, keep tiling the rest
      continue;
    }
    if (windowId === undefined) continue;
    used.add(windowId);
    try {
      await chrome.windows.update(windowId, { state: 'normal' });
      await chrome.windows.update(windowId, { ...rect, focused: true });
    } catch {
      unplaced++; // e.g. bounds outside the visible screen: the page still has its own window
    }
  }
  return { tiled: used.size, opened, unplaced };
}

async function focusSession(sessionKey: string, targetUrl?: string) {
  const { sess } = await withState(async (s) => {
    const sess = s.sessions[sessionKey];
    for (const a of s.alerts) if (a.sessionKey === sessionKey) a.read = true;
    // Opening it is reading it: the next reply starts a new unread episode.
    const pk = projectKeyOf(sessionKey);
    const ack = acknowledgeOpen(s.projectSignals?.[pk], Date.now());
    if (ack) s.projectSignals = { ...(s.projectSignals ?? {}), [pk]: ack };
    if (sess) sess.acknowledged = true; // seen != resolved: state is left untouched
    await refreshBadge(s);
    return { sess };
  });
  if (!sess) return;
  const exact = targetUrl ? sessionKeyFromUrl(targetUrl) : null;
  if (targetUrl && exact && exact !== sess.sessionKey && safeUrl(targetUrl)?.startsWith('https://claude.ai/code/')) {
    // A specific thread of the project: reuse a tab already on it, else the project's tab, else open one.
    const tabs = await chrome.tabs.query({ url: 'https://claude.ai/code*' });
    const onThread = tabs.find((t) => t.url && sessionKeyFromUrl(t.url) === exact);
    // Only the project page itself may be navigated; a tab on another thread is left alone.
    const onProject = tabs.find((t) => t.url && sessionKeyFromUrl(t.url) === sess.sessionKey);
    const t = onThread ?? onProject;
    if (t?.id !== undefined) {
      await chrome.tabs.update(t.id, onThread ? { active: true } : { active: true, url: targetUrl });
      if (t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
    } else {
      const created = await chrome.tabs.create({ url: targetUrl });
      if (created.windowId !== undefined) await chrome.windows.update(created.windowId, { focused: true });
    }
    return;
  }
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
  if (!id.startsWith('ad:') || id.startsWith('ad:test:') || id.startsWith('ad:update:') || id.startsWith('ad:localupdate:')) return;
  const key = id.slice(3, id.lastIndexOf(':'));
  void (async () => {
    const st = (await chrome.storage.local.get('state')).state as PersistedState | undefined;
    const target = st?.alerts.find((a) => a.id === id)?.targetUrl;
    await focusSession(key, target);
  })();
});

// ---------- tab lifecycle ----------

chrome.tabs.onRemoved.addListener((tabId) => {
  void withState((s) => {
    const key = s.tabs[String(tabId)];
    delete s.tabs[String(tabId)];
    diagByTab.delete(tabId);
    // A closed tab no longer speaks for any project's sidebar.
    for (const sig of Object.values(s.projectSignals ?? {})) if (sig.reporters) delete sig.reporters[`tab:${tabId}`];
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
    if (!s.renotifyMigrated) {
      // Before v0.11.0 a count of 5 meant "finished"; keep those finished when the limit is raised.
      for (const al of s.alerts) if (al.renotifyCount >= 5) al.renotifyCount = RENOTIFY_DONE;
      s.renotifyMigrated = true;
    }
    if (settings.renotifyMinutes > 0) {
      for (const al of s.alerts) {
        const sess = s.sessions[al.sessionKey];
        // Only an unresolved approval request is worth repeating; waiting/review states are not.
        if (al.read || al.state !== 'needs_approval' || al.renotifyCount >= renotifyLimit(settings)) continue;
        if (sess?.state === 'unknown') continue; // can't tell yet: keep the reminder alive
        if (!sess || sess.state !== al.state) { al.renotifyCount = RENOTIFY_DONE; continue; } // resolved
        const last = al.at + (al.renotifyCount + 1) * settings.renotifyMinutes * 60_000;
        if (now >= last) {
          al.renotifyCount++;
          await showSystemAlert(al, settings, true);
          // Reaching the limit finishes it, so raising the limit later never revives old reminders.
          if (al.renotifyCount >= renotifyLimit(settings)) al.renotifyCount = RENOTIFY_DONE;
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
chrome.runtime.onInstalled.addListener(async (details) => {
  // Projects first seen shortly after install/update are a baseline, not new events (no replay).
  await chrome.storage.local.set({ installedAt: Date.now() });
  if (details.reason === 'update') {
    const done = await finishLocalUpdate();
    if (done) {
      await chrome.notifications.create(`ad:localupdate:${done.to}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: `AgentDock ${done.to}로 업데이트했습니다`,
        message: `${done.from}에서 업데이트. 설정·대기열·알림 기록은 그대로입니다.`,
        priority: 0,
      }).catch(() => {});
    }
  }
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
// Files replaced on disk by the local updater tool are picked up within a minute (own folder only, no network).
chrome.alarms.create('local-update', { periodInMinutes: 1, delayInMinutes: 1 });
// GitHub status (only with the optional api.github.com permission and repositories the user switched on).
chrome.alarms.create('github', { periodInMinutes: 5, delayInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'github') void pollGithub(false); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'local-update') void checkLocalUpdate(); });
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
