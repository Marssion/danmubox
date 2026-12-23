import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Download,
  Edit3,
  FileSpreadsheet,
  FileUp,
  FolderArchive,
  History,
  MessageSquarePlus,
  RotateCcw,
  Search,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { AppSettings, ParsedDanmuItem } from '../types/danmu';
import {
  buildMd5SumsText,
  computeBytesMd5,
  computeTextMd5,
  detectDanmuFileFormatAndReview,
  formatSeconds,
  serializeReviewedDanmuInOriginalFormat,
  triggerBrowserDownload,
  validateIptvRawV1Json,
} from '../lib/danmuFormats';
import type { DetectedDanmuFileInfo } from '../lib/danmuFormats';
import { IptvValidationModal } from './IptvValidationModal';
import {
  buildAnnotationFileName,
  extractReviewPatchDocument,
  serializeMultiReviewPatchesToSummaryXlsx,
  serializeReviewPatchToXlsx,
} from '../lib/reviewPatch';
import type { ReviewPatchDocument } from '../lib/reviewPatch';
import {
  applyRowPatches,
  buildInitialReviewRows,
  clearPersistedReviewState,
  computeReviewRowStats,
  extractRowPatches,
  loadAutoAdvanceReviewPref,
  loadPersistedReviewState,
  saveAutoAdvanceReviewPref,
  savePersistedReviewState,
} from '../lib/reviewStore';
import type {
  ReviewDanmuRow,
  ReviewFileTask,
  ReviewVersionRecord,
} from '../lib/reviewStore';

interface DanmuReviewViewProps {
  settings: AppSettings;
  onActiveStatusChange?: (status: { label: string; running: boolean } | null) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type RowFilter = 'all' | 'unchanged' | 'modified' | 'deleted' | 'annotated';

interface PendingImportCandidate {
  fileName: string;
  rawText: string;
  info: DetectedDanmuFileInfo;
}

const PAGE_SIZE = 100;

function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const DanmuReviewView: React.FC<DanmuReviewViewProps> = ({
  settings,
  onActiveStatusChange,
  onNotify,
}) => {
  const [files, setFiles] = useState<ReviewFileTask[]>([]);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [autoAdvanceNext, setAutoAdvanceNext] = useState<boolean>(() =>
    loadAutoAdvanceReviewPref()
  );

  // Filter, search, selection & pagination for the active file
  const [searchQuery, setSearchQuery] = useState('');
  const [rowFilter, setRowFilter] = useState<RowFilter>('all');
  const [page, setPage] = useState(1);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());

  // Inline editing & annotation state
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [annotatingRowId, setAnnotatingRowId] = useState<string | null>(null);
  const [annotatingText, setAnnotatingText] = useState('');

  // Version history drawer
  const [showVersions, setShowVersions] = useState(false);

  // In-app modals (no window.confirm / window.alert)
  const [reviewedImportPrompt, setReviewedImportPrompt] = useState<{
    reviewed: PendingImportCandidate[];
    unreviewed: PendingImportCandidate[];
    invalidCount: number;
  } | null>(null);

  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [validationAlert, setValidationAlert] = useState<{
    title: string;
    errors: string[];
  } | null>(null);

  const [nextFilePrompt, setNextFilePrompt] = useState<{
    completedFileName: string;
    savedFileName: string;
    annotationFileName?: string;
    keptCount: number;
    modifiedCount: number;
    deletedCount: number;
    annotatedCount: number;
    nextFileId: string;
    nextFileName: string;
    rememberAutoNext: boolean;
  } | null>(null);

  const hydratedRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Hydrate review workbench state from IndexedDB on mount
  useEffect(() => {
    let cancelled = false;
    void loadPersistedReviewState().then((saved) => {
      if (cancelled) return;
      hydratedRef.current = true;
      if (saved && saved.files.length > 0) {
        setFiles((prev) => (prev.length > 0 ? prev : saved.files));
        setActiveFileId((prev) => prev || saved.activeFileId || saved.files[0]?.id || null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-persist review files & version records to IndexedDB
  useEffect(() => {
    if (!hydratedRef.current) return;
    const timer = window.setTimeout(() => {
      void savePersistedReviewState(files, activeFileId);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [files, activeFileId]);

  // Persist auto-advance preference
  const updateAutoAdvance = (nextVal: boolean) => {
    setAutoAdvanceNext(nextVal);
    saveAutoAdvanceReviewPref(nextVal);
  };

  // Report sidebar status badge
  useEffect(() => {
    if (!onActiveStatusChange) return;
    if (files.length === 0) {
      onActiveStatusChange(null);
      return;
    }
    const confirmed = files.filter((f) => f.status === 'confirmed').length;
    const pending = files.length - confirmed;
    onActiveStatusChange({
      label: pending > 0 ? `待审 ${pending}` : `已审 ${confirmed}`,
      running: false,
    });
  }, [files, onActiveStatusChange]);

  const activeFile = useMemo(
    () => files.find((f) => f.id === activeFileId) || null,
    [files, activeFileId]
  );

  // Reset per-file UI state when switching active file
  useEffect(() => {
    setSearchQuery('');
    setRowFilter('all');
    setPage(1);
    setSelectedRowIds(new Set());
    setEditingRowId(null);
    setAnnotatingRowId(null);
  }, [activeFileId]);

  const activeStats = useMemo(
    () => (activeFile ? computeReviewRowStats(activeFile.rows) : null),
    [activeFile]
  );

  const filteredRows = useMemo(() => {
    if (!activeFile) return [];
    const q = searchQuery.trim().toLowerCase();
    return activeFile.rows.filter((row) => {
      if (rowFilter === 'unchanged' && (row.deleted || row.text !== row.originalText)) {
        return false;
      }
      if (rowFilter === 'modified' && (row.deleted || row.text === row.originalText)) {
        return false;
      }
      if (rowFilter === 'deleted' && !row.deleted) {
        return false;
      }
      if (rowFilter === 'annotated' && !row.note.trim()) {
        return false;
      }
      if (q) {
        const hitText =
          row.text.toLowerCase().includes(q) ||
          row.originalText.toLowerCase().includes(q) ||
          row.note.toLowerCase().includes(q);
        if (!hitText) return false;
      }
      return true;
    });
  }, [activeFile, rowFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, safePage]);

  const queueSummary = useMemo(() => {
    const confirmed = files.filter((f) => f.status === 'confirmed').length;
    const inProgress = files.filter((f) => f.status === 'in_progress').length;
    const pending = files.length - confirmed - inProgress;
    return { total: files.length, confirmed, inProgress, pending };
  }, [files]);

  /**
   * Convert parsed candidates into ReviewFileTask objects and append to queue
   */
  const commitImportedCandidates = (
    candidates: PendingImportCandidate[],
    skippedReviewedCount = 0,
    invalidCount = 0
  ) => {
    if (candidates.length === 0) {
      if (skippedReviewedCount > 0) {
        onNotify(`已自动剔除全部 ${skippedReviewedCount} 个已审核文件，无需重复审核`, 'info');
      } else {
        onNotify('未解析到有效弹幕文件（支持 JSON / XML）', 'error');
      }
      return;
    }

    const now = Date.now();
    const created: ReviewFileTask[] = candidates.map((c, idx) => ({
      id: `rev-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      fileName: c.fileName,
      originalFormat: c.info.originalFormat,
      formatLabel: c.info.formatLabel,
      originalRawText: c.rawText,
      iptvMeta: c.info.iptvMeta,
      originalItems: c.info.items,
      rows: buildInitialReviewRows(c.info.items),
      versions: [],
      status: 'pending',
      importedAt: now,
    }));

    setFiles((prev) => [...prev, ...created]);
    setActiveFileId((prev) => prev || created[0].id);

    const extraParts: string[] = [];
    if (skippedReviewedCount > 0) extraParts.push(`已剔除 ${skippedReviewedCount} 个已审核文件`);
    if (invalidCount > 0) extraParts.push(`跳过 ${invalidCount} 个无效文件`);
    onNotify(
      `已导入 ${created.length} 个待审核弹幕文件${extraParts.length > 0 ? `（${extraParts.join('，')}）` : ''}`,
      'success'
    );
  };

  /**
   * Batch file upload with automatic already-reviewed file detection
   */
  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const reviewed: PendingImportCandidate[] = [];
    const unreviewed: PendingImportCandidate[] = [];
    let invalidCount = 0;

    for (const file of Array.from(fileList)) {
      try {
        const rawText = await file.text();
        const info = detectDanmuFileFormatAndReview(file.name, rawText);
        if (info.validationError || info.items.length === 0) {
          invalidCount++;
          continue;
        }
        const candidate: PendingImportCandidate = {
          fileName: file.name,
          rawText,
          info,
        };
        if (info.alreadyReviewed) {
          reviewed.push(candidate);
        } else {
          unreviewed.push(candidate);
        }
      } catch {
        invalidCount++;
      }
    }

    if (reviewed.length > 0) {
      setReviewedImportPrompt({ reviewed, unreviewed, invalidCount });
      return;
    }

    commitImportedCandidates(unreviewed, 0, invalidCount);
  };

  /**
   * Apply a mutation to the active file's rows AND automatically append a new version snapshot
   */
  const mutateActiveFileWithVersion = (
    mutator: (rows: ReviewDanmuRow[]) => ReviewDanmuRow[],
    actionSummary: string
  ) => {
    if (!activeFile) return;
    setFiles((prev) =>
      prev.map((file) => {
        if (file.id !== activeFile.id) return file;
        const nextRows = mutator(file.rows);
        const stats = computeReviewRowStats(nextRows);
        const nextVersionNum =
          file.versions.length > 0
            ? file.versions[file.versions.length - 1].versionNumber + 1
            : 1;
        const snapshot: ReviewVersionRecord = {
          id: `ver-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          versionNumber: nextVersionNum,
          timestamp: Date.now(),
          actionSummary,
          modifiedCount: stats.modified,
          deletedCount: stats.deleted,
          annotatedCount: stats.annotated,
          patches: extractRowPatches(nextRows),
        };
        // Keep last 80 versions per file to ensure snappy IndexedDB saves
        const nextVersions = [...file.versions, snapshot].slice(-80);
        return {
          ...file,
          rows: nextRows,
          versions: nextVersions,
          status: file.status === 'confirmed' ? 'in_progress' : 'in_progress',
        };
      })
    );
  };

  const handleCommitRowEdit = (row: ReviewDanmuRow) => {
    const cleaned = editingText.trim();
    if (!cleaned) {
      onNotify('弹幕内容不能为空；如需移除请使用「删除」操作', 'error');
      return;
    }
    setEditingRowId(null);
    if (cleaned === row.text) return;
    mutateActiveFileWithVersion(
      (rows) =>
        rows.map((r) => (r.id === row.id ? { ...r, text: cleaned, deleted: false } : r)),
      `修改第 ${row.index} 条弹幕：「${cleaned.slice(0, 18)}${cleaned.length > 18 ? '…' : ''}」`
    );
  };

  const handleToggleDeleteRow = (row: ReviewDanmuRow) => {
    const nextDeleted = !row.deleted;
    mutateActiveFileWithVersion(
      (rows) => rows.map((r) => (r.id === row.id ? { ...r, deleted: nextDeleted } : r)),
      nextDeleted
        ? `删除第 ${row.index} 条弹幕：「${row.text.slice(0, 16)}${row.text.length > 16 ? '…' : ''}」`
        : `恢复第 ${row.index} 条弹幕`
    );
  };

  const handleRevertRow = (row: ReviewDanmuRow) => {
    if (row.text === row.originalText && !row.deleted) return;
    mutateActiveFileWithVersion(
      (rows) =>
        rows.map((r) =>
          r.id === row.id ? { ...r, text: r.originalText, deleted: false } : r
        ),
      `还原第 ${row.index} 条弹幕为原始内容`
    );
  };

  const handleCommitRowNote = (row: ReviewDanmuRow) => {
    const nextNote = annotatingText.trim();
    setAnnotatingRowId(null);
    if (nextNote === row.note) return;
    mutateActiveFileWithVersion(
      (rows) => rows.map((r) => (r.id === row.id ? { ...r, note: nextNote } : r)),
      nextNote
        ? `批注第 ${row.index} 条：「${nextNote.slice(0, 18)}${nextNote.length > 18 ? '…' : ''}」`
        : `清空第 ${row.index} 条批注`
    );
  };

  const handleBulkDelete = (markDeleted: boolean) => {
    if (selectedRowIds.size === 0) return;
    const count = selectedRowIds.size;
    const idSet = new Set(selectedRowIds);
    mutateActiveFileWithVersion(
      (rows) => rows.map((r) => (idSet.has(r.id) ? { ...r, deleted: markDeleted } : r)),
      markDeleted ? `批量删除 ${count} 条弹幕` : `批量恢复 ${count} 条弹幕`
    );
    setSelectedRowIds(new Set());
  };

  /**
   * Restore a specific historical version snapshot
   */
  const handleRestoreVersion = (version: ReviewVersionRecord) => {
    if (!activeFile) return;
    const restoredRows = applyRowPatches(activeFile.originalItems, version.patches);
    mutateActiveFileWithVersion(
      () => restoredRows,
      `回滚至版本 v${version.versionNumber}`
    );
    onNotify(`已回滚到版本 v${version.versionNumber}`, 'info');
  };

  /**
   * Find the next unreviewed file in the queue after currentId
   */
  const findNextUnreviewedFile = (
    list: ReviewFileTask[],
    currentId: string
  ): ReviewFileTask | null => {
    const idx = list.findIndex((f) => f.id === currentId);
    if (idx === -1) {
      return list.find((f) => f.status !== 'confirmed') || null;
    }
    for (let i = idx + 1; i < list.length; i++) {
      if (list[i].status !== 'confirmed') return list[i];
    }
    for (let i = 0; i < idx; i++) {
      if (list[i].status !== 'confirmed') return list[i];
    }
    return null;
  };

  const XLSX_MIME =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  /**
   * Download companion annotation Excel file if the review file has any edits, deletions, or notes.
   */
  const downloadAnnotationForTask = (
    task: ReviewFileTask,
    options?: { delayMs?: number; reviewedAt?: string }
  ): string | null => {
    const patchDoc = extractReviewPatchDocument(task, options?.reviewedAt);
    if (!patchDoc) return null;
    const xlsxBytes = serializeReviewPatchToXlsx(patchDoc);
    const annotationName = buildAnnotationFileName(task.savedFileName || task.fileName);
    const blob = new Blob([xlsxBytes.buffer as ArrayBuffer], { type: XLSX_MIME });
    if (options?.delayMs && options.delayMs > 0) {
      setTimeout(() => {
        triggerBrowserDownload(blob, annotationName, XLSX_MIME);
      }, options.delayMs);
    } else {
      triggerBrowserDownload(blob, annotationName, XLSX_MIME);
    }
    return annotationName;
  };

  /**
   * Confirm review: apply changes, serialize strictly in original format with "已审核" header & filename,
   * save file (plus companion annotation Excel when modified/deleted/annotated), and prompt or auto-advance.
   */
  const handleConfirmReview = () => {
    if (!activeFile) return;
    const stats = computeReviewRowStats(activeFile.rows);
    const keptItems: ParsedDanmuItem[] = activeFile.rows
      .filter((r) => !r.deleted && r.text.trim() !== '')
      .map((r) => ({
        id: r.id,
        time: r.time,
        mode: r.mode,
        color: r.color,
        colorHex: r.colorHex,
        uid: r.uid,
        text: r.text.trim(),
      }));

    const serialized = serializeReviewedDanmuInOriginalFormat({
      originalFileName: activeFile.fileName,
      originalRawText: activeFile.originalRawText,
      originalFormat: activeFile.originalFormat,
      items: keptItems,
      iptvConfig: settings.iptvConfig,
    });

    if (activeFile.originalFormat === 'iptv-raw-v1') {
      const check = validateIptvRawV1Json(serialized.content, {
        fileName: serialized.fileName,
      });
      if (!check.ok) {
        setValidationAlert({
          title: `审核导出校验失败（${serialized.fileName}），已阻止导出`,
          errors: check.errors,
        });
        onNotify(check.errors[0] || 'IPTV 终版校验未通过，已阻止导出', 'error');
        return;
      }
    }

    // Trigger immediate download of the modified file in its exact original format
    triggerBrowserDownload(serialized.content, serialized.fileName, serialized.mimeType);

    const confirmedTaskSnapshot: ReviewFileTask = {
      ...activeFile,
      status: 'confirmed',
      savedFileName: serialized.fileName,
      confirmedAt: Date.now(),
      confirmedContent: serialized.content,
      confirmedMimeType: serialized.mimeType,
    };

    // If there are any modifications, deletions, or annotations, also attach & download companion Excel
    const annotationFileName = downloadAnnotationForTask(confirmedTaskSnapshot, {
      delayMs: 260,
      reviewedAt: serialized.reviewedAt,
    });

    const updatedList: ReviewFileTask[] = files.map((file) => {
      if (file.id !== activeFile.id) return file;
      const nextVersionNum =
        file.versions.length > 0
          ? file.versions[file.versions.length - 1].versionNumber + 1
          : 1;
      const confirmVersion: ReviewVersionRecord = {
        id: `ver-confirm-${Date.now()}`,
        versionNumber: nextVersionNum,
        timestamp: Date.now(),
        actionSummary: `确认审核并保存（保留 ${keptItems.length} 条，修改 ${stats.modified}，删除 ${stats.deleted}，批注 ${stats.annotated}）`,
        modifiedCount: stats.modified,
        deletedCount: stats.deleted,
        annotatedCount: stats.annotated,
        patches: extractRowPatches(file.rows),
      };
      return {
        ...confirmedTaskSnapshot,
        versions: [...file.versions, confirmVersion].slice(-80),
      };
    });

    setFiles(updatedList);

    const annotationSuffix = annotationFileName
      ? `，并已附带批注变更表「${annotationFileName}」`
      : '';

    const nextFile = findNextUnreviewedFile(updatedList, activeFile.id);
    if (nextFile) {
      if (autoAdvanceNext) {
        setActiveFileId(nextFile.id);
        onNotify(
          `已完成「${serialized.fileName}」保存${annotationSuffix}，已自动切换至下一个待审文件「${nextFile.fileName}」`,
          'success'
        );
      } else {
        setNextFilePrompt({
          completedFileName: activeFile.fileName,
          savedFileName: serialized.fileName,
          annotationFileName: annotationFileName || undefined,
          keptCount: keptItems.length,
          modifiedCount: stats.modified,
          deletedCount: stats.deleted,
          annotatedCount: stats.annotated,
          nextFileId: nextFile.id,
          nextFileName: nextFile.fileName,
          rememberAutoNext: false,
        });
      }
    } else {
      onNotify(
        `已确认保存「${serialized.fileName}」${annotationSuffix}，队列中全部 ${updatedList.length} 个文件均已审核完成`,
        'success'
      );
    }
  };

  /**
   * Cancel review: delete ALL version records for current file and restore original untouched state
   * (zero modifications to the source file).
   */
  const executeCancelReview = () => {
    if (!activeFile) return;
    setCancelConfirmOpen(false);
    setShowVersions(false);
    setEditingRowId(null);
    setAnnotatingRowId(null);
    setSelectedRowIds(new Set());

    setFiles((prev) =>
      prev.map((file) => {
        if (file.id !== activeFile.id) return file;
        return {
          ...file,
          rows: buildInitialReviewRows(file.originalItems),
          versions: [],
          status: 'pending',
          savedFileName: undefined,
          confirmedAt: undefined,
          confirmedContent: undefined,
          confirmedMimeType: undefined,
        };
      })
    );
    onNotify(
      `已取消「${activeFile.fileName}」的审核：版本记录已全部删除，源文件未作任何修改`,
      'info'
    );
  };

  const handleRequestCancel = () => {
    if (!activeFile) return;
    const stats = computeReviewRowStats(activeFile.rows);
    const hasActivity =
      activeFile.versions.length > 0 ||
      stats.modified > 0 ||
      stats.deleted > 0 ||
      stats.annotated > 0 ||
      activeFile.status === 'confirmed';
    if (hasActivity) {
      setCancelConfirmOpen(true);
    } else {
      executeCancelReview();
    }
  };

  const handleExportAllConfirmedZip = async () => {
    const confirmedFiles = files.filter((f) => f.status === 'confirmed' && f.confirmedContent);
    if (confirmedFiles.length === 0) {
      onNotify('当前没有已确认保存的审核文件可打包', 'info');
      return;
    }

    const validationErrors: string[] = [];
    for (const f of confirmedFiles) {
      if (f.originalFormat === 'iptv-raw-v1') {
        const check = validateIptvRawV1Json(f.confirmedContent!, {
          fileName: f.savedFileName || f.fileName,
        });
        if (!check.ok) {
          validationErrors.push(...check.errors);
        }
      }
    }
    if (validationErrors.length > 0) {
      setValidationAlert({
        title: `批量打包审核成片校验失败（${validationErrors.length} 处异常），已阻止导出`,
        errors: validationErrors,
      });
      onNotify(
        `批量打包审核成片校验发现 ${validationErrors.length} 处异常，已阻止导出`,
        'error'
      );
      return;
    }

    const zip = new JSZip();
    const patchDocs: ReviewPatchDocument[] = [];
    const md5Entries: Array<{ path: string; md5: string }> = [];

    for (const f of confirmedFiles) {
      const targetName = f.savedFileName || f.fileName;
      zip.file(targetName, f.confirmedContent!);
      md5Entries.push({ path: targetName, md5: computeTextMd5(f.confirmedContent!) });
      const patchDoc = extractReviewPatchDocument(f);
      if (patchDoc) {
        patchDocs.push(patchDoc);
        const xlsxBytes = serializeReviewPatchToXlsx(patchDoc);
        const annotationName = buildAnnotationFileName(targetName);
        zip.file(annotationName, xlsxBytes);
        md5Entries.push({ path: annotationName, md5: computeBytesMd5(xlsxBytes) });
      }
    }

    const dateStamp = new Date().toISOString().slice(0, 10);
    if (patchDocs.length >= 2) {
      const summaryBytes = serializeMultiReviewPatchesToSummaryXlsx(patchDocs);
      const summaryName = `00_审核批注变更汇总表_${dateStamp}.xlsx`;
      zip.file(summaryName, summaryBytes);
      md5Entries.push({ path: summaryName, md5: computeBytesMd5(summaryBytes) });
    }

    if (md5Entries.length > 0) {
      zip.file('md5sums.txt', buildMd5SumsText(md5Entries));
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const zipName = `DanmuBox_已审核弹幕_${dateStamp}.zip`;
    triggerBrowserDownload(blob, zipName, 'application/zip');
    onNotify(
      patchDocs.length > 0
        ? `已打包导出 ${confirmedFiles.length} 个已审核弹幕文件、${patchDocs.length} 份审核批注变更表及 md5sums.txt（${zipName}）`
        : `已打包导出 ${confirmedFiles.length} 个已审核弹幕文件及 md5sums.txt（${zipName}）`,
      'success'
    );
  };

  const handleRemoveFile = (id: string) => {
    const remaining = files.filter((f) => f.id !== id);
    setFiles(remaining);
    if (activeFileId === id) {
      setActiveFileId(remaining[0]?.id || null);
    }
  };

  const handleClearAllFiles = async () => {
    setFiles([]);
    setActiveFileId(null);
    setShowVersions(false);
    await clearPersistedReviewState();
    onNotify('已清空全部审核文件及本地版本缓存', 'info');
  };

  const allPageSelected =
    pageRows.length > 0 && pageRows.every((r) => selectedRowIds.has(r.id));

  return (
    <div className="flex flex-col h-full min-h-0 relative">
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left File Queue Rail */}
        <aside
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleImportFiles(e.dataTransfer.files);
          }}
          className="lg:col-span-3 flex flex-col min-h-0 bg-slate-50/50 dark:bg-[#0D131F]"
        >
          {/* Import Header */}
          <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                待审核文件队列
              </div>
              {files.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClearAllFiles()}
                  className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                >
                  清空
                </button>
              )}
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.xml,.txt"
              multiple
              onChange={(e) => {
                void handleImportFiles(e.target.files);
                e.target.value = '';
              }}
              className="hidden"
            />

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="w-full h-9 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <FileUp className="w-4 h-4" />
              批量导入弹幕文件（支持拖入）
            </button>

            <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums flex items-center justify-between">
              <span>
                共 <strong className="text-slate-800 dark:text-slate-200">{queueSummary.total}</strong> 个
                {' · '}已审 <strong className="text-emerald-600 dark:text-emerald-400">{queueSummary.confirmed}</strong>
                {' · '}待审 <strong className="text-slate-800 dark:text-slate-200">{queueSummary.pending + queueSummary.inProgress}</strong>
              </span>
            </div>
          </div>

          {/* File List */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
            {files.length === 0 ? (
              <div className="p-6 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
                <ClipboardCheck className="w-7 h-7 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="font-medium text-slate-700 dark:text-slate-300">
                  暂无导入的弹幕文件
                </p>
                <p className="leading-relaxed">
                  支持多选或拖入 IPTV JSON / 弹弹play JSON / B站 XML 弹幕文件，自动识别已审核文件并提示剔除。
                </p>
              </div>
            ) : (
              files.map((file) => {
                const isSelected = file.id === activeFileId;
                const st = computeReviewRowStats(file.rows);
                return (
                  <div
                    key={file.id}
                    onClick={() => setActiveFileId(file.id)}
                    className={`px-4 py-3 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-blue-50/80 dark:bg-blue-950/30'
                        : 'hover:bg-white dark:hover:bg-slate-900/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-xs font-medium truncate ${
                            isSelected
                              ? 'text-blue-700 dark:text-blue-300'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                          title={file.savedFileName || file.fileName}
                        >
                          {file.savedFileName || file.fileName}
                        </div>
                        <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>{file.formatLabel}</span>
                          <span>·</span>
                          <span className="font-mono">{st.total.toLocaleString()} 条</span>
                          {file.iptvMeta?.code && (
                            <>
                              <span>·</span>
                              <span className="font-mono text-blue-600 dark:text-blue-400 truncate max-w-[110px]">
                                {file.iptvMeta.code}
                              </span>
                            </>
                          )}
                        </div>
                        <div className="mt-1 text-[11px] tabular-nums flex items-center gap-2">
                          {file.status === 'confirmed' ? (
                            <span className="text-emerald-600 dark:text-emerald-400 font-medium inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3" />
                              已审核保存
                            </span>
                          ) : file.status === 'in_progress' ? (
                            <span className="text-amber-600 dark:text-amber-400 font-medium font-mono">
                              审核中 · v{file.versions[file.versions.length - 1]?.versionNumber || 1}
                            </span>
                          ) : (
                            <span className="text-slate-400">待审核</span>
                          )}
                          {(st.modified > 0 || st.deleted > 0 || st.annotated > 0) && (
                            <span className="text-slate-400 font-mono">
                              改{st.modified}/删{st.deleted}/注{st.annotated}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {file.status === 'confirmed' && file.confirmedContent && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              triggerBrowserDownload(
                                file.confirmedContent!,
                                file.savedFileName || file.fileName,
                                file.confirmedMimeType || 'application/json;charset=utf-8'
                              );
                              const attachedName = downloadAnnotationForTask(file, {
                                delayMs: 260,
                              });
                              if (attachedName) {
                                onNotify(
                                  `已重新下载「${file.savedFileName || file.fileName}」及批注变更表「${attachedName}」`,
                                  'success'
                                );
                              }
                            }}
                            title={
                              st.modified > 0 || st.deleted > 0 || st.annotated > 0
                                ? '重新下载已审核文件（同时附带批注变更表）'
                                : '重新下载已审核文件'
                            }
                            className="p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {(st.modified > 0 || st.deleted > 0 || st.annotated > 0) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const name = downloadAnnotationForTask(file);
                              if (name) {
                                onNotify(`已导出批注变更表「${name}」`, 'success');
                              }
                            }}
                            title="单独下载审核批注变更表 (.xlsx)"
                            className="p-1 text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 cursor-pointer"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveFile(file.id);
                          }}
                          title="从审核列表移除"
                          className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Bottom Batch Export Footer */}
          {queueSummary.confirmed > 0 && (
            <div className="p-3 border-t border-slate-200 dark:border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => void handleExportAllConfirmedZip()}
                className="w-full h-8 px-3 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <FolderArchive className="w-3.5 h-3.5" />
                打包下载全部已审核 ZIP ({queueSummary.confirmed})
              </button>
            </div>
          )}
        </aside>

        {/* Right Review Workbench */}
        <section className="lg:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {!activeFile || !activeStats ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void handleImportFiles(e.dataTransfer.files);
              }}
              className="flex-1 flex items-center justify-center p-8"
            >
              <div className="max-w-lg w-full p-8 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50/40 dark:bg-slate-900/30 text-center space-y-3">
                <ClipboardCheck className="w-8 h-8 text-blue-600 dark:text-blue-400 mx-auto" />
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  弹幕审核管理工作台
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  批量导入本地弹幕文件（支持 IPTV JSON、弹弹play JSON、DPlayer JSON、B站 XML 等），逐条检查、修改、删除或添加审核批注；过程自动保存版本记录，确认后按原格式保存并标注「已审核」，取消则自动清除版本记录且不改动源文件。
                </p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <FileUp className="w-4 h-4" />
                  批量导入弹幕文件开始审核
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* File Action Header Bar (Confirm Highlighted + Cancel + Version History) */}
              <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0D131F] shrink-0 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <h2
                        className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate"
                        title={activeFile.savedFileName || activeFile.fileName}
                      >
                        {activeFile.savedFileName || activeFile.fileName}
                      </h2>
                      {activeFile.status === 'confirmed' && (
                        <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap shrink-0">
                          · 已审核
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span>原格式：{activeFile.formatLabel}</span>
                      {activeFile.iptvMeta?.code && (
                        <>
                          <span>·</span>
                          <span className="font-mono text-blue-600 dark:text-blue-400">
                            code: {activeFile.iptvMeta.code}
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span>
                        共 <strong className="text-slate-800 dark:text-slate-200 font-mono">{activeStats.total.toLocaleString()}</strong> 条
                      </span>
                      <span>·</span>
                      <span>
                        保留 <strong className="text-emerald-600 dark:text-emerald-400 font-mono">{activeStats.kept.toLocaleString()}</strong>
                      </span>
                      <span>·</span>
                      <span>
                        修改 <strong className="text-blue-600 dark:text-blue-400 font-mono">{activeStats.modified}</strong>
                      </span>
                      <span>·</span>
                      <span>
                        删除 <strong className="text-red-600 dark:text-red-400 font-mono">{activeStats.deleted}</strong>
                      </span>
                      <span>·</span>
                      <span>
                        批注 <strong className="text-amber-600 dark:text-amber-400 font-mono">{activeStats.annotated}</strong>
                      </span>
                    </div>
                  </div>

                  {/* Primary Action Group: Version History | Cancel | Confirm (Highlighted) */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {(activeStats.modified > 0 ||
                      activeStats.deleted > 0 ||
                      activeStats.annotated > 0) && (
                      <button
                        type="button"
                        onClick={() => {
                          const name = downloadAnnotationForTask(activeFile);
                          if (name) {
                            onNotify(`已导出审核批注变更表「${name}」`, 'success');
                          }
                        }}
                        title="单独导出当前文件的审核批注变更表 (.xlsx)，确认保存和打包 ZIP 时也会自动附带"
                        className="h-8 px-3 text-xs font-medium text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 hover:bg-amber-100 dark:hover:bg-amber-950/70 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5" />
                        导出批注表
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setShowVersions((v) => !v)}
                      className={`h-8 px-3 text-xs font-medium rounded-md border inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        showVersions
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                          : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      <History className="w-3.5 h-3.5" />
                      版本记录
                      <span className="font-mono tabular-nums">
                        ({activeFile.versions.length})
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleRequestCancel}
                      className="h-8 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      取消
                    </button>

                    <button
                      type="button"
                      onClick={handleConfirmReview}
                      className="h-8 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 shadow-sm ring-1 ring-blue-500/30 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                    >
                      <Check className="w-3.5 h-3.5" />
                      确认审核并保存
                    </button>
                  </div>
                </div>

                {/* Search, Filter & Auto-Next Toolbar */}
                <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value);
                          setPage(1);
                        }}
                        placeholder="搜索弹幕内容或批注…"
                        className="h-7 pl-8 pr-3 w-52 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
                      />
                    </div>

                    {/* Segmented Status Filter */}
                    <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md border border-slate-200/70 dark:border-slate-700/70 text-[11px]">
                      {(
                        [
                          { id: 'all', label: `全部 ${activeStats.total}` },
                          { id: 'modified', label: `已修改 ${activeStats.modified}` },
                          { id: 'deleted', label: `已删除 ${activeStats.deleted}` },
                          { id: 'annotated', label: `有批注 ${activeStats.annotated}` },
                          {
                            id: 'unchanged',
                            label: `未改动 ${activeStats.total - activeStats.modified - activeStats.deleted}`,
                          },
                        ] as Array<{ id: RowFilter; label: string }>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => {
                            setRowFilter(tab.id);
                            setPage(1);
                          }}
                          className={`px-2 py-1 rounded transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                            rowFilter === tab.id
                              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {selectedRowIds.size > 0 && (
                      <div className="inline-flex items-center gap-1.5 pl-2 border-l border-slate-200 dark:border-slate-700 text-xs">
                        <span className="text-slate-500 tabular-nums">
                          已选 {selectedRowIds.size} 条
                        </span>
                        <button
                          type="button"
                          onClick={() => handleBulkDelete(true)}
                          className="h-6 px-2 text-[11px] font-medium text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded cursor-pointer"
                        >
                          批量删除
                        </button>
                        <button
                          type="button"
                          onClick={() => handleBulkDelete(false)}
                          className="h-6 px-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded cursor-pointer"
                        >
                          批量恢复
                        </button>
                      </div>
                    )}
                  </div>

                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={autoAdvanceNext}
                      onChange={(e) => updateAutoAdvance(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <span>确认后自动进行下一个文件审核</span>
                  </label>
                </div>
              </div>

              {/* Workspace Body: Danmaku Review Table + Optional Version History Side Panel */}
              <div className="flex-1 min-h-0 flex overflow-hidden">
                {/* Main Table Area */}
                <div className="flex-1 min-w-0 flex flex-col min-h-0">
                  <div className="flex-1 overflow-y-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                        <tr>
                          <th className="w-10 px-4 py-2.5">
                            <input
                              type="checkbox"
                              checked={allPageSelected}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setSelectedRowIds((prev) => {
                                  const next = new Set(prev);
                                  for (const r of pageRows) {
                                    if (checked) next.add(r.id);
                                    else next.delete(r.id);
                                  }
                                  return next;
                                });
                              }}
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                            />
                          </th>
                          <th className="w-14 py-2.5 font-mono">#</th>
                          <th className="w-20 py-2.5 font-mono">时间轴</th>
                          <th className="py-2.5">弹幕内容（双击或点击右侧图标修改）</th>
                          <th className="w-56 py-2.5">审核批注</th>
                          <th className="w-36 px-4 py-2.5 text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                        {pageRows.length === 0 ? (
                          <tr>
                            <td
                              colSpan={6}
                              className="py-12 text-center text-slate-400"
                            >
                              当前筛选条件下没有匹配的弹幕条目
                            </td>
                          </tr>
                        ) : (
                          pageRows.map((row) => {
                            const isModified = !row.deleted && row.text !== row.originalText;
                            const isEditing = editingRowId === row.id;
                            const isAnnotating = annotatingRowId === row.id;

                            return (
                              <tr
                                key={row.id}
                                className={`transition-colors ${
                                  row.deleted
                                    ? 'bg-red-50/40 dark:bg-red-950/15 text-slate-400'
                                    : isModified
                                      ? 'bg-blue-50/40 dark:bg-blue-950/15'
                                      : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/30'
                                }`}
                              >
                                <td className="px-4 py-2.5 align-top">
                                  <input
                                    type="checkbox"
                                    checked={selectedRowIds.has(row.id)}
                                    onChange={(e) => {
                                      const checked = e.target.checked;
                                      setSelectedRowIds((prev) => {
                                        const next = new Set(prev);
                                        if (checked) next.add(row.id);
                                        else next.delete(row.id);
                                        return next;
                                      });
                                    }}
                                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 mt-0.5"
                                  />
                                </td>

                                <td className="py-2.5 font-mono tabular-nums text-slate-400 align-top">
                                  {row.index}
                                </td>

                                <td className="py-2.5 font-mono tabular-nums text-slate-500 dark:text-slate-400 align-top">
                                  {formatSeconds(row.time)}
                                </td>

                                <td className="py-2.5 pr-3 align-top">
                                  {isEditing ? (
                                    <div className="flex items-center gap-1.5">
                                      <input
                                        type="text"
                                        autoFocus
                                        value={editingText}
                                        onChange={(e) => setEditingText(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') handleCommitRowEdit(row);
                                          if (e.key === 'Escape') setEditingRowId(null);
                                        }}
                                        className="flex-1 h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-blue-500 rounded text-slate-900 dark:text-slate-100 focus:outline-none"
                                      />
                                      <button
                                        type="button"
                                        onClick={() => handleCommitRowEdit(row)}
                                        className="h-7 px-2.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer"
                                      >
                                        保存
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingRowId(null)}
                                        className="h-7 px-2 text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                                      >
                                        取消
                                      </button>
                                    </div>
                                  ) : (
                                    <div
                                      onDoubleClick={() => {
                                        if (row.deleted) return;
                                        setEditingRowId(row.id);
                                        setEditingText(row.text);
                                      }}
                                      className="space-y-0.5"
                                    >
                                      <div
                                        className={`text-[13px] leading-snug break-words ${
                                          row.deleted
                                            ? 'line-through text-slate-400 dark:text-slate-500'
                                            : 'text-slate-900 dark:text-slate-100'
                                        }`}
                                      >
                                        {row.text}
                                        {isModified && (
                                          <span className="ml-2 text-[11px] font-medium text-blue-600 dark:text-blue-400">
                                            · 已修改
                                          </span>
                                        )}
                                        {row.deleted && (
                                          <span className="ml-2 text-[11px] font-medium text-red-600 dark:text-red-400">
                                            · 已标记删除
                                          </span>
                                        )}
                                      </div>
                                      {isModified && (
                                        <div className="text-[11px] text-slate-400 line-through break-words">
                                          原文：{row.originalText}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </td>

                                <td className="py-2.5 pr-3 align-top">
                                  {isAnnotating ? (
                                    <div className="flex items-center gap-1">
                                      <input
                                        type="text"
                                        autoFocus
                                        value={annotatingText}
                                        onChange={(e) => setAnnotatingText(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') handleCommitRowNote(row);
                                          if (e.key === 'Escape') setAnnotatingRowId(null);
                                        }}
                                        placeholder="输入审核批注…"
                                        className="flex-1 min-w-0 h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-amber-500 rounded text-slate-900 dark:text-slate-100 focus:outline-none"
                                      />
                                      <button
                                        type="button"
                                        onClick={() => handleCommitRowNote(row)}
                                        className="h-7 px-2 text-[11px] font-medium text-white bg-amber-600 hover:bg-amber-700 rounded cursor-pointer"
                                      >
                                        确定
                                      </button>
                                    </div>
                                  ) : row.note ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setAnnotatingRowId(row.id);
                                        setAnnotatingText(row.note);
                                      }}
                                      className="text-left text-[11px] text-amber-700 dark:text-amber-300 hover:underline break-words cursor-pointer"
                                    >
                                      {row.note}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setAnnotatingRowId(row.id);
                                        setAnnotatingText('');
                                      }}
                                      className="text-[11px] text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                                    >
                                      + 添加批注
                                    </button>
                                  )}
                                </td>

                                <td className="px-4 py-2.5 text-right align-top whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1">
                                    {!row.deleted && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingRowId(row.id);
                                          setEditingText(row.text);
                                        }}
                                        title="修改弹幕"
                                        className="p-1 text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 rounded cursor-pointer"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setAnnotatingRowId(row.id);
                                        setAnnotatingText(row.note);
                                      }}
                                      title="编辑批注"
                                      className="p-1 text-slate-500 hover:text-amber-600 dark:hover:text-amber-400 rounded cursor-pointer"
                                    >
                                      <MessageSquarePlus className="w-3.5 h-3.5" />
                                    </button>
                                    {(isModified || row.deleted) && (
                                      <button
                                        type="button"
                                        onClick={() => handleRevertRow(row)}
                                        title="还原为原始弹幕"
                                        className="p-1 text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 rounded cursor-pointer"
                                      >
                                        <RotateCcw className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => handleToggleDeleteRow(row)}
                                      title={row.deleted ? '撤销删除' : '删除该条弹幕'}
                                      className={`p-1 rounded cursor-pointer ${
                                        row.deleted
                                          ? 'text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                          : 'text-slate-400 hover:text-red-600 dark:hover:text-red-400'
                                      }`}
                                    >
                                      {row.deleted ? (
                                        <Undo2 className="w-3.5 h-3.5" />
                                      ) : (
                                        <Trash2 className="w-3.5 h-3.5" />
                                      )}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Pagination Footer */}
                  <div className="px-5 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0D131F] flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                    <span>
                      显示第{' '}
                      {filteredRows.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1} -{' '}
                      {Math.min(safePage * PAGE_SIZE, filteredRows.length)} 条，共{' '}
                      {filteredRows.length.toLocaleString()} 条
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={safePage <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="h-7 px-2 border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-slate-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        上一页
                      </button>
                      <span className="font-mono">
                        {safePage} / {totalPages}
                      </span>
                      <button
                        type="button"
                        disabled={safePage >= totalPages}
                        onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                        className="h-7 px-2 border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-slate-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                      >
                        下一页
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Collapsible Auto-Saved Version History Side Panel */}
                {showVersions && (
                  <aside className="w-72 shrink-0 border-l border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex flex-col min-h-0">
                    <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        自动保存版本记录
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowVersions(false)}
                        className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
                      {activeFile.versions.length === 0 ? (
                        <div className="p-5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                          暂无修改版本记录。您对任意一条弹幕执行修改、删除、恢复或批注后，系统都会自动保存一个可回滚的版本快照。
                        </div>
                      ) : (
                        [...activeFile.versions].reverse().map((ver, idx) => (
                          <div key={ver.id} className="p-3.5 space-y-1.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                                v{ver.versionNumber}
                                {idx === 0 && (
                                  <span className="ml-1.5 font-sans font-normal text-blue-600 dark:text-blue-400">
                                    当前
                                  </span>
                                )}
                              </span>
                              <span className="font-mono tabular-nums text-[11px] text-slate-400">
                                {formatTimeShort(ver.timestamp)}
                              </span>
                            </div>
                            <p className="text-slate-700 dark:text-slate-300 leading-snug break-words">
                              {ver.actionSummary}
                            </p>
                            <div className="flex items-center justify-between pt-0.5">
                              <span className="text-[11px] font-mono tabular-nums text-slate-400">
                                改{ver.modifiedCount} · 删{ver.deletedCount} · 注{ver.annotatedCount}
                              </span>
                              {idx > 0 && (
                                <button
                                  type="button"
                                  onClick={() => handleRestoreVersion(ver)}
                                  className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                                >
                                  回滚到此版本
                                </button>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </aside>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Modal 1: Already-Reviewed Files Detected on Batch Import */}
      {reviewedImportPrompt && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden flex flex-col max-h-[80vh]">
            <div className="p-5 space-y-3 overflow-y-auto">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    检测到 {reviewedImportPrompt.reviewed.length} 个已审核文件，是否自动剔除？
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    系统已自动识别出以下文件已标注「已审核」（来自 JSON/XML 抬头或文件名），建议剔除以避免重复审核：
                  </p>
                </div>
              </div>

              <div className="border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800/70 max-h-52 overflow-y-auto text-xs">
                {reviewedImportPrompt.reviewed.map((item, idx) => (
                  <div
                    key={`${item.fileName}-${idx}`}
                    className="px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                        {item.fileName}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {item.info.reviewDetectedBy || '已审核标记'}
                        {item.info.reviewedAt ? ` · ${item.info.reviewedAt}` : ''}
                      </div>
                    </div>
                    <span className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400 shrink-0">
                      已审核
                    </span>
                  </div>
                ))}
              </div>

              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                本次同时包含 <strong>{reviewedImportPrompt.unreviewed.length}</strong> 个未审核文件
                {reviewedImportPrompt.invalidCount > 0
                  ? `（另有 ${reviewedImportPrompt.invalidCount} 个无效文件已忽略）`
                  : ''}
                。
              </p>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  const { reviewed, unreviewed, invalidCount } = reviewedImportPrompt;
                  setReviewedImportPrompt(null);
                  commitImportedCandidates([...unreviewed, ...reviewed], 0, invalidCount);
                }}
                className="h-8 px-3 text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
              >
                全部导入（含已审核）
              </button>
              <button
                type="button"
                onClick={() => {
                  const { reviewed, unreviewed, invalidCount } = reviewedImportPrompt;
                  setReviewedImportPrompt(null);
                  commitImportedCandidates(unreviewed, reviewed.length, invalidCount);
                }}
                className="h-8 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
              >
                {reviewedImportPrompt.unreviewed.length > 0
                  ? `剔除已审核，仅导入 ${reviewedImportPrompt.unreviewed.length} 个待审文件`
                  : '剔除全部已审核文件'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: Cancel Review Confirmation */}
      {cancelConfirmOpen && activeFile && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
            <div className="p-5 space-y-2.5">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                确定取消当前文件的审核？
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                点击确认取消后，系统将<strong>删除「{activeFile.fileName}」的全部 {activeFile.versions.length} 条版本记录</strong>，放弃本次全部修改、删除与批注，且<strong>不对源文件做任何修改</strong>。
              </p>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setCancelConfirmOpen(false)}
                className="h-8 px-3 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
              >
                继续审核
              </button>
              <button
                type="button"
                onClick={executeCancelReview}
                className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer"
              >
                确认取消并删除版本记录
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3: Post-Confirm Next-File Prompt with "Auto next time" Checkbox */}
      {nextFilePrompt && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
            <div className="p-5 space-y-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    审核已确认并按原格式保存，是否审核下一个文件？
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed tabular-nums">
                    已保存：<span className="font-mono">{nextFilePrompt.savedFileName}</span>（保留{' '}
                    {nextFilePrompt.keptCount} 条，修改 {nextFilePrompt.modifiedCount} 条，删除{' '}
                    {nextFilePrompt.deletedCount} 条，批注 {nextFilePrompt.annotatedCount} 条，已标注「已审核」）。
                  </p>
                  {nextFilePrompt.annotationFileName && (
                    <p className="text-xs text-amber-700 dark:text-amber-300 leading-relaxed">
                      已自动附带下载批注变更表：
                      <span className="font-mono">{nextFilePrompt.annotationFileName}</span>
                    </p>
                  )}
                </div>
              </div>

              <div className="px-3 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 text-xs">
                <span className="text-slate-500 dark:text-slate-400">下一个待审文件：</span>
                <span className="font-medium text-slate-900 dark:text-slate-100 break-all">
                  {nextFilePrompt.nextFileName}
                </span>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer pt-0.5">
                <input
                  type="checkbox"
                  checked={nextFilePrompt.rememberAutoNext}
                  onChange={(e) =>
                    setNextFilePrompt((prev) =>
                      prev ? { ...prev, rememberAutoNext: e.target.checked } : null
                    )
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>下一次确认后自动进行下一个文件的审核</span>
              </label>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (nextFilePrompt.rememberAutoNext) {
                    updateAutoAdvance(true);
                  }
                  setNextFilePrompt(null);
                }}
                className="h-8 px-3 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
              >
                留在当前文件
              </button>
              <button
                type="button"
                onClick={() => {
                  if (nextFilePrompt.rememberAutoNext) {
                    updateAutoAdvance(true);
                  }
                  const targetId = nextFilePrompt.nextFileId;
                  setNextFilePrompt(null);
                  setActiveFileId(targetId);
                }}
                className="h-8 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
              >
                进入下一个文件审核
              </button>
            </div>
          </div>
        </div>
      )}

      {validationAlert && (
        <IptvValidationModal
          title={validationAlert.title}
          errors={validationAlert.errors}
          onClose={() => setValidationAlert(null)}
        />
      )}
    </div>
  );
};
