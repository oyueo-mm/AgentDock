import { classifyNotificationText } from '../core/classify';
import type { ContentMessage, DetectorDiagnostics, Observation } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';
import { DomStateTracker, deriveState, evaluateRules } from '../adapters/claude-code-web/detector';
import { parseSidebar, parseUsage, SidebarTracker, type SidebarEntry } from '../adapters/claude-code-web/sidebar';

const MARK = '__agentdock_notif__';
let tracker = new DomStateTracker();
const sidebar = new SidebarTracker();
let sidebarEntries: SidebarEntry[] = [];
let lastMatches: Record<string, boolean> = {};
let pageNotificationsSeen = 0;
let minWorkingMs = DEFAULT_SETTINGS.minWorkingMsForCompletion;
let confirmMs = DEFAULT_SETTINGS.completionConfirmMs;
let alive = true;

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
    lastMatches = evaluateRules(document);
    const obs = tracker.update(deriveState(lastMatches), { minWorkingMs, confirmMs, now });
    if (obs) emit(obs);
  }
  sidebarEntries = parseSidebar(document, location.origin);
  for (const c of sidebar.diff(sidebarEntries, now, confirmMs)) {
    send({ type: 'observation', url: c.url, title: c.name, remote: true, obs: { state: c.state, source: 'dom-rule', confidence: 'medium', evidence: c.evidence, at: now } });
  }
  // A completion awaiting confirmation needs one more look even if the DOM stays quiet.
  // (Timers can be throttled in hidden tabs; the heartbeat re-evaluates as a backstop.)
  if ((tracker.pending || sidebar.pending) && confirmTimer === null) {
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
  emit({ state, source: 'page-notification', confidence: rule === 'notif:unclassified' ? 'medium' : 'high', evidence: rule, at: Date.now() });
});

// Heartbeat lets the service worker tell "page alive but quiet" from "page gone".
// SPA navigation is also caught on every DOM mutation via checkNavigation().
setInterval(() => {
  evaluate();
  heartbeat();
}, 15000);

function heartbeat() {
  send({ type: 'heartbeat', url: location.href, title: document.title, diag: diagnostics(), remote: sidebar.current(sidebarEntries), usage: parseUsage(document) });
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
