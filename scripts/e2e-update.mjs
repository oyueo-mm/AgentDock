// End-to-end test of the local updater against a REAL Chrome with the extension loaded from a folder
// (developer mode on, like a user's "Load unpacked" install). GitHub is replaced by a local mock
// server; packages are built from dist/ with synthetic versions. Only synthetic data is used.
import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { sha256, treeHash } from '../tools/updater/lib.mjs';
import { makeZip } from '../tools/updater/zip-writer.mjs';

const ID = 'nhpklcbloldfeobacdhhokdiokoolfce';
const TOOL = path.resolve('tools/updater/agentdock-update.mjs');
const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const root = await mkdtemp(path.join(tmpdir(), 'ad-upd-'));
const HOME = path.join(root, 'home');
const EXT = path.join(root, 'AgentDock-ext');
const FAKE_GH = path.resolve('tests/fixtures/fake-gh.mjs');
const fixture = await readFile('tests/fixtures/claude-code-fake.html', 'utf8');

// ---------- packages ----------
function listDir(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listDir(p, base) : [{ path: path.relative(base, p).split(path.sep).join('/'), data: fs.readFileSync(p) }];
  });
}
const distFiles = listDir(path.resolve('dist'));
function pkg(version, edit = (m) => m) {
  return distFiles.map((f) => {
    if (f.path !== 'manifest.json') return f;
    const m = edit({ ...JSON.parse(f.data.toString('utf8')), version });
    return { path: f.path, data: Buffer.from(JSON.stringify(m, null, 2)) };
  });
}
const zipOf = (files) => Buffer.from(makeZip(files.map((f) => ({ name: f.path, data: f.data }))));

// ---------- mock GitHub ----------
let releases = [];
const blobs = new Map();
const attestations = new Map();
function publish(version, files, { badSum = false, raw, att = {} } = {}) {
  const name = `agentdock-${version}.zip`;
  const zip = raw ?? zipOf(files);
  blobs.set(name, zip);
  if (att !== null) attestations.set(sha256(zip), { attestations: [{ bundle: { fakeFor: sha256(zip), ...att } }] });
  const sum = badSum ? sha256(Buffer.from('other')) : sha256(zip);
  blobs.set(`SHA256SUMS-${version}`, Buffer.from(`${sum}  ${name}\n`));
  releases = [{
    tag_name: `v${version}`, draft: false, prerelease: true, html_url: `${base}/r/${version}`,
    assets: [
      { name, browser_download_url: `${base}/dl/${name}`, digest: badSum ? undefined : `sha256:${sha256(zip)}` },
      { name: 'SHA256SUMS', browser_download_url: `${base}/dl/SHA256SUMS-${version}` },
    ],
  }, ...releases];
}
const server = http.createServer((req, res) => {
  if (req.url === '/releases') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(releases)); }
  const am = /^\/repos\/oyueo-mm\/AgentDock\/attestations\/sha256:([0-9a-f]{64})$/.exec(req.url);
  if (am) {
    const body = attestations.get(am[1]);
    res.statusCode = body ? 200 : 404;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(body ?? { message: 'Not Found' }));
  }
  const b = blobs.get(decodeURIComponent(req.url.replace('/dl/', '')));
  if (!b) { res.statusCode = 404; return res.end(); }
  res.end(b);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

function tool(args, { input, fail, env: extra = {} } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, AGENTDOCK_HOME: HOME, AGENTDOCK_UPDATER_TEST: '1', AGENTDOCK_UPDATER_GH: FAKE_GH, GH_TOKEN: 'must-not-be-passed', AGENTDOCK_UPDATER_TEST_FAIL: fail ?? '', ...extra };
    const child = execFile(process.execPath, [TOOL, ...args, '--dir', EXT, '--api', `${base}/releases`], { env }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code ?? 1 : 0, out: `${stdout}${stderr}` }));
    child.stdin.end(input ?? '');
  });
}
const extTree = () => treeHash(listDir(EXT).filter((f) => f.path !== 'updater-status.json'));
const diskVersion = () => JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')).version;

const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push(`ok   ${name} (${Date.now() - t0}ms)`); }
  catch (e) { results.push(`FAIL ${name}: ${e.message}`); }
}
async function waitFor(desc, fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${desc}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

// ---------- 1. first install ----------
publish('50.0.0', pkg('50.0.0'));
await step('install: downloads, verifies and writes the extension folder', async () => {
  const r = await tool(['install']);
  assert.equal(r.code, 0, r.out);
  assert.equal(diskVersion(), '50.0.0');
  assert.match(r.out, /SHA-256/);
});

// Chrome profile with developer mode on (as for any "Load unpacked" user).
const profile = path.join(root, 'profile');
fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath, headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox'],
});
await ctx.route('https://claude.ai/**', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixture }));
await ctx.route('https://api.github.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
const panelUrl = `chrome-extension://${ID}/sidepanel/sidepanel.html`;
/** A fresh extension page (survives reloads, unlike a held ServiceWorker handle). */
async function ext(fn, arg) {
  const p = await ctx.newPage();
  try { await p.goto(panelUrl); return await p.evaluate(fn, arg); } finally { await p.close().catch(() => {}); }
}
const runningVersion = () => ext(() => chrome.runtime.getManifest().version);
/** Ask the extension to look at its folder now (the alarm does the same every minute). */
const nudge = () => ext(() => chrome.runtime.sendMessage({ type: 'panel:local-update' }).catch(() => null)).catch(() => null);

await step('extension runs the installed version', async () => assert.equal(await waitFor('running', runningVersion), '50.0.0'));

// Synthetic user data that must survive every update.
const SEED = { settings: { minWorkingMsForCompletion: 1234, skipWhenViewing: false }, queue: [{ id: 'qseed', targetKey: 'claude-code-web:/code/project/chan_FAKE', text: '합성 지시문', createdAt: 1, updatedAt: 1, images: 1 }], links: { 'claude-code-web:/code/project/chan_FAKE': { github: 'https://github.com/example/fake', custom: [] } } };
await ext((seed) => chrome.storage.local.set(seed), SEED);
await ext(() => new Promise((res) => {
  const r = indexedDB.open('agentdock-snap', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('images');
  r.onsuccess = () => { const t = r.result.transaction('images', 'readwrite'); t.objectStore('images').put({ blobs: [new Blob(['png'], { type: 'image/png' })], at: Date.now() }, 'qseed'); t.oncomplete = () => { r.result.close(); res(); }; };
}));
const tab = await ctx.newPage();
await tab.goto('https://claude.ai/code/session_upd1');
const dataKept = async () => {
  const d = await ext(() => chrome.storage.local.get(['settings', 'queue', 'links']));
  assert.equal(d.settings.minWorkingMsForCompletion, 1234, 'settings kept');
  assert.equal(d.queue[0]?.text, '합성 지시문', 'queue kept');
  assert.equal(d.links['claude-code-web:/code/project/chan_FAKE'].github, 'https://github.com/example/fake', 'links kept');
  const imgs = await ext(() => new Promise((res) => {
    const r = indexedDB.open('agentdock-snap');
    r.onsuccess = () => { const g = r.result.transaction('images').objectStore('images').get('qseed'); g.onsuccess = () => { res(g.result?.blobs?.length ?? 0); r.result.close(); }; };
  }));
  assert.equal(imgs, 1, 'SnapPrompt image kept');
};
const sessionSeen = async () => (await ext(() => chrome.storage.local.get('state'))).state?.sessions?.['claude-code-web:session_upd1'];

// ---------- 2. normal update ----------
publish('50.1.0', pkg('50.1.0'));
await step('update: verify → backup → swap; extension reloads itself; data and open tab kept', async () => {
  const r = await tool(['update']);
  assert.equal(r.code, 0, r.out);
  assert.equal(diskVersion(), '50.1.0');
  assert.equal(fs.readdirSync(path.join(HOME, 'backups')).filter((d) => d.startsWith('50.0.0-')).length, 1, 'backup made');
  await nudge();
  await waitFor('reloaded to 50.1.0', async () => (await runningVersion()) === '50.1.0');
  await dataKept();
  const lu = (await ext(() => chrome.storage.local.get('localUpdate'))).localUpdate;
  assert.deepEqual([lu.last?.from, lu.last?.to], ['50.0.0', '50.1.0']);
  // The already-open Claude tab is re-attached (content scripts re-injected on update).
  await tab.evaluate(() => window.fake.working(true));
  await waitFor('tab reports after update', async () => (await sessionSeen())?.state === 'working');
});
await step('up to date: no change', async () => {
  const before = extTree();
  const r = await tool(['update']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /최신 버전/);
  assert.equal(extTree(), before);
});

// ---------- 3. integrity / package failures leave everything untouched ----------
await step('tampered download (checksum mismatch) is refused, folder unchanged', async () => {
  const before = extTree();
  publish('50.2.0', pkg('50.2.0'), { badSum: true });
  const r = await tool(['update']);
  assert.equal(r.code, 4, r.out);
  assert.match(r.out, /무결성 검증 실패/);
  assert.equal(extTree(), before);
  const st = JSON.parse(fs.readFileSync(path.join(EXT, 'updater-status.json'), 'utf8'));
  assert.equal(st.result, 'failed');
});
await step('provenance: missing, rejected, wrong repository, wrong tag, no gh, old gh → never installed', async () => {
  const before = extTree();
  const cases = [
    ['50.3.0', { att: null }, {}, /증명이 GitHub에 없습니다/],
    ['50.3.1', { att: { reject: true } }, {}, /출처 증명 검증 실패/],
    ['50.3.2', { att: { repo: 'https://github.com/evil/AgentDock' } }, {}, /다른 저장소/],
    ['50.3.3', { att: { ref: 'refs/heads/feature' } }, {}, /허용되지 않은 브랜치/],
    ['50.3.4', {}, { AGENTDOCK_UPDATER_GH: path.join(root, 'no-such-gh.mjs') }, /gh가 없습니다/],
    ['50.3.5', {}, { FAKE_GH_VERSION: '2.40.0' }, /너무 오래되었습니다/],
  ];
  try {
    for (const [v, opts, env, re] of cases) {
      publish(v, pkg(v), opts);
      const r = await tool(['update', '--non-interactive'], { env });
      assert.equal(r.code, 4, `${v}: ${r.out}`);
      assert.match(r.out, re, `${v}: ${r.out}`);
      assert.equal(extTree(), before, v);
    }
    // `verify` checks the latest release without installing anything.
    publish('50.3.6', pkg('50.3.6'), { att: { ref: 'refs/tags/v50.3.6' } });
    const r = await tool(['verify']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /출처 증명 확인 \(refs\/tags\/v50\.3\.6\)/);
    assert.equal(extTree(), before);
  } finally {
    releases = releases.filter((x) => !x.tag_name.startsWith('v50.3.')); // later steps publish lower versions
  }
});
await step('zip with a path escaping the folder is refused', async () => {
  const before = extTree();
  publish('50.2.1', null, { raw: Buffer.from(makeZip([...pkg('50.2.1').map((f) => ({ name: f.path, data: f.data })), { name: '../escape.js', data: Buffer.from('x') }])) });
  const r = await tool(['update']);
  assert.equal(r.code, 4, r.out);
  assert.equal(extTree(), before);
  assert.ok(!fs.existsSync(path.join(root, 'escape.js')));
});
await step('package with another extension key is refused (data would be lost)', async () => {
  const before = extTree();
  publish('50.2.2', pkg('50.2.2', (m) => ({ ...m, key: 'AAAA' + m.key.slice(4) })));
  const r = await tool(['update']);
  assert.equal(r.code, 4, r.out);
  assert.match(r.out, /key/);
  assert.equal(extTree(), before);
});
await step('failure during the swap rolls back to the exact previous files', async () => {
  const before = extTree();
  publish('50.2.3', pkg('50.2.3'));
  const backupsBefore = fs.readdirSync(path.join(HOME, 'backups')).sort();
  // folder rename path, and the in-place path used when Windows keeps the folder busy
  for (const point of ['swap', 'verify', 'rename+swap', 'rename+verify']) {
    const r = await tool(['update'], { fail: point });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /이전 버전으로 롤백함/);
    assert.equal(extTree(), before, `rolled back after ${point}`);
  }
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'backups')).sort(), backupsBefore, 'failed attempts leave no extra backups');
  assert.ok(!fs.readdirSync(root).some((d) => /\.(staging|prev)-/.test(d)), 'no leftover staging folders');
  assert.equal(await runningVersion(), '50.1.0', 'extension untouched');
});

await step('in-place update (folder busy) installs the new files completely', async () => {
  const r = await tool(['update'], { fail: 'rename' });
  assert.equal(r.code, 0, r.out);
  assert.equal(diskVersion(), '50.2.3');
  assert.equal(extTree(), treeHash(pkg('50.2.3')));
  await nudge();
  await waitFor('reloaded to 50.2.3', async () => (await runningVersion()) === '50.2.3');
  await dataKept();
  const versions = fs.readdirSync(path.join(HOME, 'backups')).map((d) => d.slice(0, d.lastIndexOf('-')));
  assert.equal(new Set(versions).size, versions.length, 'one backup per version');
});
// ---------- 4. permission / security changes need the user ----------
const wider = (v) => pkg(v, (m) => ({ ...m, permissions: [...m.permissions, 'tabs'] }));
await step('permission change: scheduled run holds it; panel tells the user', async () => {
  const before = extTree();
  publish('50.3.0', wider('50.3.0'));
  const r = await tool(['update', '--non-interactive']);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /permissions: 추가 tabs/);
  assert.equal(extTree(), before);
  const p = await ctx.newPage();
  await p.goto(panelUrl);
  // The panel first renders the stored state, then the fresh folder check; wait for the latter.
  await p.waitForFunction(() => /권한 변경 확인 필요/.test(document.getElementById('luTitle')?.textContent ?? ''), null, { timeout: 10_000 });
  assert.equal(await p.isHidden('#localUpdate'), false);
  await p.close();
});
await step('permission change: answering no keeps the old version', async () => {
  const before = extTree();
  const r = await tool(['update'], { input: 'no\n' });
  assert.equal(r.code, 3, r.out);
  assert.equal(extTree(), before);
});
await step('permission change: user says yes → installed and applied', async () => {
  const r = await tool(['update'], { input: 'yes\n' });
  assert.equal(r.code, 0, r.out);
  await nudge();
  await waitFor('reloaded to 50.3.0', async () => (await runningVersion()) === '50.3.0');
  await dataKept();
});
await step('files replaced by hand with wider permissions: extension holds until confirmed in the panel', async () => {
  const files = pkg('50.4.0', (m) => ({ ...m, permissions: [...m.permissions, 'tabs'], host_permissions: [...m.host_permissions, 'https://example.com/*'] }));
  for (const f of files) fs.writeFileSync(path.join(EXT, ...f.path.split('/')), f.data);
  await nudge();
  const p = await ctx.newPage();
  await p.goto(panelUrl);
  await p.waitForSelector('#luConfirm:not([hidden])');
  await p.waitForFunction(() => /example\.com/.test(document.getElementById('luBody')?.textContent ?? ''), null, { timeout: 10_000 });
  assert.equal(await runningVersion(), '50.3.0', 'not applied without consent');
  await p.click('#luConfirm').catch(() => {}); // the page closes when the extension reloads
  await waitFor('reloaded to 50.4.0', async () => (await runningVersion()) === '50.4.0');
  await dataKept();
});
await step('files with a different key are never applied', async () => {
  const saved = fs.readFileSync(path.join(EXT, 'manifest.json'));
  const m = JSON.parse(saved.toString('utf8'));
  fs.writeFileSync(path.join(EXT, 'manifest.json'), JSON.stringify({ ...m, version: '50.9.0', key: 'AAAA' + m.key.slice(4) }));
  await nudge();
  const lu = (await ext(() => chrome.storage.local.get('localUpdate'))).localUpdate;
  assert.equal(lu.pending?.reason, 'different-key');
  assert.equal(await runningVersion(), '50.4.0');
  fs.writeFileSync(path.join(EXT, 'manifest.json'), saved);
  await nudge();
});

// ---------- 5. rollback ----------
await step('rollback restores the last backup; extension follows; data kept', async () => {
  const r = await tool(['rollback']);
  assert.equal(r.code, 0, r.out);
  assert.equal(diskVersion(), '50.2.3');
  await nudge();
  await waitFor('rolled back to 50.2.3', async () => (await runningVersion()) === '50.2.3');
  await dataKept();
});
await step('rolled-back version is skipped by later (scheduled) updates until allowed', async () => {
  publish('50.4.0', pkg('50.4.0', (m) => ({ ...m, permissions: [...m.permissions, 'tabs'], host_permissions: [...m.host_permissions, 'https://example.com/*'] })));
  const before = extTree();
  const r = await tool(['update', '--non-interactive']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /건너뜁니다/);
  assert.equal(extTree(), before);
  // --allow takes it off the skip list and keeps that, even when the run then stops for the permission prompt.
  const r2 = await tool(['update', '--allow', '50.4.0'], { input: 'no\n' });
  assert.equal(r2.code, 3, r2.out);
  const r3 = await tool(['update'], { input: 'no\n' });
  assert.equal(r3.code, 3, r3.out);
  assert.doesNotMatch(r3.out, /건너뜁니다/);
  assert.equal(extTree(), before);
});
await step('concurrent runs are refused by the lock', async () => {
  fs.writeFileSync(path.join(HOME, 'update.lock'), JSON.stringify({ pid: 1, at: Date.now() }));
  const r = await tool(['update']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /진행 중/);
  fs.rmSync(path.join(HOME, 'update.lock'));
});

// ---------- 6. first-time setup (what setup.cmd runs after checking Node) ----------
await step('setup: fresh machine → installs to the default folder, copies the path, opens the extensions page, schedules on yes', async () => {
  const home2 = path.join(root, 'home2');
  const run = (input) => new Promise((resolve) => {
    const env = { ...process.env, AGENTDOCK_HOME: home2, AGENTDOCK_UPDATER_TEST: '1', AGENTDOCK_UPDATER_GH: FAKE_GH, GH_TOKEN: 'must-not-be-passed' };
    const c = execFile(process.execPath, [TOOL, 'setup', '--api', `${base}/releases`], { env }, (err, stdout) => resolve({ code: err ? err.code ?? 1 : 0, out: stdout }));
    c.stdin.end(input);
  });
  const r = await run('\nyes\n');
  assert.equal(r.code, 0, r.out);
  const ext2 = path.join(home2, 'extension');
  assert.equal(JSON.parse(fs.readFileSync(path.join(ext2, 'manifest.json'), 'utf8')).name, 'AgentDock');
  assert.match(r.out, /\[test\] clip/);
  assert.match(r.out, /chrome:\/\/extensions/);
  assert.match(r.out, /\[test\] schtasks .*AgentDock Update.*(node[^"]*"|node) "[^"]*agentdock-update\.mjs" update --non-interactive/);
  assert.doesNotMatch(r.out, /\[test\] schtasks .*\.cmd/);
  assert.ok(fs.existsSync(path.join(home2, 'tool', 'agentdock-update.mjs')), 'tool copied to a stable place');
  // Running it again finds the install by itself, does not ask for a folder, and says it is up to date.
  const again = await run('no\n');
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /최신 버전/);
  assert.doesNotMatch(again.out, /경로를 붙여넣고/);
  assert.doesNotMatch(again.out, /\[test\] schtasks/);
});
await step('setup: an existing unpacked folder is adopted (data stays with the same folder)', async () => {
  const home3 = path.join(root, 'home3');
  const old = path.join(root, 'old-unzipped');
  fs.cpSync(EXT, old, { recursive: true });
  const env = { ...process.env, AGENTDOCK_HOME: home3, AGENTDOCK_UPDATER_TEST: '1', AGENTDOCK_UPDATER_GH: FAKE_GH, GH_TOKEN: 'must-not-be-passed' };
  const r = await new Promise((resolve) => {
    const c = execFile(process.execPath, [TOOL, 'setup', '--api', `${base}/releases`], { env }, (err, stdout) => resolve({ code: err ? err.code ?? 1 : 0, out: stdout }));
    c.stdin.end(`${old}\nno\n`);
  });
  assert.ok([0, 3].includes(r.code), r.out);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home3, 'updater.json'), 'utf8')).extensionDir, old);
  assert.ok(!fs.existsSync(path.join(home3, 'extension')), 'no second copy installed');
});

await ctx.close();
server.close();
console.log(results.join('\n'));
const failed = results.filter((l) => l.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
