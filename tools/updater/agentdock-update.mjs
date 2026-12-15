#!/usr/bin/env node
// AgentDock local updater. Usage: node agentdock-update.mjs <status|check|update|install|rollback> [options]
//   --dir <path>        the folder Chrome loads ("압축해제된 확장 프로그램 로드"); remembered after first use
//   --non-interactive   never prompt (scheduled runs): permission changes are held for the user
// It only talks to the public GitHub Releases of oyueo-mm/AgentDock (no token, no cookies), verifies
// the download (GitHub digest + SHA256SUMS), backs up the installed copy, swaps the files and rolls
// back on any failure. The running extension notices the new files and reloads itself; chrome.storage
// (settings, queue, history) is kept because the folder and the manifest key stay the same.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attestationsUrl, bundlesFrom, checkProvenance, compareVersions, DOWNLOAD_ORIGINS, ghVersionOk, LIMITS, parseSums,
  permissionDiff, pickStableRelease, PROVENANCE, readZip, RELEASES_API, REPO, treeHash, validateManifest, verifyDigest,
} from './lib.mjs';

const STATUS_FILE = 'updater-status.json';
const KEEP_BACKUPS = 3;
const TEST = process.env.AGENTDOCK_UPDATER_TEST === '1';
const EXIT = { ok: 0, failed: 1, usage: 2, needsConfirm: 3, verify: 4 };

// ---------- args / paths ----------

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (name) => argv.includes(`--${name}`);

const HOME = path.resolve(process.env.AGENTDOCK_HOME || (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AgentDock')
  : path.join(os.homedir(), '.local', 'share', 'agentdock')));
const STATE = path.join(HOME, 'updater.json');
const BACKUPS = path.join(HOME, 'backups');
const LOG = path.join(HOME, 'update.log');
// Test runs may point at a local mock of the GitHub API; real runs cannot.
const API = TEST && opt('api') ? opt('api') : RELEASES_API;
const ALLOWED_ORIGINS = TEST && opt('api') ? [new URL(opt('api')).origin] : DOWNLOAD_ORIGINS;
const API_BASE = TEST && opt('api') ? new URL(opt('api')).origin : 'https://api.github.com';
const ATTESTATIONS_PREFIX = attestationsUrl('', API_BASE);
// Tests may stand in a fake `gh` (a Node script); real runs only ever use the installed GitHub CLI.
const GH_TEST = TEST && opt('api') ? process.env.AGENTDOCK_UPDATER_GH : undefined;
if (TEST) console.error('[AGENTDOCK_UPDATER_TEST] 테스트 모드입니다. 실제 설치에 쓰지 마세요.');

fs.mkdirSync(HOME, { recursive: true });
const state = readJson(STATE) ?? {};
let extDir = path.resolve(opt('dir') ?? state.extensionDir ?? path.join(HOME, 'extension'));
const DEFAULT_EXT = path.join(HOME, 'extension');
const TOOL_HOME = path.join(HOME, 'tool');
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function log(msg) { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); }
function say(msg) { console.log(msg); log(msg); }
function testFail(point) { if (TEST && process.env.AGENTDOCK_UPDATER_TEST_FAIL === point) throw new Error(`test failure at ${point}`); }

function writeStatus(s) {
  if (!fs.existsSync(extDir)) return;
  try { fs.writeFileSync(path.join(extDir, STATUS_FILE), JSON.stringify({ ...s, at: Date.now() }, null, 2)); } catch { /* best effort */ }
}

// ---------- file tree ----------

function listTree(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) throw new Error(`symlink in extension folder: ${p}`);
    if (e.isDirectory()) out.push(...listTree(p, base));
    else {
      const rel = path.relative(base, p).split(path.sep).join('/');
      if (rel !== STATUS_FILE) out.push({ path: rel, data: fs.readFileSync(p) });
    }
  }
  return out;
}

/** Writes files; manifest.json last so a half-written folder never looks like a new version. */
function writeTree(dir, files) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  const ordered = [...files.filter((f) => f.path !== 'manifest.json'), ...files.filter((f) => f.path === 'manifest.json')];
  for (const f of ordered) {
    const dest = path.join(root, ...f.path.split('/'));
    if (!dest.startsWith(root + path.sep)) throw new Error(`unsafe path ${f.path}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.data);
  }
}

const rm = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });

function installedManifest() {
  return readJson(path.join(extDir, 'manifest.json'));
}

// ---------- lock ----------

function lock() {
  const p = path.join(HOME, 'update.lock');
  const me = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: Math.random() });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(p, me, { flag: 'wx' }); // atomic create
      return () => { if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === me) rm(p); };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // A lock older than an hour is from a crashed run (an open confirmation prompt can last minutes).
      // Age comes from the file itself, so a lock caught mid-write is never mistaken for a stale one.
      let age = 0;
      try { age = Date.now() - fs.statSync(p).mtimeMs; } catch { continue; }
      if (age < 60 * 60_000) throw new Error(`다른 업데이트가 진행 중입니다 (pid ${readJson(p)?.pid ?? '?'}). 끝난 뒤 다시 시도하세요.`);
      // Take over by renaming: only one process can win the rename of the stale file.
      try { fs.renameSync(p, `${p}.stale-${process.pid}`); rm(`${p}.stale-${process.pid}`); } catch { /* someone else took it */ }
    }
  }
  throw new Error('잠금을 얻지 못했습니다');
}

// ---------- network (public GitHub only) ----------

async function get(url, { json = false, max = LIMITS.zipBytes } = {}) {
  if (url !== API && !(url.startsWith(ATTESTATIONS_PREFIX) && /^[0-9a-f]{64}$/.test(url.slice(ATTESTATIONS_PREFIX.length))) && !ALLOWED_ORIGINS.includes(new URL(url).origin)) throw new Error(`허용되지 않은 주소: ${new URL(url).origin}`);
  let res;
  // Follow redirects by hand so every hop is checked before it is requested.
  for (let hop = 0; ; hop++) {
    res = await fetch(url, { headers: { Accept: json ? 'application/vnd.github+json' : 'application/octet-stream', 'User-Agent': 'agentdock-updater' }, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) break;
    const next = new URL(res.headers.get('location') ?? '', url).toString();
    if (hop >= 5 || new URL(next).protocol !== 'https:' && !TEST || !ALLOWED_ORIGINS.includes(new URL(next).origin)) throw new Error(`허용되지 않은 리디렉션: ${new URL(next).origin}`);
    url = next;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new Error('응답이 너무 큽니다');
  return json ? JSON.parse(buf.toString('utf8')) : buf;
}

async function latest() {
  const rel = pickStableRelease(await get(API, { json: true, max: 5 * 1024 * 1024 }));
  if (!rel) throw new Error('안정 릴리스를 찾지 못했습니다');
  return rel;
}

// ---------- confirm ----------

// One shared line reader: several questions in a run must not lose piped/typed lines.
let rl = null;
const pending = [];
const lines = [];
let stdinClosed = false;
function ask(question) {
  if (!rl) {
    rl = createInterface({ input: process.stdin });
    rl.on('line', (l) => (pending.length ? pending.shift()(l) : lines.push(l)));
    rl.on('close', () => { stdinClosed = true; while (pending.length) pending.shift()(''); });
  }
  process.stdout.write(`${question} `);
  if (lines.length) return Promise.resolve(lines.shift());
  if (stdinClosed) return Promise.resolve('');
  return new Promise((r) => pending.push(r));
}

async function confirm(question) {
  if (flag('non-interactive')) return false;
  const answer = await ask(`${question} [yes/no]`);
  return /^(y|yes|예|네)$/i.test(String(answer).trim());
}

function describeDiff(diff) {
  return diff.fields.map((f) => `  - ${f.field}: ${f.added.length ? `추가 ${f.added.join(', ')}` : ''}${f.added.length && f.removed.length ? ' / ' : ''}${f.removed.length ? `제거 ${f.removed.join(', ')}` : ''}`).join('\n');
}

// ---------- download + verify + stage ----------

async function fetchVerified(rel, installed) {
  const zip = await get(rel.zip.browser_download_url);
  const sums = rel.sums ? parseSums((await get(rel.sums.browser_download_url, { max: 64 * 1024 })).toString('utf8')) : undefined;
  const v = verifyDigest(zip, rel.zip.name, { digest: rel.zip.digest, sums });
  if (!v.ok) return { ok: false, code: EXIT.verify, reason: `무결성 검증 실패: ${v.reason}` };
  const prov = await verifyProvenance(zip, rel, v.sha256);
  if (!prov.ok) return { ok: false, code: EXIT.verify, reason: prov.reason };
  let files;
  try { files = readZip(zip); } catch (e) { return { ok: false, code: EXIT.verify, reason: `압축 파일 검증 실패: ${e.message}` }; }
  const mf = files.find((f) => f.path === 'manifest.json');
  let manifest = null;
  try { manifest = mf ? JSON.parse(mf.data.toString('utf8')) : null; } catch { /* reported below */ }
  const errs = validateManifest(manifest, { expectVersion: rel.version, installed });
  if (errs.length) return { ok: false, code: EXIT.verify, reason: `패키지 검증 실패: ${errs.join('; ')}` };
  return { ok: true, files, manifest, sha256: v.sha256, sources: v.sources, provenance: prov };
}

// ---------- build provenance (GitHub artifact attestation, official verifier) ----------

/** Environment for gh: no token and no stored login are ever used (fresh, empty config dir). */
// Only what gh needs to run and reach the network; no token or login variable can get through.
const GH_ENV_KEEP = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PROGRAMDATA|XDG_CACHE_HOME|XDG_DATA_HOME|XDG_STATE_HOME|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|LANG|LC_ALL)$/i;
function ghEnv(configDir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => GH_ENV_KEEP.test(k)));
  if (GH_TEST && process.env.FAKE_GH_VERSION) env.FAKE_GH_VERSION = process.env.FAKE_GH_VERSION;
  return { ...env, GH_CONFIG_DIR: configDir, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
}

/** Absolute gh executables: known install folders first, then absolute PATH entries (never the current or tool folder). */
function ghCandidates() {
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
  const fixed = process.platform === 'win32'
    ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
      .filter(Boolean).map((d) => path.join(d, 'GitHub CLI', name))
    : ['/usr/bin/gh', '/usr/local/bin/gh', '/opt/homebrew/bin/gh'];
  const unsafe = new Set([process.cwd(), SELF_DIR].map((d) => path.resolve(d).toLowerCase()));
  const fromPath = (process.env.PATH || process.env.Path || '').split(path.delimiter)
    .filter((d) => d && path.isAbsolute(d) && !unsafe.has(path.resolve(d).toLowerCase()))
    .map((d) => path.join(d, name));
  return [...new Set([...fixed, ...fromPath])].filter((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
}

function findGh(env) {
  const tries = GH_TEST ? [[process.execPath, [GH_TEST]]] : ghCandidates().map((p) => [p, []]);
  let old = null;
  for (const [exe, pre] of tries) {
    const r = spawnSync(exe, [...pre, '--version'], { env, encoding: 'utf8', timeout: 20_000, windowsHide: true });
    if (r.status !== 0) continue;
    const found = { exe, pre, ok: ghVersionOk(r.stdout), version: String(r.stdout).split('\n')[0].trim().slice(0, 60) };
    if (found.ok) return found;
    old ??= found; // keep looking: another install may be new enough
  }
  return old;
}

const GH_HELP = 'GitHub CLI(gh, 무료·로그인 불필요)를 설치한 뒤 다시 실행하세요: winget install --id GitHub.cli -e (Windows) 또는 https://cli.github.com';

/** ok only when GitHub's verifier accepts the bundle and it names this repo, workflow and ref. */
async function verifyProvenance(zip, rel, hex) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdock-prov-'));
  try {
    const env = ghEnv(path.join(tmp, 'gh-config'));
    fs.mkdirSync(env.GH_CONFIG_DIR);
    let gh = findGh(env);
    if (!gh && process.platform === 'win32' && !TEST && await confirm('출처 증명 확인에 GitHub CLI(gh)가 필요합니다. winget으로 설치할까요? (무료, 로그인 불필요)')) {
      osRun('winget', ['install', '--id', 'GitHub.cli', '-e', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements']);
      gh = findGh(env);
    }
    if (!gh) return { ok: false, reason: `출처 증명 미확인이라 설치하지 않았습니다: gh가 없습니다. ${GH_HELP}` };
    if (!gh.ok) return { ok: false, reason: `출처 증명 미확인이라 설치하지 않았습니다: ${gh.version}은(는) 너무 오래되었습니다(${PROVENANCE.minGh} 이상). ${GH_HELP}` };
    let body;
    try { body = await get(attestationsUrl(hex, API_BASE), { json: true, max: 4 * 1024 * 1024 }); } catch (e) {
      if (!/^HTTP 404 /.test(e.message)) return { ok: false, reason: `출처 증명 미확인이라 설치하지 않았습니다: 증명을 가져오지 못함 (${String(e.message).slice(0, 120)})` };
      body = null; // no attestation for this file
    }
    const bundles = bundlesFrom(body);
    if (!bundles.length) return { ok: false, reason: '출처 증명 미확인이라 설치하지 않았습니다: 이 파일의 증명이 GitHub에 없습니다' };
    const zipPath = path.join(tmp, path.basename(rel.zip.name));
    const bundlePath = path.join(tmp, 'bundles.jsonl');
    fs.writeFileSync(zipPath, zip);
    fs.writeFileSync(bundlePath, bundles.map((b) => JSON.stringify(b)).join('\n') + '\n');
    const r = spawnSync(gh.exe, [...gh.pre, 'attestation', 'verify', zipPath, '--bundle', bundlePath, '--repo', REPO,
      '--signer-workflow', PROVENANCE.signerWorkflow, '--deny-self-hosted-runners', '--format', 'json'],
    { env, encoding: 'utf8', timeout: 180_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) {
      const msg = `${r.stderr || ''}${r.error ? r.error.message : ''}`.trim().split('\n').slice(-2).join(' ').slice(0, 300);
      return { ok: false, reason: `출처 증명 검증 실패라 설치하지 않았습니다: ${msg || `gh 종료 코드 ${r.status}`}` };
    }
    let out;
    try { out = JSON.parse(r.stdout); } catch { return { ok: false, reason: '출처 증명 미확인이라 설치하지 않았습니다: 검증 결과를 읽지 못함' }; }
    const c = checkProvenance(out, { sha256: hex, version: rel.version });
    if (!c.ok) return { ok: false, reason: `출처 증명 불일치라 설치하지 않았습니다: ${c.reason}` };
    log(`provenance ok: ${rel.zip.name} ${c.ref} ${c.run ?? ''}`);
    return { ok: true, ref: c.ref };
  } finally {
    rm(tmp);
  }
}

// ---------- backup / swap / rollback ----------

const backupVersion = (d) => d.slice(0, d.lastIndexOf('-'));
const backupStamp = (d) => Number(d.slice(d.lastIndexOf('-') + 1));
function listBackups() {
  if (!fs.existsSync(BACKUPS)) return [];
  return fs.readdirSync(BACKUPS).filter((d) => /^\d+\.\d+\.\d+-\d+$/.test(d) && fs.statSync(path.join(BACKUPS, d)).isDirectory())
    .sort((a, b) => backupStamp(a) - backupStamp(b));
}

/** One backup per version (the newest copy wins), at most KEEP_BACKUPS versions. */
function backup(version, files) {
  fs.mkdirSync(BACKUPS, { recursive: true });
  const dest = path.join(BACKUPS, `${version}-${Date.now()}`);
  writeTree(dest, files);
  if (treeHash(listTree(dest)) !== treeHash(files)) { rm(dest); throw new Error('백업 확인 실패'); }
  return dest;
}
function pruneBackups(keepDir) {
  const all = listBackups();
  const keep = path.basename(keepDir);
  for (const d of all) if (d !== keep && backupVersion(d) === backupVersion(keep)) rm(path.join(BACKUPS, d));
  const rest = listBackups();
  for (const d of rest.slice(0, Math.max(0, rest.length - KEEP_BACKUPS))) rm(path.join(BACKUPS, d));
}

/** Make extDir's contents equal `files` in place (no folder rename): overwrite, then delete extras. */
function replaceInPlace(files) {
  const keep = new Set(files.map((f) => f.path));
  writeTree(extDir, files);
  for (const f of listTree(extDir)) if (!keep.has(f.path)) fs.rmSync(path.join(extDir, ...f.path.split('/')));
}

/** Replace extDir with `files`. On any failure the previous tree is put back and the error rethrown. */
function swap(files, previous) {
  const stamp = Date.now();
  const staging = `${extDir}.staging-${stamp}`;
  const prev = `${extDir}.prev-${stamp}`;
  rm(staging);
  writeTree(staging, files);
  const want = treeHash(files);
  if (treeHash(listTree(staging)) !== want) { rm(staging); throw new Error('준비 폴더 확인 실패'); }
  let moved = false;
  try {
    try {
      if (TEST && process.env.AGENTDOCK_UPDATER_TEST_FAIL?.startsWith('rename')) throw new Error('test: folder busy');
      fs.renameSync(extDir, prev);
      moved = true;
    } catch {
      // Folder busy (e.g. Windows indexer/antivirus): replace files in place instead.
    }
    testFail('swap');
    if (TEST && process.env.AGENTDOCK_UPDATER_TEST_FAIL === 'rename+swap') throw new Error('test failure at swap');
    if (moved) fs.renameSync(staging, extDir);
    else replaceInPlace(files);
    testFail('verify');
    if (TEST && process.env.AGENTDOCK_UPDATER_TEST_FAIL === 'rename+verify') throw new Error('test failure at verify');
    if (treeHash(listTree(extDir)) !== want) throw new Error('교체 후 파일 확인 실패');
  } catch (e) {
    let restored = false;
    try {
      if (moved) { if (fs.existsSync(extDir)) rm(extDir); fs.renameSync(prev, extDir); }
      else replaceInPlace(previous.files);
      restored = treeHash(listTree(extDir)) === previous.hash;
    } catch { /* reported below */ }
    try { rm(staging); } catch { /* leftover staging folder is harmless */ }
    if (!restored) throw new Error(`교체 실패, 롤백 확인도 실패: ${e.message}. 백업 ${previous.backupDir}에서 복원하세요: rollback`);
    throw new Error(`교체 실패, 이전 버전으로 롤백함: ${e.message}`);
  }
  for (const d of [prev, staging]) { try { rm(d); } catch { log(`정리 실패(무해): ${d}`); } }
}

// ---------- commands ----------

async function cmdStatus() {
  const m = installedManifest();
  say(`설치 폴더: ${extDir}`);
  say(m ? `설치 버전: ${m.version}` : '설치본 없음');
  const backups = fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS) : [];
  say(`백업: ${backups.length ? backups.join(', ') : '없음'}`);
  return EXIT.ok;
}

async function cmdCheck() {
  const m = installedManifest();
  const rel = await latest();
  const skipped = (state.skipped ?? []).includes(rel.version);
  const newer = !skipped && (!m || compareVersions(rel.version, m.version) > 0);
  say(skipped ? `${rel.version}은(는) 되돌린 버전이라 건너뜁니다 (update --allow ${rel.version})` : newer ? `업데이트 가능: ${m?.version ?? '없음'} → ${rel.version}` : `최신 버전입니다 (${m.version})`);
  writeStatus({ result: newer ? 'available' : 'up-to-date', installed: m?.version ?? null, latest: rel.version });
  return EXIT.ok;
}

async function cmdUpdate({ install = false } = {}) {
  const installed = installedManifest();
  if (!install && !installed) { say(`설치본이 없습니다: ${extDir}\n처음이면 'install --dir <폴더>'를 쓰거나, 기존 폴더를 --dir로 지정하세요.`); return EXIT.usage; }
  if (install && installed) { say(`이미 설치되어 있습니다 (${installed.version}). 'update'를 쓰세요.`); return EXIT.usage; }
  const rel = await latest();
  const allow = opt('allow');
  if (allow) {
    state.skipped = (state.skipped ?? []).filter((v) => v !== allow);
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  }
  if ((state.skipped ?? []).includes(rel.version)) {
    say(`${rel.version}은(는) 되돌린 버전이라 건너뜁니다. 다시 설치하려면: update --allow ${rel.version}`);
    writeStatus({ result: 'up-to-date', installed: installed?.version ?? null, latest: rel.version, message: `${rel.version} 건너뜀(되돌림)` });
    return EXIT.ok;
  }
  if (installed && compareVersions(rel.version, installed.version) <= 0) {
    say(`최신 버전입니다 (${installed.version})`);
    writeStatus({ result: 'up-to-date', installed: installed.version, latest: rel.version });
    return EXIT.ok;
  }
  say(`${installed ? `${installed.version} → ` : ''}${rel.version} 내려받는 중…`);
  const pkg = await fetchVerified(rel, installed);
  if (!pkg.ok) {
    say(pkg.reason);
    writeStatus({ result: 'failed', installed: installed?.version ?? null, latest: rel.version, message: pkg.reason });
    return pkg.code;
  }
  say(`무결성 확인: SHA-256 ${pkg.sha256.slice(0, 16)}… (${pkg.sources.join(' + ')}), 출처 증명 확인 (${PROVENANCE.signerWorkflow}, ${pkg.provenance.ref})`);
  let permissionsConfirmed = false;
  if (installed) {
    const diff = permissionDiff(installed, pkg.manifest);
    if (diff.changed) {
      say(`권한·보안 정책이 바뀝니다:\n${describeDiff(diff)}`);
      if (!(await confirm('이 변경을 확인했고 업데이트할까요?'))) {
        say('업데이트를 보류했습니다. 내용을 확인한 뒤 직접 실행하세요: update');
        writeStatus({ result: 'needs-confirmation', installed: installed.version, latest: rel.version, diff: diff.fields });
        return EXIT.needsConfirm;
      }
      log(`permission change confirmed by user: ${JSON.stringify(diff.fields)}`);
      permissionsConfirmed = true;
    }
  }
  if (install) {
    fs.mkdirSync(path.dirname(extDir), { recursive: true });
    if (fs.existsSync(extDir) && fs.readdirSync(extDir).length) { say(`폴더가 비어 있지 않습니다: ${extDir}`); return EXIT.usage; }
    rm(extDir);
    try {
      writeTree(extDir, pkg.files);
      if (treeHash(listTree(extDir)) !== treeHash(pkg.files)) throw new Error('설치 확인 실패');
    } catch (e) {
      rm(extDir);
      throw e;
    }
  } else {
    const prevFiles = listTree(extDir);
    const dir = backup(installed.version, prevFiles);
    say(`백업: ${dir}`);
    try {
      swap(pkg.files, { files: prevFiles, hash: treeHash(prevFiles), backupDir: dir });
    } catch (e) {
      if (!/롤백 확인도 실패/.test(e.message)) rm(dir); // folder is intact: the extra copy is not needed
      throw e;
    }
    pruneBackups(dir);
  }
  state.extensionDir = extDir;
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  writeStatus({ result: install ? 'installed' : 'updated', installed: rel.version, previous: installed?.version ?? null, latest: rel.version, permissionsConfirmed });
  say(install
    ? `설치 완료: ${extDir}\nChrome 확장 프로그램 페이지에서 개발자 모드를 켜고 '압축해제된 확장 프로그램 로드'로 이 폴더를 한 번만 선택하세요.`
    : `업데이트 완료: ${rel.version}. 실행 중인 AgentDock이 1분 안에 스스로 다시 로드합니다 (설정·대기열·기록 유지).`);
  return EXIT.ok;
}

async function cmdRollback() {
  const installed = installedManifest();
  const pick = listBackups().filter((d) => backupVersion(d) !== installed?.version).at(-1);
  if (!installed || !pick) { say('되돌릴 백업이 없습니다'); return EXIT.usage; }
  const files = listTree(path.join(BACKUPS, pick));
  const mf = files.find((f) => f.path === 'manifest.json');
  const bm = mf ? JSON.parse(mf.data.toString('utf8')) : null;
  const errs = validateManifest(bm, { installed });
  if (errs.length) { say(`백업 검증 실패: ${errs.join('; ')}`); return EXIT.verify; }
  const diff = permissionDiff(installed, bm);
  if (diff.expanded) {
    say(`되돌릴 버전의 권한·보안 정책이 현재보다 넓습니다:\n${describeDiff(diff)}`);
    if (!(await confirm('확인했고 되돌릴까요?'))) { say('되돌리기를 보류했습니다.'); return EXIT.needsConfirm; }
  }
  const prevFiles = listTree(extDir);
  swap(files, { files: prevFiles, hash: treeHash(prevFiles), backupDir: path.join(BACKUPS, pick) });
  rm(path.join(BACKUPS, pick));
  // Don't let a scheduled run put the version we just left straight back.
  state.skipped = [...new Set([...(state.skipped ?? []), installed.version])];
  state.extensionDir = extDir;
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  writeStatus({ result: 'rolled-back', installed: bm.version, previous: installed.version, permissionsConfirmed: true });
  say(`${installed.version} → ${bm.version} 으로 되돌렸습니다. AgentDock이 1분 안에 다시 로드합니다. ${installed.version}은(는) 이후 자동 업데이트에서 건너뜁니다(다시 받으려면 update --allow ${installed.version}).`);
  return EXIT.ok;
}

// ---------- setup (first run on Windows: one double-click) ----------

/** Runs an OS command; in tests it is only recorded. */
function osRun(cmdName, args, input) {
  if (TEST) { say(`[test] ${cmdName} ${args.join(' ')}`); return true; }
  // A browser is started detached so setup can finish while it stays open.
  if (/\.exe$/i.test(cmdName) && !input) {
    try { const c = spawn(cmdName, args, { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); return true; } catch { return false; }
  }
  const r = spawnSync(cmdName, args, { input, stdio: input ? ['pipe', 'ignore', 'ignore'] : 'ignore', windowsHide: true });
  return r.status === 0;
}

function copyTool() {
  if (path.resolve(SELF_DIR) === path.resolve(TOOL_HOME)) return;
  fs.mkdirSync(TOOL_HOME, { recursive: true });
  for (const f of ['agentdock-update.mjs', 'lib.mjs', 'agentdock-update.cmd', 'setup.cmd', 'README.md']) {
    const src = path.join(SELF_DIR, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(TOOL_HOME, f));
  }
}

/** Installed Chrome (preferred) or Edge on Windows, and its extensions page. */
function findBrowser() {
  if (process.platform !== 'win32') return null;
  const env = process.env;
  const chrome = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean).map((b) => path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  const edge = [env['PROGRAMFILES(X86)'], env.PROGRAMFILES].filter(Boolean).map((b) => path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  const c = chrome.find((p) => fs.existsSync(p));
  if (c) return { exe: c, page: 'chrome://extensions' };
  const e = edge.find((p) => fs.existsSync(p));
  return e ? { exe: e, page: 'edge://extensions' } : null;
}

const isAgentDock = (dir) => readJson(path.join(dir, 'manifest.json'))?.name === 'AgentDock';

async function cmdSetup() {
  say('AgentDock 설정을 시작합니다. (언제든 Ctrl+C로 중단)');
  copyTool();
  // 1) Which folder: remembered one → default one → ask once.
  let fresh = false;
  if (opt('dir')) extDir = path.resolve(opt('dir'));
  else if (state.extensionDir && isAgentDock(state.extensionDir)) extDir = state.extensionDir;
  else if (isAgentDock(DEFAULT_EXT)) extDir = DEFAULT_EXT;
  else if (flag('non-interactive')) { extDir = DEFAULT_EXT; fresh = true; }
  else {
    const p = (await ask('이미 AgentDock을 압축 해제해 쓰고 있다면 그 폴더 경로를 붙여넣고 Enter, 처음이면 그냥 Enter:')).trim().replace(/^"|"$/g, '');
    if (p && isAgentDock(p)) extDir = path.resolve(p);
    else {
      if (p) say('그 폴더에서 AgentDock을 찾지 못해 새로 설치합니다.');
      extDir = DEFAULT_EXT;
      fresh = true;
    }
  }
  // Remember an adopted folder right away, even if the update below is held for a confirmation.
  if (!fresh) { state.extensionDir = extDir; fs.writeFileSync(STATE, JSON.stringify(state, null, 2)); }
  // 2) Install or update (same verification, backup and rollback as always).
  const code = fresh ? await cmdUpdate({ install: true }) : await cmdUpdate();
  if (code !== EXIT.ok) return code;
  state.extensionDir = extDir;
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  // 3) First install: the only manual step Chrome requires (it never lets a program load an extension by itself).
  if (fresh) {
    // clip.exe reads UTF-16LE with a BOM correctly (Korean user names in the path).
    const clipText = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(extDir, 'utf16le')]);
    const copied = process.platform === 'win32' || TEST ? osRun('clip', [], clipText) : false;
    const browser = findBrowser();
    if (browser) osRun(browser.exe, [browser.page]);
    else if (TEST) osRun('chrome', ['chrome://extensions']);
    say(['', '이제 Chrome에서 한 번만:',
      `  1. 열린 확장 프로그램 페이지에서 "개발자 모드" 켜기 (안 열렸으면 주소창에 ${browser?.page ?? 'chrome://extensions (Edge는 edge://extensions)'})`,
      '  2. "압축해제된 확장 프로그램을 로드합니다" 클릭',
      `  3. 폴더 선택 창 주소칸에 ${copied ? 'Ctrl+V(경로가 복사되어 있음)' : '아래 경로 입력'} → "폴더 선택"`,
      `     ${extDir}`, ''].join('\n'));
  }
  // 4) Optional daily update (permission changes are never applied unattended).
  // Run the signed node.exe on the .mjs directly instead of a .cmd wrapper: Smart App Control blocks
  // downloaded .cmd/.bat files (it does not block a signed interpreter reading a script it was given).
  // Use node.exe's own path only when it is a stable install (Program Files); version managers
  // (fnm/Volta/Scoop) give temporary or per-version paths, so fall back to `node` from PATH there.
  const pf = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean).map((d) => path.resolve(d).toLowerCase() + path.sep);
  const stableNode = pf.some((d) => path.resolve(process.execPath).toLowerCase().startsWith(d));
  const tool = `${stableNode ? `"${process.execPath}"` : 'node'} "${path.join(TOOL_HOME, 'agentdock-update.mjs')}"`;
  if (process.platform === 'win32' || TEST) {
    if (await confirm('매일 오전 9시에 자동 업데이트를 확인할까요? (권한이 바뀌는 업데이트는 자동 적용하지 않음)')) {
      const ok = osRun('schtasks', ['/Create', '/F', '/SC', 'DAILY', '/ST', '09:00', '/TN', 'AgentDock Update', '/TR', `${tool} update --non-interactive`]);
      say(ok ? '예약 작업 "AgentDock Update"를 등록했습니다. 끄려면: schtasks /Delete /TN "AgentDock Update" /F' : '예약 작업 등록에 실패했습니다. 나중에 README의 명령으로 등록할 수 있습니다.');
    }
  }
  say(`완료. 이후 업데이트(PowerShell/터미널): & ${tool} update`);
  return EXIT.ok;
}

/** Download and verify the latest release (digest, checksums, provenance, package) without installing. */
async function cmdVerify() {
  const rel = await latest();
  const pkg = await fetchVerified(rel, null);
  if (!pkg.ok) { say(pkg.reason); return pkg.code; }
  say(`${rel.version}: SHA-256 ${pkg.sha256.slice(0, 16)}… (${pkg.sources.join(' + ')}), 출처 증명 확인 (${pkg.provenance.ref})`);
  return EXIT.ok;
}

const COMMANDS = { verify: cmdVerify, status: cmdStatus, check: cmdCheck, update: () => cmdUpdate(), install: () => cmdUpdate({ install: true }), rollback: cmdRollback, setup: cmdSetup };

async function main() {
  const run = COMMANDS[cmd];
  if (!run) {
    console.log('사용법: agentdock-update <setup|status|check|verify|update|install|rollback> [--dir <확장 폴더>] [--non-interactive]');
    return EXIT.usage;
  }
  let unlock = () => {};
  try {
    if (['update', 'install', 'rollback', 'setup'].includes(cmd)) unlock = lock();
    return await run();
  } catch (e) {
    say(`실패: ${e.message}`);
    writeStatus({ result: 'failed', installed: installedManifest()?.version ?? null, message: String(e.message).slice(0, 300) });
    return EXIT.failed;
  } finally {
    unlock();
    rl?.close();
  }
}

process.exitCode = await main();
