import { displayLabel, projectKeyOf } from '../core/alert-policy';
import { openSnapPrompt } from './snapprompt-ui';
import { deleteImages, getImages, pruneImages } from './snap-store';
import { STATE_LABEL_KO } from '../core/reducer';
import { sessionKeyFromUrl } from '../core/session-key';
import type { SessionRecord, Settings } from '../core/types';
import {
  addItem, checkTarget, newItemId, filterCommands, itemsFor, LINK_LABEL, moveItem, recommend, safeUrl,
  type Command, type LinkKind, type ProjectLinks, type QueueItem, type Recommendation,
} from '../core/workspace';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(msg: object) => chrome.runtime.sendMessage(msg) as Promise<T>;
const KINDS: LinkKind[] = ['chatgpt', 'codex', 'github', 'preview', 'production'];

export interface WorkspaceData {
  sessions: SessionRecord[];
  queue: QueueItem[];
  links: Record<string, ProjectLinks>;
  settings: Settings;
}

let savesInFlight = 0;
let pruned = false;
let data: WorkspaceData = { sessions: [], queue: [], links: {}, settings: undefined as unknown as Settings };

export async function loadWorkspace(sessions: SessionRecord[], settings: Settings): Promise<WorkspaceData> {
  const r = await chrome.storage.local.get(['queue', 'links']);
  // While a queue save is in flight, memory is newer than what this read returned.
  const queue = savesInFlight ? data.queue : (r.queue as QueueItem[] | undefined) ?? [];
  // User-chosen project names apply everywhere the panel names a project.
  sessions = sessions.map((s) => ({ ...s, label: displayLabel(settings, s.sessionKey, s.label) }));
  data = { sessions, settings, queue, links: (r.links as Record<string, ProjectLinks> | undefined) ?? {} };
  renderRecommendations();
  renderQueue();
  renderProjectSelects();
  if (!pruned && !savesInFlight) {
    pruned = true; // once per panel start, not on every storage change
    void pruneImages(new Set(data.queue.filter((x) => x.images).map((x) => x.id))).catch(() => {});
  }
  onWorkspaceLoaded?.(data);
  return data;
}

let onWorkspaceLoaded: ((d: WorkspaceData) => void) | undefined;
/** Lets other panel sections (IdeaDock) re-render when sessions/links change. */
export function onWorkspace(fn: (d: WorkspaceData) => void) { onWorkspaceLoaded = fn; }

export function workspaceProjects() { return projects(); }

/** Add a draft to the queue from another section; never sends anything to Claude. */
export async function queueDraft(targetKey: string, text: string, extra?: { id?: string; images?: number }): Promise<string | undefined> {
  const next = addItem(data.queue, targetKey, text, Date.now(), extra);
  if (next === data.queue) return undefined;
  const id = next.at(-1)!.id;
  try {
    await saveQueue(next);
  } finally {
    renderQueue();
    renderRecommendations();
  }
  return id;
}

/** Read storage back: true only if the item is durably in the stored queue. */
export async function queueHas(id: string): Promise<boolean> {
  const r = await chrome.storage.local.get('queue');
  return ((r.queue as QueueItem[] | undefined) ?? []).some((x) => x.id === id);
}

export async function removeQueueItem(id: string): Promise<void> {
  await saveQueue(data.queue.filter((x) => x.id !== id));
  renderQueue();
  renderRecommendations();
}

export { newItemId };

/** Projects = sidebar projects + standalone sessions, deduplicated by project key. */
function projects(): Array<{ key: string; label: string }> {
  const m = new Map<string, string>();
  for (const s of data.sessions) {
    const k = projectKeyOf(s.sessionKey);
    if (k === s.sessionKey || !m.has(k)) m.set(k, k === s.sessionKey ? s.label : m.get(k) ?? s.label);
  }
  return [...m.entries()].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label));
}

function labelOf(key: string): string {
  return projects().find((p) => p.key === projectKeyOf(key))?.label ?? '(등록되지 않은 대상)';
}

// ---------- links on session rows ----------

export function linkButtons(sessionKey: string): HTMLElement | null {
  const l = data.links[projectKeyOf(sessionKey)];
  const wrap = document.createElement('div');
  wrap.className = 'links';
  const sp = document.createElement('button');
  sp.className = 'ghost';
  sp.textContent = 'SnapPrompt';
  sp.title = '이 프로젝트용으로 SnapPrompt 열기 (결과를 보내면 이 프로젝트 대기열에 추가)';
  sp.onclick = (e) => { e.stopPropagation(); openSnapPrompt(projectKeyOf(sessionKey)); };
  wrap.append(sp);
  if (!l) return wrap;
  for (const k of KINDS) {
    const url = l[k];
    if (!url) continue;
    const b = document.createElement('button');
    b.className = 'ghost';
    b.textContent = LINK_LABEL[k];
    b.title = `${LINK_LABEL[k]} 열기 (이미 연 탭이면 그 탭으로)`;
    b.onclick = (e) => { e.stopPropagation(); void send({ type: 'panel:open-link', url }); };
    wrap.append(b);
  }
  return wrap.childElementCount ? wrap : null;
}

// ---------- recommendations ----------

const WHY: Record<Recommendation['why'], string> = {
  approval: '승인 대기', input: '응답 대기', error: '오류', limit: '한도 도달', 'unseen-completion': '완료 (미확인)', 'ready-for-next': '다음 지시 준비됨',
};

function mins(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 1 ? '방금' : m < 60 ? `${m}분째` : `${Math.floor(m / 60)}시간째`;
}

function renderRecommendations() {
  const recs = recommend(data.sessions, data.queue, Date.now());
  $('recBox').hidden = recs.length === 0;
  const ul = $('rec');
  ul.replaceChildren();
  for (const r of recs) {
    const li = document.createElement('li');
    li.className = `why-${r.why}`;
    li.textContent = `${WHY[r.why]} · ${r.label} · ${mins(r.waitingMs)}${r.queued ? ` · 대기열 ${r.queued}` : ''}`;
    li.onclick = () => void send({ type: 'panel:focus', sessionKey: r.sessionKey });
    ul.append(li);
  }
}

// ---------- queue ----------

async function saveQueue(q: QueueItem[]) {
  const prev = data.queue;
  data.queue = q;
  savesInFlight++;
  try {
    await chrome.storage.local.set({ queue: q });
  } catch (e) {
    if (data.queue === q) data.queue = prev; // don't undo a newer edit
    throw e;
  } finally {
    savesInFlight--;
  }
}

function renderProjectSelects() {
  for (const id of ['qTarget', 'lProject']) {
    const sel = $<HTMLSelectElement>(id);
    const prev = sel.value;
    sel.replaceChildren(...projects().map((p) => new Option(p.label, p.key)));
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }
  fillLinkForm();
}

async function activeClaudeKey(): Promise<string | null> {
  // URLs are readable only for claude.ai tabs (host permission); other sites read as undefined.
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t?.url ? sessionKeyFromUrl(t.url) : null;
}

const WARN: Record<string, string> = {
  'different-project': '지금 보고 있는 Claude 탭은 다른 프로젝트입니다. 대상 프로젝트로 이동한 뒤 붙여넣으세요.',
  'no-active-claude-tab': '현재 탭이 Claude Code가 아니어서 대상을 확인할 수 없습니다. 대상 프로젝트를 열고 붙여넣으세요.',
  'unknown-target': '대상 프로젝트가 등록되어 있지 않습니다. 대상을 다시 선택하세요.',
};

function renderQueue() {
  const ul = $('queue');
  ul.replaceChildren();
  $('queueSummary').textContent = `지시문 대기열${data.queue.length ? ` (${data.queue.length})` : ''}`;
  const known = new Set(projects().map((p) => p.key));
  for (const item of data.queue) {
    const li = document.createElement('li');
    const meta = document.createElement('div');
    meta.className = 'qmeta';
    meta.textContent = `→ ${labelOf(item.targetKey)}${item.images ? ` · 이미지 ${item.images}` : ''}`;
    const text = document.createElement('div');
    text.className = 'qt';
    text.textContent = item.text;
    const row = document.createElement('div');
    row.className = 'row';
    const btn = (label: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.onclick = fn;
      row.append(b);
    };
    btn('복사', '대상 프로젝트를 확인한 뒤 클립보드에 복사 (자동 전송하지 않음)', () => void (async () => {
      const check = checkTarget(item, await activeClaudeKey(), known);
      $('qWarn').hidden = check.ok;
      if (!check.ok) { $('qWarn').textContent = WARN[check.reason] ?? ''; return; }
      await navigator.clipboard.writeText(item.text);
      $('qWarn').hidden = false;
      $('qWarn').textContent = '복사했습니다. Claude 입력창에 붙여넣고 직접 보내세요.';
    })());
    btn('대상 열기', '대상 프로젝트 탭으로 이동', () => void send({ type: 'panel:focus', sessionKey: projectKeyOf(item.targetKey) }));
    for (let i = 0; i < (item.images ?? 0); i++) {
      btn(item.images! > 1 ? `이미지 ${i + 1} 복사` : '이미지 복사', 'SnapPrompt 이미지를 클립보드에 복사 (자동 전송하지 않음)', () => void (async () => {
        $('qWarn').hidden = false;
        try {
          const b = (await getImages(item.id))[i];
          if (!b) throw new Error('missing');
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]);
          $('qWarn').textContent = '이미지를 복사했습니다. 대상 Claude 탭에 붙여넣으세요.';
        } catch {
          $('qWarn').textContent = '이미지 복사에 실패했습니다.';
        }
      })());
    }
    btn('↑', '위로', () => void saveQueue(moveItem(data.queue, item.id, -1)).then(renderQueue));
    btn('↓', '아래로', () => void saveQueue(moveItem(data.queue, item.id, 1)).then(renderQueue));
    btn('수정', '내용 수정', () => {
      const next = prompt('지시문 수정', item.text);
      if (next === null) return;
      void saveQueue(data.queue.map((x) => (x.id === item.id ? { ...x, text: next.trim() || x.text, updatedAt: Date.now() } : x))).then(renderQueue);
    });
    btn('삭제', '대기열에서 삭제', () => void saveQueue(data.queue.filter((x) => x.id !== item.id)).then(() => {
      renderQueue();
      if (item.images) void deleteImages(item.id).catch(() => {});
    }));
    li.append(meta, text, row);
    ul.append(li);
  }
}

// ---------- links editor ----------

function fillLinkForm() {
  const key = $<HTMLSelectElement>('lProject').value;
  const l = data.links[key];
  for (const k of KINDS) $<HTMLInputElement>(`l-${k}`).value = l?.[k] ?? '';
}

async function saveLinks() {
  const key = $<HTMLSelectElement>('lProject').value;
  if (!key) return;
  const next: ProjectLinks = { custom: data.links[key]?.custom ?? [] };
  const bad: string[] = [];
  for (const k of KINDS) {
    const v = $<HTMLInputElement>(`l-${k}`).value.trim();
    if (!v) continue;
    const u = safeUrl(v);
    if (u) next[k] = u; else bad.push(LINK_LABEL[k]);
  }
  if (bad.length) { $('lMsg').textContent = `주소 형식 오류: ${bad.join(', ')}`; return; }
  data.links = { ...data.links, [key]: next };
  await chrome.storage.local.set({ links: data.links });
  $('lMsg').textContent = '저장했습니다.';
  onWorkspaceLoaded?.(data);
}

// ---------- command palette ----------

function buildCommands(extra: Command[]): Command[] {
  const cmds: Command[] = [];
  for (const p of projects()) {
    const st = data.sessions.find((s) => s.sessionKey === p.key)?.state;
    cmds.push({ id: `c:${p.key}`, title: `Claude 열기 · ${p.label}`, hint: st ? STATE_LABEL_KO[st] : undefined, run: () => void send({ type: 'panel:focus', sessionKey: p.key }) });
    const l = data.links[p.key];
    for (const k of KINDS) {
      const url = l?.[k];
      if (url) cmds.push({ id: `${k}:${p.key}`, title: `${LINK_LABEL[k]} 열기 · ${p.label}`, run: () => void send({ type: 'panel:open-link', url }) });
    }
    cmds.push({ id: `snap:${p.key}`, title: `SnapPrompt 열기 · ${p.label}`, run: () => openSnapPrompt(p.key) });
  }
  const top = recommend(data.sessions, data.queue, Date.now(), 1)[0];
  if (top) cmds.unshift({ id: 'next', title: `다음 확인할 작업 · ${top.label}`, hint: WHY[top.why], run: () => void send({ type: 'panel:focus', sessionKey: top.sessionKey }) });
  return [...cmds, ...extra];
}

export function initWorkspaceUi(extraCommands: () => Command[]) {
  $('qAdd').onclick = () => {
    const target = $<HTMLSelectElement>('qTarget').value;
    if (!target) { $('qWarn').hidden = false; $('qWarn').textContent = '대상 프로젝트를 먼저 선택하세요.'; return; }
    void saveQueue(addItem(data.queue, target, $<HTMLTextAreaElement>('qText').value, Date.now())).then(() => {
      $<HTMLTextAreaElement>('qText').value = '';
      $('qWarn').hidden = true;
      renderQueue();
    });
  };
  $('lProject').onchange = fillLinkForm;
  $('lSave').onclick = () => void saveLinks();

  const input = $<HTMLInputElement>('cmd');
  const list = $('cmdList');
  let shown: Command[] = [];
  let sel = 0;
  const render = () => {
    shown = filterCommands(buildCommands(extraCommands()), input.value);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(...shown.map((c, i) => {
      const li = document.createElement('li');
      li.className = i === sel ? 'sel' : '';
      li.textContent = c.title;
      if (c.hint) { const h = document.createElement('span'); h.className = 'hint'; h.textContent = c.hint; li.append(h); }
      li.onmousedown = (e) => { e.preventDefault(); run(c); };
      return li;
    }));
    list.hidden = shown.length === 0 || document.activeElement !== input;
  };
  const run = (c: Command) => { c.run(); input.value = ''; input.blur(); list.hidden = true; };
  input.addEventListener('input', () => { sel = 0; render(); });
  input.addEventListener('focus', render);
  input.addEventListener('blur', () => { list.hidden = true; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, shown.length - 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); render(); e.preventDefault(); }
    else if (e.key === 'Enter') { const c = shown[sel]; if (c) run(c); e.preventDefault(); }
    else if (e.key === 'Escape') { input.value = ''; input.blur(); }
  });
  // Ctrl+K inside the panel only (never registered on Claude/ChatGPT pages).
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); input.focus(); input.select(); }
  });
}
