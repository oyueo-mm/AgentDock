import type { SessionState, ThreadInfo } from '../../core/types';
import { stateForSignal, type SidebarSignal } from '../../core/project-signal';
import { statusMatches, type LabelOverrides } from '../../core/label-overrides';

/**
 * The claude.ai/code left sidebar lists projects and sessions on every Code page,
 * and project links carry their live status in the accessible name, e.g. (KO UI,
 * observed 2026-12-12 via Claude in Chrome):
 *   "<project>, 실행 중"                                  -> a thread is running
 *   "<project>, 1개 스레드가 내 응답을 기다리고 있습니다"  -> a thread waits for the user
 *   "<project>"                                           -> nothing running
 * So one open Claude Code tab can watch every project, including background ones.
 * English wording was not observed yet; EN patterns below are best guesses.
 */
export interface SidebarEntry {
  /** Absolute URL of the link (used as the session key source). */
  url: string;
  kind: 'project' | 'session';
  name: string;
  state: SessionState;
  /** Raw status of the label; alerts are derived from its generations in the service worker. */
  signal: SidebarSignal;
  evidence: string;
}

// "<project>, 읽지 않은 메시지" (observed 2026-12-12): the project has a reply the user has not opened.
// Anchored versions: the status must be the whole text after the last comma.
const WAITING_STATUS = /^(?:(\d+)\s*개\s*스레드가\s*내\s*응답을\s*기다리고\s*있습니다|(\d+)\s+threads?\s+(?:is |are )?waiting for (?:your|you)(?: response| reply| input)?|waiting for your (?:response|reply|input))$/i;
const RUNNING_STATUS = /^(실행\s*중|running|in progress)$/i;
const UNREAD_STATUS = /^(읽지\s*않은\s*메시지|unread(?: messages?)?)$/i;

function accessibleLabel(el: Element): string {
  return (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Strip the status suffix to get a display name. Status text is not stored. */
function baseName(label: string, hasStatus: boolean): string {
  const i = label.lastIndexOf(',');
  const head = hasStatus && i > 0 ? label.slice(0, i) : label;
  // Session rows append environment/PR info: "<title> 클라우드 · 병합됨 · 풀 리퀘스트 2개".
  return head.replace(/\s+(클라우드|로컬|cloud|local)(\s*·.*)?$/i, '').trim().slice(0, 80);
}

export function parseSidebar(doc: Document, origin = 'https://claude.ai', overrides?: LabelOverrides | null): SidebarEntry[] {
  const out = new Map<string, SidebarEntry>();
  for (const a of Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href^="/code/project/chan_"], a[href^="/code/session_"]'))) {
    const href = a.getAttribute('href') ?? '';
    // Only the plain project/session link; thread links (?thread=) belong to the project page body.
    if (href.includes('?')) continue;
    const label = accessibleLabel(a);
    if (!label) continue;
    const kind = href.startsWith('/code/project/') ? 'project' : 'session';
    // The status is the part after the LAST comma (names may contain commas) and must be the whole suffix.
    const comma = label.lastIndexOf(',');
    const status = comma > 0 ? label.slice(comma + 1).trim() : '';
    let signal: SidebarSignal = { kind: 'none' };
    let evidence = 'sidebar:no-status';
    const w = status ? WAITING_STATUS.exec(status) : null;
    if (w) { signal = { kind: 'waiting', count: Number(w[1] ?? w[2] ?? 1) || 1 }; evidence = 'sidebar:waiting-for-user'; }
    else if (status && RUNNING_STATUS.test(status)) { signal = { kind: 'running' }; evidence = 'sidebar:running'; }
    else if (status && UNREAD_STATUS.test(status)) { signal = { kind: 'unread' }; evidence = 'sidebar:unread'; }
    // User-added wording (diagnostics panel): exact status only, marked "+custom" in the evidence.
    else if (status && overrides && statusMatches(overrides.waiting, status)) { signal = { kind: 'waiting', count: 1 }; evidence = 'sidebar:waiting-for-user+custom'; }
    else if (status && overrides && statusMatches(overrides.running, status)) { signal = { kind: 'running' }; evidence = 'sidebar:running+custom'; }
    else if (status && overrides && statusMatches(overrides.unread, status)) { signal = { kind: 'unread' }; evidence = 'sidebar:unread+custom'; }
    const state = stateForSignal(signal);
    const url = origin + href;
    if (!out.has(url)) out.set(url, { url, kind, name: baseName(label, signal.kind !== 'none'), state, signal, evidence });
  }
  return [...out.values()];
}

/** Usage button, e.g. "사용량: 주간 · 모든 모델: 49%, (월) 오후 2:00에 초기화". Shown verbatim; never converted to tokens. */
export function parseUsage(doc: Document): string | null {
  for (const el of Array.from(doc.querySelectorAll('button[aria-label], [role="button"][aria-label]'))) {
    const l = el.getAttribute('aria-label') ?? '';
    if (/^(사용량|usage)\s*:/i.test(l)) return l.replace(/,\s*자동으로 압축됩니다.*$/, '').slice(0, 120);
  }
  return null;
}

const sigKey = (g: SidebarSignal) => (g.kind === 'waiting' ? `waiting:${g.count}` : g.kind);

/**
 * Tracks sidebar entries within one page lifetime and emits raw signal changes.
 * It deliberately does not turn "running ended" into "completed": deciding what is
 * a new event (and deduplicating across tabs, reloads and updates) happens in the
 * service worker with persisted per-project generations (core/project-signal.ts).
 */
export class SidebarTracker {
  private seen = new Map<string, string>();

  diff(entries: SidebarEntry[]): SidebarEntry[] {
    const changes: SidebarEntry[] = [];
    for (const e of entries) {
      const k = sigKey(e.signal);
      if (this.seen.get(e.url) === k) continue;
      this.seen.set(e.url, k);
      changes.push(e);
    }
    return changes;
  }

  /** Current status of each visible entry (for heartbeat liveness / re-sync). */
  current(entries: SidebarEntry[]): Array<{ url: string; name: string; state: SessionState; signal: SidebarSignal }> {
    return entries.map((e) => ({ url: e.url, name: e.name, state: e.state, signal: e.signal }));
  }
}

/**
 * Thread pane on a project page (observed 2026-12-12): threads are grouped under
 * headings "진행 중 · N", "내 답변 대기 중 · N", "검토 준비 완료 · N", "유휴 · N",
 * and unread thread links end with " 읽지 않음". Only names/links/flags are read,
 * to label alerts with the exact thread and open it on click.
 */
const GROUPS: Array<[RegExp, ThreadInfo['group']]> = [
  [/^(진행\s*중|in progress|running)/i, 'running'],
  [/^(내\s*답변\s*대기\s*중|waiting (on|for) (me|you))/i, 'waiting'],
  [/^(검토\s*준비\s*완료|ready for review)/i, 'review'],
  [/^(유휴|idle)/i, 'idle'],
];
const UNREAD_SUFFIX = /\s*(읽지\s*않음|unread)\s*$/i;

export function parseThreadPane(doc: Document, origin = 'https://claude.ai'): ThreadInfo[] {
  const out = new Map<string, ThreadInfo>();
  for (const a of Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href*="/code/project/chan_"][href*="thread="]'))) {
    const container = a.closest('[role="group"], section');
    const heading = (container?.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]')?.textContent ?? '').trim();
    if (!heading) continue; // message bodies also link threads; only the grouped pane counts
    const group = GROUPS.find(([re]) => re.test(heading))?.[1] ?? 'other';
    const raw = (a.getAttribute('aria-label') ?? a.textContent ?? '').replace(/\s+/g, ' ').trim();
    const name = raw.replace(UNREAD_SUFFIX, '').trim().slice(0, 80);
    if (!name) continue;
    const url = new URL(a.getAttribute('href') ?? '', origin).toString();
    const prev = out.get(url);
    const unread = UNREAD_SUFFIX.test(raw) || !!prev?.unread;
    out.set(url, { url, name: prev && prev.name.length <= name.length ? prev.name : name, group, unread });
  }
  return [...out.values()];
}
