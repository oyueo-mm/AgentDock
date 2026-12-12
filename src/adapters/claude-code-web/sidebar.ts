import type { SessionState } from '../../core/types';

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
  evidence: string;
}

const WAITING = /(\d+)\s*개\s*스레드가\s*내\s*응답을\s*기다리고|(\d+)\s+threads?\s+(?:is |are )?waiting for (?:your|you)|waiting for your (?:response|reply|input)|응답을 기다리고/i;
const RUNNING = /실행\s*중|\brunning\b|in progress|진행\s*중/i;

function accessibleLabel(el: Element): string {
  return (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Strip the status suffix to get a display name. Status text is not stored. */
function baseName(label: string): string {
  const i = label.indexOf(',');
  const head = i > 0 ? label.slice(0, i) : label;
  // Session rows append environment/PR info: "<title> 클라우드 · 병합됨 · 풀 리퀘스트 2개".
  return head.replace(/\s+(클라우드|로컬|cloud|local)(\s*·.*)?$/i, '').trim().slice(0, 80);
}

export function parseSidebar(doc: Document, origin = 'https://claude.ai'): SidebarEntry[] {
  const out = new Map<string, SidebarEntry>();
  for (const a of Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href^="/code/project/chan_"], a[href^="/code/session_"]'))) {
    const href = a.getAttribute('href') ?? '';
    // Only the plain project/session link; thread links (?thread=) belong to the project page body.
    if (href.includes('?')) continue;
    const label = accessibleLabel(a);
    if (!label) continue;
    const kind = href.startsWith('/code/project/') ? 'project' : 'session';
    let state: SessionState = 'idle';
    let evidence = 'sidebar:no-status';
    if (WAITING.test(label)) { state = 'needs_input'; evidence = 'sidebar:waiting-for-user'; }
    else if (RUNNING.test(label)) { state = 'working'; evidence = 'sidebar:running'; }
    const url = origin + href;
    if (!out.has(url)) out.set(url, { url, kind, name: baseName(label), state, evidence });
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

/**
 * Tracks sidebar entries within one page lifetime. Emits only changes.
 * working -> idle becomes "completed"; the first sighting is reported as-is.
 */
export class SidebarTracker {
  private seen = new Map<string, SessionState>();
  private idleSince = new Map<string, number>();

  /** True while some running -> idle change waits for confirmation. */
  get pending(): boolean {
    return this.idleSince.size > 0;
  }

  diff(entries: SidebarEntry[], now = Date.now(), confirmMs = 0): Array<SidebarEntry & { state: SessionState }> {
    const changes: Array<SidebarEntry & { state: SessionState }> = [];
    for (const e of entries) {
      const prev = this.seen.get(e.url);
      let state = e.state;
      let evidence = e.evidence;
      if (state !== 'idle') this.idleSince.delete(e.url);
      if (prev === 'working' && state === 'idle') {
        const since = this.idleSince.get(e.url) ?? now;
        this.idleSince.set(e.url, since);
        if (now - since < confirmMs) continue; // "실행 중" can blink off between steps
        this.idleSince.delete(e.url);
        state = 'completed';
        evidence = 'sidebar:running-ended';
      }
      if (prev === 'completed' && state === 'idle') continue;
      if (prev === state) continue;
      this.seen.set(e.url, state);
      changes.push({ ...e, state, evidence });
    }
    return changes;
  }

  /** Current tracked state of each visible entry (for heartbeat re-sync). */
  current(entries: SidebarEntry[]): Array<{ url: string; name: string; state: SessionState }> {
    return entries.map((e) => ({ url: e.url, name: e.name, state: this.seen.get(e.url) ?? e.state }));
  }
}
