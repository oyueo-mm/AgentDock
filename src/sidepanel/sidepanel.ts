import { STATE_LABEL_KO } from '../core/reducer';
import type { PersistedState } from '../background/storage';
import type { DetectorDiagnostics, SessionRecord, SessionState, Settings } from '../core/types';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ORDER: SessionState[] = ['needs_approval', 'needs_input', 'error', 'limit_reached', 'completed', 'working', 'unknown', 'disconnected', 'idle'];
let settings: Settings;
let lastDiag: Record<string, DetectorDiagnostics> = {};

function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  return `${Math.floor(s / 3600)}시간 전`;
}

function send<T = unknown>(msg: object): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}

const QUIET: SessionState[] = ['idle', 'disconnected'];

function renderSessions(sessions: SessionRecord[]) {
  $('empty').hidden = sessions.length > 0;
  sessions.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.stateSince - a.stateSince);
  const active = sessions.filter((s) => !QUIET.includes(s.state));
  const quiet = sessions.filter((s) => QUIET.includes(s.state));
  renderList($('sessions'), active);
  renderList($('quiet'), quiet);
  $('quietBox').hidden = quiet.length === 0;
  $('quietSummary').textContent = `대기·연결 끊김 ${quiet.length}개`;
}

function renderList(ul: HTMLElement, sessions: SessionRecord[]) {
  ul.replaceChildren();
  for (const s of sessions) {
    const li = document.createElement('li');
    li.className = `s-${s.state}${s.acknowledged ? '' : ' unack'}`;
    li.title = `근거: ${s.evidence} · 출처: ${s.source} · 신뢰도: ${s.confidence}`;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const body = document.createElement('div');
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = s.label;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${STATE_LABEL_KO[s.state]} · ${ago(s.stateSince)}${s.confidence === 'low' ? ' · 낮은 신뢰도' : ''}`;
    body.append(label, meta);
    const forget = document.createElement('button');
    forget.className = 'forget ghost';
    forget.textContent = '×';
    forget.title = '목록에서 제거';
    forget.onclick = (e) => { e.stopPropagation(); void send({ type: 'panel:forget', sessionKey: s.sessionKey }).then(load); };
    li.append(dot, body, forget);
    li.onclick = () => void send({ type: 'panel:focus', sessionKey: s.sessionKey });
    ul.append(li);
  }
}

function renderHistory(state: PersistedState) {
  const ul = $('history');
  ul.replaceChildren();
  for (const a of [...state.alerts].reverse().slice(0, 30)) {
    const li = document.createElement('li');
    li.className = a.read ? '' : 'unread';
    li.textContent = `${new Date(a.at).toLocaleTimeString()} · ${STATE_LABEL_KO[a.state]} · ${a.label}${a.renotifyCount && a.renotifyCount < 5 ? ` (재알림 ${a.renotifyCount})` : ''}`;
    li.onclick = () => void send({ type: 'panel:focus', sessionKey: a.sessionKey });
    ul.append(li);
  }
  const unread = state.alerts.filter((a) => !a.read).length;
  $('unread').hidden = unread === 0;
  $('unread').textContent = String(unread);
}

function renderSettings() {
  ($('soundEnabled') as HTMLInputElement).checked = settings.soundEnabled;
  ($('volume') as HTMLInputElement).value = String(settings.volume);
  ($('renotifyMinutes') as HTMLInputElement).value = String(settings.renotifyMinutes);
  ($('doNotDisturb') as HTMLInputElement).checked = settings.doNotDisturb;
  document.querySelectorAll<HTMLInputElement>('[data-notify]').forEach((el) => {
    el.checked = settings.notifyOn[el.dataset.notify as keyof Settings['notifyOn']];
  });
}

async function saveSettings() {
  settings = {
    ...settings,
    soundEnabled: ($('soundEnabled') as HTMLInputElement).checked,
    volume: Number(($('volume') as HTMLInputElement).value),
    renotifyMinutes: Math.max(0, Number(($('renotifyMinutes') as HTMLInputElement).value) || 0),
    doNotDisturb: ($('doNotDisturb') as HTMLInputElement).checked,
    notifyOn: { ...settings.notifyOn },
  };
  document.querySelectorAll<HTMLInputElement>('[data-notify]').forEach((el) => {
    settings.notifyOn[el.dataset.notify as keyof Settings['notifyOn']] = el.checked;
  });
  await chrome.storage.local.set({ settings });
}

async function load() {
  const r = await send<{ state: PersistedState; settings: Settings; diag: Record<string, DetectorDiagnostics> }>({ type: 'panel:get' });
  settings = r.settings;
  lastDiag = r.diag;
  renderSessions(Object.values(r.state.sessions));
  renderHistory(r.state);
  const usage = r.state.usage;
  $('usage').hidden = !usage;
  if (usage) $('usage').textContent = `${usage.label} (${ago(usage.at)} 확인)`;
  $('diag').textContent = JSON.stringify(
    { version: chrome.runtime.getManifest().version, ua: navigator.userAgent, tabs: Object.values(lastDiag).map(({ url: _u, ...d }) => d), sessions: Object.values(r.state.sessions).map(({ label: _l, url: _u, sessionKey, tabId: _t, windowId: _w, ...rest }, i) => ({ id: `s${i + 1}`, kind: sessionKey.includes('/project/') ? (sessionKey.includes('?thread=') ? 'thread' : 'project') : 'session', ...rest })) },
    null,
    1,
  );
}

let renderedSettings = false;
async function init() {
  await load();
  if (!renderedSettings) { renderSettings(); renderedSettings = true; }
  document.querySelectorAll('input').forEach((el) => el.addEventListener('change', () => void saveSettings()));
  document.querySelectorAll<HTMLButtonElement>('[data-sound]').forEach((b) => (b.onclick = () => void send({ type: 'panel:test-sound', kind: b.dataset.sound })));
  $('testNotif').onclick = () => void send({ type: 'panel:test-notification' });
  $('readAll').onclick = () => void send({ type: 'panel:mark-all-read' }).then(load);
  $('copyDiag').onclick = () => void navigator.clipboard.writeText($('diag').textContent ?? '');
  chrome.storage.onChanged.addListener((_c, area) => { if (area === 'local') void load(); });
  setInterval(() => void load(), 30_000); // keep "n분 전" fresh
}
void init();
