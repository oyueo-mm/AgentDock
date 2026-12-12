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
  await tx('readwrite', (s) => { s.put(blobs, queueId); });
  const back = await getImages(queueId);
  if (back.length !== blobs.length || back.some((b, i) => b.size !== blobs[i]?.size)) throw new Error('verify');
}

export async function getImages(queueId: string): Promise<Blob[]> {
  return ((await tx<Blob[]>('readonly', (s) => s.get(queueId))) as Blob[] | undefined) ?? [];
}

export async function deleteImages(queueId: string): Promise<void> {
  await tx('readwrite', (s) => { s.delete(queueId); });
}

/** Remove images whose queue item no longer exists (deleted elsewhere, or a failed save). */
export async function pruneImages(keep: Set<string>): Promise<void> {
  const keys = ((await tx<IDBValidKey[]>('readonly', (s) => s.getAllKeys())) as IDBValidKey[] | undefined) ?? [];
  for (const k of keys) if (typeof k === 'string' && !keep.has(k)) await deleteImages(k);
}
