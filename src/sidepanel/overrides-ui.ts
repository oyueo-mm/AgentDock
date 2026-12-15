import { addPhrase, cleanOverrides, OVERRIDE_KINDS, OVERRIDE_LABEL, removePhrase, type LabelOverrides, type OverrideKind } from '../core/label-overrides';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function current(): Promise<LabelOverrides> {
  return cleanOverrides((await chrome.storage.local.get('labelOverrides')).labelOverrides);
}

async function save(o: LabelOverrides) {
  await chrome.storage.local.set({ labelOverrides: o });
  await render();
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
      del.onclick = () => void current().then((c) => save(removePhrase(c, k, p))).then(() => { $('ovMsg').textContent = `"${p}"를 지웠습니다.`; });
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
    const r = addPhrase(await current(), sel.value as OverrideKind, $<HTMLInputElement>('ovPhrase').value);
    if (!r.ok) { $('ovMsg').textContent = r.reason; return; }
    await save(r.overrides);
    $<HTMLInputElement>('ovPhrase').value = '';
    $('ovMsg').textContent = '추가했습니다. 열린 Claude 탭에 바로 적용됩니다(새로 고침 불필요). 잘못 감지되면 삭제하세요.';
  };
  $('ovAdd').onclick = () => void add();
  $<HTMLInputElement>('ovPhrase').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void add(); } });
  $('ovClear').onclick = () => void save(cleanOverrides(null)).then(() => { $('ovMsg').textContent = '추가 문구를 모두 지웠습니다. 기본 규칙만 사용합니다.'; });
  await render();
}
