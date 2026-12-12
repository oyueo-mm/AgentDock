/** Minimal semver compare for "x.y.z" (optional leading "v", pre-release suffix sorts lower). */
export function parseVersion(v: string): [number, number, number, string] | null {
  const m = v.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''];
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number);
  if (pa[3] === pb[3]) return 0;
  if (!pa[3]) return 1; // release > pre-release
  if (!pb[3]) return -1;
  return pa[3] < pb[3] ? -1 : 1;
}

export interface ReleaseInfo {
  version: string;
  url: string;
  zipUrl: string | null;
  publishedAt: string;
}

/** Pick the newest non-draft release from the GitHub list payload. Only whitelisted fields are read. */
export function pickLatest(payload: unknown): ReleaseInfo | null {
  if (!Array.isArray(payload)) return null;
  let best: ReleaseInfo | null = null;
  for (const r of payload as Array<Record<string, unknown>>) {
    if (r.draft === true || typeof r.tag_name !== 'string' || !parseVersion(r.tag_name)) continue;
    const htmlUrl = typeof r.html_url === 'string' && r.html_url.startsWith('https://github.com/oyueo-mm/AgentDock/releases/') ? r.html_url : null;
    if (!htmlUrl) continue;
    const assets = Array.isArray(r.assets) ? (r.assets as Array<Record<string, unknown>>) : [];
    const zip = assets.find((a) => typeof a.name === 'string' && /^agentdock-.*\.zip$/.test(a.name) && typeof a.browser_download_url === 'string');
    const zipUrl = zip && String(zip.browser_download_url).startsWith('https://github.com/oyueo-mm/AgentDock/releases/download/') ? String(zip.browser_download_url) : null;
    const info: ReleaseInfo = { version: r.tag_name.replace(/^v/i, ''), url: htmlUrl, zipUrl, publishedAt: String(r.published_at ?? '') };
    if (!best || compareVersions(info.version, best.version) > 0) best = info;
  }
  return best;
}
