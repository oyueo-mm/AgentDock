// AgentDock local updater — pure helpers (no I/O side effects beyond what callers pass in).
// Zero dependencies so it runs on any Node >= 18 without npm install.
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

export const REPO = 'oyueo-mm/AgentDock';
export const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=20`;
/** Downloads must come from these origins (GitHub release asset + its CDN redirect). */
export const DOWNLOAD_ORIGINS = ['https://github.com', 'https://objects.githubusercontent.com', 'https://release-assets.githubusercontent.com'];
export const LIMITS = { zipBytes: 20 * 1024 * 1024, unpackedBytes: 60 * 1024 * 1024, entries: 2000 };

// ---------- versions ----------

const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  return m ? m.slice(1).map(Number) : null;
}

export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) throw new Error(`bad version: ${a} / ${b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/**
 * Latest stable release: not a draft, tag exactly vX.Y.Z (no -rc/-beta suffix), with the zip asset.
 * GitHub's "pre-release" flag is accepted because every release before 1.0 carries it.
 */
export function pickStableRelease(releases) {
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft) continue;
    const m = STABLE_TAG.exec(r.tag_name ?? '');
    if (!m) continue;
    const version = m.slice(1).join('.');
    const zip = (r.assets ?? []).find((a) => a.name === `agentdock-${version}.zip`);
    if (!zip) continue;
    const sums = (r.assets ?? []).find((a) => a.name === 'SHA256SUMS');
    if (!best || compareVersions(version, best.version) > 0) best = { version, tag: r.tag_name, url: r.html_url, zip, sums };
  }
  return best;
}

// ---------- integrity ----------

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** "hex  name" lines (sha256sum format). */
export function parseSums(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m) out.set(m[2], m[1]);
  }
  return out;
}

/**
 * Every available source must agree, and at least one must exist.
 * sources: { digest?: 'sha256:<hex>', sums?: Map }  name: asset name.
 */
export function verifyDigest(buf, name, { digest, sums }) {
  const actual = sha256(buf);
  const expected = [];
  if (typeof digest === 'string' && digest.startsWith('sha256:')) expected.push(['GitHub digest', digest.slice(7).toLowerCase()]);
  if (sums) {
    const s = sums.get(name);
    if (!s) return { ok: false, reason: `SHA256SUMS에 ${name} 항목이 없습니다` };
    expected.push(['SHA256SUMS', s]);
  }
  if (!expected.length) return { ok: false, reason: '검증할 체크섬이 없습니다 (GitHub digest·SHA256SUMS 모두 없음)' };
  for (const [src, hex] of expected) if (hex !== actual) return { ok: false, reason: `${src} 불일치` };
  return { ok: true, sha256: actual, sources: expected.map(([s]) => s) };
}

// ---------- zip (stored / deflate only) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Relative, forward-slash path with no traversal, drive, or absolute component. */
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Relative, forward-slash path that is safe on Windows too: no traversal, drive, absolute path,
 * alternate data stream (':'), reserved device name, or segment ending in a dot/space.
 */
export function safeEntryPath(name) {
  if (typeof name !== 'string' || !name || name.length > 300) return null;
  if (/[\\\0:<>"|?*\x01-\x1f]/.test(name) || name.startsWith('/')) return null;
  const parts = name.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..' || /[. ]$/.test(p) || WIN_RESERVED.test(p)) return null;
  }
  return name;
}

/** Returns [{ path, data }] for files (directories skipped). Throws on anything unsafe or corrupt. */
export function readZip(buf) {
  if (buf.length > LIMITS.zipBytes) throw new Error('zip too large');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip (no end record)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > LIMITS.entries) throw new Error('too many entries');
  const files = [];
  let total = 0;
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (flags & 1) throw new Error('encrypted entry');
    if (name.endsWith('/')) continue;
    // Unix symlink (S_IFLNK) entries are refused.
    if (((extAttr >>> 16) & 0o170000) === 0o120000) throw new Error(`symlink entry: ${name}`);
    const path = safeEntryPath(name);
    if (!path) throw new Error(`unsafe path: ${name}`);
    if (seen.has(path.toLowerCase())) throw new Error(`duplicate path: ${name}`);
    seen.add(path.toLowerCase());
    total += usize;
    if (total > LIMITS.unpackedBytes) throw new Error('unpacked size too large');
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('bad local header');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: usize + 1 });
    else throw new Error(`unsupported compression ${method}`);
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`corrupt entry: ${name}`);
    files.push({ path, data });
  }
  return files;
}

// ---------- manifest / permission policy ----------

const list = (x) => (Array.isArray(x) ? x.map(String) : []);

/** Everything that changes what the extension may access or how it is sandboxed. */
export function securitySurface(m) {
  return {
    permissions: list(m.permissions),
    optional_permissions: list(m.optional_permissions),
    host_permissions: list(m.host_permissions),
    optional_host_permissions: list(m.optional_host_permissions),
    content_script_matches: (m.content_scripts ?? []).flatMap((c) => list(c.matches)),
    // Where/how scripts run (not which files: renaming a bundle is not a permission change).
    content_script_scope: (m.content_scripts ?? []).map((c) => JSON.stringify({
      matches: list(c.matches), exclude_matches: list(c.exclude_matches), include_globs: list(c.include_globs),
      world: c.world ?? 'ISOLATED', all_frames: !!c.all_frames, match_about_blank: !!c.match_about_blank, match_origin_as_fallback: !!c.match_origin_as_fallback,
    })),
    web_accessible_matches: (m.web_accessible_resources ?? []).flatMap((w) => list(w.matches)),
    web_accessible_resources: (m.web_accessible_resources ?? []).flatMap((w) => list(w.resources)),
    web_accessible_access: (m.web_accessible_resources ?? []).map((w) => JSON.stringify({ extension_ids: list(w.extension_ids), use_dynamic_url: !!w.use_dynamic_url })),
    externally_connectable: m.externally_connectable ? JSON.stringify(m.externally_connectable) : '',
    content_security_policy: m.content_security_policy ? JSON.stringify(m.content_security_policy) : '',
    other: ['sandbox', 'declarative_net_request', 'oauth2', 'incognito', 'chrome_url_overrides', 'chrome_settings_overrides', 'update_url']
      .filter((k) => m[k] !== undefined).map((k) => `${k}=${JSON.stringify(m[k])}`),
  };
}

/** Added/removed entries per field. `changed` is true for any difference (both directions are shown). */
export function permissionDiff(oldM, newM) {
  const a = securitySurface(oldM), b = securitySurface(newM);
  const fields = [];
  for (const k of Object.keys(b)) {
    const ov = Array.isArray(a[k]) ? a[k] : a[k] ? [a[k]] : [];
    const nv = Array.isArray(b[k]) ? b[k] : b[k] ? [b[k]] : [];
    const added = nv.filter((x) => !ov.includes(x));
    const removed = ov.filter((x) => !nv.includes(x));
    if (added.length || removed.length) fields.push({ field: k, added, removed });
  }
  return { changed: fields.length > 0, expanded: fields.some((f) => f.added.length > 0), fields };
}

/** The new package must be the same extension (same key → same ID → chrome.storage data kept). */
export function validateManifest(newM, { expectVersion, installed }) {
  const errs = [];
  if (!newM || typeof newM !== 'object') return ['manifest.json을 읽을 수 없습니다'];
  if (newM.manifest_version !== 3) errs.push('manifest_version이 3이 아닙니다');
  if (newM.name !== 'AgentDock') errs.push('이름이 AgentDock이 아닙니다');
  if (expectVersion && newM.version !== expectVersion) errs.push(`버전 불일치: 태그 ${expectVersion}, manifest ${newM.version}`);
  if (!newM.key) errs.push('manifest key가 없습니다 (확장 ID가 바뀌어 데이터가 유지되지 않음)');
  if (installed?.key && newM.key !== installed.key) errs.push('manifest key가 설치본과 다릅니다 (다른 확장 ID)');
  if (!newM.background?.service_worker) errs.push('service worker가 없습니다');
  return errs;
}

/** Stable fingerprint of a file set: sorted "path:sha256" lines. */
export function treeHash(files) {
  return sha256(Buffer.from(files.map((f) => `${f.path}:${sha256(f.data)}`).sort().join('\n')));
}

// ---------- build provenance (user-approved 2026-12-15) ----------
// Each release zip carries a GitHub artifact attestation (Sigstore, keyless) made by release.yml.
// The bundle is read from GitHub's public attestations API (no token) and checked with GitHub's own
// verifier (`gh attestation verify --bundle`); the result must also name exactly this repository,
// this workflow, a GitHub-hosted runner and main or the release tag. Anything else = not installed.
export const PROVENANCE = {
  repoUri: `https://github.com/${REPO}`,
  /** GitHub's numeric id: a deleted and re-created repository of the same name gets a new one. */
  repoId: '1494239090',
  workflowPath: '.github/workflows/release.yml',
  signerWorkflow: `${REPO}/.github/workflows/release.yml`,
  issuer: 'https://token.actions.githubusercontent.com',
  minGh: '2.60.0',
};
export const attestationsUrl = (hex, api = 'https://api.github.com') => `${api}/repos/${REPO}/attestations/sha256:${hex}`;

/** Bundles from the attestations API response (at most 10; unknown shapes give none). */
export function bundlesFrom(body) {
  const list = body && typeof body === 'object' && Array.isArray(body.attestations) ? body.attestations : [];
  return list.filter((a) => a && typeof a === 'object' && (a.repository_id === undefined || String(a.repository_id) === PROVENANCE.repoId)).map((a) => a.bundle).filter((b) => b && typeof b === 'object').slice(0, 10);
}

/** gh's version line → whether it is new enough for offline bundle verification with our flags. */
export function ghVersionOk(text) {
  const m = /gh version (\d+)\.(\d+)\.(\d+)/.exec(String(text));
  return !!m && compareVersions(`${m[1]}.${m[2]}.${m[3]}`, PROVENANCE.minGh) >= 0;
}

const lc = (x) => (typeof x === 'string' ? x.toLowerCase() : '');

/**
 * Checks `gh attestation verify --format json` output for one zip: some result must cover this
 * exact SHA-256 and come from this repository's release workflow on a GitHub-hosted runner,
 * built from main or from this version's tag.
 */
export function checkProvenance(results, { sha256: hex, version }) {
  if (!Array.isArray(results) || !results.length) return { ok: false, reason: '검증 결과가 비어 있습니다' };
  const why = new Set();
  for (const r of results) {
    const vr = r && r.verificationResult;
    const cert = vr && vr.signature && vr.signature.certificate;
    const subjects = vr && vr.statement && Array.isArray(vr.statement.subject) ? vr.statement.subject : [];
    if (!cert) { why.add('인증서 정보 없음'); continue; }
    if (!subjects.some((s) => s && s.digest && lc(s.digest.sha256) === hex)) { why.add('파일 해시가 증명과 다름'); continue; }
    if (lc(cert.sourceRepositoryURI) !== lc(PROVENANCE.repoUri)) { why.add(`다른 저장소(${String(cert.sourceRepositoryURI).slice(0, 80)})`); continue; }
    if (String(cert.sourceRepositoryIdentifier) !== PROVENANCE.repoId) { why.add('저장소 id가 다름'); continue; }
    // Owner/repo are case-insensitive on GitHub; the workflow path is not.
    const signer = typeof cert.buildSignerURI === 'string' ? cert.buildSignerURI : '';
    if (!lc(signer).startsWith(`${lc(PROVENANCE.repoUri)}/`) || !signer.slice(PROVENANCE.repoUri.length).startsWith(`/${PROVENANCE.workflowPath}@`)) { why.add('다른 워크플로'); continue; }
    if (cert.issuer !== PROVENANCE.issuer) { why.add('발급자가 GitHub Actions가 아님'); continue; }
    if (cert.runnerEnvironment !== 'github-hosted') { why.add('GitHub 호스트 실행기가 아님'); continue; }
    if (![`refs/heads/main`, `refs/tags/v${version}`].includes(cert.sourceRepositoryRef)) { why.add(`허용되지 않은 브랜치/태그(${String(cert.sourceRepositoryRef).slice(0, 60)})`); continue; }
    return { ok: true, ref: cert.sourceRepositoryRef, run: typeof cert.runInvocationURI === 'string' ? cert.runInvocationURI.slice(0, 200) : undefined };
  }
  return { ok: false, reason: [...why].join(', ') || '일치하는 증명 없음' };
}
