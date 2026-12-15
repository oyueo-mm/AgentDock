import {
  attestationsUrl, bundlesFrom, checkProvenance, ghVersionOk,
  compareVersions, parseSums, permissionDiff, pickStableRelease, readZip, safeEntryPath, sha256,
  validateManifest, verifyDigest,
} from '../../tools/updater/lib.mjs';
import { makeZip } from '../../tools/updater/zip-writer.mjs';
import { decideLocalUpdate, permissionChanges } from '../../src/core/local-update';

const zipB = (e: Parameters<typeof makeZip>[0]) => makeZip(e) as never;
const B = (t: string) => new TextEncoder().encode(t);

const asset = (v: string) => ({ name: `agentdock-${v}.zip`, browser_download_url: `https://github.com/x/${v}.zip` });

describe('updater: releases', () => {
  it('picks the newest stable vX.Y.Z with its zip, ignoring drafts and suffixed tags', () => {
    const r = pickStableRelease([
      { tag_name: 'v0.9.0-rc1', assets: [asset('0.9.0-rc1')] },
      { tag_name: 'v0.10.0', draft: true, assets: [asset('0.10.0')] },
      { tag_name: 'v0.8.0', prerelease: true, assets: [asset('0.8.0'), { name: 'SHA256SUMS', browser_download_url: 'u' }] },
      { tag_name: 'v0.8.1', assets: [] },
      { tag_name: 'v0.7.0', assets: [asset('0.7.0')] },
    ]);
    expect(r?.version).toBe('0.8.0');
    expect(r?.sums?.name).toBe('SHA256SUMS');
    expect(pickStableRelease('nope')).toBeNull();
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
  });
});

describe('updater: integrity', () => {
  const buf = B('zip-bytes');
  const hex = sha256(buf);
  it('requires every available checksum to match, and at least one', () => {
    const sums = parseSums(`${hex}  a.zip\n`);
    expect(verifyDigest(buf, 'a.zip', { digest: `sha256:${hex}`, sums }).ok).toBe(true);
    expect(verifyDigest(buf, 'a.zip', { digest: `sha256:${'0'.repeat(64)}`, sums })).toEqual({ ok: false, reason: 'GitHub digest 불일치' });
    expect(verifyDigest(B('tampered'), 'a.zip', { sums }).ok).toBe(false);
    expect(verifyDigest(buf, 'b.zip', { sums }).ok).toBe(false);
    expect(verifyDigest(buf, 'a.zip', {}).ok).toBe(false);
  });
});

describe('updater: zip', () => {
  it('reads deflate and stored entries', () => {
    const files = readZip(zipB([{ name: 'manifest.json', data: B('{"a":1}') }, { name: 'x/y.js', data: B('1'), store: true }, { name: 'x/', data: B(''), store: true }]));
    expect(files.map((f) => f.path)).toEqual(['manifest.json', 'x/y.js']);
    expect(files[0]!.data.toString()).toBe('{"a":1}');
  });
  it('refuses traversal, absolute, drive, backslash, symlink, duplicate and corrupt entries', () => {
    for (const name of ['../evil.js', 'a/../../b', '/etc/x', 'C:/x', 'a\\b', './a', 'a:b', 'x/CON', 'nul.txt', 'COM1.js', 'manifest.json.', 'dir /x', 'a//b', 'a?b']) expect(safeEntryPath(name)).toBeNull();
    for (const name of ['manifest.json', 'background/sw.js', 'icons/icon128.png', 'console.js']) expect(safeEntryPath(name)).toBe(name);
    expect(() => readZip(zipB([{ name: '../evil.js', data: B('x') }]))).toThrow(/unsafe/);
    expect(() => readZip(zipB([{ name: 'link', data: B('/etc'), mode: 0o120777 }]))).toThrow(/symlink/);
    expect(() => readZip(zipB([{ name: 'A.js', data: B('1') }, { name: 'a.js', data: B('2') }]))).toThrow(/duplicate/);
    expect(() => readZip(zipB([{ name: 'a.js', data: B('1'), badCrc: true }]))).toThrow(/corrupt/);
    expect(() => readZip(makeZip([]).subarray(0, 10) as never)).toThrow();
  });
});

describe('updater: manifest policy', () => {
  const base = { manifest_version: 3, name: 'AgentDock', version: '0.8.0', key: 'K', background: { service_worker: 'sw.js' }, permissions: ['storage'], host_permissions: ['https://claude.ai/*'] };
  it('requires same key, matching version, MV3', () => {
    expect(validateManifest({ ...base, version: '0.9.0' }, { expectVersion: '0.9.0', installed: base })).toEqual([]);
    expect(validateManifest({ ...base, version: '0.9.0', key: 'OTHER' }, { expectVersion: '0.9.0', installed: base }).join()).toMatch(/key/);
    expect(validateManifest({ ...base }, { expectVersion: '0.9.0', installed: base }).join()).toMatch(/버전/);
    expect(validateManifest({ ...base, key: undefined }, { installed: null }).join()).toMatch(/key/);
  });
  it('detects any permission/security change; tool lib and extension core agree', () => {
    const wider = { ...base, permissions: ['storage', 'tabs'], host_permissions: ['https://claude.ai/*', 'https://example.com/*'] };
    const d = permissionDiff(base, wider);
    expect(d.expanded).toBe(true);
    expect(d.fields).toEqual(permissionChanges(base, wider));
    const narrower = permissionDiff(wider, base);
    expect(narrower.changed && !narrower.expanded).toBe(true);
    expect(permissionDiff(base, { ...base, content_security_policy: { extension_pages: "script-src 'self'" } }).changed).toBe(true);
    expect(permissionDiff(base, { ...base, version: '1.0.0' }).changed).toBe(false);
    const cs = (x: object) => ({ ...base, content_scripts: [{ matches: ['https://claude.ai/*'], js: ['a.js'], ...x }] });
    expect(permissionDiff(cs({}), cs({ js: ['b.js'] })).changed).toBe(false); // renamed bundle is not a permission change
    expect(permissionDiff(cs({}), cs({ world: 'MAIN' })).changed).toBe(true);
    expect(permissionDiff(cs({}), cs({ all_frames: true })).changed).toBe(true);
    for (const extra of [{ sandbox: { pages: ['s.html'] } }, { oauth2: { client_id: 'x' } }, { declarative_net_request: { rule_resources: [] } }, { web_accessible_resources: [{ resources: ['x.js'], matches: ['<all_urls>'] }] }]) {
      const d = permissionDiff(base, { ...base, ...extra });
      expect(d.expanded).toBe(true);
      expect(d.fields).toEqual(permissionChanges(base, { ...base, ...extra }));
    }
  });
});

describe('extension: local update decision', () => {
  const run = { version: '0.8.0', key: 'K', permissions: ['storage'] };
  const now = 1_000_000;
  it('reloads into a same-key version with unchanged permissions; nothing when equal', () => {
    expect(decideLocalUpdate(run, { ...run, version: '0.9.0' }, { now })).toEqual({ action: 'reload', from: '0.8.0', to: '0.9.0' });
    expect(decideLocalUpdate(run, { ...run, version: '0.7.0' }, { now }).action).toBe('reload'); // rollback
    expect(decideLocalUpdate(run, run, { now }).action).toBe('none');
    expect(decideLocalUpdate(run, null, { now }).action).toBe('none');
  });
  it('holds on a different key, added permissions without consent, and repeated attempts', () => {
    expect(decideLocalUpdate(run, { ...run, version: '0.9.0', key: 'X' }, { now })).toMatchObject({ action: 'hold', reason: 'different-key' });
    const wider = { ...run, version: '0.9.0', permissions: ['storage', 'tabs'] };
    expect(decideLocalUpdate(run, wider, { now })).toMatchObject({ action: 'hold', reason: 'permissions' });
    expect(decideLocalUpdate(run, wider, { now, status: { result: 'updated', installed: '0.9.0', permissionsConfirmed: true } }).action).toBe('reload');
    expect(decideLocalUpdate(run, wider, { now, status: { result: 'updated', installed: '0.9.1', permissionsConfirmed: true } }).action).toBe('hold');
    expect(decideLocalUpdate(run, wider, { now, confirmedVersion: '0.9.0' }).action).toBe('reload');
    // removing a permission needs no consent
    expect(decideLocalUpdate({ ...run, permissions: ['storage', 'tabs'] }, { ...run, version: '0.9.0' }, { now }).action).toBe('reload');
    expect(decideLocalUpdate(run, { ...run, version: '0.9.0' }, { now, attempts: [now - 1, now - 2, now - 3] })).toMatchObject({ action: 'hold', reason: 'too-many-attempts' });
    expect(decideLocalUpdate(run, { ...run, version: '0.9.0' }, { now, attempts: [now - 3_700_000, now - 3_800_000, now - 3_900_000] }).action).toBe('reload');
  });
});

describe('updater: build provenance', () => {
  const hex = 'a'.repeat(64);
  const cert = (o: Record<string, unknown> = {}) => ({
    issuer: 'https://token.actions.githubusercontent.com', runnerEnvironment: 'github-hosted',
    sourceRepositoryURI: 'https://github.com/oyueo-mm/AgentDock', sourceRepositoryRef: 'refs/heads/main', sourceRepositoryIdentifier: '1494239090',
    buildSignerURI: 'https://github.com/oyueo-mm/AgentDock/.github/workflows/release.yml@refs/heads/main', ...o,
  });
  const res = (c: object, digest = hex) => [{ verificationResult: { statement: { subject: [{ digest: { sha256: digest } }] }, signature: { certificate: c } } }];
  it('accepts only this repo, release workflow, GitHub-hosted runner, main or the version tag', () => {
    expect(checkProvenance(res(cert()), { sha256: hex, version: '1.2.3' })).toMatchObject({ ok: true, ref: 'refs/heads/main' });
    expect(checkProvenance(res(cert({ sourceRepositoryRef: 'refs/tags/v1.2.3' })), { sha256: hex, version: '1.2.3' }).ok).toBe(true);
    const bad: Array<[object, RegExp]> = [
      [cert({ sourceRepositoryRef: 'refs/tags/v9.9.9' }), /브랜치/],
      [cert({ sourceRepositoryURI: 'https://github.com/evil/AgentDock' }), /다른 저장소/],
      [cert({ buildSignerURI: 'https://github.com/oyueo-mm/AgentDock/.github/workflows/ci.yml@refs/heads/main' }), /다른 워크플로/],
      [cert({ buildSignerURI: 'https://github.com/oyueo-mm/AgentDock/.github/workflows/release.yml.evil@x' }), /다른 워크플로/],
      [cert({ runnerEnvironment: 'self-hosted' }), /호스트/],
      [cert({ sourceRepositoryIdentifier: '42' }), /id/],
      [cert({ buildSignerURI: 'https://github.com/oyueo-mm/AgentDock/.github/workflows/Release.yml@refs/heads/main' }), /다른 워크플로/],
      [cert({ issuer: 'https://accounts.example.com' }), /발급자/],
    ];
    for (const [c, re] of bad) expect(checkProvenance(res(c), { sha256: hex, version: '1.2.3' }).reason).toMatch(re);
    expect(checkProvenance(res(cert(), 'b'.repeat(64)), { sha256: hex, version: '1.2.3' }).reason).toMatch(/해시/);
    expect(checkProvenance([], { sha256: hex, version: '1.2.3' }).ok).toBe(false);
    expect(checkProvenance('x', { sha256: hex, version: '1.2.3' }).ok).toBe(false);
  });
  it('reads bundles from the public API shape and checks the gh version', () => {
    expect(bundlesFrom({ attestations: [{ bundle: { a: 1 } }, { bundle: null }, 5, { repository_id: 7, bundle: { b: 1 } }, { repository_id: 1494239090, bundle: { c: 1 } }] })).toEqual([{ a: 1 }, { c: 1 }]);
    expect(checkProvenance(res(cert({ buildSignerURI: 'https://github.com/OYUEO-MM/agentdock/.github/workflows/release.yml@refs/heads/main' })), { sha256: hex, version: '1.2.3' }).ok).toBe(true);
    expect(bundlesFrom(null)).toEqual([]);
    expect(attestationsUrl(hex)).toBe(`https://api.github.com/repos/oyueo-mm/AgentDock/attestations/sha256:${hex}`);
    expect(ghVersionOk('gh version 2.89.0 (2026-03-26)')).toBe(true);
    expect(ghVersionOk('gh version 2.45.0 (2024-03-04)')).toBe(false);
    expect(ghVersionOk('nope')).toBe(false);
  });
});
