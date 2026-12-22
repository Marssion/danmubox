import type {
  CleaningHistoryRecord,
  CleaningRunReport,
  DownloadTaskItem,
} from '../types/danmu';
import {
  clearCachedCleaningReports,
  loadCachedCleaningReports,
  loadCleaningHistory,
  loadDownloadHistory,
  saveCleaningHistory,
  saveDownloadHistory,
} from './storage';
import { isOfflineHtmlRuntime } from './runtimeMode';

export type HistoryPersistenceMode = 'disk' | 'indexeddb';

export interface HydratedHistoryState {
  downloadHistory: DownloadTaskItem[];
  cleaningHistory: CleaningHistoryRecord[];
  availableReportIds: string[];
  persistenceMode: HistoryPersistenceMode;
  migratedCount: number;
}

const IDB_NAME = 'danmubox_history_v1';
const IDB_VERSION = 1;
const META_STORE = 'meta';
const REPORTS_STORE = 'reports';

export const MAX_DOWNLOAD_HISTORY_RECORDS = 500;
export const MAX_CLEANING_HISTORY_RECORDS = 300;

let idbPromise: Promise<IDBDatabase | null> | null = null;

function openHistoryDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
        if (!db.objectStoreNames.contains(REPORTS_STORE)) {
          db.createObjectStore(REPORTS_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return idbPromise;
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openHistoryDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(storeName: string, key: string, value: unknown): Promise<void> {
  const db = await openHistoryDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openHistoryDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbClear(storeName: string): Promise<void> {
  const db = await openHistoryDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbGetAllReportKeys(): Promise<string[]> {
  const db = await openHistoryDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(REPORTS_STORE, 'readonly');
      const req = tx.objectStore(REPORTS_STORE).getAllKeys();
      req.onsuccess = () =>
        resolve(
          Array.isArray(req.result) ? req.result.map((k) => String(k)) : []
        );
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function idbGetAllReportsMap(): Promise<Record<string, CleaningRunReport>> {
  const db = await openHistoryDb();
  if (!db) return {};
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(REPORTS_STORE, 'readonly');
      const store = tx.objectStore(REPORTS_STORE);
      const result: Record<string, CleaningRunReport> = {};
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          result[String(cursor.key)] = cursor.value as CleaningRunReport;
          cursor.continue();
        } else {
          resolve(result);
        }
      };
      cursorReq.onerror = () => resolve({});
    } catch {
      resolve({});
    }
  });
}

function mergeDownloads(
  primary: DownloadTaskItem[],
  secondary: DownloadTaskItem[]
): DownloadTaskItem[] {
  const map = new Map<string, DownloadTaskItem>();
  for (const item of primary) {
    if (item?.id) map.set(item.id, item);
  }
  for (const item of secondary) {
    if (item?.id && !map.has(item.id)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values())
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, MAX_DOWNLOAD_HISTORY_RECORDS);
}

function mergeCleaning(
  primary: CleaningHistoryRecord[],
  secondary: CleaningHistoryRecord[]
): CleaningHistoryRecord[] {
  const map = new Map<string, CleaningHistoryRecord>();
  for (const item of primary) {
    if (item?.runId) map.set(item.runId, item);
  }
  for (const item of secondary) {
    if (item?.runId && !map.has(item.runId)) {
      map.set(item.runId, item);
    }
  }
  return Array.from(map.values())
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, MAX_CLEANING_HISTORY_RECORDS);
}

interface ServerHistoryStateResponse {
  ok: boolean;
  persistenceMode?: HistoryPersistenceMode;
  downloadHistory: DownloadTaskItem[];
  cleaningHistory: CleaningHistoryRecord[];
  cachedReportIds: string[];
  migratedDownloads?: number;
  migratedCleaning?: number;
  migratedReports?: number;
}

async function fetchServerHistoryState(): Promise<ServerHistoryStateResponse | null> {
  if (isOfflineHtmlRuntime()) return null;
  try {
    const resp = await fetch('/api/history/state', { cache: 'no-store' });
    if (!resp.ok) return null;
    const data = (await resp.json()) as ServerHistoryStateResponse;
    if (!data || !data.ok) return null;
    return data;
  } catch {
    return null;
  }
}

async function migrateToServer(payload: {
  downloads: DownloadTaskItem[];
  cleaning: CleaningHistoryRecord[];
  reports: Record<string, CleaningRunReport>;
}): Promise<ServerHistoryStateResponse | null> {
  if (isOfflineHtmlRuntime()) return null;
  try {
    const resp = await fetch('/api/history/migrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as ServerHistoryStateResponse;
    if (!data || !data.ok) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Hydrate durable processing history on app boot:
 * 1) Reads backend local disk state (/api/history/state)
 * 2) Reads any IndexedDB & legacy localStorage records
 * 3) One-time merges any client-only records/reports onto local disk so nothing is ever lost
 */
export async function hydratePersistentHistory(): Promise<HydratedHistoryState> {
  const [serverState, idbDownloads, idbCleaning, idbReportKeys] = await Promise.all([
    fetchServerHistoryState(),
    idbGet<DownloadTaskItem[]>(META_STORE, 'downloads'),
    idbGet<CleaningHistoryRecord[]>(META_STORE, 'cleaning'),
    idbGetAllReportKeys(),
  ]);

  const legacyDownloads = loadDownloadHistory();
  const legacyCleaning = loadCleaningHistory();
  const legacyReports = loadCachedCleaningReports();

  const localDownloads = mergeDownloads(idbDownloads || [], legacyDownloads);
  const localCleaning = mergeCleaning(idbCleaning || [], legacyCleaning);
  const localReportKeySet = new Set<string>([
    ...idbReportKeys,
    ...Object.keys(legacyReports),
  ]);

  if (serverState) {
    const serverDownloadIds = new Set(serverState.downloadHistory.map((d) => d.id));
    const serverCleaningIds = new Set(
      serverState.cleaningHistory.map((c) => c.runId)
    );
    const serverReportIds = new Set(serverState.cachedReportIds || []);

    const missingDownloads = localDownloads.filter((d) => !serverDownloadIds.has(d.id));
    const missingCleaning = localCleaning.filter(
      (c) => !serverCleaningIds.has(c.runId)
    );
    const missingReportIds = Array.from(localReportKeySet).filter(
      (id) => !serverReportIds.has(id)
    );

    let finalState = serverState;
    let migratedCount = 0;

    if (
      missingDownloads.length > 0 ||
      missingCleaning.length > 0 ||
      missingReportIds.length > 0
    ) {
      const reportsToMigrate: Record<string, CleaningRunReport> = {};
      if (missingReportIds.length > 0) {
        const idbReports = await idbGetAllReportsMap();
        for (const runId of missingReportIds) {
          const rep = idbReports[runId] || legacyReports[runId];
          if (rep) reportsToMigrate[runId] = rep;
        }
      }

      const migrated = await migrateToServer({
        downloads: missingDownloads,
        cleaning: missingCleaning,
        reports: reportsToMigrate,
      });

      if (migrated) {
        finalState = migrated;
        migratedCount =
          (migrated.migratedDownloads || 0) +
          (migrated.migratedCleaning || 0) +
          (migrated.migratedReports || 0);
      }
    }

    // Mirror lightweight metadata to IndexedDB & free heavy legacy localStorage report cache
    await Promise.all([
      idbPut(META_STORE, 'downloads', finalState.downloadHistory),
      idbPut(META_STORE, 'cleaning', finalState.cleaningHistory),
    ]);
    if (Object.keys(legacyReports).length > 0) {
      clearCachedCleaningReports();
    }

    const availableReportIds = Array.from(
      new Set([...(finalState.cachedReportIds || []), ...idbReportKeys])
    );

    return {
      downloadHistory: finalState.downloadHistory,
      cleaningHistory: finalState.cleaningHistory,
      availableReportIds,
      persistenceMode: 'disk',
      migratedCount,
    };
  }

  // Fallback when backend server is unreachable: persist everything in IndexedDB
  if (Object.keys(legacyReports).length > 0) {
    await Promise.all(
      Object.entries(legacyReports).map(([runId, rep]) =>
        idbPut(REPORTS_STORE, runId, rep)
      )
    );
    clearCachedCleaningReports();
  }
  await Promise.all([
    idbPut(META_STORE, 'downloads', localDownloads),
    idbPut(META_STORE, 'cleaning', localCleaning),
  ]);

  return {
    downloadHistory: localDownloads,
    cleaningHistory: localCleaning,
    availableReportIds: Array.from(localReportKeySet),
    persistenceMode: 'indexeddb',
    migratedCount: 0,
  };
}

export async function persistDownloadHistory(
  items: DownloadTaskItem[]
): Promise<void> {
  const capped = items.slice(0, MAX_DOWNLOAD_HISTORY_RECORDS);
  // Keep lightweight mirror in IndexedDB & localStorage (latest 150) + durable copy on disk
  saveDownloadHistory(capped);
  await idbPut(META_STORE, 'downloads', capped);
  if (isOfflineHtmlRuntime()) return;
  try {
    await fetch('/api/history/downloads', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: capped }),
    });
  } catch {
    // IndexedDB copy already written
  }
}

export async function deletePersistentDownloadRecord(
  id: string,
  nextItems: DownloadTaskItem[]
): Promise<void> {
  saveDownloadHistory(nextItems);
  await idbPut(META_STORE, 'downloads', nextItems);
  if (isOfflineHtmlRuntime()) return;
  try {
    await fetch(`/api/history/downloads/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  } catch {
    // ignore offline error
  }
}

export async function clearPersistentDownloadHistory(): Promise<void> {
  saveDownloadHistory([]);
  await idbPut(META_STORE, 'downloads', []);
  if (isOfflineHtmlRuntime()) return;
  try {
    await fetch('/api/history/downloads', { method: 'DELETE' });
  } catch {
    // ignore offline error
  }
}

export async function persistCleaningRecordAndReport(
  summary: CleaningHistoryRecord,
  report: CleaningRunReport,
  nextSummaries: CleaningHistoryRecord[]
): Promise<void> {
  const capped = nextSummaries.slice(0, MAX_CLEANING_HISTORY_RECORDS);
  saveCleaningHistory(capped);
  await Promise.all([
    idbPut(META_STORE, 'cleaning', capped),
    idbPut(REPORTS_STORE, report.runId, report),
  ]);
  if (isOfflineHtmlRuntime()) return;
  try {
    await fetch('/api/history/cleaning', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary, report }),
    });
  } catch {
    // IndexedDB copy already written
  }
}

export async function loadFullCleaningReport(
  runId: string,
  memoryCache: Map<string, CleaningRunReport>
): Promise<CleaningRunReport | null> {
  const inMem = memoryCache.get(runId);
  if (inMem) return inMem;

  // 1. Try durable server disk first (skipped in standalone offline HTML mode)
  if (!isOfflineHtmlRuntime()) {
    try {
      const resp = await fetch(
        `/api/history/reports/${encodeURIComponent(runId)}`,
        { cache: 'no-store' }
      );
      if (resp.ok) {
        const data = (await resp.json()) as {
          ok?: boolean;
          report?: CleaningRunReport;
        };
        if (data?.ok && data.report) {
          memoryCache.set(runId, data.report);
          return data.report;
        }
      }
    } catch {
      // fall through to IndexedDB
    }
  }

  // 2. Try IndexedDB mirror
  const fromIdb = await idbGet<CleaningRunReport>(REPORTS_STORE, runId);
  if (fromIdb) {
    memoryCache.set(runId, fromIdb);
    return fromIdb;
  }

  // 3. Fallback to any remaining legacy localStorage cache
  const legacy = loadCachedCleaningReports()[runId];
  if (legacy) {
    memoryCache.set(runId, legacy);
    return legacy;
  }

  return null;
}

export async function deletePersistentCleaningRecord(
  runId: string,
  nextSummaries: CleaningHistoryRecord[]
): Promise<void> {
  saveCleaningHistory(nextSummaries);
  await Promise.all([
    idbPut(META_STORE, 'cleaning', nextSummaries),
    idbDelete(REPORTS_STORE, runId),
  ]);
  if (isOfflineHtmlRuntime()) return;
  try {
    await fetch(`/api/history/cleaning/${encodeURIComponent(runId)}`, {
      method: 'DELETE',
    });
  } catch {
    // ignore offline error
  }
}

export async function clearPersistentCleaningHistory(): Promise<void> {
  saveCleaningHistory([]);
  clearCachedCleaningReports();
  await Promise.all([
    idbPut(META_STORE, 'cleaning', []),
    idbClear(REPORTS_STORE),
  ]);
  if (isOfflineHtmlRuntime()) return;
  try {
    await fetch('/api/history/cleaning', { method: 'DELETE' });
  } catch {
    // ignore offline error
  }
}
