import type { CleaningRunReport, DanmuInspectionPayload } from '../types/danmu';

export interface BatchCleanTask {
  id: string;
  fileName: string;
  payload: DanmuInspectionPayload;
  selected: boolean;
  status: 'pending' | 'preparing' | 'cleaning' | 'done' | 'error';
  percent: number;
  statusText: string;
  report?: CleaningRunReport;
  error?: string;
}

interface PersistedBatchQueueState {
  tasks: BatchCleanTask[];
  batchMode: boolean;
  updatedAt: number;
}

const DB_NAME = 'danmubox_batch_queue_v1';
const STORE_NAME = 'queue_state';
const STATE_KEY = 'current';

function openBatchQueueDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadPersistedBatchQueue(): Promise<{
  tasks: BatchCleanTask[];
  batchMode: boolean;
} | null> {
  const db = await openBatchQueueDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(STATE_KEY);
      req.onsuccess = () => {
        const raw = req.result as PersistedBatchQueueState | undefined;
        db.close();
        if (!raw || !Array.isArray(raw.tasks)) {
          resolve(null);
          return;
        }
        // Any task that was mid-flight when a page reload occurred is safely reset to pending (checkpoint-resumable)
        const recoveredTasks: BatchCleanTask[] = raw.tasks.map((task) => {
          if (task.status === 'preparing' || task.status === 'cleaning') {
            return {
              ...task,
              status: 'pending',
              percent: 0,
              statusText: '上次刷新中断，点击「开始批量清洗」可继续（支持断点续洗）',
            };
          }
          return task;
        });
        resolve({
          tasks: recoveredTasks,
          batchMode: Boolean(raw.batchMode && recoveredTasks.length > 0),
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

export async function savePersistedBatchQueue(
  tasks: BatchCleanTask[],
  batchMode: boolean
): Promise<void> {
  const db = await openBatchQueueDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (tasks.length === 0) {
        store.delete(STATE_KEY);
      } else {
        const record: PersistedBatchQueueState = {
          tasks,
          batchMode,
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

export async function clearPersistedBatchQueue(): Promise<void> {
  await savePersistedBatchQueue([], false);
}
