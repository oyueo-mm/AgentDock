import { projectKeyOf } from './alert-policy';
import type { SessionRecord, SessionState } from './types';

/** Links a user attaches to a Claude Code project (all optional, user-entered). */
export interface ProjectLinks {
  chatgpt?: string;
  codex?: string;
  github?: string;
  preview?: string;
  production?: string;
  custom: Array<{ label: string; url: string }>;
  /** The user allowed unauthenticated read-only status checks of this (public) GitHub repository. */
  watchGithub?: boolean;
}

export type LinkKind = 'chatgpt' | 'codex' | 'github' | 'preview' | 'production';
export const LINK_LABEL: Record<LinkKind, string> = { chatgpt: 'ChatGPT', codex: 'Codex', github: 'GitHub', preview: 'Preview', production: 'Production' };

/** Only http(s) URLs are accepted; anything else (javascript:, data:, file:) is rejected. */
export function safeUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** A queued instruction draft, bound to the project it was written for. */
export interface QueueItem {
  id: string;
  /** Project key the draft targets (claude-code-web:/code/project/chan_X or a session key). */
  targetKey: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** Number of SnapPrompt images stored locally with this item (IndexedDB, keyed by id). */
  images?: number;
  /** SnapPrompt fix instructions, each ticked when resolved (by the user here or by SnapPrompt). */
  checks?: QueueCheck[];
  /** Which stored images are the before/after pair (indexes into the item's images). */
  compare?: { before: number; after: number };
  /** Queue item this one re-checks (SnapPrompt "compare with previous"). */
  followsUp?: string;
}

export interface QueueCheck { id: string; text: string; done: boolean }

/** "해결 2/5" style progress, or null without checks. */
export function checkProgress(item: QueueItem): { done: number; total: number } | null {
  return item.checks?.length ? { done: item.checks.filter((c) => c.done).length, total: item.checks.length } : null;
}

/** Text of the still-open fix instructions only, for "copy unresolved". */
export function unresolvedText(item: QueueItem): string {
  return (item.checks ?? []).filter((c) => !c.done).map((c) => `- ${c.text}`).join('\n');
}

/** Set the resolved flags of one item: `resolved` is the full list of resolved check ids. */
export function setResolved(q: QueueItem[], itemId: string, resolved: string[], now: number): QueueItem[] {
  const set = new Set(resolved);
  return q.map((x) => (x.id === itemId && x.checks ? { ...x, updatedAt: now, checks: x.checks.map((c) => ({ ...c, done: set.has(c.id) })) } : x));
}

export function toggleCheck(q: QueueItem[], itemId: string, checkId: string, now: number): QueueItem[] {
  return q.map((x) => (x.id === itemId && x.checks ? { ...x, updatedAt: now, checks: x.checks.map((c) => (c.id === checkId ? { ...c, done: !c.done } : c)) } : x));
}

export function newItemId(now: number): string {
  return `q${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function addItem(q: QueueItem[], targetKey: string, text: string, now: number, extra?: { id?: string; images?: number; checks?: QueueCheck[]; compare?: { before: number; after: number }; followsUp?: string }): QueueItem[] {
  const t = text.trim();
  if (!t) return q;
  const item: QueueItem = { id: extra?.id ?? newItemId(now), targetKey, text: t.slice(0, 20_000), createdAt: now, updatedAt: now };
  if (extra?.images) item.images = extra.images;
  if (extra?.checks?.length) item.checks = extra.checks.map((c) => ({ ...c }));
  if (extra?.compare) item.compare = { ...extra.compare };
  if (extra?.followsUp) item.followsUp = extra.followsUp;
  return [...q, item];
}

export function moveItem(q: QueueItem[], id: string, delta: -1 | 1): QueueItem[] {
  const i = q.findIndex((x) => x.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= q.length) return q;
  const out = [...q];
  [out[i], out[j]] = [out[j] as QueueItem, out[i] as QueueItem];
  return out;
}

export function itemsFor(q: QueueItem[], key: string): QueueItem[] {
  const p = projectKeyOf(key);
  return q.filter((x) => projectKeyOf(x.targetKey) === p);
}

export type TargetCheck =
  | { ok: true }
  | { ok: false; reason: 'no-active-claude-tab' | 'different-project' | 'unknown-target'; activeKey: string | null };

/**
 * Before the user pastes a draft, compare its target with the Claude tab they are on.
 * We never guess: an unregistered or unreadable target is reported, not assumed equal.
 */
export function checkTarget(item: QueueItem, activeKey: string | null, known: Set<string>): TargetCheck {
  if (!known.has(projectKeyOf(item.targetKey)) && !known.has(item.targetKey)) return { ok: false, reason: 'unknown-target', activeKey };
  if (!activeKey) return { ok: false, reason: 'no-active-claude-tab', activeKey };
  if (projectKeyOf(activeKey) !== projectKeyOf(item.targetKey)) return { ok: false, reason: 'different-project', activeKey };
  return { ok: true };
}

export interface Recommendation {
  sessionKey: string;
  label: string;
  why: 'approval' | 'input' | 'error' | 'limit' | 'unseen-completion' | 'ready-for-next';
  waitingMs: number;
  queued: number;
}

const RANK: Record<Recommendation['why'], number> = { approval: 0, input: 0, error: 1, limit: 1, 'unseen-completion': 2, 'ready-for-next': 3 };

/**
 * "What should I look at now?" (spec §14). Returns nothing when everything is
 * simply working — no busywork. Unknown/disconnected are never treated as fine,
 * but they are not recommended either; the panel shows them separately.
 */
export function recommend(sessions: SessionRecord[], queue: QueueItem[], now: number, limit = 5): Recommendation[] {
  const out: Recommendation[] = [];
  for (const s of sessions) {
    const queued = itemsFor(queue, s.sessionKey).length;
    const why = whyFor(s.state, s.acknowledged, queued);
    if (why) out.push({ sessionKey: s.sessionKey, label: s.label, why, waitingMs: Math.max(0, now - s.stateSince), queued });
  }
  out.sort((a, b) => RANK[a.why] - RANK[b.why] || b.waitingMs - a.waitingMs);
  return out.slice(0, limit);
}

function whyFor(state: SessionState, acknowledged: boolean, queued: number): Recommendation['why'] | null {
  switch (state) {
    case 'needs_approval': return 'approval';
    case 'needs_input': return 'input';
    case 'error': return 'error';
    case 'limit_reached': return 'limit';
    case 'completed': return !acknowledged ? 'unseen-completion' : queued > 0 ? 'ready-for-next' : null;
    case 'idle': return queued > 0 ? 'ready-for-next' : null;
    default: return null;
  }
}

/** Command palette: plain substring/initials match over a static list built by the panel. */
export interface Command { id: string; title: string; hint?: string; run: () => void }

export function filterCommands(cmds: Command[], query: string): Command[] {
  const q = query.trim().toLowerCase();
  if (!q) return cmds.slice(0, 30);
  const scored = cmds
    .map((c) => {
      const t = `${c.title} ${c.hint ?? ''}`.toLowerCase();
      const idx = t.indexOf(q);
      const words = q.split(/\s+/).filter(Boolean);
      const all = words.every((w) => t.includes(w));
      return { c, score: idx === 0 ? 0 : idx > 0 ? 1 : all ? 2 : 99 };
    })
    .filter((x) => x.score < 99);
  scored.sort((a, b) => a.score - b.score);
  return scored.map((x) => x.c).slice(0, 30);
}
