import { acceptResult, projectToken, snapPromptUrl, type SnapResult } from '../core/snapprompt';
import { queueDraft, workspaceProjects } from './workspace-ui';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
/** Windows we opened → the project token each was opened for; results are only taken from these. */
const opened = new Map<Window, string>();
/** Images arrive with the result and stay in this panel's memory only (never stored or sent). */
let lastImages: { label: string; blobs: Blob[] } | null = null;

export function openSnapPrompt(projectKey: string) {
  const w = window.open(snapPromptUrl(projectKey, 'claude', location.origin), '_blank');
  for (const win of opened.keys()) if (win.closed) opened.delete(win);
  if (w) opened.set(w, projectToken(projectKey));
  else $('snapMsg').textContent = 'SnapPrompt 창을 열지 못했습니다.';
}

function tokens(): Map<string, string> {
  return new Map(workspaceProjects().map((p) => [projectToken(p.key), p.key]));
}

async function receive(projectKey: string, r: SnapResult) {
  const label = workspaceProjects().find((p) => p.key === projectKey)?.label ?? '프로젝트';
  await queueDraft(projectKey, r.markdown);
  const blobs = r.composite ? [r.composite] : r.images.map((i) => i.png);
  lastImages = blobs.length ? { label, blobs } : null;
  render(`SnapPrompt 지시문을 '${label}' 대기열에 추가했습니다. 자동 전송하지 않습니다.`);
}

function render(msg: string) {
  $('snapBox').hidden = false;
  $('snapMsg').textContent = msg;
  const row = $('snapImages');
  row.replaceChildren();
  lastImages?.blobs.forEach((b, i) => {
    const btn = document.createElement('button');
    btn.textContent = lastImages!.blobs.length > 1 ? `이미지 ${i + 1} 복사` : '이미지 복사';
    btn.onclick = () => void navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]).then(
      () => { $('snapMsg').textContent = '이미지를 복사했습니다. 대상 Claude 탭에 붙여넣으세요.'; },
      () => { $('snapMsg').textContent = '이미지 복사에 실패했습니다.'; },
    );
    row.append(btn);
  });
}

export function initSnapPromptUi() {
  window.addEventListener('message', (ev) => {
    const expected = ev.source ? opened.get(ev.source as Window) : undefined;
    if (!expected) return;
    // A window may only deliver for the project it was opened for.
    const key = tokens().get(expected);
    const r = acceptResult(ev.data, ev.origin, key ? new Map([[expected, key]]) : new Map());
    if (!r.ok) { if (r.reason !== 'format') { lastImages = null; render(`SnapPrompt 결과를 받지 않았습니다 (${r.reason}).`); } return; }
    void receive(r.projectKey, r.result);
  });
}
