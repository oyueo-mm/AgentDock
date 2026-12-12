import { acceptResult, projectToken, snapPromptUrl, SNAPPROMPT_ORIGIN } from '../../src/core/snapprompt';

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
  it('drops non-PNG blobs', () => {
    const r = acceptResult({ ...good, images: [{ name: 'x', png: new Blob(['<svg/>'], { type: 'image/svg+xml' }) }] }, SNAPPROMPT_ORIGIN, tokens);
    expect(r.ok && r.result.images).toEqual([]);
  });
  it('caps image count/size, truncates text, falls back target, rejects null', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ name: String(i), png }));
    const big = new Blob([new Uint8Array(10 * 1024 * 1024 + 1)], { type: 'image/png' });
    const r = acceptResult({ ...good, images: [...many, { name: 'big', png: big }], markdown: 'a'.repeat(30_000), target: 'zzz', composite: big }, SNAPPROMPT_ORIGIN, tokens);
    expect(r.ok && r.result.images).toHaveLength(20);
    expect(r.ok && r.result.markdown.length).toBe(20_000);
    expect(r.ok && r.result.target).toBe('other');
    expect(r.ok && r.result.composite).toBeUndefined();
    expect(acceptResult(null, SNAPPROMPT_ORIGIN, tokens)).toEqual({ ok: false, reason: 'format' });
  });
});
