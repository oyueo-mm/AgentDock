import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dayKey, type Stats } from '../../src/core/stats';
import { DEFAULT_SETTINGS, type AlertRecord, type Settings } from '../../src/core/types';

/** In-memory chrome.storage.local: values are copied and calls are delayed, like the real API. */
function fakeStorage() {
  const data: Record<string, unknown> = {};
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  return {
    data,
    local: {
      async get(keys: string | string[]) {
        const picked = [keys].flat().filter((k) => k in data).map((k) => [k, structuredClone(data[k])]);
        await tick();
        return Object.fromEntries(picked);
      },
      async set(items: Record<string, unknown>) {
        const copy = structuredClone(items);
        await tick();
        Object.assign(data, copy);
      },
    },
  };
}

type Storage = typeof import('../../src/background/storage');
type State = import('../../src/background/storage').PersistedState;

let fake: ReturnType<typeof fakeStorage>;
let storage: Storage;

beforeEach(async () => {
  fake = fakeStorage();
  vi.stubGlobal('chrome', { storage: fake });
  // Fresh module per test: the write chain and defaults are module-level.
  vi.resetModules();
  storage = await import('../../src/background/storage');
  return () => vi.unstubAllGlobals();
});

const saved = () => fake.data.state as State;
const alert = (i: number): AlertRecord =>
  ({ id: `a${i}`, sessionKey: 'fake-session', state: 'completed', at: i }) as AlertRecord;

describe('withState', () => {
  it('keeps every change when called concurrently', async () => {
    const n = 20;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        storage.withState(async (s) => {
          // Slower for earlier calls, so unserialised writes would overwrite each other.
          await new Promise((r) => setTimeout(r, (n - i) % 3));
          s.alerts.push(alert(i));
          s.heartbeats[`k${i}`] = i;
          return i;
        }),
      ),
    );
    const order = Array.from({ length: n }, (_, i) => i);
    expect(results).toEqual(order);
    expect(saved().alerts.map((a) => a.id)).toEqual(order.map((i) => `a${i}`));
    expect(Object.keys(saved().heartbeats)).toHaveLength(n);
  });

  it('passes a callback error to its caller and keeps working afterwards', async () => {
    await storage.withState((s) => { s.alerts.push(alert(1)); });
    const boom = new Error('boom');
    const failed = storage.withState(() => { throw boom; });
    const next = storage.withState((s) => { s.alerts.push(alert(2)); return 'ok'; });
    await expect(failed).rejects.toBe(boom);
    await expect(next).resolves.toBe('ok');
    expect(saved().alerts.map((a) => a.id)).toEqual(['a1', 'a2']);
  });

  it('also recovers from an async rejection', async () => {
    await expect(storage.withState(async () => { throw new Error('async boom'); })).rejects.toThrow('async boom');
    await expect(storage.withState(() => 'ok')).resolves.toBe('ok');
  });

  it('keeps exactly 200 alerts without trimming', async () => {
    await storage.withState((s) => { s.alerts = Array.from({ length: 200 }, (_, i) => alert(i)); });
    expect(saved().alerts).toHaveLength(200);
    expect(saved().alerts[0]!.id).toBe('a0');
  });

  it('keeps only the newest 200 alerts', async () => {
    await storage.withState((s) => { s.alerts = Array.from({ length: 205 }, (_, i) => alert(i)); });
    expect(saved().alerts).toHaveLength(200);
    expect(saved().alerts[0]!.id).toBe('a5');
    expect(saved().alerts.at(-1)!.id).toBe('a204');
  });

  it('moves old stats out of state into the separate stats key', async () => {
    const stats: Stats = {
      [dayKey(Date.now())]: {
        counts: { completed: 3, needs_approval: 0, needs_input: 0, error: 0, limit_reached: 0 },
        byHour: Array(24).fill(0), responseMsSum: 0, responseCount: 0, responseBuckets: [0, 0, 0, 0, 0], byProject: {},
      },
    };
    // Already pruned today, so the migration alone has to trigger the stats write.
    fake.data.state = { stats, statsPrunedDay: new Date().toDateString() };
    await storage.withState((s) => { expect(s.stats).toEqual(stats); });
    expect(fake.data.stats).toEqual(stats);
    expect(saved()).not.toHaveProperty('stats');
    await storage.withState((s) => { expect(s.stats).toEqual(stats); });
    expect(fake.data.stats).toEqual(stats);
  });
});

describe('mergeSettings', () => {
  it('fills defaults into partially stored settings', () => {
    const merged = storage.mergeSettings({ volume: 0.2, notifyOn: { error: false } as Settings['notifyOn'] });
    expect(merged).toEqual({
      ...DEFAULT_SETTINGS,
      volume: 0.2,
      notifyOn: { ...DEFAULT_SETTINGS.notifyOn, error: false },
    });
    expect(storage.mergeSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('does not mutate or share the input and default objects', () => {
    const input: Partial<Settings> = {
      notifyOn: { error: false } as Settings['notifyOn'],
      alertModes: { p: 'off' },
      focusKeys: ['p'],
      projectNames: { p: 'name' },
      projectGroups: { p: 'group' },
    };
    const inputBefore = structuredClone(input);
    const defaultsBefore = structuredClone(DEFAULT_SETTINGS);
    for (const merged of [storage.mergeSettings(input), storage.mergeSettings()]) {
      merged.notifyOn.completed = false;
      merged.alertModes.x = 'all';
      merged.focusKeys.push('x');
      merged.projectNames.x = 'x';
      merged.projectGroups.x = 'x';
    }
    expect(input).toEqual(inputBefore);
    expect(DEFAULT_SETTINGS).toEqual(defaultsBefore);
  });
});
