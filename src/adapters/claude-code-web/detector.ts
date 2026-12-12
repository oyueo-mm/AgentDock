import type { Observation, SessionState } from '../../core/types';
import { CLAUDE_CODE_WEB_RULES, STATE_PRIORITY, type DomRule } from './rules';

function labelOf(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria) return aria.trim();
  const title = el.getAttribute('title');
  if (title) return title.trim();
  return (el.textContent ?? '').trim().slice(0, 60);
}

function isVisible(el: Element): boolean {
  const h = el as HTMLElement;
  if (h.hidden || h.closest('[hidden], [aria-hidden="true"]')) return false;
  const view = el.ownerDocument.defaultView;
  const style = view?.getComputedStyle(h);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  // jsdom has no layout engine, so client rects are only meaningful in a real browser.
  const hasLayout = !!view && !/jsdom/i.test(view.navigator.userAgent);
  if (hasLayout) {
    if (h.getClientRects().length === 0) return false;
  }
  return true;
}

export function evaluateRules(doc: ParentNode, rules: DomRule[] = CLAUDE_CODE_WEB_RULES): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const rule of rules) {
    let hit = false;
    for (const el of Array.from(doc.querySelectorAll(rule.selector))) {
      if (rule.label && !rule.label.test(labelOf(el))) continue;
      if (rule.visible && !isVisible(el)) continue;
      hit = true;
      break;
    }
    out[rule.id] = hit;
  }
  return out;
}

export function deriveState(matches: Record<string, boolean>, rules: DomRule[] = CLAUDE_CODE_WEB_RULES): { state: SessionState; ruleId: string } {
  const hits = rules.filter((r) => matches[r.id]);
  for (const s of STATE_PRIORITY) {
    const r = hits.find((h) => h.state === s);
    if (r) return { state: s, ruleId: r.id };
  }
  return { state: 'idle', ruleId: 'no-rule-matched' };
}

export interface TransitionOptions {
  minWorkingMs: number;
  /** working -> idle must hold this long before it counts as completed (guards step-to-step flicker). */
  confirmMs?: number;
  now: number;
  /** lastReplySignature() of the page now; undefined = not measured (legacy behaviour). */
  reply?: string | null;
}

/**
 * Pure state tracker for one page lifetime. Emits observations only on change.
 * "completed" is only emitted for an observed working -> idle transition inside
 * this page lifetime; a page that loads idle is reported as idle, not completed.
 */
export class DomStateTracker {
  private current: SessionState = 'unknown';
  private workingSince: number | null = null;
  /** Set while a working -> idle transition waits for confirmation. */
  private idleSince: number | null = null;
  /** Reply signature when the current run started. */
  private replyAtStart: string | null | undefined = undefined;
  /** When a too-short run ended; work resuming soon after is the same run, later it is a new one. */
  private shortIdleAt: number | null = null;

  /** True while a completion is pending confirmation; the caller should re-evaluate after confirmMs. */
  get pending(): boolean {
    return this.idleSince !== null;
  }

  update(derived: { state: SessionState; ruleId: string }, opts: TransitionOptions): Observation | null {
    const prev = this.current;
    let next = derived.state;
    let evidence = derived.ruleId;
    let confidence: Observation['confidence'] = 'medium';

    if (next !== 'idle') this.idleSince = null;
    if (next === 'idle' && prev === 'working') {
      const workedFor = this.workingSince === null ? 0 : opts.now - this.workingSince;
      const confirmMs = opts.confirmMs ?? 0;
      if (workedFor >= opts.minWorkingMs) {
        this.idleSince ??= opts.now;
        if (opts.now - this.idleSince < confirmMs) return null; // wait: may be a pause between steps
        this.idleSince = null;
        const measured = opts.reply !== undefined && this.replyAtStart !== undefined;
        if (measured && opts.reply === this.replyAtStart && opts.reply !== null) {
          // The run ended without a new reply: a background wake (CI/PR event), not a result for the user.
          next = 'idle';
          evidence = 'working-ended-no-new-reply';
        } else {
          next = 'completed';
          evidence = measured && opts.reply !== null ? 'working-ended-new-reply' : 'working-ended';
        }
      } else {
        evidence = 'working-ended-too-short';
        confidence = 'low';
        this.shortIdleAt = opts.now;
      }
    }
    if (next === 'idle' && prev === 'completed') return null; // completed persists until new work
    if (next === prev) return null;

    if (next === 'working') {
      // A flicker resumes quickly; after a longer idle gap this is a new run with a new baseline.
      const flickerMs = Math.max(2 * (opts.confirmMs ?? 0), 1500);
      if (this.shortIdleAt !== null && opts.now - this.shortIdleAt > flickerMs) { this.workingSince = null; this.replyAtStart = undefined; }
      this.shortIdleAt = null;
      // A run already in progress when the page loaded may have streamed part of its reply:
      // don't use that baseline (fall back to "run ended" so a real completion is never missed).
      if (this.workingSince === null) this.replyAtStart = prev === 'unknown' ? undefined : opts.reply;
      this.workingSince ??= opts.now;
    } else if (next === 'completed' || evidence === 'working-ended-no-new-reply' || (next !== 'idle' && next !== 'needs_approval' && next !== 'needs_input')) {
      this.workingSince = null;
      this.replyAtStart = undefined;
    }
    // Approval pauses and too-short idle flickers keep the working clock, so
    // "approve -> finish" and "work, flicker, work, finish" still count as one run.

    this.current = next;
    return { state: next, source: 'dom-rule', confidence, evidence, at: opts.now };
  }

  get state(): SessionState {
    return this.current;
  }
}
