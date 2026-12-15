import { addPhrase, cleanOverrides, OVERRIDE_KINDS, OVERRIDE_LABEL, removePhrase, type LabelOverrides, type OverrideKind } from '../core/label-overrides';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function current(): Promise<LabelOverrides> {
  return cleanOverrides((await chrome.storage.local.get('labelOverrides')).labelOverrides);
}

let chain: Promise<unknown> = Promise.resolve();

/** Read-modify-write, one at a time: two quick adds must not overwrite each other. */
function update(f: (o: LabelOverrides) => LabelOverrides | null): Promise<boolean> {
  const run = chain.then(async () => {
    const next = f(await current());
    if (!next) return false;
    await chrome.storage.local.set({ labelOverrides: next });
    await render();
    return true;
  });
  chain = run.catch(() => {});
  return run;
}

async function render() {
  const o = await current();
  const ul = $('ovList');
  ul.replaceChildren();
  let n = 0;
  for (const k of OVERRIDE_KINDS) {
    for (const p of o[k]) {
      n++;
      const li = document.createElement('li');
      const t = document.createElement('span');
      t.textContent = `${OVERRIDE_LABEL[k]}: "${p}"`;
      const del = document.createElement('button');
      del.className = 'ghost';
      del.textContent = '삭제';
      del.setAttribute('aria-label', `"${p}" 삭제`);
      del.onclick = () => void update((c) => removePhrase(c, k, p)).then(() => { $('ovMsg').textContent = `"${p}"를 지웠습니다.`; }, () => { $('ovMsg').textContent = '저장하지 못했습니다. 다시 시도하세요.'; });
      li.append(t, ' ', del);
      ul.append(li);
    }
  }
  $('ovEmpty').hidden = n > 0;
  $('ovClear').hidden = n === 0;
}

export async function initOverridesUi() {
  const sel = $<HTMLSelectElement>('ovKind');
  sel.replaceChildren(...OVERRIDE_KINDS.map((k) => new Option(OVERRIDE_LABEL[k], k)));
  const add = async () => {
    const input = $<HTMLInputElement>('ovPhrase');
    const kind = sel.value as OverrideKind;
    const phrase = input.value; // captured now: the user may type the next one while this saves
    let reason = '';
    const ok = await update((c) => { const r = addPhrase(c, kind, phrase); if (!r.ok) { reason = r.reason; return null; } return r.overrides; });
    if (!ok) { $('ovMsg').textContent = reason; return; }
    if (input.value === phrase) input.value = '';
    $('ovMsg').textContent = '추가했습니다. 열린 Claude 탭에 바로 적용됩니다(새로 고침 불필요). 잘못 감지되면 삭제하세요.';
  };
  const failed = () => { $('ovMsg').textContent = '저장하지 못했습니다. 다시 시도하세요.'; };
  $('ovAdd').onclick = () => void add().catch(failed);
  $<HTMLInputElement>('ovPhrase').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void add().catch(failed); } });
  $('ovClear').onclick = () => void update(() => cleanOverrides(null)).then(() => { $('ovMsg').textContent = '추가 문구를 모두 지웠습니다. 기본 규칙만 사용합니다.'; }, failed);
  const first = chain.then(render); // in line with edits, so a quick first edit can't be overdrawn
  chain = first.catch(() => {});
  await first;
}
