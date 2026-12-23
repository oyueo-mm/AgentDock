import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkForUpdate, RELEASES_API } from '../../src/background/update-check';

const NOW = 1_700_000_000_000;
const fetchMock = vi.fn<typeof fetch>();

const release = (tag: string) => ({
  tag_name: tag,
  html_url: `https://github.com/oyueo-mm/AgentDock/releases/tag/${tag}`,
  draft: false,
  prerelease: false,
  assets: [],
});

const respond = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('checkForUpdate', () => {
  it('reports a newer release as available', async () => {
    respond([release('v1.3.0')]);
    const state = await checkForUpdate('1.2.0');
    expect(state).toMatchObject({ current: '1.2.0', available: true, checkedAt: NOW, error: null });
    expect(state.latest?.version).toBe('1.3.0');
  });

  it.each([
    ['the same', 'v1.2.0'],
    ['a lower', 'v1.1.9'],
  ])('reports %s version as not available', async (_label, tag) => {
    respond([release(tag)]);
    const state = await checkForUpdate('1.2.0');
    expect(state).toMatchObject({ available: false, error: null });
    expect(state.latest).not.toBeNull();
  });

  it.each([403, 404, 500])('puts HTTP status %i into error', async (status) => {
    // The body would offer an update; it must be ignored on an error response.
    respond([release('v9.0.0')], status);
    const state = await checkForUpdate('1.2.0');
    expect(state).toEqual({ current: '1.2.0', latest: null, available: false, checkedAt: NOW, error: `HTTP ${status}` });
  });

  it('truncates a thrown fetch error to 120 characters', async () => {
    fetchMock.mockRejectedValue(new Error('x'.repeat(500)));
    const state = await checkForUpdate('1.2.0');
    expect(state).toMatchObject({ current: '1.2.0', latest: null, available: false, checkedAt: NOW });
    expect(state.error).toBe(`Error: ${'x'.repeat(113)}`);
    expect(state.error).toHaveLength(120);
  });

  it('sends one anonymous GET to the releases API only', async () => {
    respond([]);
    await checkForUpdate('1.2.0');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(RELEASES_API);
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(init?.body).toBeUndefined();
  });
});
