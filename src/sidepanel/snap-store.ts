/**
 * SnapPrompt images kept with their queue item in the extension's own IndexedDB, so they survive
 * closing the side panel. Local only: never synced or sent anywhere. Deleted with the queue item.
 */
const DB = 'agentdock-snap';
const STORE = 'images';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error ?? new Error('aborted'));
    });
  } finally {
    db.close();
  }
}

/** Store and read back: resolves only when every blob is durably present. */
export async function putImages(queueId: string, blobs: Blob[]): Promise<void> {
  await tx('readwrite', (s) => { s.put({ blobs, at: Date.now() }, queueId); });
  const back = await getImages(queueId);
  if (back.length !== blobs.length || back.some((b, i) => b.size !== blobs[i]?.size)) throw new Error('verify');
}

export async function getImages(queueId: string): Promise<Blob[]> {
  const v = (await tx<{ blobs: Blob[] }>('readonly', (s) => s.get(queueId))) as { blobs?: Blob[] } | undefined;
  return v?.blobs ?? [];
}

export async function deleteImages(queueId: string): Promise<void> {
  await tx('readwrite', (s) => { s.delete(queueId); });
}

/** Images written less than this long ago are never pruned (their queue item may still be saving). */
export const PRUNE_MIN_AGE_MS = 10 * 60_000;

/**
 * Remove images whose queue item no longer exists (deleted in another panel, or a crashed save).
 * Only entries older than PRUNE_MIN_AGE_MS, so an in-progress receive is never touched.
 */
export async function pruneImages(keep: Set<string>, now = Date.now()): Promise<number> {
  const db = await open();
  try {
    return await new Promise<number>((resolve, reject) => {
      let removed = 0;
      const t = db.transaction(STORE, 'readwrite');
      const req = t.objectStore(STORE).openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        const at = (c.value as { at?: number } | undefined)?.at ?? 0;
        if (typeof c.key === 'string' && !keep.has(c.key) && now - at >= PRUNE_MIN_AGE_MS) { c.delete(); removed++; }
        c.continue();
      };
      t.oncomplete = () => resolve(removed);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error ?? new Error('aborted'));
    });
  } finally {
    db.close();
  }
}
