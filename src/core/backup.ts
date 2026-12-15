/**
 * Settings / queue / links / workspaces backup file (local file only; nothing is sent anywhere).
 * Runtime detection state (sessions, alert history, project signals) is not included: it is
 * rebuilt from the open tabs and would only replay old events.
 */
import { cleanName } from './alert-policy';
import { DEFAULT_SETTINGS, type Settings } from './types';
import { safeUrl, type ProjectLinks, type QueueItem } from './workspace';

export const BACKUP_FORMAT = 'agentdock-backup';
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 80 * 1024 * 1024;
const MAX_QUEUE = 500;
const MAX_TEXT = 20_000;
const MAX_IMAGES_PER_ITEM = 20;
const MAX_IMAGE_CHARS = Math.ceil((10 * 1024 * 1024 * 4) / 3) + 64;

export interface SavedWorkspace {
  id: string;
  name: string;
  createdAt: number;
  /** claude.ai URLs (sessions, projects, threads) to reopen. */
  urls: string[];
}

export interface BackupData {
  settings: Partial<Settings>;
  queue: QueueItem[];
  links: Record<string, ProjectLinks>;
  workspaces: SavedWorkspace[];
  /** Queue item id → PNG data URLs (only when the user chose to include images). */
  images: Record<string, string[]>;
}

export interface BackupFile extends BackupData {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  exportedAt: string;
  appVersion: string;
}

export function buildBackup(d: BackupData, appVersion: string, now = new Date()): BackupFile {
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: now.toISOString(), appVersion, ...d };
}

export function backupFileName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `agentdock-backup-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.json`;
}

/** Only https claude.ai work pages (Code, projects, chats) may be stored as workspace tabs. */
const WORK_PATHS = ['/code', '/project', '/projects', '/chat', '/new', '/recents'];
export function claudeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    const okPath = WORK_PATHS.some((p) => u.pathname === p || u.pathname.startsWith(`${p}/`));
    return u.protocol === 'https:' && u.hostname === 'claude.ai' && !u.username && !u.password && okPath ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Sensible ranges, so a crafted file can't e.g. switch completion detection off with a huge delay. */
const NUM_RANGE: Record<string, [number, number]> = {
  volume: [0, 1], renotifyMinutes: [0, 60], renotifyMax: [1, 10], minWorkingMsForCompletion: [0, 120_000], completionConfirmMs: [0, 30_000],
};
const str = (x: unknown, max: number) => (typeof x === 'string' ? x.slice(0, max) : '');
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const isKey = (x: string) => x.startsWith('claude-code-web:') && x.length <= 500;
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Keep only known settings with the right types; anything else falls back to the current value. */
function cleanSettings(raw: unknown): Partial<Settings> {
  if (!isObj(raw)) return {};
  const out: Partial<Settings> = {};
  const d = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in d) || k === 'pausedUntil') continue; // a pause is about "now", not worth restoring
    const def = d[k];
    if (typeof def === 'boolean' && typeof v === 'boolean') (out as Record<string, unknown>)[k] = v;
    else if (typeof def === 'number' && typeof v === 'number' && Number.isFinite(v)) {
      const [lo, hi] = NUM_RANGE[k] ?? [0, 1e9];
      (out as Record<string, unknown>)[k] = Math.min(hi, Math.max(lo, v));
    }
    else if (k === 'theme' && (v === 'system' || v === 'light' || v === 'dark')) out.theme = v;
    else if (k === 'alertModes' && isObj(v)) {
      out.alertModes = Object.fromEntries(Object.entries(v).filter(([, m]) => m === 'all' || m === 'attention' || m === 'off').slice(0, 1000)) as Settings['alertModes'];
    } else if (k === 'focusKeys' && Array.isArray(v)) {
      out.focusKeys = [...new Set(v.filter((x): x is string => typeof x === 'string' && isKey(x)))].slice(0, 500);
    } else if (k === 'projectGroups' && isObj(v)) {
      out.projectGroups = Object.fromEntries(Object.entries(v).filter(([key]) => isKey(key)).map(([key, n]) => [key, cleanName(n)] as const).filter(([, n]) => n).slice(0, 1000));
    } else if (k === 'projectNames' && isObj(v)) {
      out.projectNames = Object.fromEntries(Object.entries(v).filter(([key]) => isKey(key)).map(([key, n]) => [key, cleanName(n)] as const).filter(([, n]) => n).slice(0, 1000));
    } else if (k === 'notifyOn' && isObj(v)) {
      out.notifyOn = { ...DEFAULT_SETTINGS.notifyOn };
      for (const s of Object.keys(DEFAULT_SETTINGS.notifyOn) as Array<keyof Settings['notifyOn']>) if (typeof v[s] === 'boolean') out.notifyOn[s] = v[s] as boolean;
    }
  }
  return out;
}

function cleanLinks(raw: unknown): Record<string, ProjectLinks> {
  if (!isObj(raw)) return {};
  const out: Record<string, ProjectLinks> = {};
  for (const [key, v] of Object.entries(raw).slice(0, 1000)) {
    if (!isObj(v) || !key.startsWith('claude-code-web:')) continue;
    const l: ProjectLinks = { custom: [] };
    for (const k of ['chatgpt', 'codex', 'github', 'preview', 'production'] as const) {
      const u = typeof v[k] === 'string' ? safeUrl(v[k] as string) : null;
      if (u) l[k] = u;
    }
    for (const c of Array.isArray(v.custom) ? v.custom.slice(0, 50) : []) {
      const u = isObj(c) && typeof c.url === 'string' ? safeUrl(c.url) : null;
      if (u) l.custom.push({ label: str((c as Record<string, unknown>).label, 60) || '링크', url: u });
    }
    if (v.watchGithub === true && l.github) l.watchGithub = true;
    out[key] = l;
  }
  return out;
}

function cleanQueue(raw: unknown): QueueItem[] {
  const out: QueueItem[] = [];
  const seen = new Set<string>();
  for (const x of Array.isArray(raw) ? raw.slice(0, MAX_QUEUE) : []) {
    if (!isObj(x)) continue;
    const id = str(x.id, 64);
    const text = str(x.text, MAX_TEXT).trim();
    const targetKey = str(x.targetKey, 300);
    if (!/^q[a-z0-9]+$/i.test(id) || seen.has(id) || !text || !targetKey.startsWith('claude-code-web:')) continue;
    seen.add(id);
    const item: QueueItem = { id, targetKey, text, createdAt: num(x.createdAt), updatedAt: num(x.updatedAt) };
    if (typeof x.images === 'number' && x.images > 0) item.images = Math.min(MAX_IMAGES_PER_ITEM, Math.floor(x.images));
    if (Array.isArray(x.checks)) {
      const checks = x.checks.slice(0, 50).filter(isObj).map((c) => ({ id: str(c.id, 64), text: str(c.text, 2000).trim(), done: c.done === true }))
        .filter((c, i, all) => /^[A-Za-z0-9-]{1,64}$/.test(c.id) && c.text && all.findIndex((o) => o.id === c.id) === i);
      if (checks.length) item.checks = checks;
    }
    if (isObj(x.compare) && Number.isInteger(x.compare.before) && Number.isInteger(x.compare.after) && item.images) {
      const b = x.compare.before as number; const a = x.compare.after as number;
      if (b >= 0 && a >= 0 && b < item.images && a < item.images && a !== b) item.compare = { before: b, after: a };
    }
    if (typeof x.followsUp === 'string' && /^q[a-z0-9]+$/i.test(x.followsUp)) item.followsUp = x.followsUp;
    out.push(item);
  }
  return out;
}

function cleanWorkspaces(raw: unknown): SavedWorkspace[] {
  const out: SavedWorkspace[] = [];
  for (const w of Array.isArray(raw) ? raw.slice(0, 100) : []) {
    if (!isObj(w)) continue;
    const urls = (Array.isArray(w.urls) ? w.urls.slice(0, 50) : []).map(claudeUrl).filter((u): u is string => !!u);
    const name = str(w.name, 60).trim();
    const id = str(w.id, 64);
    if (!urls.length || !name || !/^w[a-z0-9]+$/i.test(id)) continue;
    out.push({ id, name, createdAt: num(w.createdAt), urls });
  }
  return out;
}

function cleanImages(raw: unknown, queue: QueueItem[]): Record<string, string[]> {
  if (!isObj(raw)) return {};
  const ids = new Set(queue.map((q) => q.id));
  const out: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(raw)) {
    if (!ids.has(id) || !Array.isArray(list)) continue;
    const ok = list.slice(0, MAX_IMAGES_PER_ITEM).filter((s): s is string => typeof s === 'string' && s.startsWith('data:image/png;base64,') && s.length <= MAX_IMAGE_CHARS);
    if (ok.length) out[id] = ok;
  }
  return out;
}

export type ParseResult = { ok: true; data: BackupData; meta: { exportedAt: string; appVersion: string } } | { ok: false; reason: string };

export function parseBackup(text: string): ParseResult {
  if (text.length > MAX_BACKUP_BYTES) return { ok: false, reason: '파일이 너무 큽니다' };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, reason: 'JSON 파일이 아닙니다' }; }
  if (!isObj(raw) || raw.format !== BACKUP_FORMAT) return { ok: false, reason: 'AgentDock 백업 파일이 아닙니다' };
  if (raw.version !== BACKUP_VERSION) return { ok: false, reason: `지원하지 않는 백업 버전입니다 (${String(raw.version)})` };
  const queue = cleanQueue(raw.queue);
  const images = cleanImages(raw.images, queue);
  // Items whose images were not included keep their text only.
  for (const q of queue) if (q.images && !images[q.id]) delete q.images; else if (images[q.id]) q.images = images[q.id]!.length;
  for (const q of queue) if (q.compare && (!q.images || q.compare.before >= q.images || q.compare.after >= q.images)) delete q.compare;
  return {
    ok: true,
    data: { settings: cleanSettings(raw.settings), queue, links: cleanLinks(raw.links), workspaces: cleanWorkspaces(raw.workspaces), images },
    meta: { exportedAt: str(raw.exportedAt, 40), appVersion: str(raw.appVersion, 20) },
  };
}

export interface RestorePlan {
  settings: Partial<Settings>;
  queue: QueueItem[];
  links: Record<string, ProjectLinks>;
  workspaces: SavedWorkspace[];
  /** Queue ids whose images should be written from the backup. */
  imageIds: string[];
  summary: { queueAdded: number; queueKept: number; links: number; workspaces: number; images: number; settings: boolean };
}

/**
 * merge: keep what is here, add what is missing (queue by id, links/workspaces by key/id; current
 * settings win). replace: the backup becomes the state (queue/links/workspaces/settings).
 */
export function planRestore(current: BackupData, b: BackupData, mode: 'merge' | 'replace'): RestorePlan {
  if (mode === 'replace') {
    const imageIds = Object.keys(b.images);
    return {
      settings: b.settings, queue: b.queue, links: b.links, workspaces: b.workspaces, imageIds,
      summary: { queueAdded: b.queue.length, queueKept: 0, links: Object.keys(b.links).length, workspaces: b.workspaces.length, images: imageIds.length, settings: Object.keys(b.settings).length > 0 },
    };
  }
  const have = new Set(current.queue.map((q) => q.id));
  const added = b.queue.filter((q) => !have.has(q.id));
  const links = { ...b.links, ...current.links };
  const wsHave = new Set(current.workspaces.map((w) => w.id));
  const workspaces = [...current.workspaces, ...b.workspaces.filter((w) => !wsHave.has(w.id))];
  const imageIds = added.map((q) => q.id).filter((id) => b.images[id]);
  const settings: Partial<Settings> = { ...b.settings, ...current.settings };
  // Per-project alert modes merge per key (current wins), so the backup's other projects are kept.
  if (b.settings.alertModes || current.settings.alertModes) settings.alertModes = { ...(b.settings.alertModes ?? {}), ...(current.settings.alertModes ?? {}) };
  if (b.settings.projectGroups || current.settings.projectGroups) settings.projectGroups = { ...(b.settings.projectGroups ?? {}), ...(current.settings.projectGroups ?? {}) };
  if (b.settings.projectNames || current.settings.projectNames) settings.projectNames = { ...(b.settings.projectNames ?? {}), ...(current.settings.projectNames ?? {}) };
  const settingsAdded = Object.keys(b.settings).some((k) => !(k in current.settings))
    || Object.keys(b.settings.alertModes ?? {}).some((k) => !(k in (current.settings.alertModes ?? {})))
    || Object.keys(b.settings.projectNames ?? {}).some((k) => !(k in (current.settings.projectNames ?? {})))
    || Object.keys(b.settings.projectGroups ?? {}).some((k) => !(k in (current.settings.projectGroups ?? {})));
  return {
    settings,
    queue: [...current.queue, ...added].slice(0, MAX_QUEUE),
    links, workspaces, imageIds,
    summary: { queueAdded: added.length, queueKept: current.queue.length, links: Object.keys(links).length - Object.keys(current.links).length, workspaces: workspaces.length - current.workspaces.length, images: imageIds.length, settings: settingsAdded },
  };
}
