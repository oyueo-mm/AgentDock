#!/usr/bin/env node
// AgentDock local updater. Usage: node agentdock-update.mjs <status|check|update|install|rollback> [options]
//   --dir <path>        the folder Chrome loads ("압축해제된 확장 프로그램 로드"); remembered after first use
//   --non-interactive   never prompt (scheduled runs): permission changes are held for the user
// It only talks to the public GitHub Releases of oyueo-mm/AgentDock (no token, no cookies), verifies
// the download (GitHub digest + SHA256SUMS), backs up the installed copy, swaps the files and rolls
// back on any failure. The running extension notices the new files and reloads itself; chrome.storage
// (settings, queue, history) is kept because the folder and the manifest key stay the same.
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions, DOWNLOAD_ORIGINS, LIMITS, parseSums, permissionDiff, pickStableRelease, readZip,
  RELEASES_API, treeHash, validateManifest, verifyDigest,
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

const HOME = process.env.AGENTDOCK_HOME || (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AgentDock')
  : path.join(os.homedir(), '.local', 'share', 'agentdock'));
const STATE = path.join(HOME, 'updater.json');
const BACKUPS = path.join(HOME, 'backups');
const LOG = path.join(HOME, 'update.log');
// Test runs may point at a local mock of the GitHub API; real runs cannot.
const API = TEST && opt('api') ? opt('api') : RELEASES_API;
const ALLOWED_ORIGINS = TEST && opt('api') ? [new URL(opt('api')).origin] : DOWNLOAD_ORIGINS;

fs.mkdirSync(HOME, { recursive: true });
const state = readJson(STATE) ?? {};
const extDir = path.resolve(opt('dir') ?? state.extensionDir ?? path.join(HOME, 'extension'));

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

function writeTree(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const dest = path.join(dir, ...f.path.split('/'));
    if (!dest.startsWith(path.resolve(dir) + path.sep)) throw new Error(`unsafe path ${f.path}`);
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
  const cur = readJson(p);
  if (cur && Date.now() - cur.at < 10 * 60_000) throw new Error(`다른 업데이트가 진행 중입니다 (pid ${cur.pid}). 10분 뒤 다시 시도하세요.`);
  fs.writeFileSync(p, JSON.stringify({ pid: process.pid, at: Date.now() }));
  return () => rm(p);
}

// ---------- network (public GitHub only) ----------

async function get(url, { json = false, max = LIMITS.zipBytes } = {}) {
  if (!ALLOWED_ORIGINS.includes(new URL(url).origin) && !(url === API)) throw new Error(`허용되지 않은 주소: ${new URL(url).origin}`);
  const res = await fetch(url, { headers: { Accept: json ? 'application/vnd.github+json' : 'application/octet-stream', 'User-Agent': 'agentdock-updater' }, redirect: 'follow' });
  if (!ALLOWED_ORIGINS.includes(new URL(res.url).origin) && res.url !== API) throw new Error(`허용되지 않은 리디렉션: ${new URL(res.url).origin}`);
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

async function confirm(question) {
  if (flag('non-interactive')) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((r) => { rl.question(`${question} [yes/no] `, r); rl.on('close', () => r('')); });
  rl.close();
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
  let files;
  try { files = readZip(zip); } catch (e) { return { ok: false, code: EXIT.verify, reason: `압축 파일 검증 실패: ${e.message}` }; }
  const mf = files.find((f) => f.path === 'manifest.json');
  let manifest = null;
  try { manifest = mf ? JSON.parse(mf.data.toString('utf8')) : null; } catch { /* reported below */ }
  const errs = validateManifest(manifest, { expectVersion: rel.version, installed });
  if (errs.length) return { ok: false, code: EXIT.verify, reason: `패키지 검증 실패: ${errs.join('; ')}` };
  return { ok: true, files, manifest, sha256: v.sha256, sources: v.sources };
}

// ---------- backup / swap / rollback ----------

function backup(version) {
  fs.mkdirSync(BACKUPS, { recursive: true });
  const dest = path.join(BACKUPS, `${version}-${Date.now()}`);
  const files = listTree(extDir);
  writeTree(dest, files);
  if (treeHash(listTree(dest)) !== treeHash(files)) throw new Error('백업 확인 실패');
  const all = fs.readdirSync(BACKUPS).filter((d) => fs.statSync(path.join(BACKUPS, d)).isDirectory())
    .sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop()));
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) rm(path.join(BACKUPS, old));
  return { dir: dest, hash: treeHash(files) };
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
      fs.renameSync(extDir, prev);
      moved = true;
    } catch {
      // Folder busy (e.g. Windows indexer): fall back to replacing files in place.
    }
    testFail('swap');
    if (moved) fs.renameSync(staging, extDir);
    else {
      const keep = new Set(files.map((f) => f.path));
      writeTree(extDir, files);
      for (const f of listTree(extDir)) if (!keep.has(f.path)) fs.rmSync(path.join(extDir, ...f.path.split('/')));
    }
    testFail('verify');
    if (treeHash(listTree(extDir)) !== want) throw new Error('교체 후 파일 확인 실패');
  } catch (e) {
    // Roll back: restore the exact previous tree.
    if (moved) { rm(extDir); fs.renameSync(prev, extDir); }
    else { rm(extDir); writeTree(extDir, previous.files); }
    rm(staging);
    if (treeHash(listTree(extDir)) !== previous.hash) throw new Error(`교체 실패, 롤백 확인도 실패: ${e.message}. 백업 ${previous.backupDir}에서 복원하세요.`);
    throw new Error(`교체 실패, 이전 버전으로 롤백함: ${e.message}`);
  }
  rm(prev);
  rm(staging);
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
  const newer = !m || compareVersions(rel.version, m.version) > 0;
  say(newer ? `업데이트 가능: ${m?.version ?? '없음'} → ${rel.version}` : `최신 버전입니다 (${m.version})`);
  writeStatus({ result: newer ? 'available' : 'up-to-date', installed: m?.version ?? null, latest: rel.version });
  return EXIT.ok;
}

async function cmdUpdate({ install = false } = {}) {
  const installed = installedManifest();
  if (!install && !installed) { say(`설치본이 없습니다: ${extDir}\n처음이면 'install --dir <폴더>'를 쓰거나, 기존 폴더를 --dir로 지정하세요.`); return EXIT.usage; }
  if (install && installed) { say(`이미 설치되어 있습니다 (${installed.version}). 'update'를 쓰세요.`); return EXIT.usage; }
  const rel = await latest();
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
  say(`무결성 확인: SHA-256 ${pkg.sha256.slice(0, 16)}… (${pkg.sources.join(' + ')})`);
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
    writeTree(extDir, pkg.files);
    if (treeHash(listTree(extDir)) !== treeHash(pkg.files)) throw new Error('설치 확인 실패');
  } else {
    const prevFiles = listTree(extDir);
    const b = backup(installed.version);
    say(`백업: ${b.dir}`);
    swap(pkg.files, { files: prevFiles, hash: b.hash, backupDir: b.dir });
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
  const all = fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop())) : [];
  const pick = all.at(-1);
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
  writeStatus({ result: 'rolled-back', installed: bm.version, previous: installed.version, permissionsConfirmed: true });
  say(`${installed.version} → ${bm.version} 으로 되돌렸습니다. AgentDock이 1분 안에 다시 로드합니다.`);
  return EXIT.ok;
}

const COMMANDS = { status: cmdStatus, check: cmdCheck, update: () => cmdUpdate(), install: () => cmdUpdate({ install: true }), rollback: cmdRollback };

async function main() {
  const run = COMMANDS[cmd];
  if (!run) {
    console.log('사용법: agentdock-update <status|check|update|install|rollback> [--dir <확장 폴더>] [--non-interactive]');
    return EXIT.usage;
  }
  const unlock = ['update', 'install', 'rollback'].includes(cmd) ? lock() : () => {};
  try {
    return await run();
  } catch (e) {
    say(`실패: ${e.message}`);
    writeStatus({ result: 'failed', installed: installedManifest()?.version ?? null, message: String(e.message).slice(0, 300) });
    return EXIT.failed;
  } finally {
    unlock();
  }
}

process.exitCode = await main();
