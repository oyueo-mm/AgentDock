import { compareVersions, pickLatest } from '../../src/core/version';

describe('compareVersions', () => {
  it.each([
    ['0.2.0', '0.1.0', 1], ['v0.2.0', '0.2.0', 0], ['0.10.0', '0.9.9', 1], ['1.0.0-beta.1', '1.0.0', -1], ['0.1.0', '0.1.1', -1],
  ])('%s vs %s', (a, b, sign) => expect(Math.sign(compareVersions(a, b))).toBe(sign));
});

describe('pickLatest', () => {
  const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
    tag_name: tag, draft: false, published_at: '2026-12-12T00:00:00Z',
    html_url: `https://github.com/oyueo-mm/AgentDock/releases/tag/${tag}`,
    assets: [{ name: `agentdock-${tag.slice(1)}.zip`, browser_download_url: `https://github.com/oyueo-mm/AgentDock/releases/download/${tag}/agentdock-${tag.slice(1)}.zip` }],
    ...extra,
  });
  it('picks the highest version, pre-releases included, drafts excluded', () => {
    const r = pickLatest([rel('v0.2.0'), rel('v0.3.0', { draft: true }), rel('v0.2.1', { prerelease: true }), rel('v0.1.0')]);
    expect(r?.version).toBe('0.2.1');
    expect(r?.zipUrl).toContain('/releases/download/v0.2.1/');
  });
  it('ignores links that are not this repository', () => {
    expect(pickLatest([rel('v9.9.9', { html_url: 'https://evil.example/x' })])).toBeNull();
    expect(pickLatest([rel('v1.0.0', { assets: [{ name: 'agentdock-1.0.0.zip', browser_download_url: 'https://evil.example/a.zip' }] })])?.zipUrl).toBeNull();
  });
  it('handles junk', () => {
    expect(pickLatest({ message: 'rate limited' })).toBeNull();
    expect(pickLatest([{ tag_name: 'nightly' }])).toBeNull();
  });
});
