import { classifyNotificationText } from '../core/classify';
import type { ContentMessage, DetectorDiagnostics, Observation } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';
import { DomStateTracker, deriveState, evaluateRules } from '../adapters/claude-code-web/detector';
import { lastReplySignature, rulesWithOverrides, threadComposer, threadScope, type DomRule } from '../adapters/claude-code-web/rules';
import { cleanOverrides, type LabelOverrides } from '../core/label-overrides';
import { parseSidebar, parseThreadPane, parseUsage, SidebarTracker, type SidebarEntry } from '../adapters/claude-code-web/sidebar';

const MARK = '__agentdock_notif__';
let tracker = new DomStateTracker();
const sidebar = new SidebarTracker();
let sidebarEntries: SidebarEntry[] = [];
let lastMatches: Record<string, boolean> = {};
let lastThreadsSig = '';
let scopeKind = 'document';
let pageNotificationsSeen = 0;
let unclassifiedNotifications = 0;
let minWorkingMs = DEFAULT_SETTINGS.minWorkingMsForCompletion;
let confirmMs = DEFAULT_SETTINGS.completionConfirmMs;
let alive = true;

// User-added detection labels from the diagnostics panel (local only); applied without a reload.
let overrides: LabelOverrides | null = null;
let rules: DomRule[] = rulesWithOverrides(null);
let overridesSig = '';
function setOverrides(raw: unknown) {
  const next = cleanOverrides(raw);
  const sig = JSON.stringify(next);
  if (sig === overridesSig) return;
  const hadRules = overridesSig !== '';
  overridesSig = sig;
  overrides = next;
  rules = rulesWithOverrides(overrides);
  // A rule change is not the run ending: start the page tracker over (as after a page freeze),
  // so removing a phrase whose button is still on screen can never read as "completed".
  if (hadRules) tracker = new DomStateTracker();
  schedule(); // re-check now, not at the next DOM change
}
chrome.storage.local.get('labelOverrides').then((r) => setOverrides(r.labelOverrides)).catch(() => {});
try {
  chrome.storage.onChanged.addListener((c, area) => { if (alive && area === 'local' && c.labelOverrides) setOverrides(c.labelOverrides.newValue); });
} catch { /* orphaned after an update */ }

chrome.storage.local.get('settings').then((r) => {
  const s = r.settings as { minWorkingMsForCompletion?: number; completionConfirmMs?: number } | undefined;
  if (s?.minWorkingMsForCompletion !== undefined) minWorkingMs = s.minWorkingMsForCompletion;
  if (s?.completionConfirmMs !== undefined) confirmMs = s.completionConfirmMs;
}).catch(() => {});

function send(msg: ContentMessage) {
  if (!alive) return;
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch {
    // Extension was reloaded/updated: this script is orphaned. Stop quietly.
    alive = false;
    observer.disconnect();
  }
}

function emit(obs: Observation) {
  send({ type: 'observation', url: location.href, title: document.title, obs });
}

/**
 * A project root page (/code/project/chan_X without ?thread=) shows the project
 * chat, whose composer says nothing about the project's threads; the sidebar
 * covers project status, so the page-level DOM detector is skipped there.
 */
function pageDetectorApplies(): boolean {
  const u = new URL(location.href);
  if (/^\/code\/session_/.test(u.pathname)) return true;
  return /^\/code\/project\//.test(u.pathname) && u.searchParams.has('thread');
}

function diagnostics(): DetectorDiagnostics {
  return {
    rules: lastMatches,
    derived: tracker.state,
    notificationHookInstalled: document.documentElement.dataset.agentdockHook === '1',
    pageNotificationsSeen,
    unclassifiedNotifications,
    scope: scopeKind,
    sidebarEntries: sidebarEntries.length,
    sidebarStates: sidebarEntries.reduce<Record<string, number>>((m, e) => ((m[e.state] = (m[e.state] ?? 0) + 1), m), {}),
    pageDetector: pageDetectorApplies(),
    notificationPermission: typeof Notification === 'function' ? Notification.permission : 'unsupported',
    url: location.href,
  };
}

let lastHref = location.href;
function checkNavigation() {
  if (location.href === lastHref) return;
  lastHref = location.href;
  if (pageDetectorApplies()) emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'spa-navigation', at: Date.now() });
  tracker = new DomStateTracker();
}

let scheduled: ReturnType<typeof setTimeout> | null = null;
let lastEval = 0;
const MIN_EVAL_GAP_MS = 150;

function evaluate() {
  if (scheduled !== null) { clearTimeout(scheduled); scheduled = null; }
  lastEval = Date.now();
  checkNavigation();
  const now = Date.now();
  if (pageDetectorApplies()) {
    // Thread view on a project page: only the thread pane counts (not the project chat beside it).
    const isThread = new URL(location.href).searchParams.has('thread');
    const scope: ParentNode | null = isThread ? threadScope(document) : document;
    const kind = !isThread ? 'document' : scope ? 'thread-pane' : 'thread-pane-missing';
    if (kind === 'thread-pane-missing' && scopeKind !== kind) {
      // Can't tell this thread's state apart from the project chat: say so instead of guessing.
      tracker = new DomStateTracker();
      emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'thread-pane-missing', at: now });
    }
    scopeKind = kind;
    if (scope) {
      lastMatches = evaluateRules(scope, rules);
      const obs = tracker.update(deriveState(lastMatches, rules), { minWorkingMs, confirmMs, now, reply: lastReplySignature(scope) });
      if (obs) emit(obs);
    }
  }
  sidebarEntries = parseSidebar(document, location.origin, overrides);
  // Keep thread names fresh for alert labels: send a heartbeat when the thread pane changes.
  const threadsSig = parseThreadPane(document, location.origin).map((t) => `${t.url}|${t.group}|${t.unread}`).join(',');
  if (threadsSig !== lastThreadsSig) { lastThreadsSig = threadsSig; heartbeat(); }
  for (const c of sidebar.diff(sidebarEntries)) {
    send({ type: 'observation', url: c.url, title: c.name, remote: true, signal: c.signal, obs: { state: c.state, source: 'dom-rule', confidence: 'medium', evidence: c.evidence, at: now } });
  }
  // A completion awaiting confirmation needs one more look even if the DOM stays quiet.
  // (Timers can be throttled in hidden tabs; the heartbeat re-evaluates as a backstop.)
  if (tracker.pending && confirmTimer === null) {
    confirmTimer = setTimeout(() => { confirmTimer = null; evaluate(); }, confirmMs + 50);
  }
}
let confirmTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Evaluate directly inside the MutationObserver callback. Timers in background
 * tabs are throttled (we measured multi-second delays), but mutation callbacks
 * are not, so relying on a debounce timer would delay alerts for hidden tabs.
 * Flicker is handled by DomStateTracker (minWorkingMs), not by debouncing.
 * A trailing timer only covers the rare case where the last mutation burst was rate-limited.
 */
function schedule() {
  if (Date.now() - lastEval >= MIN_EVAL_GAP_MS) evaluate();
  else if (scheduled === null) scheduled = setTimeout(evaluate, MIN_EVAL_GAP_MS);
}

const observer = new MutationObserver(schedule);
observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label', 'aria-busy', 'hidden', 'disabled', 'class', 'style'] });

window.addEventListener('message', (ev) => {
  if (ev.source !== window || ev.origin !== location.origin) return;
  const d = ev.data as Record<string, unknown> | null;
  if (!d || d[MARK] !== true) return;
  pageNotificationsSeen++;
  const { state, rule } = classifyNotificationText(String(d.title ?? ''), String(d.body ?? ''));
  // Unclassified text only counts in diagnostics: it used to become "needs_input" and raised alerts
  // with nothing to answer. The DOM and sidebar signals still cover those sessions.
  if (rule === 'notif:unclassified') { unclassifiedNotifications++; return; }
  emit({ state, source: 'page-notification', confidence: 'high', evidence: rule, at: Date.now() });
});

// The user's own submit (Enter in the composer or a send button): the only thing treated as "the user
// answered". Runs starting are not, because PR/CI events also start runs. No text is read or sent.
function composerFor(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  const isThread = new URL(location.href).searchParams.has('thread');
  if (isThread) {
    const box = threadComposer(document);
    const scope = threadScope(document);
    return !!box && (box.contains(el) || (!!scope && scope.contains(el) && !!el.closest('button, [role="button"]')));
  }
  return /^\/code\/session_/.test(location.pathname);
}
document.addEventListener('keydown', (e) => {
  if (!e.isTrusted || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  if (!(e.target instanceof Element) || !e.target.closest('textarea, [contenteditable=""], [contenteditable="true"], [role="textbox"]')) return;
  if (composerFor(e.target)) send({ type: 'user-submit', url: location.href });
}, true);
document.addEventListener('click', (e) => {
  if (!e.isTrusted || !(e.target instanceof Element)) return;
  const b = e.target.closest('button, [role="button"]');
  const label = b ? (b.getAttribute('aria-label') ?? b.textContent ?? '').trim() : '';
  if (b && /^(보내기|전송|메시지 보내기|send|submit)/i.test(label) && composerFor(b)) send({ type: 'user-submit', url: location.href });
}, true);

// Heartbeat lets the service worker tell "page alive but quiet" from "page gone".
// SPA navigation is also caught on every DOM mutation via checkNavigation().
setInterval(() => {
  evaluate();
  heartbeat();
}, 15000);

function heartbeat() {
  send({ type: 'heartbeat', url: location.href, title: document.title, diag: diagnostics(), remote: sidebar.current(sidebarEntries), usage: parseUsage(document), threads: parseThreadPane(document, location.origin) });
}

document.addEventListener('freeze', () => pageDetectorApplies() && emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'page-frozen', at: Date.now() }));
document.addEventListener('resume', () => { tracker = new DomStateTracker(); schedule(); });

chrome.runtime.onMessage.addListener((msg: { type?: string }, _sender, reply) => {
  if (msg?.type === 'get-diagnostics') { evaluate(); reply(diagnostics()); }
  return false;
});

if (pageDetectorApplies()) emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'page-loaded', at: Date.now() });
evaluate();
heartbeat();
