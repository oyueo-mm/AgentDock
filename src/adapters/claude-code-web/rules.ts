import type { SessionState } from '../../core/types';
import { buttonRegex, type LabelOverrides } from '../../core/label-overrides';

/**
 * DOM rules for Claude Code web. These are HEURISTICS written without access to
 * a logged-in page; every rule is reported in diagnostics so it can be tuned
 * from a real session (see docs/verification/manual-checklist.md).
 *
 * Rules only look at button labels / roles, never at conversation text.
 */
export interface DomRule {
  id: string;
  state: SessionState;
  /** CSS selector for candidate elements. */
  selector: string;
  /** Matched against aria-label, title, or trimmed textContent (first 60 chars) of the candidate. */
  label?: RegExp;
  /** Candidate must be visible (has layout box, not hidden). */
  visible?: boolean;
}

export const CLAUDE_CODE_WEB_RULES: DomRule[] = [
  {
    id: 'stop-button',
    state: 'working',
    selector: 'button, [role="button"]',
    label: /^(stop|interrupt|cancel (run|task|generation)|stop (claude|response|generating)|중지|정지|중단)(?![a-z])/i,
    visible: true,
  },
  { id: 'aria-busy', state: 'working', selector: 'main [aria-busy="true"]', visible: true },
  {
    id: 'approval-buttons',
    state: 'needs_approval',
    selector: 'button, [role="button"]',
    label: /^(allow|approve|always allow|allow once|yes,? (allow|proceed)|deny|reject|승인|허용|항상 허용|거부)(?![a-z])/i,
    visible: true,
  },
  {
    id: 'limit-banner',
    state: 'limit_reached',
    selector: '[role="alert"], [role="status"], [data-testid*="limit" i]',
    label: /(usage limit|limit reached|limit will reset|out of (free )?messages|한도)/i,
    visible: true,
  },
  {
    id: 'error-alert',
    state: 'error',
    selector: '[role="alert"]',
    label: /(error|failed|something went wrong|try again|오류|실패)/i,
    visible: true,
  },
];

/**
 * Built-in rules plus the user's added button labels, as separate rules ("custom-…") so the
 * diagnostics show which one matched. Built-in rules are never changed or removed.
 */
export function rulesWithOverrides(o: LabelOverrides | null | undefined): DomRule[] {
  if (!o) return CLAUDE_CODE_WEB_RULES;
  const extra: DomRule[] = [];
  const stop = buttonRegex(o.stop);
  if (stop) extra.push({ id: 'custom-stop', state: 'working', selector: 'button, [role="button"]', label: stop, visible: true });
  const appr = buttonRegex(o.approval);
  if (appr) extra.push({ id: 'custom-approval', state: 'needs_approval', selector: 'button, [role="button"]', label: appr, visible: true });
  return extra.length ? [...CLAUDE_CODE_WEB_RULES, ...extra] : CLAUDE_CODE_WEB_RULES;
}

/** Priority when several rules match at once. Lower index wins. */
export const STATE_PRIORITY: SessionState[] = ['needs_approval', 'needs_input', 'limit_reached', 'error', 'working'];

/**
 * Identity of the newest Claude reply on a thread/session page, used to tell a run
 * that wrote to the user from a silent background wake (PR/CI events wake threads,
 * which run for a few seconds and stop without replying). Observed 2026-12-12: each
 * reply is an <article> with an accessible heading "Claude 응답: …".
 * Only a short hash plus the reply count leaves this function; text is never stored or sent.
 * Returns null when no reply heading is found (then completion falls back to the run ending).
 */
const REPLY_HEADING = /^(Claude 응답|Claude의 응답|Claude's response|Claude response|Response from Claude)\s*:/i;

export function lastReplySignature(doc: ParentNode): string | null {
  const heads = Array.from(doc.querySelectorAll('article h1, article h2, article h3, article h4, article h5, article h6, article [role="heading"]'))
    .map((h) => (h.textContent ?? '').trim())
    .filter((t) => REPLY_HEADING.test(t));
  const last = heads[heads.length - 1];
  if (last === undefined) return null;
  let h = 0;
  for (let i = 0; i < last.length; i++) h = (h * 31 + last.charCodeAt(i)) | 0;
  return `${heads.length}:${(h >>> 0).toString(36)}`;
}

/**
 * On a project page with ?thread=, the project chat (left/main) and the thread (right pane) are on
 * one page, each with its own composer, stop button and replies. Observed 2026-12-12: the thread
 * composer reads "이 스레드의 방향을 지시하세요…", the project composer "Claude에게 질문하거나 작업을
 * 시작하세요…". Coordinator runs in the project chat must not count as the thread's work, so the page
 * detector is scoped to the largest ancestor of the thread composer that does not also hold the
 * project composer. Returns null when the thread composer can't be found (caller decides).
 */
const THREAD_COMPOSER = /(이\s*스레드|this thread)/i;
const PROJECT_COMPOSER = /(Claude에게 질문|작업을 시작하세요|ask claude|start a task)/i;
const COMPOSER_ATTRS = ['data-placeholder', 'aria-placeholder', 'placeholder', 'aria-label'];
/** Text inputs only (a button like "Archive this thread" must never count as the composer). */
const TEXTBOX = 'textarea, [contenteditable=""], [contenteditable="true"], [role="textbox"]';

function findComposer(root: ParentNode, re: RegExp): Element | null {
  for (const box of Array.from(root.querySelectorAll(TEXTBOX))) {
    // The placeholder sits on the box itself or on its first paragraph (ProseMirror-style editors).
    const cands = [box, ...Array.from(box.querySelectorAll('[data-placeholder]'))];
    if (cands.some((el) => COMPOSER_ATTRS.some((a) => re.test(el.getAttribute(a) ?? '')))) return box;
  }
  return null;
}

/** The thread composer textbox, for recognising the user's own submit. */
export function threadComposer(doc: Document): Element | null {
  return findComposer(doc, THREAD_COMPOSER);
}

export function threadScope(doc: Document): Element | null {
  const composer = findComposer(doc, THREAD_COMPOSER);
  if (!composer) return null;
  const project = findComposer(doc, PROJECT_COMPOSER);
  // Without the project composer the boundary is unknown; walking up would swallow the project chat.
  if (!project) return null;
  let scope: Element = composer;
  for (let p = composer.parentElement; p && p !== doc.documentElement; p = p.parentElement) {
    if (project && p.contains(project)) break;
    scope = p;
  }
  return scope;
}
