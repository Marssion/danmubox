import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileDiff,
  FileSpreadsheet,
  FileUp,
  FolderArchive,
  Link2,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import type { AppSettings, IptvRawMeta, ParsedDanmuItem } from '../types/danmu';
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
import type { OriginalDanmuFileFormat } from '../lib/danmuFormats';
import { IptvValidationModal } from './IptvValidationModal';
import {
  applyLocalPatchToItems,
  buildAnnotationFileName,
  buildReviewPatchDocumentFromMatchedRows,
  matchPatchToDanmuItems,
  normalizeStemForPairing,
  parseReviewPatchFile,
  REVIEW_PATCH_FORMAT,
  serializeMultiReviewPatchesToSummaryXlsx,
  serializeReviewPatchToXlsx,
} from '../lib/reviewPatch';
import type {
  LocalRevisionOperation,
  MatchedPatchRow,
  ReviewPatchDocument,
} from '../lib/reviewPatch';

interface ReviewPatchViewProps {
  settings: AppSettings;
  onActiveStatusChange?: (status: { label: string; running: boolean } | null) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

interface LoadedDanmuSource {
  id: string;
  fileName: string;
  normalizedStem: string;
  originalFormat: OriginalDanmuFileFormat;
  formatLabel: string;
  rawText: string;
  items: ParsedDanmuItem[];
  iptvMeta?: IptvRawMeta;
  alreadyReviewed: boolean;
}

interface PatchTaskItem {
  id: string;
  patchFileName: string;
  doc: ReviewPatchDocument;
  normalizedStem: string;
  boundDanmuId: string | null;
  matchedRows: MatchedPatchRow[];
  status: 'unpaired' | 'ready' | 'applied';
  exportedFileName?: string;
  exportedContent?: string;
  exportedMimeType?: string;
  exportedPatchDoc?: ReviewPatchDocument | null;
  lastAppliedSummary?: {
    kept: number;
    modified: number;
    deleted: number;
    restored: number;
    annotated: number;
  };
}

type PatchRowFilter = 'all' | 'modify' | 'delete' | 'restore' | 'keep' | 'unmatched';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function buildUnboundRows(doc: ReviewPatchDocument): MatchedPatchRow[] {
  return doc.entries.map((entry) => ({
    entryId: entry.entryId,
    entry,
    matchStatus: 'unmatched',
    targetIndex: -1,
    enabled: true,
    operation:
      entry.action === 'delete'
        ? 'delete'
        : entry.action === 'modify'
          ? 'modify'
          : 'keep',
    editedText: entry.action === 'modify' ? entry.modifiedText || entry.originalText : entry.originalText,
    editedNote: entry.note,
  }));
}

function findAutoMatchDanmu(
  doc: ReviewPatchDocument,
  patchFileName: string,
  sources: LoadedDanmuSource[]
): LoadedDanmuSource | null {
  if (sources.length === 0) return null;

  // 1. Exact filename match
  const exact = sources.find(
    (s) =>
      s.fileName === doc.reviewedFileName ||
      s.fileName === doc.sourceFileName
  );
  if (exact) return exact;

  // 2. Normalized stem match
  const docStems = new Set(
    [
      normalizeStemForPairing(doc.sourceFileName),
      normalizeStemForPairing(doc.reviewedFileName),
      normalizeStemForPairing(patchFileName),
    ].filter(Boolean)
  );
  const byStem = sources.find((s) => docStems.has(s.normalizedStem));
  if (byStem) return byStem;

  // 3. IPTV media code match
  if (doc.code && doc.code.trim()) {
    const code = doc.code.trim();
    const byCode = sources.find((s) => s.iptvMeta?.code?.trim() === code);
    if (byCode) return byCode;
  }

  // 4. Single-file convenience fallback
  if (sources.length === 1) return sources[0];

  return null;
}

export const ReviewPatchView: React.FC<ReviewPatchViewProps> = ({
  settings,
  onActiveStatusChange,
  onNotify,
}) => {
  const [danmuSources, setDanmuSources] = useState<LoadedDanmuSource[]>([]);
  const [tasks, setTasks] = useState<PatchTaskItem[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);

  const [rowFilter, setRowFilter] = useState<PatchRowFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedContextId, setExpandedContextId] = useState<string | null>(null);
  const [validationAlert, setValidationAlert] = useState<{
    title: string;
    errors: string[];
  } | null>(null);

  const unifiedInputRef = useRef<HTMLInputElement | null>(null);
  const patchOnlyInputRef = useRef<HTMLInputElement | null>(null);
  const danmuOnlyInputRef = useRef<HTMLInputElement | null>(null);

  const activeTask = useMemo(
    () => tasks.find((t) => t.id === activeTaskId) || tasks[0] || null,
    [tasks, activeTaskId]
  );

  const boundDanmu = useMemo(() => {
    if (!activeTask?.boundDanmuId) return null;
    return danmuSources.find((s) => s.id === activeTask.boundDanmuId) || null;
  }, [activeTask, danmuSources]);

  const queueSummary = useMemo(() => {
    let applied = 0;
    let ready = 0;
    let unpaired = 0;
    for (const t of tasks) {
      if (t.status === 'applied') applied++;
      else if (t.status === 'ready') ready++;
      else unpaired++;
    }
    return { total: tasks.length, applied, ready, unpaired };
  }, [tasks]);

  useEffect(() => {
    if (!onActiveStatusChange) return;
    if (tasks.length === 0) {
      onActiveStatusChange(null);
      return;
    }
    onActiveStatusChange({
      label: `${queueSummary.applied}/${queueSummary.total}`,
      running: false,
    });
  }, [tasks.length, queueSummary.applied, queueSummary.total, onActiveStatusChange]);

  useEffect(() => {
    setExpandedContextId(null);
  }, [activeTaskId]);

  /**
   * Unified importer: accepts danmu files (.json/.xml/.txt), annotation patch files (.xlsx/.xls/.json),
   * AND .zip bundles exported from 「弹幕审核管理」!
   */
  const handleImportMixedFiles = async (fileList: FileList | File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const rawFiles = Array.from(fileList);

    const newDanmuSources: LoadedDanmuSource[] = [];
    const newPatchDocs: Array<{ patchFileName: string; doc: ReviewPatchDocument }> = [];
    const errors: string[] = [];

    const ingestSingleFile = async (name: string, buffer: ArrayBuffer) => {
      const cleanName = name.split(/[\\/]/).pop() || name;
      if (!cleanName || cleanName.startsWith('._') || cleanName.startsWith('__MACOSX')) return;
      const lower = cleanName.toLowerCase();

      // Excel annotation file
      if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
        const parsed = parseReviewPatchFile(cleanName, buffer);
        if (parsed.error) {
          errors.push(parsed.error);
          return;
        }
        for (const doc of parsed.docs) {
          newPatchDocs.push({ patchFileName: cleanName, doc });
        }
        return;
      }

      // Text-based file: could be a JSON annotation patch OR a danmu JSON/XML file
      if (lower.endsWith('.json') || lower.endsWith('.xml') || lower.endsWith('.txt')) {
        const text = new TextDecoder('utf-8').decode(buffer);
        if (lower.endsWith('.json')) {
          try {
            const obj = JSON.parse(text.trim());
            if (obj && obj.format === REVIEW_PATCH_FORMAT && Array.isArray(obj.entries)) {
              newPatchDocs.push({
                patchFileName: cleanName,
                doc: obj as ReviewPatchDocument,
              });
              return;
            }
          } catch {
            // Fall through to danmu detector
          }
        }

        const detected = detectDanmuFileFormatAndReview(cleanName, text);
        if (detected.validationError) {
          errors.push(`${cleanName}：${detected.validationError}`);
          return;
        }
        if (detected.items.length === 0) {
          errors.push(`${cleanName}：未解析到有效弹幕条目`);
          return;
        }
        newDanmuSources.push({
          id: `dm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: cleanName,
          normalizedStem: normalizeStemForPairing(cleanName),
          originalFormat: detected.originalFormat,
          formatLabel: detected.formatLabel,
          rawText: text,
          items: detected.items,
          iptvMeta: detected.iptvMeta,
          alreadyReviewed: detected.alreadyReviewed,
        });
      }
    };

    for (const file of rawFiles) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zip')) {
        try {
          const zip = await JSZip.loadAsync(await file.arrayBuffer());
          const entries = Object.values(zip.files).filter((zf) => !zf.dir);
          // If ZIP contains individual per-file _审核批注变更.xlsx, skip the 00_汇总表 to prevent duplicates
          const hasPerFilePatches = entries.some((zf) => {
            const base = (zf.name.split(/[\\/]/).pop() || '').toLowerCase();
            return (
              (base.endsWith('.xlsx') || base.endsWith('.xls')) &&
              !base.startsWith('00_') &&
              !base.includes('汇总表')
            );
          });

          for (const zf of entries) {
            const base = zf.name.split(/[\\/]/).pop() || '';
            if (
              hasPerFilePatches &&
              (base.startsWith('00_') || base.includes('汇总表')) &&
              (base.toLowerCase().endsWith('.xlsx') || base.toLowerCase().endsWith('.xls'))
            ) {
              continue;
            }
            const buf = await zf.async('arraybuffer');
            await ingestSingleFile(zf.name, buf);
          }
        } catch (err) {
          errors.push(
            `解压「${file.name}」失败：${err instanceof Error ? err.message : '未知错误'}`
          );
        }
      } else {
        const buf = await file.arrayBuffer();
        await ingestSingleFile(file.name, buf);
      }
    }

    // Merge new danmu sources (replace by filename if re-imported)
    let mergedSources = [...danmuSources];
    for (const src of newDanmuSources) {
      const idx = mergedSources.findIndex((x) => x.fileName === src.fileName);
      if (idx >= 0) mergedSources[idx] = src;
      else mergedSources.push(src);
    }

    // Re-bind any previously unpaired tasks against newly added danmu sources
    let updatedExistingTasks = tasks.map((task) => {
      if (task.boundDanmuId) {
        const existingBound = mergedSources.find((s) => s.id === task.boundDanmuId);
        if (existingBound) return task;
      }
      const auto = findAutoMatchDanmu(task.doc, task.patchFileName, mergedSources);
      if (auto) {
        return {
          ...task,
          boundDanmuId: auto.id,
          matchedRows: matchPatchToDanmuItems(auto.items, task.doc),
          status: 'ready' as const,
        };
      }
      return task;
    });

    // Build new tasks for imported patch documents
    const appendedTasks: PatchTaskItem[] = [];
    for (const item of newPatchDocs) {
      const auto = findAutoMatchDanmu(item.doc, item.patchFileName, mergedSources);
      const matchedRows = auto
        ? matchPatchToDanmuItems(auto.items, item.doc)
        : buildUnboundRows(item.doc);
      appendedTasks.push({
        id: `pt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        patchFileName: item.patchFileName,
        doc: item.doc,
        normalizedStem: normalizeStemForPairing(item.doc.sourceFileName || item.patchFileName),
        boundDanmuId: auto?.id || null,
        matchedRows,
        status: auto ? 'ready' : 'unpaired',
      });
    }

    const nextTasks = [...updatedExistingTasks, ...appendedTasks];
    setDanmuSources(mergedSources);
    setTasks(nextTasks);

    if (appendedTasks.length > 0) {
      setActiveTaskId(appendedTasks[0].id);
    } else if (!activeTaskId && nextTasks.length > 0) {
      setActiveTaskId(nextTasks[0].id);
    }

    if (newDanmuSources.length > 0 || newPatchDocs.length > 0) {
      const parts: string[] = [];
      if (newDanmuSources.length > 0) parts.push(`${newDanmuSources.length} 个目标弹幕文件`);
      if (newPatchDocs.length > 0) parts.push(`${newPatchDocs.length} 份批注变更表`);
      const errNote = errors.length > 0 ? `（另有 ${errors.length} 个文件未能识别）` : '';
      onNotify(`已导入 ${parts.join('、')} 并自动完成匹配${errNote}`, 'success');
    } else if (errors.length > 0) {
      onNotify(errors[0], 'error');
    }
  };

  /**
   * Manually bind (or re-bind) a patch task to a loaded danmu source and re-run matching.
   */
  const handleBindDanmuSource = (taskId: string, danmuId: string) => {
    const source = danmuSources.find((s) => s.id === danmuId) || null;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        if (!source) {
          return {
            ...t,
            boundDanmuId: null,
            matchedRows: buildUnboundRows(t.doc),
            status: 'unpaired',
          };
        }
        return {
          ...t,
          boundDanmuId: source.id,
          matchedRows: matchPatchToDanmuItems(source.items, t.doc),
          status: 'ready',
          exportedContent: undefined,
          exportedFileName: undefined,
          exportedPatchDoc: undefined,
        };
      })
    );
  };

  const updateRowInActiveTask = (
    entryId: string,
    updater: (row: MatchedPatchRow) => MatchedPatchRow
  ) => {
    if (!activeTask) return;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== activeTask.id) return t;
        return {
          ...t,
          status: t.boundDanmuId ? 'ready' : 'unpaired',
          matchedRows: t.matchedRows.map((r) => (r.entryId === entryId ? updater(r) : r)),
        };
      })
    );
  };

  const handleToggleAllVisible = (enable: boolean) => {
    if (!activeTask) return;
    const visibleIds = new Set(filteredRows.map((r) => r.entryId));
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== activeTask.id) return t;
        return {
          ...t,
          matchedRows: t.matchedRows.map((r) =>
            visibleIds.has(r.entryId) ? { ...r, enabled: enable } : r
          ),
        };
      })
    );
  };

  const handleResetActiveTask = () => {
    if (!activeTask) return;
    const nextRows = boundDanmu
      ? matchPatchToDanmuItems(boundDanmu.items, activeTask.doc)
      : buildUnboundRows(activeTask.doc);
    setTasks((prev) =>
      prev.map((t) =>
        t.id === activeTask.id
          ? { ...t, matchedRows: nextRows, status: boundDanmu ? 'ready' : 'unpaired' }
          : t
      )
    );
    onNotify('已还原为批注变更表初始匹配状态', 'info');
  };

  /**
   * Apply local edits to the bound danmu file, serialize in exact original format,
   * download revised danmu file + updated companion annotation Excel!
   */
  const handleApplyAndExport = () => {
    if (!activeTask || !boundDanmu) {
      onNotify('请先为该批注变更表绑定对应的目标弹幕文件', 'error');
      return;
    }

    const applied = applyLocalPatchToItems(boundDanmu.items, activeTask.matchedRows);

    const serialized = serializeReviewedDanmuInOriginalFormat({
      originalFileName: boundDanmu.fileName,
      originalRawText: boundDanmu.rawText,
      originalFormat: boundDanmu.originalFormat,
      items: applied.items,
      iptvConfig: settings.iptvConfig,
    });

    // Download revised danmu file in original format
    triggerBrowserDownload(serialized.content, serialized.fileName, serialized.mimeType);

    // Generate updated companion annotation Excel reflecting latest edits & notes
    const updatedPatchDoc = buildReviewPatchDocumentFromMatchedRows({
      sourceFileName: activeTask.doc.sourceFileName || boundDanmu.fileName,
      reviewedFileName: serialized.fileName,
      originalFormat: boundDanmu.originalFormat,
      code: boundDanmu.iptvMeta?.code || activeTask.doc.code,
      title: boundDanmu.iptvMeta?.title || activeTask.doc.title,
      episode: boundDanmu.iptvMeta?.episode || activeTask.doc.episode,
      totalCount: boundDanmu.items.length,
      keptCount: applied.items.length,
      rows: activeTask.matchedRows,
      reviewedAt: serialized.reviewedAt,
    });

    let annotationFileName: string | null = null;
    if (updatedPatchDoc) {
      const xlsxBytes = serializeReviewPatchToXlsx(updatedPatchDoc);
      annotationFileName = buildAnnotationFileName(serialized.fileName);
      const blob = new Blob([xlsxBytes.buffer as ArrayBuffer], { type: XLSX_MIME });
      setTimeout(() => {
        triggerBrowserDownload(blob, annotationFileName!, XLSX_MIME);
      }, 260);
    }

    setTasks((prev) =>
      prev.map((t) =>
        t.id === activeTask.id
          ? {
              ...t,
              status: 'applied',
              exportedFileName: serialized.fileName,
              exportedContent: serialized.content,
              exportedMimeType: serialized.mimeType,
              exportedPatchDoc: updatedPatchDoc,
              lastAppliedSummary: {
                kept: applied.items.length,
                modified: applied.summary.modified,
                deleted: applied.summary.deleted,
                restored: applied.summary.restored,
                annotated: applied.summary.annotated,
              },
            }
          : t
      )
    );

    const attachMsg = annotationFileName
      ? `，并附带更新后的批注变更表「${annotationFileName}」`
      : '';
    onNotify(
      `已应用局部修订并导出「${serialized.fileName}」（改 ${applied.summary.modified} / 删 ${applied.summary.deleted} / 恢复 ${applied.summary.restored}）${attachMsg}`,
      'success'
    );
  };

  /**
   * Batch apply all ready tasks & bundle everything (revised danmu + updated annotation Excel) into a ZIP!
   */
  const handleExportAllZip = async () => {
    const pairableTasks = tasks.filter((t) => t.boundDanmuId);
    if (pairableTasks.length === 0) {
      onNotify('当前没有已配对目标弹幕文件的修订任务', 'info');
      return;
    }

    const zip = new JSZip();
    const patchDocs: ReviewPatchDocument[] = [];
    const updatedTasksMap = new Map<string, Partial<PatchTaskItem>>();
    const validationErrors: string[] = [];
    const preparedExports: Array<{
      fileName: string;
      content: string;
      patchDoc?: ReviewPatchDocument | null;
    }> = [];

    for (const task of pairableTasks) {
      const src = danmuSources.find((s) => s.id === task.boundDanmuId);
      if (!src) continue;

      let content = task.exportedContent;
      let fileName = task.exportedFileName;
      let mimeType = task.exportedMimeType;
      let patchDoc = task.exportedPatchDoc;

      if (!content || !fileName || task.status !== 'applied') {
        const applied = applyLocalPatchToItems(src.items, task.matchedRows);
        const serialized = serializeReviewedDanmuInOriginalFormat({
          originalFileName: src.fileName,
          originalRawText: src.rawText,
          originalFormat: src.originalFormat,
          items: applied.items,
          iptvConfig: settings.iptvConfig,
        });
        content = serialized.content;
        fileName = serialized.fileName;
        mimeType = serialized.mimeType;
        patchDoc = buildReviewPatchDocumentFromMatchedRows({
          sourceFileName: task.doc.sourceFileName || src.fileName,
          reviewedFileName: serialized.fileName,
          originalFormat: src.originalFormat,
          code: src.iptvMeta?.code || task.doc.code,
          title: src.iptvMeta?.title || task.doc.title,
          episode: src.iptvMeta?.episode || task.doc.episode,
          totalCount: src.items.length,
          keptCount: applied.items.length,
          rows: task.matchedRows,
          reviewedAt: serialized.reviewedAt,
        });

        updatedTasksMap.set(task.id, {
          status: 'applied',
          exportedFileName: fileName,
          exportedContent: content,
          exportedMimeType: mimeType,
          exportedPatchDoc: patchDoc,
          lastAppliedSummary: {
            kept: applied.items.length,
            modified: applied.summary.modified,
            deleted: applied.summary.deleted,
            restored: applied.summary.restored,
            annotated: applied.summary.annotated,
          },
        });
      }

      if (src.originalFormat === 'iptv-raw-v1') {
        const check = validateIptvRawV1Json(content, { fileName });
        if (!check.ok) {
          validationErrors.push(...check.errors);
        }
      }

      preparedExports.push({ fileName, content, patchDoc });
    }

    if (validationErrors.length > 0) {
      setValidationAlert({
        title: `批量打包局部修订成片校验失败（${validationErrors.length} 处异常），已阻止导出`,
        errors: validationErrors,
      });
      onNotify(
        `批量打包校验发现 ${validationErrors.length} 处异常，已阻止导出坏包`,
        'error'
      );
      return;
    }

    const md5Entries: Array<{ path: string; md5: string }> = [];
    for (const item of preparedExports) {
      zip.file(item.fileName, item.content);
      md5Entries.push({ path: item.fileName, md5: computeTextMd5(item.content) });
      if (item.patchDoc) {
        patchDocs.push(item.patchDoc);
        const xlsxBytes = serializeReviewPatchToXlsx(item.patchDoc);
        const annotationName = buildAnnotationFileName(item.fileName);
        zip.file(annotationName, xlsxBytes);
        md5Entries.push({ path: annotationName, md5: computeBytesMd5(xlsxBytes) });
      }
    }

    if (updatedTasksMap.size > 0) {
      setTasks((prev) =>
        prev.map((t) => {
          const upd = updatedTasksMap.get(t.id);
          return upd ? { ...t, ...upd } : t;
        })
      );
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
    const zipName = `DanmuBox_局部修订弹幕_${dateStamp}.zip`;
    triggerBrowserDownload(blob, zipName, 'application/zip');
    onNotify(
      `已打包导出 ${pairableTasks.length} 个局部修订弹幕文件、${patchDocs.length} 份批注变更表及 md5sums.txt（${zipName}）`,
      'success'
    );
  };

  const activeStats = useMemo(() => {
    if (!activeTask) return null;
    let enabled = 0;
    let modify = 0;
    let del = 0;
    let restore = 0;
    let keep = 0;
    let unmatched = 0;
    for (const r of activeTask.matchedRows) {
      if (r.matchStatus === 'unmatched') unmatched++;
      if (r.enabled) enabled++;
      if (r.operation === 'modify') modify++;
      else if (r.operation === 'delete') del++;
      else if (r.operation === 'restore') restore++;
      else keep++;
    }
    return {
      total: activeTask.matchedRows.length,
      enabled,
      modify,
      del,
      restore,
      keep,
      unmatched,
    };
  }, [activeTask]);

  const filteredRows = useMemo(() => {
    if (!activeTask) return [];
    const q = searchQuery.trim().toLowerCase();
    return activeTask.matchedRows.filter((r) => {
      if (rowFilter === 'unmatched' && r.matchStatus !== 'unmatched') return false;
      if (rowFilter !== 'all' && rowFilter !== 'unmatched' && r.operation !== rowFilter) {
        return false;
      }
      if (!q) return true;
      return (
        r.entry.originalText.toLowerCase().includes(q) ||
        r.editedText.toLowerCase().includes(q) ||
        r.editedNote.toLowerCase().includes(q) ||
        formatSeconds(r.entry.time).includes(q)
      );
    });
  }, [activeTask, rowFilter, searchQuery]);

  const getContextWindow = (row: MatchedPatchRow): ParsedDanmuItem[] => {
    if (!boundDanmu || boundDanmu.items.length === 0) return [];
    if (row.targetIndex >= 0) {
      const start = Math.max(0, row.targetIndex - 2);
      const end = Math.min(boundDanmu.items.length, row.targetIndex + 3);
      return boundDanmu.items.slice(start, end);
    }
    // Find nearest items around timestamp
    let nearestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < boundDanmu.items.length; i++) {
      const d = Math.abs(boundDanmu.items[i].time - row.entry.time);
      if (d < bestDiff) {
        bestDiff = d;
        nearestIdx = i;
      }
    }
    const start = Math.max(0, nearestIdx - 2);
    const end = Math.min(boundDanmu.items.length, nearestIdx + 3);
    return boundDanmu.items.slice(start, end);
  };

  return (
    <div className="flex flex-col h-full min-h-0 relative">
      {/* Hidden File Inputs */}
      <input
        ref={unifiedInputRef}
        type="file"
        accept=".xlsx,.xls,.json,.xml,.txt,.zip"
        multiple
        onChange={(e) => {
          void handleImportMixedFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={patchOnlyInputRef}
        type="file"
        accept=".xlsx,.xls,.json,.zip"
        multiple
        onChange={(e) => {
          void handleImportMixedFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={danmuOnlyInputRef}
        type="file"
        accept=".json,.xml,.txt,.zip"
        multiple
        onChange={(e) => {
          void handleImportMixedFiles(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
      />

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Queue Rail */}
        <aside
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleImportMixedFiles(e.dataTransfer.files);
          }}
          className="lg:col-span-3 flex flex-col min-h-0 bg-slate-50/50 dark:bg-[#0D131F]"
        >
          <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-2.5 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                批注修订队列
              </div>
              {(tasks.length > 0 || danmuSources.length > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    setTasks([]);
                    setDanmuSources([]);
                    setActiveTaskId(null);
                    onNotify('已清空批注局部修订列表', 'info');
                  }}
                  className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                >
                  清空
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => unifiedInputRef.current?.click()}
              className="w-full h-9 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <FileUp className="w-4 h-4" />
              导入弹幕 + 批注表 / ZIP 包
            </button>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => patchOnlyInputRef.current?.click()}
                className="h-7 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center justify-center gap-1 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                导入批注表
              </button>
              <button
                type="button"
                onClick={() => danmuOnlyInputRef.current?.click()}
                className="h-7 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md inline-flex items-center justify-center gap-1 cursor-pointer"
              >
                <FileDiff className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                导入弹幕文件
              </button>
            </div>

            <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums flex items-center justify-between">
              <span>
                批注表 <strong className="text-slate-800 dark:text-slate-200">{tasks.length}</strong>
                {' · '}弹幕源 <strong className="text-slate-800 dark:text-slate-200">{danmuSources.length}</strong>
              </span>
              {queueSummary.applied > 0 && (
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                  已导出 {queueSummary.applied}
                </span>
              )}
            </div>
          </div>

          {/* Task List */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
            {tasks.length === 0 ? (
              <div className="p-6 text-center space-y-2 text-xs text-slate-500 dark:text-slate-400">
                <FileDiff className="w-7 h-7 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="font-medium text-slate-700 dark:text-slate-300">
                  {danmuSources.length > 0
                    ? `已载入 ${danmuSources.length} 个弹幕文件，等待批注表`
                    : '暂无待修订的批注变更表'}
                </p>
                <p className="leading-relaxed">
                  直接拖入从「弹幕审核管理」导出的 ZIP 压缩包，或同时选择目标弹幕文件与「_审核批注变更.xlsx」即可自动配对。
                </p>
              </div>
            ) : (
              tasks.map((task) => {
                const isSelected = task.id === activeTask?.id;
                const matchedSrc = danmuSources.find((s) => s.id === task.boundDanmuId);
                const unmatchedCount = task.matchedRows.filter(
                  (r) => r.matchStatus === 'unmatched'
                ).length;

                return (
                  <div
                    key={task.id}
                    onClick={() => setActiveTaskId(task.id)}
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
                          title={task.doc.sourceFileName || task.patchFileName}
                        >
                          {task.doc.sourceFileName || task.patchFileName}
                        </div>

                        <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {matchedSrc ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                              <Link2 className="w-3 h-3 shrink-0" />
                              <span className="truncate">{matchedSrc.fileName}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                              <AlertCircle className="w-3 h-3 shrink-0" />
                              未匹配目标弹幕文件
                            </span>
                          )}
                        </div>

                        <div className="mt-1 text-[11px] tabular-nums flex flex-wrap items-center gap-2">
                          {task.status === 'applied' ? (
                            <span className="text-emerald-600 dark:text-emerald-400 font-medium inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3" />
                              已局部修订
                            </span>
                          ) : task.status === 'ready' ? (
                            <span className="text-blue-600 dark:text-blue-400 font-medium">
                              待应用
                            </span>
                          ) : (
                            <span className="text-amber-600 dark:text-amber-400">待绑定</span>
                          )}
                          <span className="text-slate-400 font-mono">
                            共{task.matchedRows.length}条
                            {matchedSrc && unmatchedCount > 0 ? ` · 未命中${unmatchedCount}` : ''}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {task.status === 'applied' && task.exportedContent && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const outFileName =
                                task.exportedFileName || task.doc.reviewedFileName;
                              triggerBrowserDownload(
                                task.exportedContent!,
                                outFileName,
                                task.exportedMimeType || 'application/json;charset=utf-8'
                              );
                              if (task.exportedPatchDoc) {
                                const xlsxBytes = serializeReviewPatchToXlsx(
                                  task.exportedPatchDoc
                                );
                                const annName = buildAnnotationFileName(outFileName);
                                const blob = new Blob([xlsxBytes.buffer as ArrayBuffer], {
                                  type: XLSX_MIME,
                                });
                                setTimeout(() => {
                                  triggerBrowserDownload(blob, annName, XLSX_MIME);
                                }, 260);
                                onNotify(
                                  `已重新下载「${outFileName}」及批注变更表「${annName}」`,
                                  'success'
                                );
                              }
                            }}
                            title={
                              task.exportedPatchDoc
                                ? '重新下载修订后的弹幕文件（同时附带批注变更表）'
                                : '重新下载修订后的弹幕文件'
                            }
                            className="p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const remaining = tasks.filter((x) => x.id !== task.id);
                            setTasks(remaining);
                            if (activeTaskId === task.id) {
                              setActiveTaskId(remaining[0]?.id || null);
                            }
                          }}
                          title="移除此任务"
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
          {tasks.some((t) => t.boundDanmuId) && (
            <div className="p-3 border-t border-slate-200 dark:border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => void handleExportAllZip()}
                className="w-full h-8 px-3 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <FolderArchive className="w-3.5 h-3.5" />
                批量应用并打包 ZIP ({tasks.filter((t) => t.boundDanmuId).length})
              </button>
            </div>
          )}
        </aside>

        {/* Right Local Revision Workbench */}
        <section className="lg:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {!activeTask || !activeStats ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void handleImportMixedFiles(e.dataTransfer.files);
              }}
              className="flex-1 flex items-center justify-center p-8"
            >
              <div className="max-w-xl w-full p-8 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50/40 dark:bg-slate-900/30 text-center space-y-4">
                <FileDiff className="w-9 h-9 text-blue-600 dark:text-blue-400 mx-auto" />
                <div className="space-y-1.5">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    批注局部修订工作台
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    识别「弹幕审核管理」导出的独立批注变更表（<span className="font-mono">_审核批注变更.xlsx</span>），自动定位原弹幕或已审核弹幕中的删改与批注位置，仅针对局部变更条目进行二次修改、删除、恢复插回或批注复核，按原格式无损导出。
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-left text-[11px] text-slate-600 dark:text-slate-300 pt-1">
                  <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      1. 拖入 ZIP 或文件对
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      支持直接拖入审核导出的 ZIP 包，自动解包并配对每集弹幕与批注表。
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      2. 只看变更局部修订
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      聚焦删改与批注条目，可看上下文、改写文案、删除或恢复误删弹幕。
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      3. 原格式导出+新批注表
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      原格式保存并同步导出最新批注变更表，便于团队多轮复核流转。
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => unifiedInputRef.current?.click()}
                    className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileUp className="w-4 h-4" />
                    导入弹幕文件 + 批注表（或 ZIP）
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Header Bar */}
              <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-[#0D131F] shrink-0 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {activeTask.patchFileName}
                      </h2>
                      {activeTask.doc.code && (
                        <span className="text-xs font-mono text-blue-600 dark:text-blue-400">
                          code: {activeTask.doc.code}
                        </span>
                      )}
                      {activeTask.status === 'applied' && (
                        <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                          · 已应用修订
                        </span>
                      )}
                    </div>

                    {/* Bound Danmu File Selector */}
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-slate-500 dark:text-slate-400 shrink-0">
                        目标弹幕文件：
                      </span>
                      <select
                        value={activeTask.boundDanmuId || ''}
                        onChange={(e) => handleBindDanmuSource(activeTask.id, e.target.value)}
                        className={`h-7 px-2 text-xs rounded-md border max-w-xs truncate cursor-pointer ${
                          boundDanmu
                            ? 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
                            : 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        <option value="">-- 请选择或导入目标弹幕文件 --</option>
                        {danmuSources.map((src) => (
                          <option key={src.id} value={src.id}>
                            {src.fileName} ({src.formatLabel} · {src.items.length}条)
                          </option>
                        ))}
                      </select>
                      {!boundDanmu && (
                        <button
                          type="button"
                          onClick={() => danmuOnlyInputRef.current?.click()}
                          className="h-7 px-2.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/60 rounded-md cursor-pointer"
                        >
                          立即导入弹幕文件
                        </button>
                      )}
                      {boundDanmu && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {boundDanmu.formatLabel} · 共 {boundDanmu.items.length.toLocaleString()} 条
                          {boundDanmu.alreadyReviewed ? ' · 已审核版' : ' · 原始版'}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Primary Action Buttons */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleResetActiveTask}
                      className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      重置匹配
                    </button>

                    <button
                      type="button"
                      onClick={handleApplyAndExport}
                      disabled={!boundDanmu}
                      className={`h-8 px-4 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 transition-colors ${
                        boundDanmu
                          ? 'text-white bg-blue-600 hover:bg-blue-700 shadow-sm ring-1 ring-blue-500/30 cursor-pointer'
                          : 'text-slate-400 bg-slate-200 dark:bg-slate-800 cursor-not-allowed'
                      }`}
                    >
                      <Check className="w-3.5 h-3.5" />
                      应用局部修订并导出 ({activeStats.enabled}/{activeStats.total})
                    </button>
                  </div>
                </div>

                {/* Filter & Search Toolbar */}
                <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="搜索原文、修订内容或批注…"
                        className="h-7 pl-8 pr-3 w-52 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
                      />
                    </div>

                    <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md border border-slate-200/70 dark:border-slate-700/70 text-[11px]">
                      {(
                        [
                          { id: 'all', label: `全部 ${activeStats.total}` },
                          { id: 'modify', label: `修改 ${activeStats.modify}` },
                          { id: 'delete', label: `删除 ${activeStats.del}` },
                          { id: 'restore', label: `恢复 ${activeStats.restore}` },
                          { id: 'keep', label: `保留/批注 ${activeStats.keep}` },
                          { id: 'unmatched', label: `未命中 ${activeStats.unmatched}` },
                        ] as Array<{ id: PatchRowFilter; label: string }>
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setRowFilter(tab.id)}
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
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => handleToggleAllVisible(true)}
                      className="text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                    >
                      全选启用
                    </button>
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <button
                      type="button"
                      onClick={() => handleToggleAllVisible(false)}
                      className="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                    >
                      取消全选
                    </button>
                  </div>
                </div>
              </div>

              {/* Focused Local Revision Table */}
              <div className="flex-1 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="w-10 px-4 py-2.5">应用</th>
                      <th className="w-24 py-2.5 font-mono">时间轴 / 定位</th>
                      <th className="w-32 py-2.5">局部操作</th>
                      <th className="py-2.5">原弹幕与局部修订内容</th>
                      <th className="w-60 py-2.5">审核批注（可直接回复补充）</th>
                      <th className="w-20 px-4 py-2.5 text-right">上下文</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {filteredRows.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-12 text-center text-slate-400">
                          当前筛选条件下没有变更条目
                        </td>
                      </tr>
                    ) : (
                      filteredRows.map((row) => {
                        const isContextOpen = expandedContextId === row.entryId;

                        return (
                          <React.Fragment key={row.entryId}>
                            <tr
                              className={`align-top transition-colors ${
                                !row.enabled
                                  ? 'opacity-55 bg-slate-50/60 dark:bg-slate-900/30'
                                  : row.operation === 'delete'
                                    ? 'bg-red-50/35 dark:bg-red-950/15'
                                    : row.operation === 'modify'
                                      ? 'bg-blue-50/30 dark:bg-blue-950/15'
                                      : row.operation === 'restore'
                                        ? 'bg-emerald-50/35 dark:bg-emerald-950/15'
                                        : 'hover:bg-slate-50/70 dark:hover:bg-slate-900/40'
                              }`}
                            >
                              {/* Enable Checkbox */}
                              <td className="px-4 py-3">
                                <input
                                  type="checkbox"
                                  checked={row.enabled}
                                  onChange={(e) =>
                                    updateRowInActiveTask(row.entryId, (r) => ({
                                      ...r,
                                      enabled: e.target.checked,
                                    }))
                                  }
                                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 mt-0.5 cursor-pointer"
                                />
                              </td>

                              {/* Time + Match Status */}
                              <td className="py-3 pr-2">
                                <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200 font-medium">
                                  {formatSeconds(row.entry.time)}
                                </div>
                                <div className="text-[11px] font-mono text-slate-400">
                                  #{row.entry.index}
                                </div>
                                <div className="mt-1 text-[11px]">
                                  {!boundDanmu ? (
                                    <span className="text-slate-400">待绑定文件</span>
                                  ) : row.matchStatus === 'matched_original' ? (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      命中原文
                                    </span>
                                  ) : row.matchStatus === 'matched_already_modified' ? (
                                    <span className="text-blue-600 dark:text-blue-400">
                                      已生效·可二改
                                    </span>
                                  ) : row.matchStatus === 'absent_already_deleted' ? (
                                    <span className="text-amber-600 dark:text-amber-400">
                                      已删·可恢复
                                    </span>
                                  ) : (
                                    <span className="text-red-600 dark:text-red-400">
                                      未命中条目
                                    </span>
                                  )}
                                </div>
                              </td>

                              {/* Operation Selector */}
                              <td className="py-3 pr-3">
                                <select
                                  value={row.operation}
                                  onChange={(e) => {
                                    const nextOp = e.target.value as LocalRevisionOperation;
                                    updateRowInActiveTask(row.entryId, (r) => ({
                                      ...r,
                                      enabled: true,
                                      operation: nextOp,
                                      editedText:
                                        nextOp === 'restore' && !r.editedText.trim()
                                          ? r.entry.originalText
                                          : r.editedText,
                                    }));
                                  }}
                                  className="w-full h-7 px-2 text-xs rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 cursor-pointer"
                                >
                                  {!boundDanmu ? (
                                    <>
                                      <option value="modify">修改内容</option>
                                      <option value="delete">删除该条</option>
                                      <option value="keep">保留原弹幕</option>
                                    </>
                                  ) : row.matchStatus === 'absent_already_deleted' ? (
                                    <>
                                      <option value="delete">保持删除</option>
                                      <option value="restore">恢复插回弹幕</option>
                                    </>
                                  ) : row.matchStatus === 'unmatched' ? (
                                    <>
                                      <option value="keep">跳过（未命中）</option>
                                      <option value="restore">按时间轴插入弹幕</option>
                                    </>
                                  ) : (
                                    <>
                                      <option value="modify">修改内容</option>
                                      <option value="delete">删除该条</option>
                                      <option value="keep">
                                        {row.matchStatus === 'matched_already_modified'
                                          ? '还原原弹幕'
                                          : '保留原弹幕'}
                                      </option>
                                    </>
                                  )}
                                </select>
                              </td>

                              {/* Original vs Editable Target Content */}
                              <td className="py-3 pr-3 space-y-1.5 min-w-[260px]">
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-baseline gap-1.5">
                                  <span className="shrink-0">原文：</span>
                                  <span
                                    className={
                                      row.operation === 'delete'
                                        ? 'line-through text-red-500 dark:text-red-400'
                                        : row.operation === 'modify'
                                          ? 'line-through text-slate-400'
                                          : 'text-slate-800 dark:text-slate-200'
                                    }
                                  >
                                    {row.entry.originalText || '（空）'}
                                  </span>
                                </div>

                                {(row.operation === 'modify' || row.operation === 'restore') && (
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-[11px] text-blue-600 dark:text-blue-400 shrink-0 font-medium">
                                      {row.operation === 'restore' ? '插回：' : '改为：'}
                                    </span>
                                    <input
                                      type="text"
                                      value={row.editedText}
                                      onChange={(e) =>
                                        updateRowInActiveTask(row.entryId, (r) => ({
                                          ...r,
                                          enabled: true,
                                          editedText: e.target.value,
                                        }))
                                      }
                                      placeholder="输入修订后的弹幕文案…"
                                      className="flex-1 h-7 px-2.5 text-xs bg-white dark:bg-slate-900 border border-blue-300 dark:border-blue-800 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
                                    />
                                  </div>
                                )}
                              </td>

                              {/* Editable Annotation Note */}
                              <td className="py-3 pr-3">
                                <input
                                  type="text"
                                  value={row.editedNote}
                                  onChange={(e) =>
                                    updateRowInActiveTask(row.entryId, (r) => ({
                                      ...r,
                                      editedNote: e.target.value,
                                    }))
                                  }
                                  placeholder="添加或补充复核批注…"
                                  className="w-full h-7 px-2.5 text-xs bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-900/50 rounded-md text-slate-800 dark:text-slate-200 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                                />
                              </td>

                              {/* Context Toggle */}
                              <td className="px-4 py-3 text-right">
                                {boundDanmu ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedContextId(isContextOpen ? null : row.entryId)
                                    }
                                    className="h-7 px-2 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded inline-flex items-center gap-0.5 cursor-pointer"
                                  >
                                    上下文
                                    {isContextOpen ? (
                                      <ChevronUp className="w-3 h-3" />
                                    ) : (
                                      <ChevronDown className="w-3 h-3" />
                                    )}
                                  </button>
                                ) : (
                                  <span className="text-[11px] text-slate-300 dark:text-slate-700">
                                    --
                                  </span>
                                )}
                              </td>
                            </tr>

                            {/* Expandable Surrounding Timeline Context */}
                            {isContextOpen && boundDanmu && (
                              <tr className="bg-slate-50/80 dark:bg-slate-900/60">
                                <td colSpan={6} className="px-6 py-2.5">
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mb-1.5 font-medium">
                                    目标文件邻近时间轴上下文（±2 条）：
                                  </div>
                                  <div className="space-y-1">
                                    {getContextWindow(row).map((ctxItem, idx) => {
                                      const isTarget =
                                        row.targetIndex >= 0 &&
                                        boundDanmu.items[row.targetIndex]?.id === ctxItem.id &&
                                        boundDanmu.items[row.targetIndex]?.time === ctxItem.time;
                                      return (
                                        <div
                                          key={`${ctxItem.id}-${idx}`}
                                          className={`flex items-center gap-3 px-2.5 py-1 rounded text-xs ${
                                            isTarget
                                              ? 'bg-blue-100/70 dark:bg-blue-950/50 text-blue-900 dark:text-blue-200 font-medium'
                                              : 'text-slate-600 dark:text-slate-400'
                                          }`}
                                        >
                                          <span className="font-mono tabular-nums w-14 shrink-0">
                                            {formatSeconds(ctxItem.time)}
                                          </span>
                                          <span className="truncate">{ctxItem.text}</span>
                                          {isTarget && (
                                            <span className="text-[10px] text-blue-600 dark:text-blue-300 ml-auto shrink-0">
                                              当前命中条目
                                            </span>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </div>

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
