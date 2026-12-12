import { draftFor, IdeaDockFormatError, matchProjects, parseIdeaDockBackup, type IdeaDockImport, type IdeaDockItem } from '../core/ideadock';
import { onWorkspace, queueDraft, workspaceProjects, type WorkspaceData } from './workspace-ui';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
/** Backups with embedded images can be large; above this we refuse rather than freeze the panel. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

let imported: IdeaDockImport | null = null;
let ws: WorkspaceData | null = null;

function labelOf(key: string) {
  return workspaceProjects().find((p) => p.key === key)?.label ?? key;
}

function render() {
  const ul = $('ideas');
  ul.replaceChildren();
  $('iClear').hidden = !imported;
  const sel = $<HTMLSelectElement>('iTarget');
  const prev = sel.value;
  sel.replaceChildren(new Option('(선택)', ''), ...workspaceProjects().map((p) => new Option(p.label, p.key)));
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  if (!imported) { $('ideaSummary').textContent = 'IdeaDock 아이디어'; return; }

  const links = ws?.links ?? {};
  const rows = imported.items.map((item) => ({ item, targets: matchProjects(item, links) }));
  rows.sort((a, b) => Number(b.targets.length > 0) - Number(a.targets.length > 0) || b.item.improvements.length - a.item.improvements.length);
  const linked = rows.filter((r) => r.targets.length).length;
  $('ideaSummary').textContent = `IdeaDock 아이디어 (${imported.items.length})`;
  $('iMsg').textContent = `${new Date(imported.importedAt).toLocaleString()} 가져옴 · 미완료 ${imported.items.length}개 / 전체 ${imported.total}개 · 프로젝트 연결 ${linked}개`;

  for (const { item, targets } of rows) ul.append(ideaRow(item, targets));
}

function ideaRow(item: IdeaDockItem, targets: string[]): HTMLElement {
  const li = document.createElement('li');
  li.dataset.idea = item.id;
  const meta = document.createElement('div');
  meta.className = 'qmeta';
  meta.textContent = targets.length ? `→ ${targets.map(labelOf).join(', ')}` : item.repos.length ? `GitHub ${item.repos.join(', ')} · 연결된 프로젝트 없음` : '연결된 프로젝트 없음';
  const title = document.createElement('div');
  title.className = 'qt';
  title.textContent = item.title;
  li.append(meta, title);

  const add = (text: string) => {
    const target = targets[0] ?? $<HTMLSelectElement>('iTarget').value;
    if (!target) { $('iMsg').textContent = '연결된 프로젝트가 없습니다. 위에서 대상을 고르거나 프로젝트 링크에 GitHub 주소를 저장하세요.'; return; }
    void queueDraft(target, text).then(() => { $('iMsg').textContent = `대기열에 추가했습니다 → ${labelOf(target)}`; });
  };
  for (const im of item.improvements) {
    const row = document.createElement('div');
    row.className = 'imp';
    const t = document.createElement('span');
    t.textContent = `· ${im.text}`;
    const b = document.createElement('button');
    b.textContent = '대기열';
    b.title = '이 개선 항목을 지시문 대기열에 추가 (자동 전송하지 않음)';
    b.onclick = () => add(draftFor(item, im.id));
    row.append(t, b);
    li.append(row);
  }
  const all = document.createElement('div');
  all.className = 'row';
  const b = document.createElement('button');
  b.className = 'ghost';
  b.textContent = item.improvements.length > 1 ? '전체를 대기열에' : '아이디어를 대기열에';
  b.onclick = () => add(draftFor(item));
  all.append(b);
  li.append(all);
  return li;
}

async function importFile(file: File) {
  if (file.size > MAX_FILE_BYTES) { $('iMsg').textContent = '파일이 너무 큽니다 (64MB 초과). 이미지 없이 내보낸 백업을 사용하세요.'; return; }
  try {
    const next = parseIdeaDockBackup(JSON.parse(await file.text()), Date.now());
    imported = next;
    await chrome.storage.local.set({ ideadock: next });
    render();
  } catch (e) {
    $('iMsg').textContent = e instanceof IdeaDockFormatError ? e.message : 'JSON 파일을 읽지 못했습니다. IdeaDock 백업이 맞는지 확인하세요.';
  }
}

export async function initIdeaDockUi() {
  imported = ((await chrome.storage.local.get('ideadock')).ideadock as IdeaDockImport | undefined) ?? null;
  onWorkspace((d) => { ws = d; render(); });
  const input = $<HTMLInputElement>('iFile');
  input.onchange = () => { const f = input.files?.[0]; if (f) void importFile(f); input.value = ''; };
  $('iClear').onclick = () => void chrome.storage.local.remove('ideadock').then(() => { imported = null; $('iMsg').textContent = '가져온 목록을 지웠습니다.'; render(); });
  render();
}
