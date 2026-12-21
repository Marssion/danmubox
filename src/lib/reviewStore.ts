import type { IptvRawMeta, ParsedDanmuItem } from '../types/danmu';
import type { OriginalDanmuFileFormat } from './danmuFormats';

export interface ReviewDanmuRow {
  id: string;
  index: number; // 1-based original line index
  time: number;
  mode: number;
  color: number;
  colorHex: string;
  uid: string;
  originalText: string;
  text: string;
  deleted: boolean;
  note: string;
}

export interface ReviewRowPatchSnapshot {
  id: string;
  text: string;
  deleted: boolean;
  note: string;
}

export interface ReviewVersionRecord {
  id: string;
  versionNumber: number;
  timestamp: number;
  actionSummary: string;
  modifiedCount: number;
  deletedCount: number;
  annotatedCount: number;
  /** Compact delta snapshot of all non-default rows at this version (fast & lightweight even for 10k rows) */
  patches: ReviewRowPatchSnapshot[];
}

export interface ReviewFileTask {
  id: string;
  fileName: string;
  savedFileName?: string;
  originalFormat: OriginalDanmuFileFormat;
  formatLabel: string;
  originalRawText: string;
  iptvMeta?: IptvRawMeta;
  /** Original parsed baseline items (never mutated until confirmed, restored cleanly on Cancel) */
  originalItems: ParsedDanmuItem[];
  /** Active working rows during review */
  rows: ReviewDanmuRow[];
  /** Auto-saved version history snapshots during review */
  versions: ReviewVersionRecord[];
  status: 'pending' | 'in_progress' | 'confirmed';
  confirmedAt?: number;
  confirmedContent?: string;
  confirmedMimeType?: string;
  importedAt: number;
}

interface PersistedReviewState {
  files: ReviewFileTask[];
  activeFileId: string | null;
  updatedAt: number;
}

const DB_NAME = 'danmubox_review_manager_v1';
const DB_VERSION = 1;
const STORE_NAME = 'review_state';
const STATE_KEY = 'current';
const AUTO_NEXT_PREF_KEY = 'danmubox_review_auto_next_v1';

export function buildInitialReviewRows(items: ParsedDanmuItem[]): ReviewDanmuRow[] {
  return items.map((item, idx) => ({
    id: item.id || `row-${idx}`,
    index: idx + 1,
    time: item.time,
    mode: item.mode,
    color: item.color,
    colorHex: item.colorHex,
    uid: item.uid,
    originalText: item.text,
    text: item.text,
    deleted: false,
    note: '',
  }));
}

export function extractRowPatches(rows: ReviewDanmuRow[]): ReviewRowPatchSnapshot[] {
  const patches: ReviewRowPatchSnapshot[] = [];
  for (const r of rows) {
    if (r.text !== r.originalText || r.deleted || r.note.trim() !== '') {
      patches.push({
        id: r.id,
        text: r.text,
        deleted: r.deleted,
        note: r.note,
      });
    }
  }
  return patches;
}

export function applyRowPatches(
  originalItems: ParsedDanmuItem[],
  patches: ReviewRowPatchSnapshot[]
): ReviewDanmuRow[] {
  const byId = new Map<string, ReviewRowPatchSnapshot>();
  for (const p of patches) {
    byId.set(p.id, p);
  }
  return buildInitialReviewRows(originalItems).map((row) => {
    const patch = byId.get(row.id);
    if (!patch) return row;
    return {
      ...row,
      text: patch.text,
      deleted: patch.deleted,
      note: patch.note,
    };
  });
}

export function computeReviewRowStats(rows: ReviewDanmuRow[]): {
  total: number;
  kept: number;
  modified: number;
  deleted: number;
  annotated: number;
} {
  let modified = 0;
  let deleted = 0;
  let annotated = 0;
  for (const r of rows) {
    if (r.deleted) deleted++;
    else if (r.text !== r.originalText) modified++;
    if (r.note.trim() !== '') annotated++;
  }
  return {
    total: rows.length,
    kept: rows.length - deleted,
    modified,
    deleted,
    annotated,
  };
}

export function loadAutoAdvanceReviewPref(): boolean {
  try {
    return localStorage.getItem(AUTO_NEXT_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveAutoAdvanceReviewPref(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_NEXT_PREF_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function openReviewDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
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

export async function loadPersistedReviewState(): Promise<{
  files: ReviewFileTask[];
  activeFileId: string | null;
} | null> {
  const db = await openReviewDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(STATE_KEY);
      req.onsuccess = () => {
        const raw = req.result as PersistedReviewState | undefined;
        db.close();
        if (!raw || !Array.isArray(raw.files)) {
          resolve(null);
          return;
        }
        resolve({
          files: raw.files,
          activeFileId: raw.activeFileId || raw.files[0]?.id || null,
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

export async function savePersistedReviewState(
  files: ReviewFileTask[],
  activeFileId: string | null
): Promise<void> {
  const db = await openReviewDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (files.length === 0) {
        store.delete(STATE_KEY);
      } else {
        const record: PersistedReviewState = {
          files,
          activeFileId,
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

export async function clearPersistedReviewState(): Promise<void> {
  await savePersistedReviewState([], null);
}
