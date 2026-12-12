import type { SessionState } from '../../core/types';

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

/** Priority when several rules match at once. Lower index wins. */
export const STATE_PRIORITY: SessionState[] = ['needs_approval', 'needs_input', 'limit_reached', 'error', 'working'];
