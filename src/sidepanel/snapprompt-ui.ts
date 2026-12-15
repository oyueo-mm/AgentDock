import {
  acceptResolve, acceptResult, ledgerAdd, ledgerFind, makeAck, projectToken, SNAPPROMPT_ORIGIN, snapPromptUrl,
  type AckLedgerEntry, type RefuseReason, type SnapResult,
} from '../core/snapprompt';
import { newItemId, queueDraft, queueHas, removeQueueItem, resolveChecks, workspaceProjects, workspaceQueue } from './workspace-ui';
import { projectKeyOf } from '../core/alert-policy';
import { deleteImages, getImages, putImages } from './snap-store';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
/** Windows we opened → the project token each was opened for; results are only taken from these. */
const opened = new Map<Window, string>();
/** Results being stored right now, by message id: a retry waits for the same outcome. */
const inFlight = new Map<string, Promise<Outcome>>();
const LEDGER_KEY = 'snapAckLedger';
/** Every receive (store + ledger update) runs one at a time: no lost ledger or queue writes. */
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

type Outcome = { ok: true; queueId: string; label: string; images: number; composite?: boolean; duplicate?: boolean } | { ok: false; reason: RefuseReason };

const REASON_KO: Record<RefuseReason, string> = {
  origin: '허용되지 않은 곳에서 보냈습니다',
  format: '형식이 맞지 않습니다',
  'unknown-project': '이 창을 연 프로젝트와 다릅니다',
  empty: '지시문이 비어 있습니다',
  'too-large': '크기 한도를 넘었습니다',
  storage: '저장에 실패했습니다',
};

export function openSnapPrompt(projectKey: string) {
  const w = window.open(snapPromptUrl(projectKey, 'claude', location.origin), '_blank');
  for (const win of opened.keys()) if (win.closed) opened.delete(win);
  if (w) opened.set(w, projectToken(projectKey));
  else $('snapMsg').textContent = 'SnapPrompt 창을 열지 못했습니다.';
}

async function readLedger(): Promise<AckLedgerEntry[]> {
  const r = await chrome.storage.local.get(LEDGER_KEY);
  return (r[LEDGER_KEY] as AckLedgerEntry[] | undefined) ?? [];
}

/**
 * Store everything (images first, then the queue item that points at them) and read both back.
 * Any failure rolls back what was written and reports 'storage' — never a partial success.
 */
async function store(projectKey: string, r: SnapResult): Promise<Outcome> {
  const label = workspaceProjects().find((p) => p.key === projectKey)?.label ?? '프로젝트';
  const blobs = r.composite ? [r.composite] : r.images.map((i) => i.png);
  const queueId = newItemId(Date.now());
  let queued = false;
  try {
    if (blobs.length) await putImages(queueId, blobs);
    const prior = r.followsUp ? ledgerFind(await readLedger(), r.followsUp, Date.now()) : null;
    // Only link to an earlier item of the same project that still exists.
    const followsUp = prior && workspaceQueue().some((x) => x.id === prior.queueId && projectKeyOf(x.targetKey) === projectKeyOf(projectKey)) ? prior.queueId : undefined;
    const id = await queueDraft(projectKey, r.markdown, {
      id: queueId, images: blobs.length,
      checks: r.checks?.map((c) => ({ ...c, done: false })),
      compare: r.compare,
      followsUp,
    });
    queued = id === queueId;
    if (!queued || !(await queueHas(queueId))) throw new Error('queue');
    if (blobs.length && (await getImages(queueId)).length !== blobs.length) throw new Error('images');
    if (r.id) await chrome.storage.local.set({ [LEDGER_KEY]: ledgerAdd(await readLedger(), { id: r.id, at: Date.now(), queueId }, Date.now()) });
    return { ok: true, queueId, label, images: blobs.length, composite: !!r.composite };
  } catch {
    // Remove by id even if the save reported failure: a concurrent edit may have kept it in memory.
    await removeQueueItem(queueId).catch(() => {});
    if (blobs.length) await deleteImages(queueId).catch(() => {});
    return { ok: false, reason: 'storage' };
  }
}

async function handle(projectKey: string, r: SnapResult): Promise<Outcome> {
  if (!r.id) return serial(() => store(projectKey, r));
  const pending = inFlight.get(r.id);
  if (pending) return pending;
  const p = serial(async (): Promise<Outcome> => {
    const prior = ledgerFind(await readLedger(), r.id!, Date.now());
    if (prior) {
      // Already stored once (even if the user has since removed it): never queue the same message twice.
      const label = workspaceProjects().find((x) => x.key === projectKey)?.label ?? '프로젝트';
      return { ok: true, queueId: prior.queueId, label, images: 0, duplicate: true };
    }
    return store(projectKey, r);
  });
  inFlight.set(r.id, p);
  try { return await p; } finally { inFlight.delete(r.id); }
}

function show(msg: string) {
  $('snapBox').hidden = false;
  $('snapMsg').textContent = msg;
}

function reply(source: Window, id: unknown, o: Outcome) {
  // Pre-ACK senders (v0.7.0 protocol) send no id: nothing to pair an ACK with.
  if (typeof id !== 'string') return;
  try {
    source.postMessage(makeAck(id, o.ok ? { ok: true } : o), SNAPPROMPT_ORIGIN);
  } catch { /* window closed meanwhile */ }
}

/** `snapprompt/resolve`: tick the checks of the queue item an earlier result created. */
function handleResolve(source: Window, data: unknown, origin: string, tokens: Map<string, string>) {
  const r = acceptResolve(data, origin, tokens);
  const id = (data as { id?: unknown } | null)?.id;
  if (!r.ok) { if (r.reason !== 'origin') reply(source, id, r); return; }
  void serial(async (): Promise<Outcome> => {
    const prior = ledgerFind(await readLedger(), r.resolve.ref, Date.now());
    if (!prior) return { ok: false, reason: 'format' };
    const res = await resolveChecks(prior.queueId, r.projectKey, r.resolve.resolved);
    if (res === 'gone' || res === 'mismatch') return { ok: false, reason: 'format' }; // retrying can't help
    if (res === 'project') return { ok: false, reason: 'unknown-project' };
    if (res === 'storage') return { ok: false, reason: 'storage' };
    return { ok: true, queueId: prior.queueId, label: '', images: 0 };
  }).catch((): Outcome => ({ ok: false, reason: 'storage' })).then((o) => {
    show(o.ok ? `SnapPrompt에서 해결 표시를 받아 대기열 항목에 반영했습니다 (해결 ${r.resolve.resolved.length}개).` : `SnapPrompt 해결 표시를 반영하지 못했습니다: ${REASON_KO[o.reason]}.`);
    reply(source, r.resolve.id, o);
  });
}

export function initSnapPromptUi() {
  window.addEventListener('message', (ev) => {
    const source = ev.source as Window | null;
    const expected = source ? opened.get(source) : undefined;
    if (!source || !expected) return;
    const id = (ev.data as { id?: unknown } | null)?.id;
    // A window may only deliver for the project it was opened for.
    const key = workspaceProjects().map((p) => p.key).find((k) => projectToken(k) === expected);
    if ((ev.data as { type?: unknown } | null)?.type === 'snapprompt/resolve') {
      handleResolve(source, ev.data, ev.origin, key ? new Map([[expected, key]]) : new Map());
      return;
    }
    const r = acceptResult(ev.data, ev.origin, key ? new Map([[expected, key]]) : new Map());
    if (!r.ok) {
      if (r.reason === 'origin') return; // the ACK could not reach it anyway (fixed target origin)
      if (r.reason !== 'format' || typeof id === 'string') show(`SnapPrompt 결과를 받지 않았습니다: ${REASON_KO[r.reason]}.`);
      reply(source, id, r);
      return;
    }
    void handle(r.projectKey, r.result).catch((): Outcome => ({ ok: false, reason: 'storage' })).then((o) => {
      if (o.ok) {
        show(o.duplicate
          ? `같은 SnapPrompt 결과가 다시 와서 이미 있는 대기열 항목으로 확인했습니다 ('${o.label}').`
          : `SnapPrompt 지시문${o.images ? (o.composite ? '과 합성 이미지 1장' : `과 이미지 ${o.images}장`) : ''}을 '${o.label}' 대기열에 저장했습니다. 대기열의 버튼으로 복사하세요. 자동 전송하지 않습니다.`);
      } else {
        show(`SnapPrompt 결과를 저장하지 못했습니다: ${REASON_KO[o.reason]}. SnapPrompt에서 다시 보내세요.`);
      }
      reply(source, r.result.id, o);
    });
  });
}
