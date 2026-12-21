import * as XLSX from 'xlsx';
import type { ParsedDanmuItem } from '../types/danmu';
import {
  formatLocalDateTime,
  formatSeconds,
  type OriginalDanmuFileFormat,
} from './danmuFormats';
import type { ReviewDanmuRow, ReviewFileTask } from './reviewStore';

export const REVIEW_PATCH_FORMAT = 'danmubox-review-patch/v1';

export type ReviewChangeAction = 'modify' | 'delete' | 'annotate';

export interface ReviewPatchEntry {
  entryId: string;
  index: number; // 1-based original line index
  danmuId: string;
  time: number;
  mode: number;
  color: number;
  uid: string;
  action: ReviewChangeAction;
  originalText: string;
  modifiedText: string;
  note: string;
  sourceFile?: string;
}

export interface ReviewPatchDocument {
  format: typeof REVIEW_PATCH_FORMAT;
  sourceFileName: string;
  reviewedFileName: string;
  originalFormat: OriginalDanmuFileFormat;
  code?: string;
  title?: string;
  episode?: string;
  reviewedAt: string;
  totalCount: number;
  keptCount: number;
  modifiedCount: number;
  deletedCount: number;
  annotatedCount: number;
  entries: ReviewPatchEntry[];
}

export type PatchMatchStatus =
  | 'matched_original'
  | 'matched_already_modified'
  | 'absent_already_deleted'
  | 'unmatched';

export type LocalRevisionOperation =
  | 'modify'
  | 'delete'
  | 'keep'
  | 'restore';

export interface MatchedPatchRow {
  entryId: string;
  entry: ReviewPatchEntry;
  matchStatus: PatchMatchStatus;
  /** Matched index in targetItems (-1 if absent or unmatched) */
  targetIndex: number;
  /** Current text in target file (if matched) */
  currentTargetText?: string;
  /** Whether this localized edit is enabled for export */
  enabled: boolean;
  /** Chosen local operation */
  operation: LocalRevisionOperation;
  /** Editable target text when operation is 'modify' or 'restore' */
  editedText: string;
  /** Editable annotation note */
  editedNote: string;
}

/**
 * Normalize filename stem for automatic pairing between danmu files and annotation patch files.
 */
export function normalizeStemForPairing(fileName: string): string {
  const withoutPath = fileName.split(/[\\/]/).pop() || fileName;
  const withoutExt = withoutPath.replace(/\.[^/.]+$/, '');
  return withoutExt
    .replace(/[_\-\s]*审核批注变更$/i, '')
    .replace(/[_\-\s]*审核批注$/i, '')
    .replace(/[_\-\s]*批注变更$/i, '')
    .replace(/[_\-\s]*已审核$/i, '')
    .trim()
    .toLowerCase();
}

/**
 * Build companion annotation Excel filename from the source or reviewed danmu filename.
 * e.g. "第5集_已审核.json" -> "第5集_审核批注变更.xlsx"
 */
export function buildAnnotationFileName(fileName: string): string {
  const trimmed = (fileName || 'danmu').trim();
  const dotIdx = trimmed.lastIndexOf('.');
  const rawStem = dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed;
  const cleanStem = rawStem
    .replace(/[_\-\s]*已审核$/i, '')
    .replace(/[_\-\s]*审核批注变更$/i, '')
    .trim() || 'danmu';
  return `${cleanStem}_审核批注变更.xlsx`;
}

export function getReviewChangeTypeLabel(entry: Pick<ReviewPatchEntry, 'action' | 'note'>): string {
  const hasNote = entry.note.trim().length > 0;
  if (entry.action === 'delete') return hasNote ? '删除+批注' : '删除';
  if (entry.action === 'modify') return hasNote ? '修改+批注' : '修改';
  return '仅批注';
}

/**
 * Check whether a review row has any modification, deletion, or annotation.
 */
export function isRowChangedOrAnnotated(row: ReviewDanmuRow): boolean {
  return row.deleted || row.text !== row.originalText || row.note.trim() !== '';
}

/**
 * Extract structured ReviewPatchDocument from a ReviewFileTask.
 * Returns null if there are NO modifications, deletions, or annotations.
 */
export function extractReviewPatchDocument(
  task: ReviewFileTask,
  reviewedAtOverride?: string
): ReviewPatchDocument | null {
  const entries: ReviewPatchEntry[] = [];
  let modifiedCount = 0;
  let deletedCount = 0;
  let annotatedCount = 0;

  for (const row of task.rows) {
    const isModified = !row.deleted && row.text !== row.originalText;
    const isDeleted = row.deleted;
    const hasNote = row.note.trim() !== '';
    if (!isModified && !isDeleted && !hasNote) continue;

    if (isDeleted) deletedCount++;
    else if (isModified) modifiedCount++;
    if (hasNote) annotatedCount++;

    const action: ReviewChangeAction = isDeleted
      ? 'delete'
      : isModified
        ? 'modify'
        : 'annotate';

    entries.push({
      entryId: `patch-${row.index}-${row.id}`,
      index: row.index,
      danmuId: row.id,
      time: Number(row.time.toFixed(3)),
      mode: row.mode,
      color: row.color,
      uid: row.uid || '0',
      action,
      originalText: row.originalText,
      modifiedText: isDeleted ? '' : row.text,
      note: row.note.trim(),
      sourceFile: task.fileName,
    });
  }

  if (entries.length === 0) return null;

  const reviewedAt =
    reviewedAtOverride ||
    (task.confirmedAt ? formatLocalDateTime(new Date(task.confirmedAt)) : formatLocalDateTime());

  return {
    format: REVIEW_PATCH_FORMAT,
    sourceFileName: task.fileName,
    reviewedFileName: task.savedFileName || task.fileName,
    originalFormat: task.originalFormat,
    code: task.iptvMeta?.code,
    title: task.iptvMeta?.title,
    episode: task.iptvMeta?.episode,
    reviewedAt,
    totalCount: task.rows.length,
    keptCount: task.rows.length - deletedCount,
    modifiedCount,
    deletedCount,
    annotatedCount,
    entries,
  };
}

/**
 * Build a ReviewPatchDocument directly from local revision MatchedPatchRows
 * (so re-exporting from the local patch module also emits an updated companion annotation file).
 */
export function buildReviewPatchDocumentFromMatchedRows(params: {
  sourceFileName: string;
  reviewedFileName: string;
  originalFormat: OriginalDanmuFileFormat;
  code?: string;
  title?: string;
  episode?: string;
  totalCount: number;
  keptCount: number;
  rows: MatchedPatchRow[];
  reviewedAt?: string;
}): ReviewPatchDocument | null {
  const entries: ReviewPatchEntry[] = [];
  let modifiedCount = 0;
  let deletedCount = 0;
  let annotatedCount = 0;

  for (const r of params.rows) {
    const note = r.editedNote.trim();
    const isDelete = r.enabled && r.operation === 'delete';
    const isModify =
      r.enabled &&
      (r.operation === 'modify' || r.operation === 'restore') &&
      r.editedText.trim() !== '' &&
      r.editedText.trim() !== r.entry.originalText;
    const hasNote = note.length > 0;

    if (!isDelete && !isModify && !hasNote) continue;

    if (isDelete) deletedCount++;
    else if (isModify) modifiedCount++;
    if (hasNote) annotatedCount++;

    const action: ReviewChangeAction = isDelete
      ? 'delete'
      : isModify
        ? 'modify'
        : 'annotate';

    entries.push({
      entryId: r.entryId,
      index: r.entry.index,
      danmuId: r.entry.danmuId,
      time: r.entry.time,
      mode: r.entry.mode,
      color: r.entry.color,
      uid: r.entry.uid,
      action,
      originalText: r.entry.originalText,
      modifiedText: isDelete
        ? ''
        : isModify
          ? r.editedText.trim()
          : r.entry.originalText,
      note,
      sourceFile: params.sourceFileName,
    });
  }

  if (entries.length === 0) return null;

  return {
    format: REVIEW_PATCH_FORMAT,
    sourceFileName: params.sourceFileName,
    reviewedFileName: params.reviewedFileName,
    originalFormat: params.originalFormat,
    code: params.code,
    title: params.title,
    episode: params.episode,
    reviewedAt: params.reviewedAt || formatLocalDateTime(),
    totalCount: params.totalCount,
    keptCount: params.keptCount,
    modifiedCount,
    deletedCount,
    annotatedCount,
    entries,
  };
}

/**
 * Serialize a single ReviewPatchDocument into a human-readable & machine-parseable Excel (.xlsx) workbook.
 */
export function serializeReviewPatchToXlsx(doc: ReviewPatchDocument): Uint8Array {
  const wb = XLSX.utils.book_new();

  // Sheet 1: 审核批注变更 (Human-readable + editable + machine-parseable)
  const headers = [
    '序号',
    '时间轴',
    '时间(秒)',
    '变更类型',
    '原弹幕内容',
    '修改后内容',
    '审核批注',
    '弹幕ID',
    '模式',
    '颜色',
    '用户ID',
  ];

  const rows: (string | number)[][] = [headers];
  for (const e of doc.entries) {
    rows.push([
      e.index,
      formatSeconds(e.time),
      Number(e.time.toFixed(3)),
      getReviewChangeTypeLabel(e),
      e.originalText,
      e.action === 'delete' ? '' : e.modifiedText,
      e.note,
      e.danmuId,
      e.mode,
      e.color,
      e.uid,
    ]);
  }

  const wsMain = XLSX.utils.aoa_to_sheet(rows);
  wsMain['!cols'] = [
    { wch: 8 },  // 序号
    { wch: 10 }, // 时间轴
    { wch: 11 }, // 时间(秒)
    { wch: 12 }, // 变更类型
    { wch: 38 }, // 原弹幕内容
    { wch: 38 }, // 修改后内容
    { wch: 36 }, // 审核批注
    { wch: 18 }, // 弹幕ID
    { wch: 7 },  // 模式
    { wch: 10 }, // 颜色
    { wch: 14 }, // 用户ID
  ];
  XLSX.utils.book_append_sheet(wb, wsMain, '审核批注变更');

  // Sheet 2: 文件元信息 (Structured header metadata for auto-recognition & pairing)
  const metaRows: (string | number)[][] = [
    ['字段', '值', '说明'],
    ['format', doc.format, 'DanmuBox 审核批注变更文件格式标识（请勿修改）'],
    ['source_file', doc.sourceFileName, '原始弹幕文件名'],
    ['reviewed_file', doc.reviewedFileName, '已审核弹幕文件名'],
    ['original_format', doc.originalFormat, '原弹幕文件格式'],
    ['code', doc.code || '', 'IPTV 媒资 code'],
    ['title', doc.title || '', '作品标题'],
    ['episode', doc.episode || '', '集数标题'],
    ['reviewed_at', doc.reviewedAt, '审核时间'],
    ['total_count', doc.totalCount, '原弹幕总数'],
    ['kept_count', doc.keptCount, '审核后保留数'],
    ['modified_count', doc.modifiedCount, '修改条数'],
    ['deleted_count', doc.deletedCount, '删除条数'],
    ['annotated_count', doc.annotatedCount, '批注条数'],
  ];
  const wsMeta = XLSX.utils.aoa_to_sheet(metaRows);
  wsMeta['!cols'] = [{ wch: 18 }, { wch: 44 }, { wch: 42 }];
  XLSX.utils.book_append_sheet(wb, wsMeta, '文件元信息');

  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Uint8Array(out);
}

/**
 * Serialize multiple ReviewPatchDocuments into a combined batch summary Excel workbook.
 */
export function serializeMultiReviewPatchesToSummaryXlsx(
  docs: ReviewPatchDocument[]
): Uint8Array {
  const wb = XLSX.utils.book_new();

  // Sheet 1: 汇总总览
  const summaryHeaders = [
    '来源文件',
    '已审核文件',
    '媒资code',
    '原总数',
    '保留数',
    '修改数',
    '删除数',
    '批注数',
    '审核时间',
  ];
  const summaryRows: (string | number)[][] = [summaryHeaders];
  for (const d of docs) {
    summaryRows.push([
      d.sourceFileName,
      d.reviewedFileName,
      d.code || '',
      d.totalCount,
      d.keptCount,
      d.modifiedCount,
      d.deletedCount,
      d.annotatedCount,
      d.reviewedAt,
    ]);
  }
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  wsSummary['!cols'] = [
    { wch: 36 },
    { wch: 40 },
    { wch: 20 },
    { wch: 10 },
    { wch: 10 },
    { wch: 10 },
    { wch: 10 },
    { wch: 10 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsSummary, '汇总总览');

  // Sheet 2: 全部审核批注变更明细
  const detailHeaders = [
    '来源文件',
    '序号',
    '时间轴',
    '时间(秒)',
    '变更类型',
    '原弹幕内容',
    '修改后内容',
    '审核批注',
    '弹幕ID',
    '模式',
    '颜色',
    '用户ID',
  ];
  const detailRows: (string | number)[][] = [detailHeaders];
  for (const d of docs) {
    for (const e of d.entries) {
      detailRows.push([
        d.sourceFileName,
        e.index,
        formatSeconds(e.time),
        Number(e.time.toFixed(3)),
        getReviewChangeTypeLabel(e),
        e.originalText,
        e.action === 'delete' ? '' : e.modifiedText,
        e.note,
        e.danmuId,
        e.mode,
        e.color,
        e.uid,
      ]);
    }
  }
  const wsDetail = XLSX.utils.aoa_to_sheet(detailRows);
  wsDetail['!cols'] = [
    { wch: 34 },
    { wch: 8 },
    { wch: 10 },
    { wch: 11 },
    { wch: 12 },
    { wch: 36 },
    { wch: 36 },
    { wch: 36 },
    { wch: 18 },
    { wch: 7 },
    { wch: 10 },
    { wch: 14 },
  ];
  XLSX.utils.book_append_sheet(wb, wsDetail, '全部批注变更明细');

  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Uint8Array(out);
}

function parseTimeStringToSeconds(raw: string): number {
  const s = raw.trim();
  if (!s) return 0;
  const num = Number(s);
  if (Number.isFinite(num)) return Math.max(0, num);
  const parts = s.split(':').map((p) => Number(p));
  if (parts.every((p) => Number.isFinite(p))) {
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

function parseActionFromLabel(
  rawType: string,
  originalText: string,
  modifiedText: string
): ReviewChangeAction {
  const t = rawType.trim().toLowerCase();
  if (t.includes('删') || t === 'delete' || t === 'deleted' || t === 'remove') {
    return 'delete';
  }
  if (t.includes('改') || t === 'modify' || t === 'modified' || t === 'edit') {
    return 'modify';
  }
  if (t.includes('注') || t === 'annotate' || t === 'note' || t.includes('保留')) {
    // If the reviewer actually edited modifiedText inside Excel even though type says 仅批注, honor the edit!
    if (modifiedText.trim() !== '' && modifiedText.trim() !== originalText.trim()) {
      return 'modify';
    }
    return 'annotate';
  }
  // Fallback heuristic when column is empty
  if (modifiedText.trim() !== '' && modifiedText.trim() !== originalText.trim()) {
    return 'modify';
  }
  return 'annotate';
}

function findCol(headers: string[], patterns: RegExp[]): number {
  for (const re of patterns) {
    const idx = headers.findIndex((h) => re.test(h.trim()));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Parse an annotation patch file (.xlsx, .xls, or .json) into one or more ReviewPatchDocuments.
 * Supports both single-file companion Excel files and multi-file summary Excel files.
 */
export function parseReviewPatchFile(
  fileName: string,
  buffer: ArrayBuffer
): { docs: ReviewPatchDocument[]; error?: string } {
  const lower = fileName.toLowerCase();

  // 1. JSON format support
  if (lower.endsWith('.json')) {
    try {
      const text = new TextDecoder('utf-8').decode(buffer);
      const data = JSON.parse(text.trim());
      if (data && data.format === REVIEW_PATCH_FORMAT && Array.isArray(data.entries)) {
        return { docs: [data as ReviewPatchDocument] };
      }
      return {
        docs: [],
        error: `「${fileName}」不是有效的审核批注变更文件（缺少 ${REVIEW_PATCH_FORMAT} 标识）`,
      };
    } catch {
      return { docs: [], error: `「${fileName}」JSON 解析失败` };
    }
  }

  // 2. Excel (.xlsx / .xls) parsing
  try {
    const wb = XLSX.read(buffer, { type: 'array' });
    if (!wb.SheetNames || wb.SheetNames.length === 0) {
      return { docs: [], error: `「${fileName}」不包含有效工作表` };
    }

    // Read optional metadata sheet ("文件元信息")
    const metaMap = new Map<string, string>();
    const metaSheetName = wb.SheetNames.find(
      (n) => n === '文件元信息' || n.toLowerCase() === 'meta' || n.toLowerCase() === 'metadata'
    );
    if (metaSheetName) {
      const metaRaw = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[metaSheetName], {
        header: 1,
        defval: '',
      });
      for (const row of metaRaw) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const k = String(row[0] ?? '').trim();
        const v = String(row[1] ?? '').trim();
        if (k && k !== '字段') metaMap.set(k, v);
      }
    }

    // Read optional multi-file summary sheet ("汇总总览") to preserve per-file code/reviewedFileName
    const summaryBySourceFile = new Map<
      string,
      {
        reviewedFileName?: string;
        code?: string;
        totalCount?: number;
        keptCount?: number;
        reviewedAt?: string;
      }
    >();
    const summarySheetName = wb.SheetNames.find((n) => n === '汇总总览');
    if (summarySheetName) {
      const sumRaw = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[summarySheetName], {
        header: 1,
        defval: '',
      });
      if (sumRaw.length >= 2) {
        const sHeaders = (sumRaw[0] as unknown[]).map((c) => String(c ?? '').trim());
        const sSrcCol = findCol(sHeaders, [/^来源文件$/i, /来源文件|文件名/]);
        const sRevCol = findCol(sHeaders, [/^已审核文件$/i, /已审核/]);
        const sCodeCol = findCol(sHeaders, [/code|媒资/i]);
        const sTotalCol = findCol(sHeaders, [/原总数|总数/]);
        const sKeptCol = findCol(sHeaders, [/保留数|保留/]);
        const sTimeCol = findCol(sHeaders, [/审核时间/]);
        for (let r = 1; r < sumRaw.length; r++) {
          const row = sumRaw[r] as unknown[];
          if (!Array.isArray(row) || sSrcCol < 0) continue;
          const srcName = String(row[sSrcCol] ?? '').trim();
          if (!srcName) continue;
          summaryBySourceFile.set(srcName, {
            reviewedFileName: sRevCol >= 0 ? String(row[sRevCol] ?? '').trim() || undefined : undefined,
            code: sCodeCol >= 0 ? String(row[sCodeCol] ?? '').trim() || undefined : undefined,
            totalCount: sTotalCol >= 0 ? Number(row[sTotalCol]) || undefined : undefined,
            keptCount: sKeptCol >= 0 ? Number(row[sKeptCol]) || undefined : undefined,
            reviewedAt: sTimeCol >= 0 ? String(row[sTimeCol] ?? '').trim() || undefined : undefined,
          });
        }
      }
    }

    // Find the change entries sheet
    const detailSheetName =
      wb.SheetNames.find((n) => n === '审核批注变更' || n === '全部批注变更明细') ||
      wb.SheetNames.find((n) => n !== metaSheetName && n !== '汇总总览') ||
      wb.SheetNames[0];

    const rawRows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[detailSheetName], {
      header: 1,
      defval: '',
    });

    if (rawRows.length < 2) {
      return { docs: [], error: `「${fileName}」工作表「${detailSheetName}」中没有变更数据行` };
    }

    const headers = (rawRows[0] as unknown[]).map((c) => String(c ?? '').trim());

    const sourceFileCol = findCol(headers, [/^来源文件$/i, /来源文件|文件名|source[_\s]?file/i]);
    const indexCol = findCol(headers, [/^序号$/i, /^#$/, /^index$/i, /行号/]);
    const timeSecCol = findCol(headers, [/^时间\(秒\)$/i, /时间.*秒|time[_\s]?sec/i]);
    const timeLabelCol = findCol(headers, [/^时间轴$/i, /时间点|timestamp|^time$/i]);
    const typeCol = findCol(headers, [/^变更类型$/i, /变更|操作|类型|状态|action|type/i]);
    const origTextCol = findCol(headers, [/^原弹幕内容$/i, /原弹幕|原文|原内容|original/i]);
    const modTextCol = findCol(headers, [/^修改后内容$/i, /修改后|新弹幕|改后|modified|new[_\s]?text/i]);
    const noteCol = findCol(headers, [/^审核批注$/i, /批注|备注|意见|note|comment/i]);
    const idCol = findCol(headers, [/^弹幕id$/i, /^id$/i, /danmu[_\s]?id/i]);
    const modeCol = findCol(headers, [/^模式$/i, /^mode$/i]);
    const colorCol = findCol(headers, [/^颜色$/i, /^color$/i]);
    const uidCol = findCol(headers, [/^用户id$/i, /^uid$/i]);

    if (origTextCol === -1 && modTextCol === -1 && noteCol === -1) {
      return {
        docs: [],
        error: `「${fileName}」未识别到「原弹幕内容 / 修改后内容 / 审核批注」表头，请确认是否为审核批注变更文件`,
      };
    }

    const groupedByFile = new Map<string, ReviewPatchEntry[]>();
    const defaultSourceFile = metaMap.get('source_file') || fileName;

    for (let r = 1; r < rawRows.length; r++) {
      const row = rawRows[r] as unknown[];
      if (!Array.isArray(row)) continue;
      const cell = (col: number) => (col >= 0 && col < row.length ? String(row[col] ?? '') : '');

      const originalText = cell(origTextCol).trim();
      const modifiedText = cell(modTextCol).trim();
      const note = cell(noteCol).trim();
      const rawType = cell(typeCol).trim();

      if (!originalText && !modifiedText && !note) continue;

      const sourceFile = (sourceFileCol >= 0 ? cell(sourceFileCol).trim() : '') || defaultSourceFile;
      const rawIndex = Number(cell(indexCol));
      const index = Number.isFinite(rawIndex) && rawIndex > 0 ? Math.floor(rawIndex) : r;

      let time = 0;
      if (timeSecCol >= 0 && cell(timeSecCol).trim() !== '') {
        time = parseTimeStringToSeconds(cell(timeSecCol));
      } else if (timeLabelCol >= 0 && cell(timeLabelCol).trim() !== '') {
        time = parseTimeStringToSeconds(cell(timeLabelCol));
      }

      const danmuId = cell(idCol).trim() || `row-${index}`;
      const rawMode = Number(cell(modeCol));
      const mode = Number.isFinite(rawMode) && rawMode > 0 ? Math.floor(rawMode) : 1;
      const rawColor = Number(cell(colorCol));
      const color =
        Number.isFinite(rawColor) && rawColor >= 0 && rawColor <= 0xffffff
          ? Math.floor(rawColor)
          : 16777215;
      const uid = cell(uidCol).trim() || '0';

      const action = parseActionFromLabel(rawType, originalText, modifiedText);

      const entry: ReviewPatchEntry = {
        entryId: `imp-${r}-${danmuId}`,
        index,
        danmuId,
        time: Number(time.toFixed(3)),
        mode,
        color,
        uid,
        action,
        originalText,
        modifiedText: action === 'delete' ? '' : modifiedText || originalText,
        note,
        sourceFile,
      };

      const bucket = groupedByFile.get(sourceFile) || [];
      bucket.push(entry);
      groupedByFile.set(sourceFile, bucket);
    }

    if (groupedByFile.size === 0) {
      return { docs: [], error: `「${fileName}」中未解析到任何有效变更条目` };
    }

    const docs: ReviewPatchDocument[] = [];
    const isSingleDoc = groupedByFile.size === 1;

    for (const [srcFile, entries] of groupedByFile.entries()) {
      const modifiedCount = entries.filter((e) => e.action === 'modify').length;
      const deletedCount = entries.filter((e) => e.action === 'delete').length;
      const annotatedCount = entries.filter((e) => e.note.trim() !== '').length;
      const sumInfo = summaryBySourceFile.get(srcFile);

      docs.push({
        format: REVIEW_PATCH_FORMAT,
        sourceFileName: srcFile,
        reviewedFileName:
          sumInfo?.reviewedFileName ||
          (isSingleDoc ? metaMap.get('reviewed_file') || srcFile : srcFile),
        originalFormat:
          (metaMap.get('original_format') as OriginalDanmuFileFormat) || 'iptv-raw-v1',
        code: sumInfo?.code || (isSingleDoc ? metaMap.get('code') || undefined : undefined),
        title: isSingleDoc ? metaMap.get('title') || undefined : undefined,
        episode: isSingleDoc ? metaMap.get('episode') || undefined : undefined,
        reviewedAt: sumInfo?.reviewedAt || metaMap.get('reviewed_at') || formatLocalDateTime(),
        totalCount: sumInfo?.totalCount || (isSingleDoc ? Number(metaMap.get('total_count')) || 0 : 0),
        keptCount: sumInfo?.keptCount || (isSingleDoc ? Number(metaMap.get('kept_count')) || 0 : 0),
        modifiedCount,
        deletedCount,
        annotatedCount,
        entries,
      });
    }

    return { docs };
  } catch (err) {
    return {
      docs: [],
      error: `解析「${fileName}」失败：${err instanceof Error ? err.message : '未知错误'}`,
    };
  }
}

/**
 * Match every patch entry against target danmaku items.
 * Handles BOTH unreviewed raw files and already-reviewed files cleanly!
 */
export function matchPatchToDanmuItems(
  targetItems: ParsedDanmuItem[],
  doc: ReviewPatchDocument
): MatchedPatchRow[] {
  const claimedTargetIndices = new Set<number>();

  const findBestMatch = (
    entry: ReviewPatchEntry,
    textToMatch: string,
    allowIdMatch: boolean
  ): number => {
    const cleanText = textToMatch.trim();
    if (!cleanText) return -1;

    // 1. Exact ID + time proximity + text
    if (allowIdMatch && entry.danmuId) {
      const idx = targetItems.findIndex(
        (item, i) =>
          !claimedTargetIndices.has(i) &&
          item.id === entry.danmuId &&
          Math.abs(item.time - entry.time) <= 0.6 &&
          item.text.trim() === cleanText
      );
      if (idx !== -1) return idx;
    }

    // 2. Exact 1-based original index + time proximity + text
    const directIdx = entry.index - 1;
    if (
      directIdx >= 0 &&
      directIdx < targetItems.length &&
      !claimedTargetIndices.has(directIdx)
    ) {
      const item = targetItems[directIdx];
      if (Math.abs(item.time - entry.time) <= 0.6 && item.text.trim() === cleanText) {
        return directIdx;
      }
    }

    // 3. Nearest timestamp (<= 1.0s) + exact text match
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < targetItems.length; i++) {
      if (claimedTargetIndices.has(i)) continue;
      const item = targetItems[i];
      if (item.text.trim() !== cleanText) continue;
      const diff = Math.abs(item.time - entry.time);
      if (diff <= 1.0 && diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) return bestIdx;

    // 4. Fallback: exact text match anywhere within 5 seconds
    for (let i = 0; i < targetItems.length; i++) {
      if (claimedTargetIndices.has(i)) continue;
      const item = targetItems[i];
      if (item.text.trim() !== cleanText) continue;
      const diff = Math.abs(item.time - entry.time);
      if (diff <= 5.0 && diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  return doc.entries.map((entry) => {
    // First try matching originalText (works for unreviewed files & 'annotate' rows in reviewed files)
    const origIdx = findBestMatch(entry, entry.originalText, true);
    if (origIdx !== -1) {
      claimedTargetIndices.add(origIdx);
      const defaultOp: LocalRevisionOperation =
        entry.action === 'delete'
          ? 'delete'
          : entry.action === 'modify'
            ? 'modify'
            : 'keep';
      return {
        entryId: entry.entryId,
        entry,
        matchStatus: 'matched_original',
        targetIndex: origIdx,
        currentTargetText: targetItems[origIdx].text,
        enabled: true,
        operation: defaultOp,
        editedText:
          entry.action === 'modify'
            ? entry.modifiedText || entry.originalText
            : entry.originalText,
        editedNote: entry.note,
      };
    }

    // Next: if action was 'modify', check if the target file ALREADY has modifiedText (i.e. user loaded an already-reviewed file!)
    if (entry.action === 'modify' && entry.modifiedText.trim()) {
      const modIdx = findBestMatch(entry, entry.modifiedText, false);
      if (modIdx !== -1) {
        claimedTargetIndices.add(modIdx);
        return {
          entryId: entry.entryId,
          entry,
          matchStatus: 'matched_already_modified',
          targetIndex: modIdx,
          currentTargetText: targetItems[modIdx].text,
          enabled: true,
          operation: 'modify',
          editedText: entry.modifiedText,
          editedNote: entry.note,
        };
      }
    }

    // If action was 'delete' and not found in target file -> it was already removed in the reviewed file!
    if (entry.action === 'delete') {
      return {
        entryId: entry.entryId,
        entry,
        matchStatus: 'absent_already_deleted',
        targetIndex: -1,
        enabled: true,
        operation: 'delete', // stays deleted unless user switches to 'restore'
        editedText: entry.originalText,
        editedNote: entry.note,
      };
    }

    // Otherwise unmatched
    return {
      entryId: entry.entryId,
      entry,
      matchStatus: 'unmatched',
      targetIndex: -1,
      enabled: false,
      operation: 'keep',
      editedText: entry.modifiedText || entry.originalText,
      editedNote: entry.note,
    };
  });
}

/**
 * Apply enabled local revisions from MatchedPatchRow[] onto targetItems,
 * returning a new sorted ParsedDanmuItem[] array without mutating the input.
 */
export function applyLocalPatchToItems(
  targetItems: ParsedDanmuItem[],
  matchedRows: MatchedPatchRow[]
): {
  items: ParsedDanmuItem[];
  summary: {
    modified: number;
    deleted: number;
    restored: number;
    annotated: number;
    skipped: number;
  };
} {
  const nextMap = new Map<number, ParsedDanmuItem | null>();
  for (let i = 0; i < targetItems.length; i++) {
    nextMap.set(i, { ...targetItems[i] });
  }

  const restoredItems: ParsedDanmuItem[] = [];
  let modified = 0;
  let deleted = 0;
  let restored = 0;
  let annotated = 0;
  let skipped = 0;

  for (const row of matchedRows) {
    if (row.editedNote.trim()) annotated++;

    if (!row.enabled) {
      skipped++;
      continue;
    }

    if (row.targetIndex >= 0 && nextMap.has(row.targetIndex)) {
      const existing = nextMap.get(row.targetIndex);
      if (!existing) continue;

      if (row.operation === 'delete') {
        nextMap.set(row.targetIndex, null);
        deleted++;
      } else if (row.operation === 'modify') {
        const nextText = row.editedText.trim();
        if (nextText) {
          nextMap.set(row.targetIndex, { ...existing, text: nextText });
          if (nextText !== existing.text) modified++;
        }
      } else if (row.operation === 'keep') {
        // Restore to originalText if it was previously modified in the reviewed file
        if (
          row.matchStatus === 'matched_already_modified' &&
          row.entry.originalText.trim()
        ) {
          nextMap.set(row.targetIndex, {
            ...existing,
            text: row.entry.originalText.trim(),
          });
          modified++;
        }
      }
    } else if (row.operation === 'restore') {
      // Re-insert an item that was deleted from a reviewed file (or insert at its timestamp)
      const textToInsert = (row.editedText || row.entry.originalText).trim();
      if (textToInsert) {
        const clampedColor = Math.max(
          0,
          Math.min(0xffffff, Number.isFinite(row.entry.color) ? Math.floor(row.entry.color) : 16777215)
        );
        restoredItems.push({
          id: row.entry.danmuId || `restored-${Date.now()}-${restored}`,
          time: Math.max(0, row.entry.time),
          mode: row.entry.mode || 1,
          color: clampedColor,
          colorHex: `#${clampedColor.toString(16).padStart(6, '0').toUpperCase()}`,
          uid: row.entry.uid || '0',
          text: textToInsert,
        });
        restored++;
      }
    } else {
      skipped++;
    }
  }

  const finalItems: ParsedDanmuItem[] = [];
  for (let i = 0; i < targetItems.length; i++) {
    const item = nextMap.get(i);
    if (item) finalItems.push(item);
  }
  if (restoredItems.length > 0) {
    finalItems.push(...restoredItems);
    finalItems.sort((a, b) => a.time - b.time);
  }

  return {
    items: finalItems,
    summary: { modified, deleted, restored, annotated, skipped },
  };
}
