import { derive, GH_ORIGIN_PERMISSION, parseRepo, repoId, type GithubStore } from '../core/github';
import { displayLabel, projectKeyOf } from '../core/alert-policy';
import { openSnapPrompt } from './snapprompt-ui';
import { deleteImages, getImages, pruneImages } from './snap-store';
import { STATE_LABEL_KO } from '../core/reducer';
import { sessionKeyFromUrl } from '../core/session-key';
import type { SessionRecord, Settings } from '../core/types';
import {
  addItem, checkProgress, checkTarget, setResolved, toggleCheck, unresolvedText, newItemId, filterCommands, itemsFor, LINK_LABEL, moveItem, recommend, safeUrl,
  type Command, type LinkKind, type ProjectLinks, type QueueItem, type Recommendation,
} from '../core/workspace';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(msg: object) => chrome.runtime.sendMessage(msg) as Promise<T>;
const KINDS: LinkKind[] = ['chatgpt', 'codex', 'github', 'preview', 'production'];

export interface WorkspaceData {
  github: GithubStore | null;
  sessions: SessionRecord[];
  queue: QueueItem[];
  links: Record<string, ProjectLinks>;
  settings: Settings;
}

let savesInFlight = 0;
let pruned = false;
let data: WorkspaceData = { github: null, sessions: [], queue: [], links: {}, settings: undefined as unknown as Settings };

export async function loadWorkspace(sessions: SessionRecord[], settings: Settings): Promise<WorkspaceData> {
  const r = await chrome.storage.local.get(['queue', 'links', 'github']);
  // While a queue save is in flight, memory is newer than what this read returned.
  const queue = savesInFlight ? data.queue : (r.queue as QueueItem[] | undefined) ?? [];
  // User-chosen project names apply everywhere the panel names a project.
  sessions = sessions.map((s) => ({ ...s, label: displayLabel(settings, s.sessionKey, s.label) }));
  data = { github: (r.github as GithubStore | undefined) ?? null, sessions, settings, queue, links: (r.links as Record<string, ProjectLinks> | undefined) ?? {} };
  renderRecommendations();
  renderQueue();
  renderProjectSelects();
  if (!pruned && !savesInFlight) {
    pruned = true; // once per panel start, not on every storage change
    void pruneImages(new Set(data.queue.filter((x) => x.images).map((x) => x.id))).catch(() => {});
  }
  await renderGithubStatus(); // sets ghGranted before the session list renders GitHub lines
  onWorkspaceLoaded?.(data);
  return data;
}

let onWorkspaceLoaded: ((d: WorkspaceData) => void) | undefined;
/** Lets other panel sections (IdeaDock) re-render when sessions/links change. */
export function onWorkspace(fn: (d: WorkspaceData) => void) { onWorkspaceLoaded = fn; }

export function workspaceProjects() { return projects(); }
export function workspaceQueue() { return data.queue; }

/** Add a draft to the queue from another section; never sends anything to Claude. */
export async function queueDraft(targetKey: string, text: string, extra?: Parameters<typeof addItem>[4]): Promise<string | undefined> {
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

/** SnapPrompt marked checks resolved: the item must exist, belong to `projectKey` and know every id. */
export async function resolveChecks(itemId: string, projectKey: string, resolved: string[]): Promise<'ok' | 'gone' | 'project' | 'mismatch' | 'storage'> {
  const item = data.queue.find((x) => x.id === itemId);
  if (!item || !item.checks) return 'gone'; // deleted by the user, or it never had checks: retrying won't help
  if (projectKeyOf(item.targetKey) !== projectKeyOf(projectKey)) return 'project';
  const known = new Set(item.checks.map((c) => c.id));
  if (!resolved.every((r) => known.has(r))) return 'mismatch';
  try { await saveQueue(setResolved(data.queue, itemId, resolved, Date.now())); } catch { return 'storage'; }
  renderQueue();
  // Durability only: the user may tick another box right after, which is fine.
  return (await queueHas(itemId)) ? 'ok' : 'storage';
}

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

async function renderGithubStatus() {
  const granted = await chrome.permissions.contains({ origins: [GH_ORIGIN_PERMISSION] }).catch(() => false);
  ghGranted = granted;
  const watched = Object.values(data.links).filter((l) => l.watchGithub).length;
  const b = data.github?.budget;
  const wait = b && b.backoffUntil > Date.now() ? ` · 요청 제한으로 ${Math.ceil((b.backoffUntil - Date.now()) / 60_000)}분 대기` : '';
  $('ghStatus').textContent = granted
    ? `GitHub 조회: 허용됨 · 저장소 ${watched}개 (최대 5개, 15분마다 PR·CI, 2시간마다 릴리스·배포)${wait}`
    : 'GitHub 조회: 꺼짐 (저장소 상태 보기를 켜고 저장하면 권한을 묻습니다)';
  $('ghRevoke').hidden = !granted;
}

/** GitHub-inferred status for a project (kept visibly apart from the Claude session state). */
export function githubLine(sessionKey: string): HTMLElement | null {
  if (!ghGranted) return null;
  const l = data.links[projectKeyOf(sessionKey)];
  const ref = l?.watchGithub ? parseRepo(l.github) : null;
  if (!ref) return null;
  const cache = data.github?.repos[repoId(ref)];
  const d = derive(cache, Date.now());
  const b = document.createElement('button');
  b.className = `ghost gh gh-${d.level}`;
  b.textContent = `GitHub 기준 · ${d.summary}`;
  b.title = 'GitHub 공개 API로 확인한 저장소 상태입니다(인증 없음). Claude 세션의 실제 상태와는 별개입니다. 클릭하면 GitHub를 엽니다.';
  const url = cache?.data.ci?.url && d.signals.some((s) => s.startsWith('ci-')) ? cache.data.ci.url : `https://github.com/${ref.owner}/${ref.repo}`;
  b.onclick = (e) => { e.stopPropagation(); void send({ type: 'panel:open-link', url }); };
  return b;
}

/** Projects whose GitHub state needs a look (CI failed or stalled), for group headers. */
export function githubBad(projectKey: string): boolean {
  const l = data.links[projectKey];
  const ref = l?.watchGithub ? parseRepo(l.github) : null;
  return ghGranted && !!ref && derive(data.github?.repos[repoId(ref)], Date.now()).level === 'bad';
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
  // Refill only when the chosen project changes: state updates arrive every few seconds and must not
  // wipe what the user is typing.
  // Outside changes (backup restore, another panel) refill too, unless the user has unsaved edits.
  const key = $<HTMLSelectElement>('lProject').value;
  if (key !== filledKey || (!formDirty && JSON.stringify(data.links[key] ?? null) !== filledJson)) fillLinkForm();
}

let filledKey: string | null = null;
let ghGranted = false;
let filledJson = '';
let formDirty = false;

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
    const prog = checkProgress(item);
    const prev = item.followsUp ? data.queue.findIndex((x) => x.id === item.followsUp) : -1;
    meta.textContent = `→ ${labelOf(item.targetKey)}${item.images ? ` · 이미지 ${item.images}` : ''}${prog ? ` · 해결 ${prog.done}/${prog.total}` : ''}${item.followsUp ? (prev >= 0 ? ` · ${prev + 1}번 항목 후속 확인` : ' · 이전 지시 후속 확인') : ''}`;
    const text = document.createElement('div');
    text.className = 'qt';
    text.textContent = item.text;
    // SnapPrompt fix instructions: tick when resolved (here or from SnapPrompt).
    const checks = document.createElement('ul');
    checks.className = 'qchecks';
    for (const c of item.checks ?? []) {
      const cli = document.createElement('li');
      const lab = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = c.done;
      box.onchange = () => void saveQueue(toggleCheck(data.queue, item.id, c.id, Date.now())).then(renderQueue, () => { $('qWarn').hidden = false; $('qWarn').textContent = '해결 표시를 저장하지 못했습니다.'; renderQueue(); });
      lab.append(box, ` ${c.text}`);
      if (c.done) lab.classList.add('done');
      cli.append(lab);
      checks.append(cli);
    }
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
    if (prog && prog.done > 0 && prog.done < prog.total) {
      btn('미해결만 복사', '아직 해결 표시가 없는 수정 지시만 복사 (대상 확인 후, 자동 전송하지 않음)', () => void (async () => {
        const check = checkTarget(item, await activeClaudeKey(), known);
        $('qWarn').hidden = false;
        if (!check.ok) { $('qWarn').textContent = WARN[check.reason] ?? ''; return; }
        await navigator.clipboard.writeText(unresolvedText(item));
        $('qWarn').textContent = `미해결 ${prog.total - prog.done}개를 복사했습니다. Claude 입력창에 붙여넣고 직접 보내세요.`;
      })());
    }
    btn('대상 열기', '대상 프로젝트 탭으로 이동', () => void send({ type: 'panel:focus', sessionKey: projectKeyOf(item.targetKey) }));
    for (let i = 0; i < (item.images ?? 0); i++) {
      const role = item.compare?.before === i ? '수정 전 ' : item.compare?.after === i ? '수정 후 ' : '';
      btn(role ? `${role}이미지 복사` : item.images! > 1 ? `이미지 ${i + 1} 복사` : '이미지 복사', 'SnapPrompt 이미지를 클립보드에 복사 (자동 전송하지 않음)', () => void (async () => {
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
    li.append(meta, text, ...(item.checks?.length ? [checks] : []), row);
    ul.append(li);
  }
}

// ---------- links editor ----------

function fillLinkForm() {
  const key = $<HTMLSelectElement>('lProject').value;
  filledKey = key;
  formDirty = false;
  const l = data.links[key];
  filledJson = JSON.stringify(l ?? null);
  for (const k of KINDS) $<HTMLInputElement>(`l-${k}`).value = l?.[k] ?? '';
  $<HTMLInputElement>('l-watch').checked = !!l?.watchGithub;
}

async function saveLinks(githubGranted: boolean) {
  const key = $<HTMLSelectElement>('lProject').value;
  if (!key) return;
  const next: ProjectLinks = { custom: data.links[key]?.custom ?? [] };
  const wantWatch = $<HTMLInputElement>('l-watch').checked;
  const bad: string[] = [];
  for (const k of KINDS) {
    const v = $<HTMLInputElement>(`l-${k}`).value.trim();
    if (!v) continue;
    const u = safeUrl(v);
    if (u) next[k] = u; else bad.push(LINK_LABEL[k]);
  }
  if (bad.length) { $('lMsg').textContent = `주소 형식 오류: ${bad.join(', ')}`; return; }
  let msg = '저장했습니다.';
  if (wantWatch) {
    if (!parseRepo(next.github)) msg = '저장했습니다. GitHub 상태를 보려면 https://github.com/소유자/저장소 형식의 주소가 필요합니다.';
    else if (!githubGranted) msg = '저장했습니다. api.github.com 접근을 허용하지 않아 GitHub 상태는 꺼 두었습니다.';
    else next.watchGithub = true;
  }
  data.links = { ...data.links, [key]: next };
  await chrome.storage.local.set({ links: data.links });
  formDirty = false;
  filledJson = JSON.stringify(next);
  if (next.watchGithub) {
    msg = '저장했습니다. GitHub 상태를 가져오는 중… (공개 저장소만, 인증 없음)';
    void send({ type: 'panel:github-refresh', force: true });
  }
  $('lMsg').textContent = msg;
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
  $('ghRevoke').onclick = () => void chrome.permissions.remove({ origins: [GH_ORIGIN_PERMISSION] }).then(async () => {
    await chrome.storage.local.remove('github');
    data.github = null;
    await renderGithubStatus();
  });
  $('linksBox').addEventListener('input', () => { formDirty = true; });
  void renderGithubStatus();
  $('lSave').onclick = () => {
    // The permission prompt must start from this click (a user gesture), before anything is awaited.
    if (!$<HTMLInputElement>('l-watch').checked) { void saveLinks(false); return; }
    void chrome.permissions.request({ origins: [GH_ORIGIN_PERMISSION] }).then((ok) => saveLinks(ok), () => saveLinks(false));
  };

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
