// End-to-end test: loads the built extension into Chrome and drives a SYNTHETIC
// claude.ai page (served locally via request interception — nothing is sent to claude.ai).
// It verifies the extension plumbing, NOT the real Claude Code DOM (that needs a logged-in user).
import { chromium } from 'playwright-core';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import http from 'node:http';

const ext = path.resolve('dist');
const fixture = await readFile('tests/fixtures/claude-code-fake.html', 'utf8');
const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const ctx = await chromium.launchPersistentContext(await mkdtemp(path.join(tmpdir(), 'ad-')), {
  executablePath,
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-sandbox'],
});
await ctx.route('https://claude.ai/**', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixture }));
// Fake GitHub release list (no real request to GitHub in tests).
let releaseRequests = 0;
let releaseHeaders = {};
const githubPaths = [];
await ctx.route('https://api.github.com/**', (r) => {
  githubPaths.push(new URL(r.request().url()).pathname);
  releaseRequests++;
  releaseHeaders = r.request().headers();
  r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify([
    { tag_name: 'v9.0.0', draft: false, html_url: 'https://github.com/oyueo-mm/AgentDock/releases/tag/v9.0.0', published_at: '2026-12-12T00:00:00Z', assets: [] },
  ]) });
});
await ctx.grantPermissions(['notifications'], { origin: 'https://claude.ai' });
// Fake SnapPrompt (static web app) — the real one is never contacted in tests.
await ctx.route('https://oyueo-mm.github.io/**', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>fake SnapPrompt</title><p>fake</p>' }));

let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent('serviceworker');
const state = () => sw.evaluate(async () => (await chrome.storage.local.get('state')).state ?? { sessions: {}, alerts: [] });
const notifIds = () => sw.evaluate(() => new Promise((r) => chrome.notifications.getAll((n) => r(Object.keys(n)))));
async function waitFor(desc, fn, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${desc}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const key = 'claude-code-web:session_e2e1';
// Stable extension ID from manifest "key": settings survive reinstalling from another folder.
assert.equal(new URL(sw.url()).host, 'nhpklcbloldfeobacdhhokdiokoolfce', 'extension ID must be stable');
const sessState = async () => (await state()).sessions[key]?.state;
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push(`ok   ${name} (${Date.now() - t0}ms)`); }
  catch (e) { results.push(`FAIL ${name}: ${e.message}`); }
}

// Speed up: completion threshold 1s.
// "Skip when viewing" is exercised in its own step; elsewhere the test tab is always in front.
await sw.evaluate(() => chrome.storage.local.set({ settings: { minWorkingMsForCompletion: 1000, completionConfirmMs: 300, skipWhenViewing: false } }));

const page = await ctx.newPage();
await page.goto('https://claude.ai/code/session_e2e1');

await step('session registered as idle', () => waitFor('idle', async () => (await sessState()) === 'idle'));
await step('working detected', async () => { await page.evaluate(() => window.fake.working(true)); await waitFor('working', async () => (await sessState()) === 'working'); });
await step('completion detected + one alert + system notification', async () => {
  await new Promise((r) => setTimeout(r, 1200));
  const t0 = Date.now();
  await page.evaluate(() => window.fake.working(false));
  await waitFor('completed', async () => (await sessState()) === 'completed');
  const latency = Date.now() - t0;
  const s = await state();
  assert.equal(s.alerts.filter((a) => a.sessionKey === key && a.state === 'completed').length, 1);
  assert.ok((await notifIds()).some((id) => id.startsWith(`ad:${key}:`)), 'system notification shown');
  results.push(`     completion latency (DOM change -> state): ${latency}ms`);
});
await step('label from title', async () => assert.equal((await state()).sessions[key].label, 'E2E fake session'));
await step('approval detected', async () => {
  await page.evaluate(() => { window.fake.working(true); window.fake.approval(true); });
  await waitFor('needs_approval', async () => (await sessState()) === 'needs_approval');
  assert.equal((await state()).sessions[key].acknowledged, false);
});
await step('page web-notification hook classifies approval text', async () => {
  const before = (await state()).alerts.length;
  await page.evaluate(() => window.fake.notify('Claude needs your permission', 'Approve running tests?'));
  await new Promise((r) => setTimeout(r, 800));
  const s = await state();
  assert.equal(s.sessions[key].source, 'page-notification');
  assert.equal(s.alerts.length, before, 'same pending approval must not alert twice');
});
await step('approval resolved -> working (alert resolved)', async () => {
  await page.evaluate(() => window.fake.approval(false));
  await waitFor('working', async () => (await sessState()) === 'working');
});
await step('page notification "finished" -> completed', async () => {
  await page.evaluate(() => window.fake.notify('Claude finished your task', ''));
  await waitFor('completed', async () => (await sessState()) === 'completed', 1500); // notification path is near-instant
  await page.evaluate(() => window.fake.working(false));
});
await step('background wake on the open thread (run without a new reply) -> idle, no alert', async () => {
  await new Promise((r) => setTimeout(r, 1700)); // previous run ended too short to count: a later run starts fresh
  await page.evaluate(() => window.fake.reply('first'));
  const before = (await state()).alerts.length;
  await page.evaluate(() => window.fake.working(true));
  await waitFor('working', async () => (await sessState()) === 'working');
  await new Promise((r) => setTimeout(r, 1200));
  await page.evaluate(() => window.fake.working(false));
  await waitFor('idle', async () => (await sessState()) === 'idle').catch(async (e) => { const x = (await state()).sessions[key]; throw new Error(`${e.message} state=${x.state} ev=${x.evidence}`); });
  assert.equal((await state()).sessions[key].evidence, 'working-ended-no-new-reply');
  assert.equal((await state()).alerts.length, before, 'silent wake must not alert');
});
await step('run that writes a new reply -> one completed alert with its grounds', async () => {
  const before = (await state()).alerts.length;
  await page.evaluate(() => window.fake.working(true));
  await waitFor('working', async () => (await sessState()) === 'working');
  await new Promise((r) => setTimeout(r, 1200));
  await page.evaluate(() => { window.fake.reply('second'); window.fake.working(false); });
  await waitFor('completed', async () => (await sessState()) === 'completed');
  const s = await state();
  assert.equal(s.alerts.length, before + 1);
  assert.equal(s.alerts.at(-1).reason, '실행이 끝나고 새 응답이 표시됨');
});
const PK = 'claude-code-web:/code/project/chan_fakeA';
const pkAlerts = async (st) => (await state()).alerts.filter((a) => a.sessionKey === PK && (!st || a.state === st)).length;
await step('sidebar: running on/off repeatedly (PR/CI wakes) -> no alerts', async () => {
  const before = await pkAlerts();
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.fake.project('실행 중'));
    await waitFor('project working', async () => (await state()).sessions[PK]?.state === 'working');
    await page.evaluate(() => window.fake.project(''));
    await waitFor('project idle', async () => (await state()).sessions[PK]?.state === 'idle');
  }
  assert.equal((await state()).sessions[PK].label, 'Fake Project A');
  assert.equal(await pkAlerts(), before);
});
await step('sidebar: new unread reply -> one completed alert per unread episode', async () => {
  const before = await pkAlerts('completed');
  await page.evaluate(() => window.fake.project('실행 중'));
  await waitFor('w', async () => (await state()).sessions[PK]?.state === 'working');
  await page.evaluate(() => window.fake.project('읽지 않은 메시지'));
  await waitFor('unread', async () => (await state()).sessions[PK]?.state === 'completed');
  await page.evaluate(() => window.fake.project('실행 중'));
  await waitFor('w2', async () => (await state()).sessions[PK]?.state === 'working');
  await page.evaluate(() => window.fake.project('읽지 않은 메시지'));
  await waitFor('unread2', async () => (await state()).sessions[PK]?.state === 'completed');
  assert.equal(await pkAlerts('completed'), before + 1, 'same unread episode alerts once');
  await page.evaluate(() => window.fake.project(''));
  await waitFor('read', async () => (await state()).sessions[PK]?.state === 'idle');
});
await step('sidebar: waiting threads alert only when the count rises', async () => {
  const before = await pkAlerts('needs_input');
  const set = async (label, st) => { await page.evaluate((l) => window.fake.project(l), label); await waitFor(label, async () => (await state()).sessions[PK]?.state === st); };
  await set('1개 스레드가 내 응답을 기다리고 있습니다', 'needs_input');
  await set('실행 중', 'working');
  await set('1개 스레드가 내 응답을 기다리고 있습니다', 'needs_input');
  assert.equal(await pkAlerts('needs_input'), before + 1, 'same waiting thread after a wake: no repeat');
  await set('2개 스레드가 내 응답을 기다리고 있습니다', 'needs_input');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await pkAlerts('needs_input'), before + 2, 'a new waiting thread alerts');
  const last = (await state()).alerts.at(-1);
  assert.equal(last.reason, '사이드바: 응답 대기 스레드 1→2개');
});
await step('reload / second tab replays the sidebar: no repeated alert', async () => {
  const before = (await state()).alerts.length;
  await page.reload();
  const p2 = await ctx.newPage();
  await p2.goto('https://claude.ai/code/session_e2e2');
  await p2.evaluate(() => window.fake.project('2개 스레드가 내 응답을 기다리고 있습니다'));
  await page.evaluate(() => window.fake.project('2개 스레드가 내 응답을 기다리고 있습니다'));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await state()).alerts.length, before);
  await p2.close();
  await page.evaluate(() => window.fake.project(''));
  await waitFor('reset', async () => (await state()).sessions[PK]?.state === 'idle');
});
await step('usage label captured on heartbeat', async () => {
  await waitFor('usage', async () => (await state()).usage?.label?.includes('12%'), 20000);
});
await step('pause: alerts recorded but no system notification', async () => {
  await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, pausedUntil: Date.now() + 60_000 } })));
  const before = (await notifIds()).length;
  const alertsBefore = (await state()).alerts.length;
  await page.evaluate(() => window.fake.project('실행 중'));
  await waitFor('w', async () => (await state()).sessions[PK]?.state === 'working');
  await page.evaluate(() => window.fake.project('읽지 않은 메시지'));
  await waitFor('c', async () => (await state()).sessions[PK]?.state === 'completed');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await state()).alerts.length, alertsBefore + 1, 'still recorded');
  assert.equal((await notifIds()).length, before, 'no new system notification while paused');
  await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, pausedUntil: 0 } })));
  await page.evaluate(() => window.fake.project(''));
  await waitFor('read', async () => (await state()).sessions[PK]?.state === 'idle');
});
await step('thread page + its project in sidebar => one completion alert', async () => {
  const tp = await ctx.newPage();
  await tp.goto('https://claude.ai/code/project/chan_fakeA?thread=t1');
  const tk = 'claude-code-web:/code/project/chan_fakeA?thread=t1';
  const pk = 'claude-code-web:/code/project/chan_fakeA';
  await waitFor('thread seen', async () => (await state()).sessions[tk]);
  // Let the earlier project alert age out of the 15s cross-key window (no racy storage writes).
  const s0 = await state();
  const lastGroup = s0.lastAlertAt[`${pk}|completed`] ?? 0;
  const wait = 15_500 - (Date.now() - lastGroup);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  // The project chat (coordinator) running beside the thread is not the thread's work.
  await tp.evaluate(() => window.fake.pchat(true));
  await new Promise((r) => setTimeout(r, 1500));
  assert.notEqual((await state()).sessions[tk]?.state, 'working', 'project chat stop button must not count for the thread');
  await tp.evaluate(() => window.fake.pchat(false));
  assert.equal((await state()).sessions[tk]?.state !== 'completed', true);
  await tp.evaluate(() => { window.fake.working(true); window.fake.project('실행 중'); });
  await waitFor('both working', async () => { const s = await state(); return s.sessions[tk]?.state === 'working' && s.sessions[pk]?.state === 'working'; });
  await new Promise((r) => setTimeout(r, 1100));
  const before = (await state()).alerts.filter((a) => a.state === 'completed' && a.sessionKey.includes('chan_fakeA')).length;
  await tp.evaluate(() => { window.fake.working(false); window.fake.project('읽지 않은 메시지'); });
  await page.evaluate(() => window.fake.project('읽지 않은 메시지')); // every tab shows the same sidebar
  await waitFor('both completed', async () => { const s = await state(); return s.sessions[tk]?.state === 'completed' && s.sessions[pk]?.state === 'completed'; });
  await new Promise((r) => setTimeout(r, 300));
  const after = (await state()).alerts.filter((a) => a.state === 'completed' && a.sessionKey.includes('chan_fakeA')).length;
  assert.equal(after - before, 1);
  await tp.close();
  await page.evaluate(() => window.fake.project(''));
  await waitFor('read', async () => (await state()).sessions[pk]?.state === 'idle');
});
await step('no duplicate tab when focusing an open session', async () => {
  const panel = await ctx.newPage();
  const extId = new URL(sw.url()).host;
  await panel.goto(`chrome-extension://${extId}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  const before = ctx.pages().length;
  const stBefore = (await state()).sessions[key].state;
  await panel.evaluate((k) => chrome.runtime.sendMessage({ type: 'panel:focus', sessionKey: k }), key);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(ctx.pages().length, before);
  const s = await state();
  assert.ok(s.alerts.filter((a) => a.sessionKey === key).every((a) => a.read), 'alerts marked read');
  assert.equal(s.sessions[key].state, stBefore, 'reading does not change state');
  await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'panel:test-sound', kind: 'attention' }));
  const ctxs = await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }));
  assert.equal(ctxs.length, 1, 'offscreen audio document created');
  await panel.close();
});
await step('manual update check: newer release shown, no credentials sent', async () => {
  const panel = await ctx.newPage();
  const extId = new URL(sw.url()).host;
  await panel.goto(`chrome-extension://${extId}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  const u = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'panel:check-update' }));
  if (releaseRequests === 0) throw new Error('release request not intercepted (route did not apply to SW fetch)');
  assert.equal(u.available, true);
  assert.equal(u.latest.version, '9.0.0');
  assert.ok(!('authorization' in releaseHeaders) && !('cookie' in releaseHeaders), 'no credentials');
  await panel.reload();
  await panel.waitForSelector('#updateBar:not([hidden])', { timeout: 3000 });
  await panel.close();
});
// Local stand-in for a linked service (tabs opened by the extension bypass Playwright routing).
const linkServer = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>linked service</title>'); });
await new Promise((r) => linkServer.listen(0, '127.0.0.1', r));
const LINK = `http://127.0.0.1:${linkServer.address().port}/c/fake`;
await step('workspace: link quick-switch reuses its tab, palette runs it, queue drives recommendations', async () => {
  const pk = 'claude-code-web:/code/project/chan_fakeA';
  await sw.evaluate(({ k, l }) => chrome.storage.local.set({ links: { [k]: { chatgpt: l, custom: [] } } }), { k: pk, l: LINK });
  const panel = await ctx.newPage();
  const extId = new URL(sw.url()).host;
  await panel.goto(`chrome-extension://${extId}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  const n0 = ctx.pages().length;
  const opened = ctx.waitForEvent('page');
  const r1 = await panel.evaluate((url) => chrome.runtime.sendMessage({ type: 'panel:open-link', url }), LINK);
  const r2 = await panel.evaluate((url) => chrome.runtime.sendMessage({ type: 'panel:open-link', url }), LINK);
  await opened;
  assert.equal(r1.reused, false);
  assert.equal(r2.reused, true, 'second open re-activates the same tab');
  assert.equal(ctx.pages().length, n0 + 1);
  const bad = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'panel:open-link', url: 'javascript:alert(1)' }));
  assert.equal(bad.ok, false, 'non-http links rejected');
  // palette: type and Enter on the ChatGPT command -> reuses the tab again (no new page)
  await panel.bringToFront();
  await panel.keyboard.press('Control+k');
  await panel.keyboard.type('chatgpt fake project');
  await panel.waitForSelector('#cmdList li', { timeout: 2000 });
  await panel.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ctx.pages().length, n0 + 1);
  // queue item for an idle project shows up as "다음 지시 준비됨"
  await sw.evaluate((k) => chrome.storage.local.set({ queue: [{ id: 'q1', targetKey: k, text: 'next step', createdAt: 1, updatedAt: 1 }] }), pk);
  await panel.reload();
  await panel.waitForSelector('#recBox:not([hidden]) #rec li', { timeout: 3000 });
  const recText = await panel.locator('#rec').innerText();
  assert.ok(recText.includes('Fake Project A'), recText);
  await panel.close();
});
await step('IdeaDock backup import: local only, links ideas to projects, adds drafts to the queue', async () => {
  const pk = 'claude-code-web:/code/project/chan_fakeA';
  await sw.evaluate((k) => chrome.storage.local.set({ queue: [], links: { [k]: { github: 'https://github.com/example/fake-app', custom: [] } } }), pk);
  const panel = await ctx.newPage();
  const requests = [];
  panel.on('request', (r) => { if (!r.url().startsWith('chrome-extension://')) requests.push(r.url()); });
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.locator('#ideaBox summary').click();
  await panel.setInputFiles('#iFile', new URL('../tests/fixtures/ideadock-backup-v2.json', import.meta.url).pathname);
  await panel.waitForSelector('#ideas li[data-idea="i1"]', { timeout: 3000 });
  assert.equal(await panel.locator('#ideas li').count(), 2, 'completed and trashed ideas skipped');
  assert.ok((await panel.locator('#ideas li[data-idea="i1"] .qmeta').innerText()).includes('Fake Project A'));
  const stored = await sw.evaluate(() => chrome.storage.local.get('ideadock'));
  assert.ok(!JSON.stringify(stored).includes('AAAA') && !JSON.stringify(stored).includes('본문'), 'body/images not stored');
  await panel.locator('#ideas li[data-idea="i1"] .imp button').first().click();
  await waitFor('queued', async () => ((await sw.evaluate(() => chrome.storage.local.get('queue'))).queue ?? []).length === 1);
  const q = (await sw.evaluate(() => chrome.storage.local.get('queue'))).queue[0];
  assert.equal(q.targetKey, pk);
  assert.equal(q.text, '[IdeaDock · 가상 앱 개선] 로그인 화면 문구 정리');
  // unlinked idea without a chosen target is refused, not guessed
  await panel.locator('#ideas li[data-idea="i2"] .imp button').first().click();
  assert.ok((await panel.locator('#iMsg').innerText()).includes('연결된 프로젝트가 없습니다'));
  assert.deepEqual(requests, [], 'no network requests from the import');
  await sw.evaluate(() => chrome.storage.local.set({ queue: [] }));
  await panel.close();
});
await step('alert names the exact thread and opens it on click', async () => {
  await page.evaluate(() => window.fake.threads(true));
  await page.reload(); // the fixture keeps its pane across reloads; the load-time heartbeat carries it
  await new Promise((r) => setTimeout(r, 500));
  await page.evaluate(() => window.fake.project('실행 중'));
  await waitFor('w', async () => (await state()).sessions[PK]?.state === 'working');
  await page.evaluate(() => window.fake.project('읽지 않은 메시지'));
  await waitFor('unread', async () => (await state()).sessions[PK]?.state === 'completed');
  const a = (await state()).alerts.at(-1);
  assert.equal(a.label, 'Fake Project A · Synthetic thread');
  assert.equal(a.targetUrl, 'https://claude.ai/code/project/chan_fakeA?thread=t7');
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  const opened = ctx.waitForEvent('page');
  await panel.evaluate((x) => chrome.runtime.sendMessage({ type: 'panel:focus', sessionKey: x.k, targetUrl: x.u }), { k: PK, u: a.targetUrl });
  const tp = await opened;
  await tp.waitForLoadState();
  assert.equal(tp.url(), a.targetUrl, 'opens the exact thread');
  await tp.close(); await panel.close();
  await page.evaluate(() => { window.fake.threads(false); window.fake.project(''); });
  await waitFor('read', async () => (await state()).sessions[PK]?.state === 'idle');
});
await step('skip when viewing: alert recorded, no system notification', async () => {
  await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, skipWhenViewing: true } })));
  await page.bringToFront();
  const viewing = await sw.evaluate(async () => { const w = await chrome.windows.getLastFocused(); const [t] = await chrome.tabs.query({ active: true, windowId: w.id }); return { focused: w.focused, url: t?.url }; });
  await new Promise((r) => setTimeout(r, 500));
  const n = (await state()).alerts.length;
  await page.evaluate(() => window.fake.working(true));
  await waitFor('working', async () => (await sessState()) === 'working');
  await new Promise((r) => setTimeout(r, 1200));
  await page.evaluate(() => { window.fake.reply('third'); window.fake.working(false); });
  await waitFor('completed', async () => (await sessState()) === 'completed');
  await new Promise((r) => setTimeout(r, 500));
  const s = await state();
  assert.equal(s.alerts.length, n + 1, 'recorded');
  if (viewing.focused) {
    assert.equal(s.alerts.at(-1).suppressed, 'viewing', JSON.stringify({ viewing, last: s.alerts.at(-1) }));
    const last = s.alerts.at(-1);
    assert.ok(!(await notifIds()).includes(last.id), 'no system notification while viewing');
  } else results.push(`     (headless window not focused: viewing check skipped, url=${viewing.url})`);
  await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, skipWhenViewing: false } })));
});
await step('user answers in the thread (composer Enter) -> the next request alerts again', async () => {
  const tp = await ctx.newPage();
  await tp.goto('https://claude.ai/code/project/chan_fakeA?thread=t5');
  const tk = 'claude-code-web:/code/project/chan_fakeA?thread=t5';
  await waitFor('thread seen', async () => (await state()).sessions[tk]);
  const set = async (label, st) => { await tp.evaluate((l) => window.fake.project(l), label); await waitFor(label, async () => (await state()).sessions[PK]?.state === st); };
  const n0 = await pkAlerts('needs_input');
  await set('1개 스레드가 내 응답을 기다리고 있습니다', 'needs_input');
  assert.equal(await pkAlerts('needs_input'), n0 + 1);
  // A background wake (running, then the same waiting thread) must not repeat it...
  await set('실행 중', 'working');
  await set('1개 스레드가 내 응답을 기다리고 있습니다', 'needs_input');
  assert.equal(await pkAlerts('needs_input'), n0 + 1);
  // ...but after the user answers from the thread composer, a new request is a new event.
  await sw.evaluate((k) => chrome.storage.local.get('state').then((r) => { r.state.sessions[k].state = 'needs_input'; return chrome.storage.local.set({ state: r.state }); }), tk);
  await tp.focus('#tbox');
  await tp.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 300));
  await set('실행 중', 'working');
  await set('1개 스레드가 내 응답을 기다리고 있습니다', 'needs_input');
  assert.equal(await pkAlerts('needs_input'), n0 + 2);
  await tp.evaluate(() => window.fake.project(''));
  await waitFor('reset', async () => (await state()).sessions[PK]?.state === 'idle');
  await tp.close();
});
await step('missed-alert guard: approval in a background tab alerts even with skip-when-viewing on', async () => {
  await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, skipWhenViewing: true } })));
  try {
  const bg = await ctx.newPage();
  await bg.goto('https://claude.ai/code/session_bg1');
  const bk = 'claude-code-web:session_bg1';
  await waitFor('bg seen', async () => (await state()).sessions[bk]);
  await page.bringToFront(); // the user looks at another session
  await bg.evaluate(() => { window.fake.working(true); window.fake.approval(true); });
  await waitFor('approval', async () => (await state()).sessions[bk]?.state === 'needs_approval');
  await new Promise((r) => setTimeout(r, 400));
  const a = (await state()).alerts.filter((x) => x.sessionKey === bk).at(-1);
  assert.equal(a?.state, 'needs_approval');
  assert.equal(a.suppressed, undefined, 'not suppressed: the user was not viewing it');
  assert.ok((await notifIds()).includes(a.id), 'system notification shown');
  // and its completion with a new reply is not missed either
  await bg.evaluate(() => window.fake.approval(false));
  await waitFor('w', async () => (await state()).sessions[bk]?.state === 'working');
  await new Promise((r) => setTimeout(r, 1200));
  await bg.evaluate(() => { window.fake.reply('done'); window.fake.working(false); });
  await waitFor('completed', async () => (await state()).sessions[bk]?.state === 'completed');
  await new Promise((r) => setTimeout(r, 400));
  const c = (await state()).alerts.filter((x) => x.sessionKey === bk && x.state === 'completed').at(-1);
  assert.ok(c, 'completion recorded');
  assert.equal(c.suppressed, undefined, 'completion not suppressed');
  assert.ok((await notifIds()).includes(c.id), 'completion system notification shown');
  await bg.close();
  } finally {
    await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, skipWhenViewing: false } })));
  }
});
await step('wrong-alert report: marks the alert and copies grounds without names/URLs', async () => {
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  const target = (await state()).alerts.at(-1);
  const r = await panel.evaluate((id) => chrome.runtime.sendMessage({ type: 'panel:report', feedback: 'nothing-to-do', alertId: id }), target.id);
  assert.ok(r.ok);
  const rep = JSON.parse(r.text);
  assert.equal(rep.feedback, 'nothing-to-do');
  assert.ok(rep.alert.reason);
  for (const secret of ['Fake Project', 'E2E fake', 'chan_', 'session_', 'https://', 'thread=']) assert.ok(!r.text.includes(secret), `report leaks ${secret}`);
  assert.equal((await state()).alerts.find((a) => a.id === target.id).feedback.kind, 'nothing-to-do');
  // UI path: the history row offers the report buttons
  await panel.reload();
  await panel.evaluate(() => { document.getElementById('history').closest('details').open = true; });
  await panel.locator('#history li .report button').first().click();
  const pagesBefore = ctx.pages().length;
  await panel.locator('#history li .report button[data-feedback="duplicate"]').first().click();
  await waitFor('ui report', async () => ((await state()).feedbackLog ?? []).some((f) => f.kind === 'duplicate'));
  await waitFor('report message', async () => (await panel.locator('#reportMsg').innerText()).includes('기록했'));
  assert.equal(ctx.pages().length, pagesBefore, 'reporting must not open the thread');
  const bad = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'panel:report', feedback: 'bogus' }));
  assert.equal(bad.ok, false, 'unknown feedback kind rejected');
  await panel.close();
});
await step('SnapPrompt: opens with an opaque project token, result lands in that project queue', async () => {
  await sw.evaluate(() => chrome.storage.local.set({ queue: [] }));
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.waitForSelector('li');
  await panel.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
  const opened = ctx.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
  // the project row of Fake Project A (active or quiet list)
  await panel.locator('li', { hasText: 'Fake Project A' }).locator('button', { hasText: 'SnapPrompt' }).first().click({ timeout: 5000 });
  const sp = await opened;
  assert.ok(sp, 'SnapPrompt window opened');
  // Windows opened by the extension skip Playwright routing on their first load; reload through the route.
  await sp.goto(sp.url());
  const u = new URL(sp.url());
  assert.equal(u.origin, 'https://oyueo-mm.github.io');
  assert.match(u.searchParams.get('project'), /^p-[a-z0-9]{8}$/);
  assert.ok(!sp.url().includes('chan_'), 'no claude.ai id in the URL');
  assert.equal(u.searchParams.get('return'), `chrome-extension://${new URL(sw.url()).host}`);
  // A page we did not open is ignored even with the right format.
  const stranger = await ctx.newPage();
  await stranger.goto('https://oyueo-mm.github.io/SnapPrompt/');
  await stranger.evaluate((x) => { try { window.opener?.postMessage(x, '*'); } catch {} }, { type: 'snapprompt/result', version: 1, project: u.searchParams.get('project'), target: 'claude', markdown: 'stranger' });
  await stranger.close();
  const ret = u.searchParams.get('return');
  const getQueue = async () => (await sw.evaluate(() => chrome.storage.local.get('queue'))).queue ?? [];
  await sp.evaluate(() => {
    window.__acks = [];
    window.addEventListener('message', (e) => { if (e.source === window.opener) window.__acks.push({ origin: e.origin, data: e.data }); });
    window.__send = async (ret, extra, nImages = 1) => {
      const c = document.createElement('canvas'); c.width = 2; c.height = 2;
      const png = await new Promise((r) => c.toBlob(r, 'image/png'));
      const q = new URLSearchParams(location.search);
      const images = Array.from({ length: nImages }, (_, i) => ({ name: `snapprompt-${i + 1}.png`, png, width: 2, height: 2 }));
      window.opener.postMessage({ type: 'snapprompt/result', version: 1, project: q.get('project'), target: 'claude', markdown: '1. 버튼 색을 바꿔 주세요', images, ...extra }, ret);
    };
  });
  const acksFor = async (id) => (await sp.evaluate(() => window.__acks)).filter((a) => a.data?.id === id);
  // v0.7.0-compatible sender (no id): still queued, no ACK expected.
  await sp.evaluate((ret) => window.__send(ret, {}), ret);
  await waitFor('queued (no id)', async () => (await getQueue()).length === 1);
  let q = await getQueue();
  assert.equal(q[0].targetKey, PK);
  assert.equal(q[0].text, '1. 버튼 색을 바꿔 주세요');
  assert.equal(q[0].images, 1, 'image stored with the queue item');
  // v1 with id: ACK only after the queue item is durably stored.
  const id1 = 'aaaaaaaa-1111-4111-8111-111111111111';
  await sp.evaluate(([ret, id]) => window.__send(ret, { id }), [ret, id1]);
  await waitFor('ack ok', async () => (await acksFor(id1)).length === 1);
  const [a1] = await acksFor(id1);
  assert.deepEqual(a1.data, { type: 'snapprompt/ack', version: 1, id: id1, ok: true });
  assert.equal(a1.origin, `chrome-extension://${new URL(sw.url()).host}`);
  assert.equal((await getQueue()).length, 2, 'stored before the ACK');
  // Safe retry: same id twice (one racing) -> acknowledged, queued once.
  await sp.evaluate(([ret, id]) => Promise.all([window.__send(ret, { id }), window.__send(ret, { id })]), [ret, id1]);
  await waitFor('dup acks', async () => (await acksFor(id1)).length === 3);
  assert.ok((await acksFor(id1)).every((a) => a.data.ok === true));
  assert.equal((await getQueue()).length, 2, 'duplicate id not queued again');
  // Two different ids at once: both stored, both remembered, retries of both add nothing.
  const idA = 'dddddddd-4444-4444-8444-444444444444', idB = 'eeeeeeee-5555-4555-8555-555555555555';
  await sp.evaluate(([ret, a, b]) => Promise.all([window.__send(ret, { id: a }), window.__send(ret, { id: b })]), [ret, idA, idB]);
  await waitFor('acks A/B', async () => (await acksFor(idA)).length === 1 && (await acksFor(idB)).length === 1);
  assert.equal((await getQueue()).length, 4);
  const ledger = (await sw.evaluate(() => chrome.storage.local.get('snapAckLedger'))).snapAckLedger.map((e) => e.id);
  assert.ok(ledger.includes(idA) && ledger.includes(idB), 'no lost ledger write');
  await sp.evaluate(([ret, a, b]) => Promise.all([window.__send(ret, { id: a }), window.__send(ret, { id: b })]), [ret, idA, idB]);
  await waitFor('retry acks A/B', async () => (await acksFor(idA)).length === 2 && (await acksFor(idB)).length === 2);
  assert.equal((await getQueue()).length, 4, 'retries not queued again');
  // Partial content is refused as a whole, with the reason.
  const id2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  await sp.evaluate(([ret, id]) => window.__send(ret, { id }, 21), [ret, id2]);
  await waitFor('ack refused', async () => (await acksFor(id2)).length === 1);
  assert.deepEqual((await acksFor(id2))[0].data, { type: 'snapprompt/ack', version: 1, id: id2, ok: false, reason: 'too-large' });
  const id3 = 'cccccccc-3333-4333-8333-333333333333';
  await sp.evaluate(([ret, id]) => window.__send(ret, { id, images: [{ name: 'x', png: new Blob(['<svg/>'], { type: 'image/svg+xml' }) }] }, 0), [ret, id3]);
  await waitFor('ack format', async () => (await acksFor(id3)).length === 1);
  assert.equal((await acksFor(id3))[0].data.reason, 'format');
  assert.equal((await getQueue()).length, 4, 'refused results are not queued');
  // Fix-check extension: separate instructions + before/after pair, later resolved from SnapPrompt.
  const id4 = 'ffffffff-6666-4666-8666-666666666666';
  await sp.evaluate(([ret, id]) => window.__send(ret, { id, checks: [{ id: 'c1', text: '버튼 색' }, { id: 'c2', text: '여백 8px' }], compare: { before: 0, after: 1 } }, 2), [ret, id4]);
  await waitFor('ack checks', async () => (await acksFor(id4)).length === 1);
  assert.equal((await acksFor(id4))[0].data.ok, true);
  q = await getQueue();
  const it4 = q.at(-1);
  assert.deepEqual(it4.checks, [{ id: 'c1', text: '버튼 색', done: false }, { id: 'c2', text: '여백 8px', done: false }]);
  assert.deepEqual(it4.compare, { before: 0, after: 1 });
  const resolve = (rid, resolved) => sp.evaluate(([ret, rid, ref, resolved]) => {
    const q = new URLSearchParams(location.search);
    window.opener.postMessage({ type: 'snapprompt/resolve', version: 1, id: rid, ref, project: q.get('project'), resolved }, ret);
  }, [ret, rid, id4, resolved]);
  const r1 = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await resolve(r1, ['c1']);
  await waitFor('resolve ack', async () => (await acksFor(r1)).length === 1);
  assert.equal((await acksFor(r1))[0].data.ok, true);
  assert.deepEqual((await getQueue()).at(-1).checks.map((c) => c.done), [true, false]);
  const r2 = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await resolve(r2, ['nope']);
  await waitFor('resolve refused', async () => (await acksFor(r2)).length === 1);
  assert.deepEqual((await acksFor(r2))[0].data, { type: 'snapprompt/ack', version: 1, id: r2, ok: false, reason: 'format' });
  await panel.evaluate(() => { document.getElementById('queueBox').open = true; });
  const li4 = panel.locator('#queue li', { hasText: '해결 1/2' });
  await li4.waitFor();
  assert.equal(await li4.locator('button', { hasText: '미해결만 복사' }).count(), 1);
  assert.equal(await li4.locator('button', { hasText: '수정 전 이미지 복사' }).count(), 1);
  // Ticking in AgentDock works too (no SnapPrompt needed).
  await li4.locator('input[type=checkbox]').nth(1).click(); // the list re-renders on save, so click (not check)
  await waitFor('ticked', async () => (await getQueue()).at(-1).checks.every((c) => c.done));
  await sw.evaluate((id) => chrome.storage.local.get('queue').then((r) => chrome.storage.local.set({ queue: r.queue.filter((x) => x.id !== id) })), it4.id);
  await waitFor('back to 4', async () => (await getQueue()).length === 4);
  // Orphan cleanup never touches a fresh write (a receive in progress), only old leftovers.
  await panel.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('agentdock-snap');
    r.onsuccess = () => {
      const t = r.result.transaction('images', 'readwrite');
      t.objectStore('images').put({ blobs: [], at: 0 }, 'orphan-old');
      t.objectStore('images').put({ blobs: [], at: Date.now() }, 'orphan-new');
      t.oncomplete = () => { r.result.close(); res(); };
    };
  }));
  // Images survive closing the panel: a fresh panel offers the copy button from the stored item.
  await panel.close();
  const panel2 = await ctx.newPage();
  await panel2.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel2.waitForFunction(() => document.body.dataset.ready === '1');
  await panel2.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
  await panel2.waitForSelector('#queue li button:has-text("이미지 복사")');
  const blobs = await panel2.evaluate(async (id) => new Promise((res) => {
    const r = indexedDB.open('agentdock-snap');
    r.onsuccess = () => { const g = r.result.transaction('images').objectStore('images').get(id); g.onsuccess = () => res(g.result?.blobs?.length ?? 0); };
  }), q[0].id);
  assert.equal(blobs, 1);
  await waitFor('pruned', async () => {
    const keys = await panel2.evaluate(() => new Promise((res) => {
      const r = indexedDB.open('agentdock-snap');
      r.onsuccess = () => { const g = r.result.transaction('images').objectStore('images').getAllKeys(); g.onsuccess = () => { res(g.result); r.result.close(); }; };
    }));
    return !keys.includes('orphan-old') && keys.includes('orphan-new') && keys.includes(q[0].id);
  });
  // Deleting the item deletes its images.
  await panel2.locator('#queue li').first().locator('button', { hasText: '삭제' }).click();
  await waitFor('deleted', async () => (await getQueue()).length === 3);
  await sp.close(); await panel2.close();
  await sw.evaluate(() => chrome.storage.local.set({ queue: [], snapAckLedger: [] }));
  const cleanup = await ctx.newPage();
  await cleanup.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await cleanup.waitForFunction(() => document.body.dataset.ready === '1');
  await cleanup.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('agentdock-snap'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
  await cleanup.close();
});
await step('workspace: save open Claude tabs, reopen only the missing ones', async () => {
  const extra = await ctx.newPage();
  await extra.goto('https://claude.ai/code/session_ws_extra');
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => { document.getElementById('dataBox').open = true; });
  await panel.fill('#wsName', '테스트 공간');
  await panel.click('#wsSave');
  await panel.waitForFunction(() => /탭 \d+개를 저장/.test(document.getElementById('wsMsg').textContent));
  const [ws] = (await sw.evaluate(() => chrome.storage.local.get('workspaces'))).workspaces;
  assert.equal(ws.name, '테스트 공간');
  assert.ok(ws.urls.includes('https://claude.ai/code/session_e2e1') && ws.urls.includes('https://claude.ai/code/session_ws_extra'));
  assert.ok(ws.urls.every((u) => u.startsWith('https://claude.ai/')));
  await extra.close();
  const reopened = ctx.waitForEvent('page', { timeout: 8000 });
  await panel.locator('#wsList li', { hasText: '테스트 공간' }).locator('button', { hasText: '열기' }).click();
  const np = await reopened;
  await panel.waitForFunction(() => /1개 열고, 이미 열린 \d+개는 그대로/.test(document.getElementById('wsMsg').textContent));
  await np.waitForLoadState().catch(() => {});
  assert.equal(np.url(), 'https://claude.ai/code/session_ws_extra');
  assert.equal(page.url(), 'https://claude.ai/code/session_e2e1', 'already-open tab not navigated');
  await np.close(); await panel.close();
  await sw.evaluate(() => chrome.storage.local.remove('workspaces'));
});
await step('focus mode (★) silences other projects, rename (✎) names alerts and the list', async () => {
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.waitForSelector('#sessions li, #quiet li');
  await panel.evaluate(() => { document.getElementById('quietBox').open = true; });
  const row = panel.locator('#sessions li, #quiet li', { hasText: 'E2E fake session' }).first();
  await row.hover(); await row.locator('button.focus').click();
  await waitFor('focus saved', async () => (await sw.evaluate(() => chrome.storage.local.get('settings'))).settings.focusKeys?.includes('claude-code-web:session_e2e1'));
  await panel.waitForFunction(() => !document.getElementById('focusBar').hidden && /1개만 알림/.test(document.getElementById('focusText').textContent));
  // Another project finishing: recorded, but no system notification.
  const before = (await notifIds()).length;
  const alertsBefore = (await state()).alerts.length;
  await page.evaluate(() => window.fake.project('실행 중'));
  await waitFor('w', async () => (await state()).sessions[PK]?.state === 'working');
  await page.evaluate(() => window.fake.project('읽지 않은 메시지'));
  await waitFor('c', async () => (await state()).sessions[PK]?.state === 'completed');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await state()).alerts.length, alertsBefore + 1, 'still recorded');
  assert.equal((await notifIds()).length, before, 'unfocused project: no system notification');
  await page.evaluate(() => window.fake.project(''));
  await waitFor('read', async () => (await state()).sessions[PK]?.state === 'idle');
  // Rename inline; the list and the next alert use the name.
  await row.hover(); await row.locator('button.rename').click();
  await panel.fill('.rename-input', '  내 세션\n ');
  await panel.press('.rename-input', 'Enter');
  await waitFor('name saved', async () => (await sw.evaluate(() => chrome.storage.local.get('settings'))).settings.projectNames?.['claude-code-web:session_e2e1'] === '내 세션');
  await panel.waitForFunction(() => [...document.querySelectorAll('#sessions .label, #quiet .label')].some((e) => e.textContent === '내 세션'));
  await page.evaluate(() => { window.fake.working(true); window.fake.approval(true); });
  await waitFor('approval', async () => (await sessState()) === 'needs_approval');
  const a = await waitFor('alert', async () => (await state()).alerts.findLast((x) => x.sessionKey === 'claude-code-web:session_e2e1' && x.state === 'needs_approval'));
  assert.equal(a.label, '내 세션');
  assert.ok((await notifIds()).some((id) => id === a.id), 'focused project still notifies');
  await page.evaluate(() => { window.fake.approval(false); window.fake.working(false); });
  await waitFor('done', async () => (await sessState()) !== 'needs_approval');
  // Empty restores the detected name; focus off button clears focus.
  const named = panel.locator('#sessions li, #quiet li', { hasText: '내 세션' }).first();
  await named.hover(); await named.locator('button.rename').click();
  await panel.fill('.rename-input', '');
  await panel.press('.rename-input', 'Enter');
  await waitFor('name cleared', async () => !(await sw.evaluate(() => chrome.storage.local.get('settings'))).settings.projectNames?.['claude-code-web:session_e2e1']);
  await panel.click('#focusOff');
  await waitFor('focus off', async () => (await sw.evaluate(() => chrome.storage.local.get('settings'))).settings.focusKeys.length === 0);
  await panel.close();
});
await step('project groups: assign via ▦, group ★/🔔 apply to all members, collapsed group still shows what needs attention', async () => {
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => { document.getElementById('quietBox').open = true; });
  const settingsNow = async () => (await sw.evaluate(() => chrome.storage.local.get('settings'))).settings;
  const assign = async (k, group) => {
    const row = panel.locator(`li[data-key="${k}"]`).first();
    await row.hover(); await row.locator('button.group').click();
    await panel.fill('.rename-input', group);
    await panel.press('.rename-input', 'Enter');
  };
  await assign(key, ' 업무 ');
  await waitFor('grouped', async () => (await settingsNow()).projectGroups?.[key] === '업무');
  await assign(PK, '업무');
  await waitFor('grouped 2', async () => (await settingsNow()).projectGroups?.[PK] === '업무');
  // Threads of a grouped project follow it, so the header counts them too.
  await panel.waitForFunction(() => [...document.querySelectorAll('.group-head')].some((h) => /업무 \(\d+\)/.test(h.textContent)));
  assert.equal(await panel.evaluate(() => document.querySelectorAll('#groupNames option').length), 1, 'existing group offered');
  const head = panel.locator('.group-head', { hasText: '업무' }).first();
  await head.locator('button.gfocus').click();
  await waitFor('group focus', async () => { const f = (await settingsNow()).focusKeys; return f.includes(key) && f.includes(PK); });
  await head.locator('button.gmode').click();
  await waitFor('group mode', async () => { const m = (await settingsNow()).alertModes; return m[key] === 'attention' && m[PK] === 'attention'; });
  // Collapse: members hidden, but an approval inside is still announced on the header.
  await panel.locator('.group-head', { hasText: '업무' }).first().click();
  await panel.waitForFunction((k) => !document.querySelector(`li[data-key="${k}"]`), key);
  await page.evaluate(() => { window.fake.working(true); window.fake.approval(true); });
  await waitFor('approval', async () => (await sessState()) === 'needs_approval');
  await panel.waitForFunction(() => [...document.querySelectorAll('.group-head')].some((h) => /확인 필요 1/.test(h.textContent)));
  await page.evaluate(() => { window.fake.approval(false); window.fake.working(false); });
  await waitFor('resolved', async () => (await sessState()) !== 'needs_approval');
  // Cleanup: expand, clear groups, focus and modes.
  await panel.evaluate(() => localStorage.removeItem('ad.collapsedGroups'));
  await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => chrome.storage.local.set({ settings: { ...r.settings, projectGroups: {}, focusKeys: [], alertModes: {} } })));
  await panel.close();
});
await step('renotify max: setting saved from the panel and clamped to 1..10', async () => {
  const r = await sw.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    return settings.renotifyMax;
  });
  assert.equal(r ?? 5, 5, 'default 5');
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => { document.getElementById('renotifyMax').closest('details').open = true; });
  await panel.fill('#renotifyMax', '2');
  await panel.dispatchEvent('#renotifyMax', 'change');
  await waitFor('saved', async () => (await sw.evaluate(() => chrome.storage.local.get('settings'))).settings.renotifyMax === 2);
  await panel.fill('#renotifyMax', '99');
  await panel.dispatchEvent('#renotifyMax', 'change');
  await waitFor('clamped', async () => (await sw.evaluate(() => chrome.storage.local.get('settings'))).settings.renotifyMax === 10);
  await panel.close();
  await sw.evaluate(() => chrome.storage.local.get('settings').then((x) => chrome.storage.local.set({ settings: { ...x.settings, renotifyMax: 5 } })));
});
await step('side by side: tiles open pages into separate windows without reloading them; opens missing ones', async () => {
  await page.evaluate(() => { window.__tileMarker = 42; });
  const other = await ctx.newPage(); // shares a window with the test page if Chrome puts it there
  await other.goto('https://claude.ai/code/session_tile_b');
  // The same call the panel's buttons make. Playwright emulates window.screen (1280x720) while headless
  // Chrome's real display is 800x600, so the test passes the real display as the work area.
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  const res = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'panel:tile', urls: ['https://claude.ai/code/session_e2e1', 'https://claude.ai/code/session_tile_b', 'https://claude.ai/code/session_tile_c', 'https://evil.example/'], area: { left: 0, top: 0, width: 800, height: 600 } }));
  assert.deepEqual(res, { tiled: 3, opened: 1, unplaced: 0 });
  // Playwright resizes a newly opened page to its emulated viewport once it attaches, so tile again
  // after it loaded: the second run reuses all three windows and opens nothing.
  const np = ctx.pages().find((p) => p.url().includes('session_tile_c')) ?? await ctx.waitForEvent('page');
  await np.waitForLoadState().catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  const res2 = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'panel:tile', urls: ['https://claude.ai/code/session_e2e1', 'https://claude.ai/code/session_tile_b', 'https://claude.ai/code/session_tile_c'], area: { left: 0, top: 0, width: 800, height: 600 } }));
  assert.deepEqual(res2, { tiled: 3, opened: 0, unplaced: 0 });
  await panel.close();
  const wins = await sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
    const out = {};
    for (const t of tabs) {
      const w = await chrome.windows.get(t.windowId, { populate: false });
      const n = (await chrome.tabs.query({ windowId: t.windowId })).length;
      out[new URL(t.url || t.pendingUrl).pathname] = { win: t.windowId, n, left: w.left, top: w.top, width: w.width, height: w.height };
    }
    return out;
  });
  const a = wins['/code/session_e2e1'], b = wins['/code/session_tile_b'], c = wins['/code/session_tile_c'];
  assert.ok(a && b && c, JSON.stringify(wins));
  assert.equal(new Set([a.win, b.win, c.win]).size, 3, 'one window each');
  assert.ok([a, b, c].every((w) => w.n === 1), 'each tile window holds only its page');
  // 800x600 is not wide enough for three columns: two on top, one full-width below.
  assert.deepEqual([a, b, c].map(({ left, top, width, height }) => [left, top, width, height]), [[0, 0, 400, 300], [400, 0, 400, 300], [0, 300, 800, 300]]);
  assert.equal(await page.evaluate(() => window.__tileMarker), 42, 'tiled page was not reloaded');
  assert.equal(page.url(), 'https://claude.ai/code/session_e2e1');
  for (const p of ctx.pages()) if (/session_tile_[bc]/.test(p.url())) await p.close();
});
await step('backup: file has settings/queue/links/workspace (+images), no history; restore merge, replace, undo', async () => {
  const host = new URL(sw.url()).host;
  const PKB = 'claude-code-web:/code/project/chan_BACKUP';
  await sw.evaluate((pk) => chrome.storage.local.set({
    queue: [{ id: 'qbk1', targetKey: pk, text: '백업 지시문', createdAt: 1, updatedAt: 1, images: 1 }],
    links: { [pk]: { github: 'https://github.com/example/b', custom: [] } },
    workspaces: [{ id: 'wbk1', name: '백업 공간', createdAt: 1, urls: ['https://claude.ai/code/session_e2e1'] }],
  }), PKB);
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('agentdock-snap', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('images');
    r.onsuccess = () => { const t = r.result.transaction('images', 'readwrite'); t.objectStore('images').put({ blobs: [new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })], at: Date.now() }, 'qbk1'); t.oncomplete = () => { r.result.close(); res(); }; };
  }));
  await panel.evaluate(() => { document.getElementById('dataBox').open = true; });
  await panel.check('#bkImages');
  const dl = panel.waitForEvent('download');
  await panel.click('#bkExport');
  const download = await dl;
  assert.match(download.suggestedFilename(), /^agentdock-backup-\d{8}-\d{4}\.json$/);
  const file = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(file.format, 'agentdock-backup');
  assert.equal(file.queue[0].text, '백업 지시문');
  assert.equal(file.images.qbk1.length, 1);
  assert.equal(file.workspaces[0].name, '백업 공간');
  for (const k of ['state', 'alerts', 'projectSignals', 'feedbackLog', 'sessions']) assert.ok(!(k in file), `no ${k} in backup`);
  // Lose everything, then merge the file back.
  await sw.evaluate(() => chrome.storage.local.set({ queue: [], links: {}, workspaces: [] }));
  await panel.evaluate(() => new Promise((res) => { const r = indexedDB.open('agentdock-snap'); r.onsuccess = () => { const t = r.result.transaction('images', 'readwrite'); t.objectStore('images').delete('qbk1'); t.oncomplete = () => { r.result.close(); res(); }; }; }));
  await panel.setInputFiles('#bkFile', { name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  await panel.waitForSelector('#bkPreview:not([hidden])');
  assert.match(await panel.textContent('#bkSummary'), /대기열 1개 \(이미지 1장\)/);
  await Promise.all([panel.waitForEvent('load'), panel.click('#bkMerge')]);
  await panel.waitForFunction(() => /합쳤습니다/.test(document.getElementById('bkMsg').textContent));
  let st = await sw.evaluate(() => chrome.storage.local.get(['queue', 'links', 'workspaces']));
  assert.equal(st.queue[0].text, '백업 지시문');
  assert.equal(st.links['claude-code-web:/code/project/chan_BACKUP'].github, 'https://github.com/example/b');
  assert.equal(st.workspaces[0].name, '백업 공간');
  const imgs = await panel.evaluate(() => new Promise((res) => { const r = indexedDB.open('agentdock-snap'); r.onsuccess = () => { const g = r.result.transaction('images').objectStore('images').get('qbk1'); g.onsuccess = () => { res(g.result?.blobs?.length ?? 0); r.result.close(); }; }; }));
  assert.equal(imgs, 1, 'image restored');
  // Replace with an edited backup, then undo.
  const edited = { ...file, queue: [{ ...file.queue[0], id: 'qbk2', text: '바뀐 지시문', images: undefined }], images: {} };
  await panel.evaluate(() => { document.getElementById('dataBox').open = true; });
  await panel.setInputFiles('#bkFile', { name: 'e.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(edited)) });
  await panel.waitForSelector('#bkPreview:not([hidden])');
  await Promise.all([panel.waitForEvent('load'), panel.click('#bkReplace')]);
  st = await sw.evaluate(() => chrome.storage.local.get('queue'));
  assert.deepEqual(st.queue.map((x) => x.text), ['바뀐 지시문']);
  await panel.evaluate(() => { document.getElementById('dataBox').open = true; });
  await panel.waitForSelector('#bkUndo:not([hidden])');
  await Promise.all([panel.waitForEvent('load'), panel.click('#bkUndo')]);
  st = await sw.evaluate(() => chrome.storage.local.get('queue'));
  assert.deepEqual(st.queue.map((x) => x.text), ['백업 지시문']);
  // A broken file is refused with a reason.
  await panel.evaluate(() => { document.getElementById('dataBox').open = true; });
  await panel.setInputFiles('#bkFile', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"other"}') });
  await panel.waitForFunction(() => /복원할 수 없습니다/.test(document.getElementById('bkMsg').textContent));
  await panel.close();
  await sw.evaluate(() => chrome.storage.local.set({ queue: [], links: {}, workspaces: [] }));
});
await step('analytics: real alerts are counted (incl. response time) and shown; no network', async () => {
  const st = await sw.evaluate(() => chrome.storage.local.get(['state', 'stats']));
  assert.ok(!('stats' in st.state), 'stats are kept outside the frequently written state');
  const days = Object.values(st.stats ?? {});
  const sum = (f) => days.reduce((n, d) => n + f(d), 0);
  assert.ok(sum((d) => d.counts.completed) >= 1, 'completions counted');
  assert.ok(sum((d) => d.counts.needs_approval + d.counts.needs_input) >= 1, 'attention requests counted');
  assert.ok(sum((d) => d.responseCount) >= 1, 'a resolved approval/input produced a response time');
  const ap = await ctx.newPage();
  const requests = [];
  ap.on('request', (r) => { if (!r.url().startsWith('chrome-extension://')) requests.push(r.url()); });
  await ap.goto(`chrome-extension://${new URL(sw.url()).host}/analytics/analytics.html`);
  await ap.waitForSelector('#tiles .tile');
  const completedTile = await ap.locator('#tiles .tile').first().locator('.v').textContent();
  assert.equal(Number(completedTile), sum((d) => d.counts.completed));
  assert.ok(await ap.locator('#daily svg path.s1').count() >= 1, 'daily bars drawn');
  await ap.click('[data-range="30"]');
  assert.equal(await ap.locator('#dailyTable tbody tr').count(), 30);
  assert.deepEqual(requests, [], 'analytics page makes no requests');
  await ap.close();
});
await step('diagnostics: an added stop label is detected live (no reload), removal restores built-ins', async () => {
  await waitFor('idle-ish', async () => !['working', 'needs_approval'].includes(await sessState()));
  await page.evaluate(() => { const b = document.createElement('button'); b.id = 'customStop'; b.textContent = '작업 멈추기'; document.body.append(b); });
  await new Promise((r) => setTimeout(r, 800));
  assert.notEqual(await sessState(), 'working', 'unknown label is not detected by built-in rules');
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => { document.getElementById('ovList').closest('details').open = true; });
  await panel.selectOption('#ovKind', 'stop');
  await panel.fill('#ovPhrase', '.*'); // literal, harmless
  await panel.click('#ovAdd');
  await panel.fill('#ovPhrase', '작업 멈추기');
  await panel.press('#ovPhrase', 'Enter');
  await panel.waitForFunction(() => document.querySelectorAll('#ovList li').length === 2);
  await waitFor('working via custom label', async () => (await sessState()) === 'working');
  assert.equal((await state()).sessions[key].evidence, 'custom-stop');
  assert.equal(await page.evaluate(() => !!document.getElementById('customStop')), true, 'page was not reloaded');
  // Bad input is refused with a reason.
  await panel.fill('#ovPhrase', 'x');
  await panel.click('#ovAdd');
  await panel.waitForFunction(() => /2글자 이상/.test(document.getElementById('ovMsg').textContent));
  // Removing the phrase while its button is still on screen is a rule change, not the run ending.
  await page.evaluate(() => window.fake.reply('synthetic reply during the run')); // a reply arrived, too
  await new Promise((r) => setTimeout(r, 1200)); // longer than the minimum working time
  const alertsBefore = (await state()).alerts.filter((a) => a.sessionKey === key && a.state === 'completed').length;
  await panel.click('#ovClear');
  await panel.waitForFunction(() => document.querySelectorAll('#ovList li').length === 0);
  await waitFor('not working', async () => (await sessState()) !== 'working');
  await new Promise((r) => setTimeout(r, 1500)); // past the completion confirm delay
  assert.notEqual(await sessState(), 'completed', 'rule change must not read as completed');
  assert.equal((await state()).alerts.filter((a) => a.sessionKey === key && a.state === 'completed').length, alertsBefore, 'no completion alert');
  await page.evaluate(() => document.getElementById('customStop').remove());
  const o = (await sw.evaluate(() => chrome.storage.local.get('labelOverrides'))).labelOverrides;
  assert.deepEqual(o.stop, []);
  await panel.close();
});
await step('health hints: none while watched; "no tab" warning and long-run hint from stored state', async () => {
  await waitFor('watch recorded', async () => (await state()).watch?.sidebarAt > 0, 20000);
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  assert.equal(await panel.evaluate(() => document.getElementById('health').hidden), true, 'no hints while a Claude Code tab with the sidebar reports in');
  // Patch stored state: { sessions: { key: record | null }, watch }.
  const edit = (patch) => sw.evaluate(async (p) => {
    const { state } = await chrome.storage.local.get('state');
    for (const [k, v] of Object.entries(p.sessions ?? {})) {
      if (v) { state.sessions[k] = { ...v, stateSince: Date.now() - v.ageMs, lastSeenAt: Date.now() }; state.heartbeats[k] = Date.now(); }
      else { delete state.sessions[k]; delete state.heartbeats[k]; }
    }
    if (p.watchAgeMs !== undefined) state.watch = { pageAt: Date.now() - p.watchAgeMs, sidebarAt: Date.now() - p.watchAgeMs };
    // Liveness-only edits don't re-render the panel by design; a visible change makes it read this state now
    // (the open fake tab would refresh `watch` with its next heartbeat before the 30 s panel timer).
    if (p.watchAgeMs !== undefined) state.usage = { label: `e2e ${Date.now()}`, at: Date.now() };
    await chrome.storage.local.set({ state });
  }, patch);
  const LR = 'claude-code-web:session_longrun';
  await edit({ sessions: { [LR]: { sessionKey: LR, state: 'working', ageMs: 70 * 60000, label: 'Long run', url: 'https://claude.ai/code/session_longrun', confidence: 'high', evidence: 'x', source: 'dom-rule', acknowledged: true } } });
  await panel.waitForFunction(() => [...document.querySelectorAll('#health li')].some((l) => /'Long run' 작업 중 7\d분째/.test(l.textContent)));
  await edit({ watchAgeMs: 10 * 60000 });
  await panel.waitForFunction(() => { const l = document.querySelectorAll('#health li'); return l.length === 1 && l[0].className === 'hint-warn' && /Claude Code 탭 다시 연결/.test(l[0].textContent); });
  await edit({ sessions: { [LR]: null }, watchAgeMs: 0 });
  await panel.waitForFunction(() => document.getElementById('health').hidden);
  await panel.close();
});
await step('GitHub status: off by default (no repository calls), link form is not reset by live updates', async () => {
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => { document.getElementById('linksBox').open = true; });
  await panel.waitForFunction(() => /GitHub 조회: 꺼짐/.test(document.getElementById('ghStatus').textContent));
  await panel.fill('#l-github', 'https://github.com/acme/app');
  await panel.check('#l-watch');
  // Live state updates (heartbeats, sidebar) re-render the panel; typing must survive them.
  await page.evaluate(() => window.fake.project('실행 중'));
  await waitFor('w', async () => (await state()).sessions[PK]?.state === 'working');
  await page.evaluate(() => window.fake.project(''));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await panel.inputValue('#l-github'), 'https://github.com/acme/app');
  assert.equal(await panel.isChecked('#l-watch'), true);
  // Without the optional permission nothing but the release list is ever requested.
  await sw.evaluate(() => chrome.alarms.get('github').then((a) => a && chrome.alarms.create('github', { when: Date.now() + 50, periodInMinutes: 5 })));
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(githubPaths.every((p) => p === '/repos/oyueo-mm/AgentDock/releases'), JSON.stringify(githubPaths));
  assert.deepEqual((await sw.evaluate(() => chrome.permissions.getAll())).origins.filter((o) => o.includes('github')), []);
  await panel.close();
});
await step('appearance: theme and compact view are panel-only, saved, and keep session rows', async () => {
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await panel.evaluate(() => { document.getElementById('theme').closest('details').open = true; });
  const bg = () => panel.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await panel.emulateMedia({ colorScheme: 'light' });
  await panel.selectOption('#theme', 'dark');
  await panel.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await bg(), 'rgb(30, 31, 34)');
  await panel.selectOption('#theme', 'light');
  await panel.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await panel.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await bg(), 'rgb(255, 255, 255)');
  await panel.selectOption('#theme', 'system');
  await panel.waitForFunction(() => !('theme' in document.documentElement.dataset));
  assert.equal(await bg(), 'rgb(30, 31, 34)');
  const rows = await panel.locator('#sessions li').count();
  await panel.click('#compactBtn');
  await panel.waitForFunction(() => document.body.classList.contains('compact'));
  assert.equal(await panel.locator('#sessions li').count(), rows);
  assert.equal(await panel.isVisible('#queueBox'), false);
  await waitFor('appearance saved', async () => JSON.stringify(await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => [r.settings.theme, r.settings.compact]))) === '["system",true]');
  await panel.reload();
  await panel.waitForFunction(() => document.body.dataset.ready === '1' && document.body.classList.contains('compact'));
  await panel.click('#compactBtn');
  await panel.waitForFunction(() => !document.body.classList.contains('compact'));
  await panel.close();
});

await step('performance: heartbeat-only writes do not re-render the panel; real changes do; hidden panel waits', async () => {
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/sidepanel.html`);
  await panel.waitForFunction(() => document.body.dataset.ready === '1');
  await new Promise((r) => setTimeout(r, 500));
  const loads = () => panel.evaluate(() => Number(document.body.dataset.loads ?? 0));
  const before = await loads();
  await sw.evaluate(async () => {
    for (let i = 0; i < 5; i++) {
      const { state } = await chrome.storage.local.get('state');
      state.heartbeats = Object.fromEntries(Object.keys(state.heartbeats ?? {}).map((k) => [k, Date.now() + i]));
      state.watch = { pageAt: Date.now(), sidebarAt: Date.now() };
      for (const sess of Object.values(state.sessions)) sess.lastSeenAt = Date.now() + i; // what a page heartbeat writes
      await chrome.storage.local.set({ state });
    }
  });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await loads(), before, 'liveness-only writes must not reload the panel');
  await sw.evaluate(async () => { const { state } = await chrome.storage.local.get('state'); state.alerts = [...state.alerts]; state.usage = { label: 'perf-test', at: Date.now() }; await chrome.storage.local.set({ state }); });
  await panel.waitForFunction((b) => Number(document.body.dataset.loads) > b, before);
  await panel.close();
});

await step('dashboard: read-only page shows each project with Claude state and its timeline, no network', async () => {
  const before = githubPaths.length;
  const dash = await ctx.newPage();
  const requests = [];
  dash.on('request', (r) => { if (!r.url().startsWith('chrome-extension://')) requests.push(r.url()); });
  await dash.goto(`chrome-extension://${new URL(sw.url()).host}/dashboard/dashboard.html`);
  await dash.waitForFunction(() => document.body.dataset.ready === '1');
  const cards = await dash.locator('#projects article').count();
  assert.ok(cards >= 1, 'at least one project card');
  const first = dash.locator('#projects article').first();
  assert.match(await first.textContent(), /Claude/);
  assert.match(await first.textContent(), /타임라인/);
  // Without the optional GitHub permission no GitHub or harness line is shown.
  assert.equal(await dash.locator('.src-github').count(), 1, 'only the legend mentions GitHub');
  assert.deepEqual(requests, []);
  assert.equal(githubPaths.length, before);
  await dash.close();
});

await step('tab closed while working -> disconnected, never completed', async () => {
  await page.evaluate(() => window.fake.working(true));
  await waitFor('working', async () => (await sessState()) === 'working');
  await waitFor('working', async () => (await sessState()) === 'working');
  const before = (await state()).alerts.length;
  const t0 = Date.now();
  await page.close();
  await waitFor('disconnected', async () => (await sessState()) === 'disconnected', 15000);
  results.push(`     close -> disconnected: ${Date.now() - t0}ms`);
  assert.equal((await state()).alerts.length, before);
});
await step('SPA navigation splits sessions', async () => {
  const p = await ctx.newPage();
  await p.goto('https://claude.ai/code/session_e2e2');
  await waitFor('s2', async () => (await state()).sessions['claude-code-web:session_e2e2']);
  await p.evaluate(() => history.pushState({}, '', '/code/session_e2e3'));
  await p.evaluate(() => window.fake.working(true));
  await waitFor('s3 working', async () => (await state()).sessions['claude-code-web:session_e2e3']?.state === 'working');
  assert.equal((await state()).sessions['claude-code-web:session_e2e2'].state, 'disconnected');
});

linkServer.close();
await ctx.close();
console.log(results.join('\n'));
if (results.some((r) => r.startsWith('FAIL'))) process.exit(1);
