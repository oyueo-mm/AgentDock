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
  project: string;
  target: SnapTarget;
  markdown: string;
  images: Array<{ name: string; png: Blob; width: number; height: number }>;
  composite?: Blob;
}

const TARGETS: SnapTarget[] = ['claude', 'chatgpt', 'codex', 'other'];
const MAX_TEXT = 20_000;
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/**
 * Accept only `snapprompt/result` v1 from the SnapPrompt origin, for a project token we issued.
 * Returns the matching project key and a sanitised result, or a reason it was refused.
 */
export function acceptResult(
  data: unknown,
  origin: string,
  tokens: Map<string, string>,
): { ok: true; projectKey: string; result: SnapResult } | { ok: false; reason: string } {
  if (origin !== SNAPPROMPT_ORIGIN) return { ok: false, reason: 'origin' };
  const d = data as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || d.type !== 'snapprompt/result' || d.version !== 1) return { ok: false, reason: 'format' };
  const projectKey = typeof d.project === 'string' ? tokens.get(d.project) : undefined;
  if (!projectKey) return { ok: false, reason: 'unknown-project' };
  if (typeof d.markdown !== 'string' || !d.markdown.trim()) return { ok: false, reason: 'empty' };
  const target = TARGETS.includes(d.target as SnapTarget) ? (d.target as SnapTarget) : 'other';
  const images: SnapResult['images'] = [];
  let total = 0;
  const pngOk = (b: unknown): b is Blob =>
    b instanceof Blob && b.type === 'image/png' && b.size <= MAX_IMAGE_BYTES && total + b.size <= MAX_TOTAL_BYTES;
  for (const im of Array.isArray(d.images) ? d.images.slice(0, MAX_IMAGES) : []) {
    const x = im as Record<string, unknown>;
    if (x && pngOk(x.png)) {
      total += x.png.size;
      images.push({ name: String(x.name ?? '').slice(0, 80), png: x.png, width: Number(x.width) || 0, height: Number(x.height) || 0 });
    }
  }
  const composite = pngOk(d.composite) ? d.composite : undefined;
  return { ok: true, projectKey, result: { project: d.project as string, target, markdown: d.markdown.slice(0, MAX_TEXT), images, composite } };
}
