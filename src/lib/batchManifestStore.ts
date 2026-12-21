import type { BatchMediaEntry, DanmuInspectionPayload } from '../types/danmu';

export interface DownloadedBatchPayloadRecord {
  key: string; // `${entryId}::${epIndex}` or `${entryId}::url`
  entryId: string;
  fileName: string;
  mimeType: string;
  rawContent: string;
  payload: DanmuInspectionPayload;
  downloadedAt: number;
}

export interface PersistedBatchManifestState {
  entries: BatchMediaEntry[];
  sourceFileName?: string;
  updatedAt: number;
}

const DB_NAME = 'danmubox_batch_manifest_v1';
const DB_VERSION = 1;
const MANIFEST_STORE = 'manifest_state';
const PAYLOAD_STORE = 'downloaded_payloads';
const STATE_KEY = 'current';

function openManifestDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(MANIFEST_STORE)) {
          db.createObjectStore(MANIFEST_STORE);
        }
        if (!db.objectStoreNames.contains(PAYLOAD_STORE)) {
          db.createObjectStore(PAYLOAD_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function buildDownloadedPayloadKey(entryId: string, epKey: string | number): string {
  return `${entryId}::${epKey}`;
}

export async function loadPersistedBatchManifest(): Promise<PersistedBatchManifestState | null> {
  const db = await openManifestDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(MANIFEST_STORE, 'readonly');
      const store = tx.objectStore(MANIFEST_STORE);
      const req = store.get(STATE_KEY);
      req.onsuccess = () => {
        const raw = req.result as PersistedBatchManifestState | undefined;
        db.close();
        if (!raw || !Array.isArray(raw.entries)) {
          resolve(null);
          return;
        }
        // Recover any mid-flight states from a refresh/close safely back to resumable checkpoints
        const recoveredEntries: BatchMediaEntry[] = raw.entries.map((entry) => {
          const recoveredEpisodes = (entry.resolvedEpisodes || []).map((ep) =>
            ep.downloadStatus === 'downloading'
              ? { ...ep, downloadStatus: 'pending' as const }
              : ep
          );
          const doneCount = recoveredEpisodes.filter((ep) => ep.downloadStatus === 'done').length;
          let nextStatus = entry.status;
          if (entry.status === 'resolving') {
            nextStatus = 'idle';
          } else if (entry.status === 'downloading') {
            nextStatus =
              entry.mode === 'url'
                ? entry.urlDownloadStatus === 'done'
                  ? 'done'
                  : 'resolved'
                : recoveredEpisodes.length > 0 && doneCount >= recoveredEpisodes.length
                  ? 'done'
                  : 'resolved';
          }
          return {
            ...entry,
            status: nextStatus,
            resolvedEpisodes: recoveredEpisodes,
            downloadedCount: entry.mode === 'url' ? (entry.urlDownloadStatus === 'done' ? 1 : 0) : doneCount,
            urlDownloadStatus:
              entry.urlDownloadStatus === 'downloading' ? 'pending' : entry.urlDownloadStatus,
          };
        });
        resolve({
          entries: recoveredEntries,
          sourceFileName: raw.sourceFileName,
          updatedAt: raw.updatedAt || Date.now(),
        });
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function savePersistedBatchManifest(
  entries: BatchMediaEntry[],
  sourceFileName?: string
): Promise<void> {
  const db = await openManifestDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(MANIFEST_STORE, 'readwrite');
      const store = tx.objectStore(MANIFEST_STORE);
      if (entries.length === 0) {
        store.delete(STATE_KEY);
      } else {
        const record: PersistedBatchManifestState = {
          entries,
          sourceFileName,
          updatedAt: Date.now(),
        };
        store.put(record, STATE_KEY);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function saveDownloadedBatchPayload(
  record: DownloadedBatchPayloadRecord
): Promise<void> {
  const db = await openManifestDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PAYLOAD_STORE, 'readwrite');
      tx.objectStore(PAYLOAD_STORE).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadAllDownloadedBatchPayloads(): Promise<
  Record<string, DownloadedBatchPayloadRecord>
> {
  const db = await openManifestDb();
  if (!db) return {};
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PAYLOAD_STORE, 'readonly');
      const req = tx.objectStore(PAYLOAD_STORE).getAll();
      req.onsuccess = () => {
        const rows = (req.result as DownloadedBatchPayloadRecord[]) || [];
        db.close();
        const map: Record<string, DownloadedBatchPayloadRecord> = {};
        for (const r of rows) {
          if (r && r.key) map[r.key] = r;
        }
        resolve(map);
      };
      req.onerror = () => {
        db.close();
        resolve({});
      };
    } catch {
      db.close();
      resolve({});
    }
  });
}

export async function deleteDownloadedPayloadsByEntry(entryId: string): Promise<void> {
  const db = await openManifestDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PAYLOAD_STORE, 'readwrite');
      const store = tx.objectStore(PAYLOAD_STORE);
      const req = store.getAllKeys();
      req.onsuccess = () => {
        const keys = (req.result as string[]) || [];
        for (const k of keys) {
          if (typeof k === 'string' && k.startsWith(`${entryId}::`)) {
            store.delete(k);
          }
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function deleteDownloadedPayloadByKey(key: string): Promise<void> {
  const db = await openManifestDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PAYLOAD_STORE, 'readwrite');
      tx.objectStore(PAYLOAD_STORE).delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function clearPersistedBatchManifest(): Promise<void> {
  const db = await openManifestDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([MANIFEST_STORE, PAYLOAD_STORE], 'readwrite');
      tx.objectStore(MANIFEST_STORE).delete(STATE_KEY);
      tx.objectStore(PAYLOAD_STORE).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
