import { beforeEach, expect, it, vi } from 'vitest';

// In-memory chrome.storage only: no browser, no network.
let store: Record<string, unknown> = {};
vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in store).map((x) => [x, structuredClone(store[x])])),
      set: async (o: Record<string, unknown>) => { Object.assign(store, structuredClone(o)); },
    },
  },
});

const { withState } = await import('../../src/background/storage');

beforeEach(() => { store = {}; });

it('빈 저장소에서 실패한 변경이 다음 호출에 남지 않는다', async () => {
  await expect(withState((s) => {
    s.lastAlertAt.leak = 1;
    s.tabs['1'] = 'leak';
    throw new Error('boom');
  })).rejects.toThrow('boom');
  await withState((s) => {
    expect(s.lastAlertAt).toEqual({});
    expect(s.tabs).toEqual({});
  });
});

it('저장소가 비워지면 이전 값이 되살아나지 않는다', async () => {
  await withState((s) => { s.heartbeats.old = 1; });
  store = {};
  await withState((s) => { expect(s.heartbeats).toEqual({}); });
});
