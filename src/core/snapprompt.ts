/**
 * SnapPrompt integration (SnapPrompt docs/AGENTDOCK.md, stages 1–3).
 * SnapPrompt is a static web app; AgentDock opens it with a deep link and, when the user presses
 * "send to AgentDock" there, receives the result by window.postMessage into the side panel.
 * Nothing goes through a server. The project is identified by an opaque token, never by its
 * claude.ai id or name (URLs reach the static host's logs).
 */
export const SNAPPROMPT_ORIGIN = 'https://oyueo-mm.github.io';
export const SNAPPROMPT_URL = `${SNAPPROMPT_ORIGIN}/SnapPrompt/`;
export type SnapTarget = 'claude' | 'chatgpt' | 'codex' | 'other';

/** Stable opaque token for a project key: "p-" + 8 base36 chars (SnapPrompt accepts [A-Za-z0-9._-]{1,64}). */
export function projectToken(projectKey: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < projectKey.length; i++) {
    const c = projectKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 + c, 2654435761) >>> 0;
  }
  return `p-${(h1 % 2176782336).toString(36).padStart(6, '0')}${(h2 % 1296).toString(36).padStart(2, '0')}`;
}

export function snapPromptUrl(projectKey: string, target: SnapTarget, returnOrigin: string): string {
  const u = new URL(SNAPPROMPT_URL);
  u.searchParams.set('target', target);
  u.searchParams.set('project', projectToken(projectKey));
  u.searchParams.set('return', returnOrigin);
  return u.toString();
}

export interface SnapResult {
  /** Sender's message id (SnapPrompt crypto.randomUUID); absent from pre-ACK senders. */
  id?: string;
  project: string;
  target: SnapTarget;
  markdown: string;
  images: Array<{ name: string; png: Blob; width: number; height: number }>;
  composite?: Blob;
  /** Optional (fix-check extension): the separate fix instructions, each resolvable later. */
  checks?: Array<{ id: string; text: string }>;
  /** Optional: which two of `images` are the before/after pair. */
  compare?: { before: number; after: number };
  /** Optional: id of an earlier message this one re-checks. */
  followsUp?: string;
}

/** `snapprompt/resolve` v1: the full list of resolved check ids for an earlier result message. */
export interface SnapResolve { id: string; ref: string; resolved: string[] }
export const CHECK_LIMITS = { checks: 50, text: 2000 };
const CHECK_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/** Refusal reasons sent back in snapprompt/ack (SnapPrompt REASONS keys + 'storage'). */
export type RefuseReason = 'origin' | 'format' | 'unknown-project' | 'empty' | 'too-large' | 'storage';

const TARGETS: SnapTarget[] = ['claude', 'chatgpt', 'codex', 'other'];
export const LIMITS = { text: 20_000, images: 20, imageBytes: 10 * 1024 * 1024, totalBytes: 50 * 1024 * 1024 };
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;

const isPng = (b: unknown): b is Blob => b instanceof Blob && b.type === 'image/png';

/**
 * Accept only `snapprompt/result` v1 from the SnapPrompt origin, for a project token we issued.
 * All-or-nothing: anything we would otherwise have to cut or drop (over-long text, too many or
 * too big images, a non-PNG entry) refuses the whole message, so a success ACK always means
 * everything the sender showed the user was kept.
 */
export function acceptResult(
  data: unknown,
  origin: string,
  tokens: Map<string, string>,
): { ok: true; projectKey: string; result: SnapResult } | { ok: false; reason: RefuseReason } {
  if (origin !== SNAPPROMPT_ORIGIN) return { ok: false, reason: 'origin' };
  const d = data as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || d.type !== 'snapprompt/result' || d.version !== 1) return { ok: false, reason: 'format' };
  if (d.id !== undefined && !(typeof d.id === 'string' && ID_RE.test(d.id))) return { ok: false, reason: 'format' };
  const projectKey = typeof d.project === 'string' ? tokens.get(d.project) : undefined;
  if (!projectKey) return { ok: false, reason: 'unknown-project' };
  if (typeof d.markdown !== 'string' || !d.markdown.trim()) return { ok: false, reason: 'empty' };
  if (d.markdown.length > LIMITS.text) return { ok: false, reason: 'too-large' };
  const target = TARGETS.includes(d.target as SnapTarget) ? (d.target as SnapTarget) : 'other';
  if (d.images !== undefined && !Array.isArray(d.images)) return { ok: false, reason: 'format' };
  const raw = (d.images as unknown[] | undefined) ?? [];
  if (raw.length > LIMITS.images) return { ok: false, reason: 'too-large' };
  const images: SnapResult['images'] = [];
  let total = 0;
  for (const im of raw) {
    const x = im as Record<string, unknown> | null;
    if (!x || !isPng(x.png)) return { ok: false, reason: 'format' };
    if (x.png.size > LIMITS.imageBytes) return { ok: false, reason: 'too-large' };
    total += x.png.size;
    images.push({ name: String(x.name ?? '').slice(0, 80), png: x.png, width: Number(x.width) || 0, height: Number(x.height) || 0 });
  }
  let composite: Blob | undefined;
  if (d.composite !== undefined && d.composite !== null) {
    if (!isPng(d.composite)) return { ok: false, reason: 'format' };
    if (d.composite.size > LIMITS.imageBytes) return { ok: false, reason: 'too-large' };
    total += d.composite.size;
    composite = d.composite;
  }
  if (total > LIMITS.totalBytes) return { ok: false, reason: 'too-large' };
  // Fix-check extension (all optional; malformed = whole message refused, like everything else).
  let checks: SnapResult['checks'];
  if (d.checks !== undefined) {
    if (!Array.isArray(d.checks)) return { ok: false, reason: 'format' };
    if (d.checks.length > CHECK_LIMITS.checks) return { ok: false, reason: 'too-large' };
    const ids = new Set<string>();
    checks = [];
    for (const c of d.checks as unknown[]) {
      const x = c as Record<string, unknown> | null;
      if (!x || typeof x.id !== 'string' || !CHECK_ID_RE.test(x.id) || ids.has(x.id) || typeof x.text !== 'string' || !x.text.trim()) return { ok: false, reason: 'format' };
      if (x.text.length > CHECK_LIMITS.text) return { ok: false, reason: 'too-large' };
      ids.add(x.id);
      checks.push({ id: x.id, text: x.text.trim() });
    }
  }
  let compare: SnapResult['compare'];
  if (d.compare !== undefined) {
    const c = d.compare as Record<string, unknown> | null;
    const ok = c && Number.isInteger(c.before) && Number.isInteger(c.after) && c.before !== c.after
      && (c.before as number) >= 0 && (c.after as number) >= 0 && (c.before as number) < images.length && (c.after as number) < images.length;
    // Only the separate images are kept as a pair; with a composite the separate ones are not stored.
    if (!ok || composite) return { ok: false, reason: 'format' };
    compare = { before: c!.before as number, after: c!.after as number };
  }
  if (d.followsUp !== undefined && !(typeof d.followsUp === 'string' && ID_RE.test(d.followsUp))) return { ok: false, reason: 'format' };
  return {
    ok: true, projectKey,
    result: { id: d.id as string | undefined, project: d.project as string, target, markdown: d.markdown, images, composite, checks, compare, followsUp: d.followsUp as string | undefined },
  };
}

/** Accept `snapprompt/resolve` v1 from the SnapPrompt origin for a project token we issued. */
export function acceptResolve(
  data: unknown,
  origin: string,
  tokens: Map<string, string>,
): { ok: true; projectKey: string; resolve: SnapResolve } | { ok: false; reason: RefuseReason } {
  if (origin !== SNAPPROMPT_ORIGIN) return { ok: false, reason: 'origin' };
  const d = data as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || d.type !== 'snapprompt/resolve' || d.version !== 1) return { ok: false, reason: 'format' };
  if (typeof d.id !== 'string' || !ID_RE.test(d.id) || typeof d.ref !== 'string' || !ID_RE.test(d.ref)) return { ok: false, reason: 'format' };
  const projectKey = typeof d.project === 'string' ? tokens.get(d.project) : undefined;
  if (!projectKey) return { ok: false, reason: 'unknown-project' };
  if (!Array.isArray(d.resolved) || d.resolved.length > CHECK_LIMITS.checks) return { ok: false, reason: 'format' };
  for (let i = 0; i < d.resolved.length; i++) if (typeof d.resolved[i] !== 'string' || !CHECK_ID_RE.test(d.resolved[i] as string)) return { ok: false, reason: 'format' };
  return { ok: true, projectKey, resolve: { id: d.id, ref: d.ref, resolved: [...new Set(d.resolved as string[])] } };
}

export interface Ack { type: 'snapprompt/ack'; version: 1; id: string; ok: boolean; reason?: RefuseReason }

export function makeAck(id: string, r: { ok: true } | { ok: false; reason: RefuseReason }): Ack {
  return r.ok ? { type: 'snapprompt/ack', version: 1, id, ok: true } : { type: 'snapprompt/ack', version: 1, id, ok: false, reason: r.reason };
}

/** Message ids already stored successfully, so a retry is acknowledged without queuing twice. */
export interface AckLedgerEntry { id: string; at: number; queueId: string }
export const LEDGER_MAX = 200;
export const LEDGER_TTL_MS = 7 * 24 * 3600_000;

export function ledgerFind(ledger: AckLedgerEntry[], id: string, now: number): AckLedgerEntry | undefined {
  return ledger.find((e) => e.id === id && now - e.at < LEDGER_TTL_MS);
}

export function ledgerAdd(ledger: AckLedgerEntry[], entry: AckLedgerEntry, now: number): AckLedgerEntry[] {
  return [...ledger.filter((e) => e.id !== entry.id && now - e.at < LEDGER_TTL_MS), entry].slice(-LEDGER_MAX);
}
