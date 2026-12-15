import { MAX_TILES } from '../core/layout';
import { tile } from './tile';
import {
  backupFileName, buildBackup, claudeUrl, parseBackup, planRestore,
  type BackupData, type RestorePlan, type SavedWorkspace,
} from '../core/backup';
import type { ProjectLinks, QueueItem } from '../core/workspace';
import type { Settings } from '../core/types';
import { getImages, putImages } from './snap-store';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = <T = unknown>(msg: object) => chrome.runtime.sendMessage(msg) as Promise<T>;

// ---------- current data ----------

async function current(): Promise<BackupData> {
  const r = await chrome.storage.local.get(['settings', 'queue', 'links', 'workspaces']);
  return {
    settings: (r.settings as Partial<Settings> | undefined) ?? {},
    queue: (r.queue as QueueItem[] | undefined) ?? [],
    links: (r.links as Record<string, ProjectLinks> | undefined) ?? {},
    workspaces: (r.workspaces as SavedWorkspace[] | undefined) ?? [],
    images: {},
  };
}

const blobToDataUrl = (b: Blob) => new Promise<string>((res, rej) => {
  const fr = new FileReader();
  fr.onload = () => res(String(fr.result));
  fr.onerror = () => rej(fr.error);
  fr.readAsDataURL(b);
});
/** Decode a data: URL without fetch() (the panel makes no requests at all). */
function dataUrlToBlob(u: string): Blob {
  const b64 = u.slice(u.indexOf(',') + 1);
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: 'image/png' });
}

// ---------- backup ----------

async function exportBackup() {
  const d = await current();
  if ($<HTMLInputElement>('bkImages').checked) {
    for (const q of d.queue) {
      if (!q.images) continue;
      const blobs = await getImages(q.id).catch(() => []);
      if (blobs.length) d.images[q.id] = await Promise.all(blobs.map(blobToDataUrl));
    }
  }
  const file = buildBackup(d, chrome.runtime.getManifest().version);
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = backupFileName();
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  const imgs = Object.values(d.images).reduce((n, l) => n + l.length, 0);
  $('bkMsg').textContent = `백업 파일을 저장했습니다: 대기열 ${d.queue.length}개${imgs ? `, 이미지 ${imgs}장` : ''}, 링크 ${Object.keys(d.links).length}개, 작업 공간 ${d.workspaces.length}개. 이 파일에는 프로젝트 이름과 지시문이 들어 있으니 공유하지 마세요.`;
}

// ---------- restore ----------

let staged: { data: BackupData; meta: { exportedAt: string; appVersion: string } } | null = null;

async function readFile(f: File) {
  const text = await f.text();
  const r = parseBackup(text);
  const box = $('bkPreview');
  if (!r.ok) {
    staged = null;
    box.hidden = true;
    $('bkMsg').textContent = `복원할 수 없습니다: ${r.reason}`;
    return;
  }
  staged = r;
  const imgs = Object.values(r.data.images).reduce((n, l) => n + l.length, 0);
  $('bkSummary').title = r.data.workspaces.map((w) => `${w.name}: ${w.urls.join(', ')}`).join('\n');
  $('bkSummary').textContent = `${r.meta.exportedAt.slice(0, 16).replace('T', ' ')} 백업 (v${r.meta.appVersion}): 대기열 ${r.data.queue.length}개${imgs ? ` (이미지 ${imgs}장)` : ''}, 링크 ${Object.keys(r.data.links).length}개, 작업 공간 ${r.data.workspaces.length}개(탭 ${r.data.workspaces.reduce((n, w) => n + w.urls.length, 0)}개, 주소는 마우스를 올리면 보임), 설정 ${Object.keys(r.data.settings).length ? '포함' : '없음'}.`;
  box.hidden = false;
  $('bkMsg').textContent = '';
}

async function apply(mode: 'merge' | 'replace') {
  if (!staged) return;
  const before = await current();
  const plan: RestorePlan = planRestore(before, staged.data, mode);
  // Keep what was here so "되돌리기" can put it back (images of existing items are never deleted).
  await chrome.storage.local.set({ restoreUndo: { at: Date.now(), settings: before.settings, queue: before.queue, links: before.links, workspaces: before.workspaces } });
  // Never overwrite images already stored here (undo restores text only, so they must survive).
  const haveImages = new Set(before.queue.filter((q) => q.images).map((q) => q.id));
  for (const id of plan.imageIds) {
    const urls = staged.data.images[id];
    if (urls?.length && !haveImages.has(id)) await putImages(id, urls.map(dataUrlToBlob));
  }
  await chrome.storage.local.set({ settings: plan.settings, queue: plan.queue, links: plan.links, workspaces: plan.workspaces });
  const s = plan.summary;
  sessionStorage.setItem('bkDone', mode === 'merge'
    ? `합쳤습니다: 대기열 ${s.queueAdded}개 추가(기존 ${s.queueKept}개 유지), 링크 ${s.links}개·작업 공간 ${s.workspaces}개 추가${s.images ? `, 이미지 ${s.images}개 항목` : ''}.`
    : `덮어썼습니다: 대기열 ${s.queueAdded}개, 링크 ${s.links}개, 작업 공간 ${s.workspaces}개${s.settings ? ', 설정' : ''}.`);
  location.reload();
}

async function undo() {
  const u = (await chrome.storage.local.get('restoreUndo')).restoreUndo as (Omit<BackupData, 'images'> & { at: number }) | undefined;
  if (!u) return;
  await chrome.storage.local.set({ settings: u.settings, queue: u.queue, links: u.links, workspaces: u.workspaces });
  await chrome.storage.local.remove('restoreUndo');
  sessionStorage.setItem('bkDone', '복원 전 상태로 되돌렸습니다.');
  location.reload();
}

// ---------- workspaces ----------

async function saveWorkspace() {
  const name = $<HTMLInputElement>('wsName').value.trim() || `작업 공간 ${new Date().toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
  const urls = [...new Set(tabs.map((t) => (t.url ? claudeUrl(t.url) : null)).filter((u): u is string => !!u))].slice(0, 50);
  if (!urls.length) { $('wsMsg').textContent = '열린 Claude 탭이 없어 저장하지 않았습니다.'; return; }
  const { workspaces } = await current();
  const ws: SavedWorkspace = { id: `w${Date.now().toString(36)}`, name: name.slice(0, 60), createdAt: Date.now(), urls };
  await chrome.storage.local.set({ workspaces: [ws, ...workspaces].slice(0, 100) });
  $<HTMLInputElement>('wsName').value = '';
  $('wsMsg').textContent = `'${ws.name}'에 Claude 탭 ${urls.length}개를 저장했습니다.`;
  await renderWorkspaces();
}

async function renderWorkspaces() {
  const { workspaces } = await current();
  const ul = $('wsList');
  ul.replaceChildren();
  for (const w of workspaces) {
    const li = document.createElement('li');
    const title = document.createElement('div');
    title.textContent = `${w.name} · 탭 ${w.urls.length}개`;
    const row = document.createElement('div');
    row.className = 'row';
    const btn = (label: string, fn: () => void, tip = '') => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = tip;
      b.onclick = fn;
      row.append(b);
    };
    const open = (newWindow: boolean) => void send<{ reused: number; opened: number }>({ type: 'panel:open-workspace', urls: w.urls, newWindow }).then((r) => {
      $('wsMsg').textContent = `'${w.name}': ${r.opened}개 열고, 이미 열린 ${r.reused}개는 그대로 사용했습니다.`;
    });
    btn('열기', () => open(false), '이미 열린 탭은 다시 열지 않습니다');
    btn('새 창', () => open(true), '없는 탭만 새 창에 엽니다');
    btn('나란히', () => void tile(w.urls).then((m) => { $('wsMsg').textContent = `'${w.name}': ${m}`; }), `처음 ${MAX_TILES}개 페이지를 창 하나씩 나란히 놓습니다`);
    btn('삭제', () => void chrome.storage.local.set({ workspaces: workspaces.filter((x) => x.id !== w.id) }).then(renderWorkspaces));
    li.append(title, row);
    ul.append(li);
  }
  $('wsEmpty').hidden = workspaces.length > 0;
}

export async function initDataUi() {
  $('bkExport').onclick = () => void exportBackup().catch((e) => { $('bkMsg').textContent = `백업 실패: ${String(e).slice(0, 80)}`; });
  $<HTMLInputElement>('bkFile').onchange = (ev) => {
    const f = (ev.target as HTMLInputElement).files?.[0];
    if (f) void readFile(f);
  };
  $('bkMerge').onclick = () => void apply('merge');
  $('bkReplace').onclick = () => void apply('replace');
  $('bkCancel').onclick = () => { staged = null; $('bkPreview').hidden = true; $<HTMLInputElement>('bkFile').value = ''; };
  $('bkUndo').onclick = () => void undo();
  $('wsSave').onclick = () => void saveWorkspace();
  const done = sessionStorage.getItem('bkDone');
  if (done) { $('bkMsg').textContent = done; sessionStorage.removeItem('bkDone'); }
  $('bkUndo').hidden = !(await chrome.storage.local.get('restoreUndo')).restoreUndo;
  await renderWorkspaces();
}
