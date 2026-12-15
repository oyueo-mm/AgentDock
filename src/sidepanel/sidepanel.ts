import { healthHints } from '../core/health';
import { initOverridesUi } from './overrides-ui';
import { pickForTiling, tile } from './tile';
import { STATE_LABEL_KO } from '../core/reducer';
import { initDataUi } from './data-ui';
import type { PersistedState } from '../background/storage';
import type { DetectorDiagnostics, SessionRecord, SessionState, Settings } from '../core/types';
import { cleanName, cycleGroupMode, displayLabel, groupMembers, groupSessions, modeFor, nextMode, projectKeyOf, RENOTIFY_DONE, toggleFocus, toggleGroupFocus, type AlertMode } from '../core/alert-policy';
import { initIdeaDockUi } from './ideadock-ui';
import { initSnapPromptUi } from './snapprompt-ui';
import { FEEDBACK_LABEL, type FeedbackKind } from '../core/report';

// Apply the last-used theme/compact view before the first state load, to avoid a flash of the wrong theme.
try {
  const a = JSON.parse(localStorage.getItem('ad.appearance') ?? 'null') as { theme?: string; compact?: boolean } | null;
  if (a?.theme === 'light' || a?.theme === 'dark') document.documentElement.dataset.theme = a.theme;
  if (a?.compact) document.body.classList.add('compact');
} catch { /* ignore */ }
import { panelNeedsRefresh } from '../core/panel-refresh';
import { githubBad, githubLine, initWorkspaceUi, linkButtons, loadWorkspace } from './workspace-ui';

const MODE_ICON: Record<AlertMode, string> = { all: '🔔', attention: '❗', off: '🔕' };
const MODE_TITLE: Record<AlertMode, string> = { all: '모든 알림 (클릭: 승인·응답만)', attention: '승인·응답 대기만 알림 (클릭: 끄기)', off: '알림 끔, 기록만 (클릭: 모두 켜기)' };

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

const COLLAPSED_KEY = 'ad.collapsedGroups';
const collapsed = new Set<string>((() => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
})());
const ATTN: SessionRecord['state'][] = ['needs_approval', 'needs_input', 'error', 'limit_reached'];

/** Session rows, under collapsible group headers when the user made groups. */
function renderList(ul: HTMLElement, sessions: SessionRecord[]) {
  ul.replaceChildren();
  for (const { group, items } of groupSessions(settings, sessions)) {
    if (group !== null) ul.append(groupHeader(group, items));
    if (group === null || !collapsed.has(group)) for (const s of items) ul.append(sessionRow(s));
  }
  renderGroupNames();
}

function groupHeader(group: string, items: SessionRecord[]): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'group-head';
  const isCollapsed = collapsed.has(group);
  li.setAttribute('aria-expanded', String(!isCollapsed));
  const name = document.createElement('div');
  name.className = 'label';
  // Waiting/error states, plus completions the user hasn't opened yet.
  const attn = items.filter((s) => ATTN.includes(s.state) || (s.state === 'completed' && !s.acknowledged)).length;
  // A collapsed group still says when something inside needs the user.
  const ciBad = new Set(items.map((s) => projectKeyOf(s.sessionKey)).filter(githubBad)).size;
  name.textContent = `${isCollapsed ? '▸' : '▾'} ${group} (${items.length})${attn ? ` · 확인 필요 ${attn}` : ''}${ciBad ? ` · CI 문제 ${ciBad}` : ''}`;
  const caret = document.createElement('span');
  const members = groupMembers(settings, group);
  const focusedAll = members.length > 0 && members.every((k) => (settings.focusKeys ?? []).includes(k));
  const focusBtn = document.createElement('button');
  focusBtn.className = `ghost gfocus${focusedAll ? ' on' : ''}`;
  focusBtn.textContent = focusedAll ? '★' : '☆';
  focusBtn.title = focusedAll ? '이 묶음을 집중 프로젝트에서 빼기' : '이 묶음 전체를 집중 프로젝트로 지정';
  focusBtn.onclick = (e) => { e.stopPropagation(); settings = { ...settings, focusKeys: toggleGroupFocus(settings, group) }; void chrome.storage.local.set({ settings }); };
  const mode = members.length ? modeFor(settings, members[0]!) : 'all';
  const modeBtn = document.createElement('button');
  modeBtn.className = 'ghost gmode';
  modeBtn.textContent = MODE_ICON[mode];
  modeBtn.title = `묶음 전체 알림: ${MODE_TITLE[mode]} (누르면 바뀜)`;
  modeBtn.onclick = (e) => { e.stopPropagation(); settings = { ...settings, alertModes: cycleGroupMode(settings, group) }; void chrome.storage.local.set({ settings }); };
  li.append(caret, name, focusBtn, modeBtn);
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  const toggle = () => {
    if (collapsed.has(group)) collapsed.delete(group); else collapsed.add(group);
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    requestLoad();
  };
  li.onclick = toggle;
  // Only the header itself: Enter/Space on its ★/🔔 buttons must press those buttons.
  li.onkeydown = (e) => { if (e.target === li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } };
  return li;
}

/** Existing group names, offered when assigning a project to a group. */
function renderGroupNames() {
  const dl = $('groupNames');
  const names = [...new Set(Object.values(settings.projectGroups ?? {}))].sort();
  dl.replaceChildren(...names.map((n) => new Option(n)));
}

function sessionRow(s: SessionRecord): HTMLLIElement {
    const li = document.createElement('li');
    li.className = `s-${s.state}${s.acknowledged ? '' : ' unack'}`;
    li.dataset.key = s.sessionKey;
    li.title = `근거: ${s.evidence} · 출처: ${s.source} · 신뢰도: ${s.confidence}`;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const body = document.createElement('div');
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = displayLabel(settings, s.sessionKey, s.label);
    if (label.textContent !== s.label) label.title = `감지된 이름: ${s.label}`;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${STATE_LABEL_KO[s.state]} · ${ago(s.stateSince)}${s.confidence === 'low' ? ' · 낮은 신뢰도' : ''}`;
    body.append(label, meta);
    const links = linkButtons(s.sessionKey);
    if (links) body.append(links);
    // GitHub-inferred line on the project row only (its threads share the repository).
    const gh = s.sessionKey === projectKeyOf(s.sessionKey) ? githubLine(s.sessionKey) : null;
    if (gh) body.append(gh);
    const forget = document.createElement('button');
    forget.className = 'forget ghost';
    forget.textContent = '×';
    forget.title = '목록에서 제거';
    forget.onclick = (e) => { e.stopPropagation(); void send({ type: 'panel:forget', sessionKey: s.sessionKey }).then(requestLoad); };
    const mode = modeFor(settings, s.sessionKey);
    const modeBtn = document.createElement('button');
    modeBtn.className = `mode ghost mode-${mode}`;
    modeBtn.textContent = MODE_ICON[mode];
    modeBtn.title = MODE_TITLE[mode];
    modeBtn.onclick = (e) => {
      e.stopPropagation();
      // Set on the project key so all threads of a project follow it.
      const key = projectKeyOf(s.sessionKey);
      const next = nextMode(mode);
      const modes = { ...settings.alertModes };
      delete modes[s.sessionKey];
      if (next === 'all') delete modes[key]; else modes[key] = next;
      settings = { ...settings, alertModes: modes };
      void chrome.storage.local.set({ settings });
    };
    const pk = projectKeyOf(s.sessionKey);
    const focused = (settings.focusKeys ?? []).includes(pk);
    const focusBtn = document.createElement('button');
    focusBtn.className = `focus ghost${focused ? ' on' : ''}`;
    focusBtn.textContent = focused ? '★' : '☆';
    focusBtn.title = focused ? '집중 프로젝트에서 빼기' : '집중 프로젝트로 지정 (지정한 프로젝트만 알림, 나머지는 기록만)';
    focusBtn.setAttribute('aria-pressed', String(focused));
    focusBtn.onclick = (e) => {
      e.stopPropagation();
      settings = { ...settings, focusKeys: toggleFocus(settings, pk) };
      void chrome.storage.local.set({ settings });
    };
    const renameBtn = document.createElement('button');
    renameBtn.className = 'rename ghost';
    renameBtn.textContent = '✎';
    renameBtn.title = '프로젝트 표시 이름 바꾸기';
    renameBtn.onclick = (e) => { e.stopPropagation(); startRename(label, pk, s.label); };
    const groupBtn = document.createElement('button');
    groupBtn.className = 'group ghost';
    groupBtn.textContent = '▦';
    groupBtn.title = settings.projectGroups?.[pk] ? `묶음: ${settings.projectGroups[pk]} (바꾸기)` : '묶음 지정';
    groupBtn.onclick = (e) => {
      e.stopPropagation();
      startInlineEdit(label, { value: settings.projectGroups?.[pk] ?? '', placeholder: '묶음 이름 (비우면 해제)', aria: '프로젝트 묶음 이름 (비우면 묶음 해제)', list: 'groupNames' }, (v) => {
        const groups = { ...(settings.projectGroups ?? {}) };
        if (v) groups[pk] = v; else delete groups[pk];
        settings = { ...settings, projectGroups: groups };
      });
    };
    li.append(dot, body, focusBtn, renameBtn, groupBtn, modeBtn, forget);
    li.onclick = () => void send({ type: 'panel:focus', sessionKey: s.sessionKey });
    return li;
}

/** Inline rename: Enter saves, Esc cancels, empty restores the detected name. */
function startRename(label: HTMLElement, projectKey: string, detected: string) {
  startInlineEdit(label, { value: settings.projectNames?.[projectKey] ?? '', placeholder: detected || '표시 이름', aria: '프로젝트 표시 이름 (비우면 감지된 이름)' }, (v) => {
    const names = { ...(settings.projectNames ?? {}) };
    if (v) names[projectKey] = v; else delete names[projectKey];
    settings = { ...settings, projectNames: names };
  });
}

/** Inline text box in place of a label: Enter/blur saves (cleaned; empty clears), Esc cancels. */
function startInlineEdit(label: HTMLElement, o: { value: string; placeholder: string; aria: string; list?: string }, apply: (v: string) => void) {
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.maxLength = 60;
  input.value = o.value;
  input.placeholder = o.placeholder;
  input.setAttribute('aria-label', o.aria);
  if (o.list) input.setAttribute('list', o.list);
  input.onclick = (e) => e.stopPropagation();
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    if (save) apply(cleanName(input.value));
    input.replaceWith(label); // before saving: the list is not rebuilt while an edit box is open
    // Saving re-renders via the storage change; a cancel redraws what was skipped meanwhile.
    void (save ? chrome.storage.local.set({ settings }) : requestLoad());
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
  label.replaceWith(input);
  input.focus();
  input.select();
}

/** Reload an existing Claude Code tab (its detector may be asleep or orphaned), else open one. */
async function reconnectClaudeTab() {
  const [t] = await chrome.tabs.query({ url: 'https://claude.ai/code*' });
  if (t?.id !== undefined) {
    await chrome.tabs.reload(t.id);
    await chrome.tabs.update(t.id, { active: true });
    if (t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: 'https://claude.ai/code' });
  }
}

/** Why alerts might not arrive (no Claude Code tab, sidebar closed, unknown, very long runs). */
function renderHealth(st: PersistedState) {
  const hints = healthHints(st.watch, Object.values(st.sessions), Date.now(), (s) => displayLabel(settings, s.sessionKey, s.label));
  const ul = $('health');
  ul.replaceChildren();
  for (const h of hints) {
    const li = document.createElement('li');
    li.className = `hint-${h.level}`;
    li.textContent = h.text;
    if (h.id === 'no-tab') {
      const b = document.createElement('button');
      b.textContent = 'Claude Code 탭 다시 연결';
      b.title = '열린 Claude Code 탭이 있으면 새로 고치고, 없으면 새로 엽니다';
      b.onclick = () => void reconnectClaudeTab();
      li.append(' ', b);
    } else if (h.sessionKey) {
      const key = h.sessionKey;
      li.classList.add('clickable');
      li.onclick = () => void send({ type: 'panel:focus', sessionKey: key });
    }
    ul.append(li);
  }
  ul.hidden = hints.length === 0;
}

function renderFocusBar() {
  const n = (settings.focusKeys ?? []).length;
  $('focusBar').hidden = n === 0;
  $('focusText').textContent = `집중 모드: ★ 프로젝트 ${n}개만 알림 (나머지는 기록만)`;
}

/** One-click "this alert was wrong": records it locally and copies privacy-safe grounds. */
function reportControls(a: PersistedState['alerts'][number]): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'report';
  wrap.onclick = (e) => e.stopPropagation(); // never open the thread from the report area
  if (a.feedback) {
    wrap.textContent = `신고함: ${FEEDBACK_LABEL[a.feedback.kind as FeedbackKind] ?? a.feedback.kind}`;
    return wrap;
  }
  const open = document.createElement('button');
  open.className = 'ghost';
  open.textContent = '잘못된 알림';
  open.title = '이 알림이 틀렸다고 기록하고, 개인정보를 뺀 감지 근거를 복사합니다 (전송하지 않음)';
  const expand = () => {
    open.remove();
    for (const k of ['nothing-to-do', 'wrong-state', 'wrong-target', 'duplicate'] as FeedbackKind[]) {
      const b = document.createElement('button');
      b.className = 'ghost';
      b.dataset.feedback = k;
      b.textContent = FEEDBACK_LABEL[k];
      b.onclick = (ev) => { ev.stopPropagation(); expandedReport = null; void report(k, a.id); };
      wrap.append(b);
    }
  };
  // The history re-renders on every storage change; keep the choices open across re-renders.
  open.onclick = (e) => { e.stopPropagation(); expandedReport = a.id; expand(); };
  wrap.append(open);
  if (expandedReport === a.id) expand();
  return wrap;
}

let expandedReport: string | null = null;

async function report(kind: FeedbackKind, alertId?: string) {
  const r = await send<{ ok: boolean; text?: string } | undefined>({ type: 'panel:report', feedback: kind, alertId }).catch(() => undefined);
  const box = $<HTMLTextAreaElement>('reportText');
  if (!r?.ok || !r.text) { $('reportMsg').textContent = '기록하지 못했습니다. 패널을 다시 열고 시도해 주세요.'; return; }
  box.value = r.text;
  const copied = await navigator.clipboard.writeText(r.text).then(() => true, () => false);
  box.hidden = copied;
  const scope = kind === 'missed' ? ' 놓친 알림 신고에는 모든 탭의 감지 상태와 최근 알림 10건의 근거가 들어갑니다.' : '';
  $('reportMsg').textContent = (copied
    ? '기록했고, 감지 근거를 클립보드에 복사했습니다 (이름·주소·대화 내용 제외). 필요하면 개발 스레드에 붙여 주세요.'
    : '기록했습니다. 복사는 실패했으니 아래 내용을 직접 복사해 주세요 (이름·주소·대화 내용 제외).') + scope;
}

function renderHistory(state: PersistedState) {
  const ul = $('history');
  ul.replaceChildren();
  for (const a of [...state.alerts].reverse().slice(0, 30)) {
    const li = document.createElement('li');
    li.className = a.read ? '' : 'unread';
    li.textContent = `${new Date(a.at).toLocaleTimeString()} · ${STATE_LABEL_KO[a.state]} · ${a.label}${a.renotifyCount && a.renotifyCount < RENOTIFY_DONE ? ` (재알림 ${a.renotifyCount})` : ''}`;
    // Why it fired (rule/signal only, no page text) and whether it was shown.
    const why = document.createElement('div');
    why.className = 'why';
    why.textContent = `${a.reason ?? '근거 기록 없음'}${a.suppressed === 'viewing' ? ' · 보고 있던 화면이라 알림 생략' : ''}`;
    li.append(why);
    li.append(reportControls(a));
    li.onclick = () => void send({ type: 'panel:focus', sessionKey: a.sessionKey, targetUrl: a.targetUrl });
    ul.append(li);
  }
  const unread = state.alerts.filter((a) => !a.read).length;
  $('unread').hidden = unread === 0;
  $('unread').textContent = String(unread);
}

/** Theme and compact view are panel-only; they never change detection or alerts. */
function applyAppearance() {
  const t = settings.theme;
  try { localStorage.setItem('ad.appearance', JSON.stringify({ theme: t, compact: !!settings.compact })); } catch { /* panel-only cache */ }
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  document.body.classList.toggle('compact', !!settings.compact);
  const b = $('compactBtn');
  b.classList.toggle('on', !!settings.compact);
  b.setAttribute('aria-pressed', String(!!settings.compact));
}

function renderSettings() {
  ($('soundEnabled') as HTMLInputElement).checked = settings.soundEnabled;
  ($('volume') as HTMLInputElement).value = String(settings.volume);
  ($('renotifyMinutes') as HTMLInputElement).value = String(settings.renotifyMinutes);
  ($('renotifyMax') as HTMLInputElement).value = String(settings.renotifyMax);
  renderFocusBar();
  ($('doNotDisturb') as HTMLInputElement).checked = settings.doNotDisturb;
  ($('skipWhenViewing') as HTMLInputElement).checked = settings.skipWhenViewing;
  ($('theme') as HTMLSelectElement).value = settings.theme ?? 'system';
  applyAppearance();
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
    renotifyMax: ((n) => (Number.isFinite(n) && ($('renotifyMax') as HTMLInputElement).value !== '' ? Math.min(10, Math.max(1, Math.round(n))) : 5))(Number(($('renotifyMax') as HTMLInputElement).value)),
    doNotDisturb: ($('doNotDisturb') as HTMLInputElement).checked,
    skipWhenViewing: ($('skipWhenViewing') as HTMLInputElement).checked,
    theme: ((v) => (v === 'light' || v === 'dark' ? v : 'system'))(($('theme') as HTMLSelectElement).value),
    notifyOn: { ...settings.notifyOn },
  };
  document.querySelectorAll<HTMLInputElement>('[data-notify]').forEach((el) => {
    settings.notifyOn[el.dataset.notify as keyof Settings['notifyOn']] = el.checked;
  });
  await chrome.storage.local.set({ settings });
}

let loading: Promise<void> | null = null;
let loadAgain = false;
let staleWhileHidden = false;
/** One load at a time; changes during a load cause exactly one more. Nothing renders while the panel is hidden. */
function requestLoad() {
  if (document.hidden) { staleWhileHidden = true; return; }
  staleWhileHidden = false;
  if (loading) { loadAgain = true; return; }
  document.body.dataset.loads = String(Number(document.body.dataset.loads ?? 0) + 1); // tests count renders
  loading = load().catch(() => {}).finally(() => {
    loading = null;
    if (loadAgain) { loadAgain = false; requestLoad(); }
  });
}

async function load() {
  const r = await send<{ state: PersistedState; settings: Settings; diag: Record<string, DetectorDiagnostics> }>({ type: 'panel:get' });
  settings = r.settings;
  lastDiag = r.diag;
  lastSessions = Object.values(r.state.sessions);
  await loadWorkspace(Object.values(r.state.sessions), r.settings);
  applyAppearance();
  // Don't rebuild the list under an open rename box (state changes arrive every few seconds).
  if (!document.querySelector('.rename-input')) renderSessions(Object.values(r.state.sessions));
  renderHistory(r.state);
  renderPause();
  renderFocusBar();
  renderHealth(r.state);
  renderUpdate((await chrome.storage.local.get('update')).update as UpdateView | undefined);
  renderLocalUpdate((await chrome.storage.local.get('localUpdate')).localUpdate as LocalUpdateView | undefined);
  const usage = r.state.usage;
  $('usage').hidden = !usage;
  if (usage) $('usage').textContent = `${usage.label} (${ago(usage.at)} 확인)`;
  $('diag').textContent = JSON.stringify(
    { version: chrome.runtime.getManifest().version, ua: navigator.userAgent, tabs: Object.values(lastDiag).map(({ url: _u, ...d }) => d), sessions: Object.values(r.state.sessions).map(({ label: _l, url: _u, sessionKey, tabId: _t, windowId: _w, ...rest }, i) => ({ id: `s${i + 1}`, kind: sessionKey.includes('/project/') ? (sessionKey.includes('?thread=') ? 'thread' : 'project') : 'session', ...rest })) },
    null,
    1,
  );
}

function renderPause() {
  const paused = settings.pausedUntil > Date.now();
  $('pausedBar').hidden = !paused;
  if (paused) $('pausedText').textContent = `알림 일시 중지됨 · ${new Date(settings.pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}까지 (감지·기록은 계속)`;
}

function pauseUntil(v: string): number {
  const now = new Date();
  if (v === 'tomorrow') {
    const t = new Date(now);
    t.setDate(t.getDate() + 1);
    t.setHours(8, 0, 0, 0);
    return t.getTime();
  }
  return now.getTime() + Number(v) * 60_000;
}

interface UpdateView { current: string; latest: { version: string; url: string } | null; available: boolean; checkedAt: number; error: string | null }

function renderUpdate(u: UpdateView | undefined) {
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  if (!u) { $('updateStatus').textContent = '업데이트 확인 전'; $('updateBar').hidden = true; return; }
  $('updateStatus').textContent = u.error ? `확인 실패 (${ago(u.checkedAt)})` : u.available ? `새 버전 ${u.latest?.version}` : `최신 버전 (${ago(u.checkedAt)} 확인)`;
  $('updateBar').hidden = !u.available;
  if (u.available && u.latest) {
    $('updateTitle').textContent = `AgentDock ${u.latest.version} 업데이트 가능 (현재 ${u.current})`;
    ($('updateLink') as HTMLAnchorElement).href = u.latest.url;
  }
}

interface LocalUpdateView {
  pending: { from: string; to: string; reason: 'permissions' | 'different-key' | 'too-many-attempts'; changes?: Array<{ field: string; added: string[]; removed: string[] }> } | null;
  last: { from: string; to: string; at: number } | null;
  tool: { result?: string; installed?: string | null; latest?: string | null; message?: string; at?: number; diff?: Array<{ field: string; added: string[]; removed: string[] }> } | null;
}

const LU_REASON: Record<string, string> = {
  permissions: '새 버전이 권한·보안 정책을 넓힙니다. 확인 전에는 적용하지 않습니다.',
  'different-key': '폴더의 새 파일이 다른 확장 ID(key)입니다. 데이터가 유지되지 않으므로 적용하지 않습니다. 업데이트 도구로 다시 설치하세요.',
  'too-many-attempts': '다시 로드를 여러 번 시도했지만 적용되지 않았습니다. 확장 프로그램 페이지에서 새로고침(↻)을 눌러 주세요.',
};

function changesText(c: Array<{ field: string; added: string[]; removed: string[] }> | undefined) {
  return (c ?? []).map((x) => `${x.field}: ${x.added.length ? `+${x.added.join(', ')}` : ''}${x.removed.length ? ` −${x.removed.join(', ')}` : ''}`).join(' · ');
}

function renderLocalUpdate(s: LocalUpdateView | undefined) {
  const box = $('localUpdate');
  const confirmBtn = $('luConfirm') as HTMLButtonElement;
  confirmBtn.hidden = true;
  if (s?.pending) {
    box.hidden = false;
    $('luTitle').textContent = `로컬 업데이트 보류: ${s.pending.from} → ${s.pending.to}`;
    $('luBody').textContent = `${LU_REASON[s.pending.reason] ?? ''} ${changesText(s.pending.changes)}`.trim();
    if (s.pending.reason === 'permissions') {
      confirmBtn.hidden = false;
      const to = s.pending.to;
      confirmBtn.onclick = () => void send({ type: 'panel:local-update-confirm', version: to });
    }
    return;
  }
  if (s?.tool?.result === 'needs-confirmation') {
    box.hidden = false;
    $('luTitle').textContent = `업데이트 ${s.tool.latest ?? ''} 대기: 권한 변경 확인 필요`;
    $('luBody').textContent = `${changesText(s.tool.diff)} — 내용을 확인한 뒤 업데이트 도구에서 직접 'update'를 실행하세요.`;
    return;
  }
  if (s?.tool?.result === 'failed') {
    box.hidden = false;
    $('luTitle').textContent = '업데이트 도구: 실패 (이전 버전 유지)';
    $('luBody').textContent = s.tool.message ?? '';
    return;
  }
  if (s?.last && Date.now() - s.last.at < 24 * 3600_000) {
    box.hidden = false;
    $('luTitle').textContent = `업데이트됨: ${s.last.from} → ${s.last.to}`;
    $('luBody').textContent = `${ago(s.last.at)}. 설정·대기열·기록은 그대로입니다.`;
    return;
  }
  box.hidden = true;
}

function openDashboard() { void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') }); }
function openAnalytics() { void chrome.tabs.create({ url: chrome.runtime.getURL('analytics/analytics.html') }); }

let renderedSettings = false;
let lastSessions: SessionRecord[] = [];
/** Advanced sections are set up the first time they are opened (faster first paint, less memory). */
function onFirstOpen(box: HTMLDetailsElement | null, setup: () => Promise<void> | void) {
  if (!box) { void setup(); return; }
  if (box.open) { void setup(); return; }
  const h = () => { if (!box.open) return; box.removeEventListener('toggle', h); void setup(); };
  box.addEventListener('toggle', h);
}

async function init() {
  await initIdeaDockUi(); // recommendations in the main list use IdeaDock data
  initSnapPromptUi(); // must be ready for SnapPrompt messages at any time
  await load().catch(() => {}); // a sleepy worker must not leave the rest of the panel unset
  onFirstOpen($('ovList').closest('details'), initOverridesUi);
  // A restore reloads the panel and leaves its result message for the data section: show it right away.
  if (sessionStorage.getItem('bkDone')) await initDataUi(); else onFirstOpen($('dataBox') as HTMLDetailsElement, initDataUi);
  // Opening the panel also checks the extension folder for files replaced by the updater tool.
  void send({ type: 'panel:local-update' }).catch(() => {});
  if (!renderedSettings) { renderSettings(); renderedSettings = true; }
  document.querySelectorAll('input').forEach((el) => el.addEventListener('change', () => void saveSettings()));
  document.querySelectorAll<HTMLButtonElement>('[data-sound]').forEach((b) => (b.onclick = () => void send({ type: 'panel:test-sound', kind: b.dataset.sound })));
  $('testNotif').onclick = () => void send({ type: 'panel:test-notification' });
  $('pause').onclick = () => { $('pauseMenu').hidden = !$('pauseMenu').hidden; };
  document.querySelectorAll<HTMLButtonElement>('[data-pause]').forEach((b) => (b.onclick = () => {
    settings = { ...settings, pausedUntil: pauseUntil(b.dataset.pause ?? '30') };
    $('pauseMenu').hidden = true;
    void chrome.storage.local.set({ settings });
  }));
  $('tileTop').onclick = () => void tile(pickForTiling(lastSessions)).then((m) => { $('wsMsg').textContent = m; });
  $('focusOff').onclick = () => { settings = { ...settings, focusKeys: [] }; void chrome.storage.local.set({ settings }); };
  $('resume').onclick = () => { settings = { ...settings, pausedUntil: 0 }; void chrome.storage.local.set({ settings }); };
  initWorkspaceUi(() => [
    { id: 'pause30', title: '알림 30분 일시 중지', run: () => { settings = { ...settings, pausedUntil: Date.now() + 30 * 60_000 }; void chrome.storage.local.set({ settings }); } },
    { id: 'resume', title: '알림 다시 켜기', run: () => { settings = { ...settings, pausedUntil: 0 }; void chrome.storage.local.set({ settings }); } },
    { id: 'tile', title: '열린 프로젝트 나란히 보기 (최대 4개)', run: () => void tile(pickForTiling(lastSessions)).then((m) => { ($('dataBox') as HTMLDetailsElement).open = true; $('wsMsg').textContent = m; }) },
    { id: 'ghrefresh', title: 'GitHub 상태 새로 고침 (조회를 켠 공개 저장소)', run: () => void send({ type: 'panel:github-refresh', force: true }) },
    { id: 'focusoff', title: '집중 모드 끄기 (모든 프로젝트 알림)', run: () => { settings = { ...settings, focusKeys: [] }; void chrome.storage.local.set({ settings }); } },
    { id: 'readall', title: '모든 알림 읽음 처리', run: () => void send({ type: 'panel:mark-all-read' }).then(requestLoad) },
    { id: 'update', title: '업데이트 확인', run: () => void send({ type: 'panel:check-update' }).then(requestLoad) },
    { id: 'dashboard', title: '통합 대시보드 열기 (Claude·GitHub·하네스·타임라인)', run: openDashboard },
    { id: 'analytics', title: '생산성 분석 열기', run: openAnalytics },
    { id: 'queue', title: '지시문 대기열 열기', run: () => { ($('queueBox') as HTMLDetailsElement).open = true; $('qText').focus(); } },
    { id: 'links', title: '프로젝트 링크 설정', run: () => { ($('linksBox') as HTMLDetailsElement).open = true; } },
    { id: 'ideadock', title: 'IdeaDock 아이디어 가져오기', run: () => { ($('ideaBox') as HTMLDetailsElement).open = true; } },
  ]);
  $('openAnalytics').onclick = openAnalytics;
  $('openDashboard').onclick = openDashboard;
  $('checkUpdate').onclick = () => { $('updateStatus').textContent = '확인 중…'; void send({ type: 'panel:check-update' }).then(requestLoad); };
  $('theme').addEventListener('change', () => void saveSettings().then(applyAppearance));
  $('compactBtn').onclick = () => {
    settings = { ...settings, compact: !settings.compact };
    applyAppearance();
    void chrome.storage.local.set({ settings });
  };
  $('readAll').onclick = () => void send({ type: 'panel:mark-all-read' }).then(requestLoad);
  $('copyDiag').onclick = () => void navigator.clipboard.writeText($('diag').textContent ?? '');
  $('reportMissed').onclick = () => void report('missed');
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && panelNeedsRefresh(c)) requestLoad(); });
  setInterval(() => requestLoad(), 30_000); // keep "n분 전" and liveness hints fresh
  document.addEventListener('visibilitychange', () => { if (!document.hidden && staleWhileHidden) requestLoad(); });
  document.body.dataset.ready = '1'; // all handlers attached (used by tests)
}
void init();
