/**
 * Local (unpacked) update: the updater tool replaces the extension folder on disk; the running
 * extension compares the manifest on disk with its own and reloads itself. Pure decision logic.
 * Mirrors tools/updater/lib.mjs securitySurface/permissionDiff (unit tests keep them in sync).
 */
export interface ManifestLike {
  version?: string;
  key?: string;
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  content_scripts?: Array<{ matches?: string[]; exclude_matches?: string[]; include_globs?: string[]; world?: string; all_frames?: boolean; match_about_blank?: boolean; match_origin_as_fallback?: boolean }>;
  web_accessible_resources?: Array<{ matches?: string[]; resources?: string[]; extension_ids?: string[]; use_dynamic_url?: boolean }>;
  [k: string]: unknown;
  externally_connectable?: unknown;
  content_security_policy?: unknown;
}

/** What the updater tool last did (tools/updater writes updater-status.json into the extension folder). */
export interface UpdaterStatus {
  result?: 'installed' | 'updated' | 'up-to-date' | 'available' | 'needs-confirmation' | 'failed' | 'rolled-back';
  installed?: string | null;
  previous?: string | null;
  latest?: string | null;
  message?: string;
  permissionsConfirmed?: boolean;
  diff?: Array<{ field: string; added: string[]; removed: string[] }>;
  at?: number;
}

const list = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []);

export function securitySurface(m: ManifestLike): Record<string, string[]> {
  return {
    permissions: list(m.permissions),
    optional_permissions: list(m.optional_permissions),
    host_permissions: list(m.host_permissions),
    optional_host_permissions: list(m.optional_host_permissions),
    content_script_matches: (m.content_scripts ?? []).flatMap((c) => list(c.matches)),
    content_script_scope: (m.content_scripts ?? []).map((c) => JSON.stringify({
      matches: list(c.matches), exclude_matches: list(c.exclude_matches), include_globs: list(c.include_globs),
      world: c.world ?? 'ISOLATED', all_frames: !!c.all_frames, match_about_blank: !!c.match_about_blank, match_origin_as_fallback: !!c.match_origin_as_fallback,
    })),
    web_accessible_matches: (m.web_accessible_resources ?? []).flatMap((w) => list(w.matches)),
    web_accessible_resources: (m.web_accessible_resources ?? []).flatMap((w) => list(w.resources)),
    web_accessible_access: (m.web_accessible_resources ?? []).map((w) => JSON.stringify({ extension_ids: list(w.extension_ids), use_dynamic_url: !!w.use_dynamic_url })),
    externally_connectable: m.externally_connectable ? [JSON.stringify(m.externally_connectable)] : [],
    content_security_policy: m.content_security_policy ? [JSON.stringify(m.content_security_policy)] : [],
    other: ['sandbox', 'declarative_net_request', 'oauth2', 'incognito', 'chrome_url_overrides', 'chrome_settings_overrides', 'update_url']
      .filter((k) => m[k] !== undefined).map((k) => `${k}=${JSON.stringify(m[k])}`),
  };
}

export function permissionChanges(a: ManifestLike, b: ManifestLike): Array<{ field: string; added: string[]; removed: string[] }> {
  const x = securitySurface(a), y = securitySurface(b);
  const out: Array<{ field: string; added: string[]; removed: string[] }> = [];
  for (const k of Object.keys(y)) {
    const xs = x[k] ?? [], ys = y[k] ?? [];
    const added = ys.filter((v) => !xs.includes(v));
    const removed = xs.filter((v) => !ys.includes(v));
    if (added.length || removed.length) out.push({ field: k, added, removed });
  }
  return out;
}

export type LocalUpdateDecision =
  | { action: 'none' }
  | { action: 'reload'; from: string; to: string }
  | { action: 'hold'; from: string; to: string; reason: 'permissions' | 'different-key' | 'too-many-attempts'; changes?: Array<{ field: string; added: string[]; removed: string[] }> };

export const MAX_RELOAD_ATTEMPTS = 3;
export const ATTEMPT_WINDOW_MS = 60 * 60_000;

/**
 * Decide what to do when the manifest on disk differs from the running one.
 * - different key (would become another extension ID, losing data): never reload, tell the user.
 * - permission/security change: reload only if the user confirmed it (in the updater tool for this
 *   exact version, or in the panel); otherwise hold.
 * - bounded attempts so a folder that never takes effect can't cause a reload loop.
 */
export function decideLocalUpdate(
  running: ManifestLike,
  disk: ManifestLike | null,
  opts: { status?: UpdaterStatus | null; confirmedVersion?: string | null; attempts?: number[]; now: number },
): LocalUpdateDecision {
  if (!disk?.version || !running.version || disk.version === running.version) return { action: 'none' };
  const from = running.version, to = disk.version;
  if (disk.key !== running.key) return { action: 'hold', from, to, reason: 'different-key' };
  const recent = (opts.attempts ?? []).filter((t) => opts.now - t < ATTEMPT_WINDOW_MS);
  if (recent.length >= MAX_RELOAD_ATTEMPTS) return { action: 'hold', from, to, reason: 'too-many-attempts' };
  const changes = permissionChanges(running, disk);
  // Only additions need consent; a pure removal (e.g. rolling back) narrows access.
  if (changes.some((c) => c.added.length)) {
    const s = opts.status;
    const toolConfirmed = !!s?.permissionsConfirmed && s.installed === to && (s.result === 'updated' || s.result === 'rolled-back');
    if (!toolConfirmed && opts.confirmedVersion !== to) return { action: 'hold', from, to, reason: 'permissions', changes };
  }
  return { action: 'reload', from, to };
}
