import { decideLocalUpdate, type LocalUpdateDecision, type ManifestLike, type UpdaterStatus } from '../core/local-update';

/**
 * Reads files of this extension's own folder (chrome-extension:// URL, never the network).
 * For an unpacked install this reflects the files on disk, which is how a folder replaced by the
 * updater tool is noticed without any extra permission.
 */
async function readOwnJson<T>(file: string): Promise<T | null> {
  try {
    const res = await fetch(chrome.runtime.getURL(file), { cache: 'no-store' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export interface LocalUpdateState {
  /** Last decision that was not 'none' (shown in the panel). */
  pending: Extract<LocalUpdateDecision, { action: 'hold' }> | null;
  /** Reload attempts towards a disk version (loop guard). */
  attempts: number[];
  /** Version the user approved in the panel despite a permission change. */
  confirmedVersion: string | null;
  /** Set right before reloading; read back after the reload to confirm and notify. */
  reloading: { from: string; to: string; at: number } | null;
  last: { from: string; to: string; at: number } | null;
  tool: UpdaterStatus | null;
}

export const EMPTY_LOCAL_UPDATE: LocalUpdateState = { pending: null, attempts: [], confirmedVersion: null, reloading: null, last: null, tool: null };

export async function loadLocalUpdate(): Promise<LocalUpdateState> {
  const r = await chrome.storage.local.get('localUpdate');
  return { ...EMPTY_LOCAL_UPDATE, ...((r.localUpdate as Partial<LocalUpdateState> | undefined) ?? {}) };
}

async function save(s: LocalUpdateState) {
  await chrome.storage.local.set({ localUpdate: s });
}

/** Check the folder; reload into the new files when safe. Returns the state for the panel. */
export async function checkLocalUpdate(now = Date.now()): Promise<LocalUpdateState> {
  const s = await loadLocalUpdate();
  const running = chrome.runtime.getManifest() as ManifestLike;
  const [disk, tool] = await Promise.all([readOwnJson<ManifestLike>('manifest.json'), readOwnJson<UpdaterStatus>('updater-status.json')]);
  s.tool = tool;
  const d = decideLocalUpdate(running, disk, { status: tool, confirmedVersion: s.confirmedVersion, attempts: s.attempts, now });
  if (d.action === 'none') {
    s.pending = null;
    await save(s);
    return s;
  }
  if (d.action === 'hold') {
    s.pending = d;
    await save(s);
    return s;
  }
  s.pending = null;
  s.attempts = [...s.attempts.filter((t) => now - t < 60 * 60_000), now];
  s.reloading = { from: d.from, to: d.to, at: now };
  await save(s);
  chrome.runtime.reload();
  return s;
}

/** After a reload: if we just moved to the version we were reloading into, record it. */
export async function finishLocalUpdate(): Promise<{ from: string; to: string } | null> {
  const s = await loadLocalUpdate();
  const current = chrome.runtime.getManifest().version;
  if (!s.reloading || s.reloading.to !== current) return null;
  const done = { from: s.reloading.from, to: current, at: Date.now() };
  await save({ ...s, reloading: null, last: done, attempts: [], confirmedVersion: null, pending: null });
  return done;
}

export async function confirmLocalUpdate(version: string): Promise<LocalUpdateState> {
  const s = await loadLocalUpdate();
  await save({ ...s, confirmedVersion: version });
  return checkLocalUpdate();
}
