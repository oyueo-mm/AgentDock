/**
 * User-added detection labels (v0.12.0): when claude.ai renames a button or a sidebar status, the
 * user can add the new wording from the diagnostics panel without a rebuild.
 * Safety: plain phrases only (never regular expressions), additions only (built-in rules can't be
 * removed or weakened), short and bounded, stored locally, nothing is sent anywhere.
 */
export type OverrideKind = 'stop' | 'approval' | 'running' | 'waiting' | 'unread';
export type LabelOverrides = Record<OverrideKind, string[]>;

export const OVERRIDE_KINDS: OverrideKind[] = ['stop', 'approval', 'running', 'waiting', 'unread'];
export const OVERRIDE_LABEL: Record<OverrideKind, string> = {
  stop: '작업 중 표시 버튼 (예: 중지)',
  approval: '승인 요청 버튼 (예: 허용)',
  running: '사이드바 "실행 중" 상태 문구',
  waiting: '사이드바 "응답 대기" 상태 문구',
  unread: '사이드바 "읽지 않은 메시지" 상태 문구',
};
export const PHRASE_MIN = 2;
export const PHRASE_MAX = 40;
export const PER_KIND_MAX = 10;

export const emptyOverrides = (): LabelOverrides => ({ stop: [], approval: [], running: [], waiting: [], unread: [] });

export function normPhrase(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

/** Words on countless unrelated buttons: as a button prefix they would mark every page working/approval. */
const GENERIC = new Set([
  'ok', 'yes', 'no', 'cancel', 'close', 'send', 'submit', 'continue', 'back', 'next', 'menu', 'more', 'copy', 'edit', 'delete', 'save', 'open', 'new', 'add', 'run', 'go', 'done',
  '확인', '취소', '닫기', '보내기', '전송', '예', '아니요', '아니오', '계속', '뒤로', '다음', '메뉴', '더보기', '복사', '편집', '삭제', '저장', '열기', '새로 만들기', '추가', '실행', '완료',
]);

export type AddResult = { ok: true; overrides: LabelOverrides } | { ok: false; reason: string };

export function addPhrase(o: LabelOverrides, kind: OverrideKind, raw: unknown): AddResult {
  const p = normPhrase(raw);
  if (!OVERRIDE_KINDS.includes(kind)) return { ok: false, reason: '알 수 없는 종류입니다' };
  if (p.length < PHRASE_MIN) return { ok: false, reason: `${PHRASE_MIN}글자 이상 입력하세요` };
  if (p.length > PHRASE_MAX) return { ok: false, reason: `${PHRASE_MAX}글자 이하로 입력하세요` };
  if (/[,]/.test(p) && kind !== 'stop' && kind !== 'approval') return { ok: false, reason: '사이드바 상태 문구에는 쉼표를 넣지 마세요 (쉼표 뒤 부분만)' };
  if ((kind === 'stop' || kind === 'approval') && GENERIC.has(p.toLowerCase())) return { ok: false, reason: '다른 버튼에도 흔한 문구라 쓸 수 없습니다. 버튼 문구 전체를 넣으세요' };
  const list = o[kind] ?? [];
  if (list.some((x) => x.toLowerCase() === p.toLowerCase())) return { ok: false, reason: '이미 추가된 문구입니다' };
  if (list.length >= PER_KIND_MAX) return { ok: false, reason: `종류마다 ${PER_KIND_MAX}개까지입니다` };
  return { ok: true, overrides: { ...o, [kind]: [...list, p] } };
}

export function removePhrase(o: LabelOverrides, kind: OverrideKind, phrase: string): LabelOverrides {
  return { ...o, [kind]: (o[kind] ?? []).filter((x) => x !== phrase) };
}

/** Validate whatever is in storage (or a backup); invalid entries are dropped. */
export function cleanOverrides(raw: unknown): LabelOverrides {
  let out = emptyOverrides();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of OVERRIDE_KINDS) {
    const v = (raw as Record<string, unknown>)[k];
    if (!Array.isArray(v)) continue;
    for (const p of v) {
      const r = addPhrase(out, k, p);
      if (r.ok) out = r.overrides;
    }
  }
  return out;
}

export const hasOverrides = (o: LabelOverrides) => OVERRIDE_KINDS.some((k) => o[k].length > 0);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');

/** Button labels: the phrase must start the label and not run into another latin word. */
export function buttonRegex(phrases: string[]): RegExp | null {
  return phrases.length ? new RegExp(`^(?:${phrases.map(esc).join('|')})(?![a-z])`, 'i') : null;
}

/** Sidebar statuses: the whole status (text after the last comma) must equal the phrase. */
export function statusMatches(phrases: string[], status: string): boolean {
  const s = normPhrase(status).toLowerCase();
  return !!s && phrases.some((p) => p.toLowerCase() === s);
}
