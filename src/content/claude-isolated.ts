import { classifyNotificationText } from '../core/classify';
import type { ContentMessage, DetectorDiagnostics, Observation } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';
import { DomStateTracker, deriveState, evaluateRules } from '../adapters/claude-code-web/detector';

const MARK = '__agentdock_notif__';
let tracker = new DomStateTracker();
let lastMatches: Record<string, boolean> = {};
let pageNotificationsSeen = 0;
let minWorkingMs = DEFAULT_SETTINGS.minWorkingMsForCompletion;
let alive = true;

chrome.storage.local.get('settings').then((r) => {
  const s = r.settings as { minWorkingMsForCompletion?: number } | undefined;
  if (s?.minWorkingMsForCompletion !== undefined) minWorkingMs = s.minWorkingMsForCompletion;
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

function diagnostics(): DetectorDiagnostics {
  return {
    rules: lastMatches,
    derived: tracker.state,
    notificationHookInstalled: document.documentElement.dataset.agentdockHook === '1',
    pageNotificationsSeen,
    notificationPermission: typeof Notification === 'function' ? Notification.permission : 'unsupported',
    url: location.href,
  };
}

let lastHref = location.href;
function checkNavigation() {
  if (location.href === lastHref) return;
  lastHref = location.href;
  emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'spa-navigation', at: Date.now() });
  tracker = new DomStateTracker();
}

let scheduled: ReturnType<typeof setTimeout> | null = null;
let lastEval = 0;
const MIN_EVAL_GAP_MS = 150;

function evaluate() {
  if (scheduled !== null) { clearTimeout(scheduled); scheduled = null; }
  lastEval = Date.now();
  checkNavigation();
  lastMatches = evaluateRules(document);
  const obs = tracker.update(deriveState(lastMatches), { minWorkingMs, now: Date.now() });
  if (obs) emit(obs);
}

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
  checkNavigation();
  send({ type: 'heartbeat', url: location.href, title: document.title, diag: diagnostics() });
}, 15000);

document.addEventListener('freeze', () => emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'page-frozen', at: Date.now() }));
document.addEventListener('resume', () => { tracker = new DomStateTracker(); schedule(); });

chrome.runtime.onMessage.addListener((msg: { type?: string }, _sender, reply) => {
  if (msg?.type === 'get-diagnostics') { evaluate(); reply(diagnostics()); }
  return false;
});

emit({ state: 'unknown', source: 'lifecycle', confidence: 'high', evidence: 'page-loaded', at: Date.now() });
send({ type: 'heartbeat', url: location.href, title: document.title, diag: diagnostics() });
schedule();
