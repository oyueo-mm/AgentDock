import {
  LEDGER_MAX, LEDGER_TTL_MS, LIMITS, ledgerAdd, ledgerFind, makeAck, acceptResult, projectToken, snapPromptUrl, SNAPPROMPT_ORIGIN } from '../../src/core/snapprompt';

const P = 'claude-code-web:/code/project/chan_SECRET123';

describe('SnapPrompt deep link', () => {
  it('uses an opaque, stable, SnapPrompt-valid project token (no claude.ai id in the URL)', () => {
    const t = projectToken(P);
    expect(t).toMatch(/^p-[a-z0-9]{8}$/);
    expect(projectToken(P)).toBe(t);
    expect(projectToken(P + 'x')).not.toBe(t);
    const url = snapPromptUrl(P, 'claude', 'chrome-extension://abc');
    expect(url).not.toContain('chan_');
    expect(new URL(url).searchParams.get('project')).toBe(t);
    expect(new URL(url).origin).toBe(SNAPPROMPT_ORIGIN);
  });
});

describe('acceptResult', () => {
  const tokens = new Map([[projectToken(P), P]]);
  const png = new Blob([new Uint8Array([1])], { type: 'image/png' });
  const good = { type: 'snapprompt/result', version: 1, project: projectToken(P), target: 'claude', markdown: '1. 버튼 색 수정', images: [{ name: 'a', png, width: 10, height: 10 }] };
  it('accepts a v1 result for a known project', () => {
    const r = acceptResult(good, SNAPPROMPT_ORIGIN, tokens);
    expect(r.ok && r.projectKey).toBe(P);
    expect(r.ok && r.result.images).toHaveLength(1);
  });
  it('refuses other origins, formats, unknown projects and empty text', () => {
    expect(acceptResult(good, 'https://evil.example', tokens)).toEqual({ ok: false, reason: 'origin' });
    expect(acceptResult({ ...good, version: 2 }, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason: 'format' });
    expect(acceptResult({ ...good, project: 'p-unknown1' }, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason: 'unknown-project' });
    expect(acceptResult({ ...good, markdown: '  ' }, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason: 'empty' });
  });
  it('refuses the whole message instead of dropping or cutting anything', () => {
    const svg = new Blob(['<svg/>'], { type: 'image/svg+xml' });
    const big = new Blob([new Uint8Array(LIMITS.imageBytes + 1)], { type: 'image/png' });
    const many = Array.from({ length: 21 }, (_, i) => ({ name: String(i), png }));
    const no = (x: object, reason: string) => expect(acceptResult({ ...good, ...x }, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason });
    no({ images: [{ name: 'x', png: svg }] }, 'format');
    no({ images: [{ name: 'x', png }, null] }, 'format');
    no({ images: 'nope' }, 'format');
    no({ composite: svg }, 'format');
    no({ images: many }, 'too-large');
    no({ images: [{ name: 'b', png: big }] }, 'too-large');
    no({ composite: big }, 'too-large');
    no({ markdown: 'a'.repeat(LIMITS.text + 1) }, 'too-large');
    no({ id: 'bad id!' }, 'format');
    expect(acceptResult(null, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason: 'format' });
  });
  it('caps the image total across images and composite', () => {
    const nine = new Blob([new Uint8Array(9 * 1024 * 1024)], { type: 'image/png' });
    const imgs = Array.from({ length: 5 }, () => ({ name: 'n', png: nine }));
    expect(acceptResult({ ...good, images: imgs }, SNAPPROMPT_ORIGIN, tokens).ok).toBe(true);
    expect(acceptResult({ ...good, images: imgs, composite: nine }, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason: 'too-large' });
  });
  it('keeps the id, falls back unknown targets to other, keeps text as-is at the limit', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const r = acceptResult({ ...good, id, target: 'zzz', markdown: 'a'.repeat(LIMITS.text) }, SNAPPROMPT_ORIGIN, tokens);
    expect(r.ok && r.result.id).toBe(id);
    expect(r.ok && r.result.target).toBe('other');
    expect(r.ok && r.result.markdown.length).toBe(LIMITS.text);
  });
});

describe('ack + ledger', () => {
  it('builds v1 ACKs', () => {
    expect(makeAck('x', { ok: true })).toEqual({ type: 'snapprompt/ack', version: 1, id: 'x', ok: true });
    expect(makeAck('x', { ok: false, reason: 'storage' })).toEqual({ type: 'snapprompt/ack', version: 1, id: 'x', ok: false, reason: 'storage' });
  });
  it('remembers stored ids, expires them, and stays bounded', () => {
    let l = ledgerAdd([], { id: 'a', at: 0, queueId: 'q1' }, 0);
    expect(ledgerFind(l, 'a', 1000)?.queueId).toBe('q1');
    expect(ledgerFind(l, 'a', LEDGER_TTL_MS + 1)).toBeUndefined();
    l = ledgerAdd(l, { id: 'a', at: 5, queueId: 'q2' }, 5);
    expect(l).toHaveLength(1);
    for (let i = 0; i < LEDGER_MAX + 10; i++) l = ledgerAdd(l, { id: `i${i}`, at: 10, queueId: 'q' }, 10);
    expect(l).toHaveLength(LEDGER_MAX);
  });
});
