import * as XLSX from 'xlsx';
import type { BatchMediaEntry, EpisodeItem } from '../types/danmu';
import { parseDurationToSeconds } from './timelineAlign';

export interface ParsedExcelSheet {
  sheetName: string;
  headers: string[];
  rows: string[][];
}

export interface ParsedExcelWorkbook {
  fileName: string;
  sheets: ParsedExcelSheet[];
}

export interface ExcelColumnMapping {
  codeCol: number; // -1 = none
  titleCol: number; // >= 0 required
  episodeCol: number; // -1 = none
  sourceCol: number; // -1 = none
  durationCol: number; // -1 = none
  groupByTitle: boolean; // Merge rows with same title into one series entry with per-episode code map
}

const CODE_HEADER_PATTERNS = [
  /^code$/i,
  /媒资\s*code/i,
  /媒资编码|媒资id|媒资编号/i,
  /节目编码|内容编码|影片编码|视频编码|资产编码|分集编码/i,
  /asset[_\s-]?code|content[_\s-]?code|media[_\s-]?code|program[_\s-]?code|iptv[_\s-]?code/i,
  /^编码$|^编号$/i,
];

const TITLE_HEADER_PATTERNS = [
  /^片名$|^剧名$|^节目名称$|^影片名称$|^影视名称$|^名称$|^标题$|^作品名$|^剧集名称$/i,
  /片名|节目名|影片名|作品名|剧名/i,
  /^title$|^name$|^anime$|^series[_\s-]?name$|^program[_\s-]?name$/i,
];

const EPISODE_HEADER_PATTERNS = [
  /^集数$|^集号$|^分集$|^第几集$|^集数范围$|^分集序号$|^集$/i,
  /集数|集号|分集|episode|ep[_\s-]?no|ep[_\s-]?num|range/i,
];

const SOURCE_HEADER_PATTERNS = [
  /^来源$|^平台$|^弹幕源$|^指定平台$|^指定来源$|^版本$/i,
  /来源|平台|source|platform/i,
];

const DURATION_HEADER_PATTERNS = [
  /^iptv\s*片长$|^iptv\s*时长$|^基准片长$|^片长$|^时长$/i,
  /iptv.*(?:片长|时长)|基准片长|片长|时长|duration|runtime/i,
];

function matchColumnIndex(headers: string[], patterns: RegExp[], exclude = new Set<number>()): number {
  for (const re of patterns) {
    const idx = headers.findIndex((h, i) => !exclude.has(i) && re.test(h.trim()));
    if (idx !== -1) return idx;
  }
  return -1;
}

export function autoDetectExcelMapping(headers: string[]): ExcelColumnMapping {
  const used = new Set<number>();
  const codeCol = matchColumnIndex(headers, CODE_HEADER_PATTERNS, used);
  if (codeCol >= 0) used.add(codeCol);

  let titleCol = matchColumnIndex(headers, TITLE_HEADER_PATTERNS, used);
  if (titleCol < 0) {
    // Fallback to first unused non-empty column
    titleCol = headers.findIndex((_, i) => !used.has(i));
    if (titleCol < 0) titleCol = 0;
  }
  used.add(titleCol);

  const episodeCol = matchColumnIndex(headers, EPISODE_HEADER_PATTERNS, used);
  if (episodeCol >= 0) used.add(episodeCol);

  const sourceCol = matchColumnIndex(headers, SOURCE_HEADER_PATTERNS, used);
  if (sourceCol >= 0) used.add(sourceCol);

  const durationCol = matchColumnIndex(headers, DURATION_HEADER_PATTERNS, used);
  if (durationCol >= 0) used.add(durationCol);

  return {
    codeCol,
    titleCol,
    episodeCol,
    sourceCol,
    durationCol,
    groupByTitle: true,
  };
}

/**
 * Safely stringify an Excel cell value while avoiding scientific notation for long numeric IPTV codes.
 */
function cellToExactString(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    // Preserve integer strings accurately
    if (Number.isInteger(val)) return val.toLocaleString('en-US', { useGrouping: false });
    return String(val).trim();
  }
  return String(val).trim();
}

export async function parseExcelFile(file: File): Promise<ParsedExcelWorkbook> {
  const buf = await file.arrayBuffer();
  const workbook = XLSX.read(buf, {
    type: 'array',
    raw: false, // Formatted strings preserve leading zeros on IPTV codes!
    cellText: true,
  });

  const sheets: ParsedExcelSheet[] = [];
  for (const sheetName of workbook.SheetNames) {
    const ws = workbook.Sheets[sheetName];
    if (!ws) continue;
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, {
      header: 1,
      raw: false,
      defval: '',
      blankrows: false,
    });
    if (matrix.length === 0) continue;

    // Find the first non-empty row as header row
    let headerRowIdx = 0;
    while (
      headerRowIdx < matrix.length &&
      matrix[headerRowIdx].every((cell) => !cellToExactString(cell))
    ) {
      headerRowIdx++;
    }
    if (headerRowIdx >= matrix.length) continue;

    const rawHeaderRow = matrix[headerRowIdx];
    const colCount = Math.max(
      rawHeaderRow.length,
      ...matrix.slice(headerRowIdx + 1, headerRowIdx + 30).map((r) => r.length)
    );
    const headers = Array.from({ length: colCount }, (_, i) => {
      const h = cellToExactString(rawHeaderRow[i]);
      return h || `第 ${i + 1} 列`;
    });

    const rows: string[][] = [];
    for (let r = headerRowIdx + 1; r < matrix.length; r++) {
      const row = matrix[r];
      const normalized = Array.from({ length: colCount }, (_, i) => cellToExactString(row[i]));
      if (normalized.some((v) => v !== '')) {
        rows.push(normalized);
      }
    }

    if (rows.length > 0) {
      sheets.push({ sheetName, headers, rows });
    }
  }

  return {
    fileName: file.name,
    sheets,
  };
}

/**
 * Parse a single episode indicator like "5", "第5集", "05", "E05", "第05话" into a positive integer.
 * Returns null if it's a range (e.g., "1-12") or non-single-episode expression.
 */
export function parseSingleEpisodeNumber(expr: string): number | null {
  const clean = expr.trim();
  if (!clean) return null;
  if (/[-~到至,，\s]/.test(clean)) return null;
  const m =
    clean.match(/^(\d{1,4})$/) ||
    clean.match(/^第\s*(\d{1,4})\s*[集话期回]?$/) ||
    clean.match(/^[Ee][Pp]?\s*(\d{1,4})$/);
  if (!m) return null;
  const num = parseInt(m[1], 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Compact sorted positive integers into a readable range string, e.g. [1,2,3,5,6] -> "1-3,5-6".
 */
function compactEpisodeNumbers(nums: number[]): string {
  const uniq = Array.from(new Set(nums.filter((n) => n > 0))).sort((a, b) => a - b);
  if (uniq.length === 0) return '';
  const parts: string[] = [];
  let start = uniq[0];
  let prev = uniq[0];
  for (let i = 1; i < uniq.length; i++) {
    const cur = uniq[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(',');
}

/**
 * Normalize platform names written in Chinese or English inside Excel into danmu_api @source tags when recognizable.
 */
function normalizeSourceCell(raw: string): string | undefined {
  const clean = raw.replace(/^@/, '').trim();
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  if (/腾讯|qq|tencent/.test(lower)) return 'tencent';
  if (/爱奇艺|iqiyi|qiyi/.test(lower)) return 'iqiyi';
  if (/优酷|youku/.test(lower)) return 'youku';
  if (/哔哩|b站|bilibili|bili/.test(lower)) return 'bilibili';
  if (/芒果|mgtv|mango/.test(lower)) return 'mgtv';
  if (/人人|renren/.test(lower)) return 'renren';
  if (/韩剧|hanju/.test(lower)) return 'hanju';
  return clean;
}

/**
 * Convert parsed Excel sheet rows + user column mapping into BatchMediaEntry items.
 */
export function buildBatchEntriesFromExcel(
  sheet: ParsedExcelSheet,
  mapping: ExcelColumnMapping
): BatchMediaEntry[] {
  const now = Date.now();
  const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|flv|wmv|ts|webm|m4v|rmvb)$/i;
  const SEASON_EP_RE = /S\d{1,2}E\d{1,3}/i;

  interface RawRowItem {
    rowIdx: number;
    code: string;
    title: string;
    episodeRaw: string;
    singleEpNum: number | null;
    explicitSource?: string;
    durationSec: number | null;
  }

  const parsedRows: RawRowItem[] = [];
  sheet.rows.forEach((row, idx) => {
    const title = (row[mapping.titleCol] || '').trim();
    if (!title) return;
    const code = mapping.codeCol >= 0 ? (row[mapping.codeCol] || '').trim() : '';
    const episodeRaw = mapping.episodeCol >= 0 ? (row[mapping.episodeCol] || '').trim() : '';
    const sourceRaw = mapping.sourceCol >= 0 ? (row[mapping.sourceCol] || '').trim() : '';
    const durationRaw = mapping.durationCol >= 0 ? (row[mapping.durationCol] || '').trim() : '';
    parsedRows.push({
      rowIdx: idx,
      code,
      title,
      episodeRaw,
      singleEpNum: parseSingleEpisodeNumber(episodeRaw),
      explicitSource: normalizeSourceCell(sourceRaw),
      durationSec: parseDurationToSeconds(durationRaw),
    });
  });

  if (!mapping.groupByTitle) {
    return parsedRows.map((r, idx) => {
      const isUrl = /^https?:\/\//i.test(r.title);
      const isMatch = !isUrl && (VIDEO_EXT_RE.test(r.title) || SEASON_EP_RE.test(r.title));
      const episodeCodeMap: Record<number, string> | undefined =
        r.singleEpNum && r.code ? { [r.singleEpNum]: r.code } : undefined;
      const episodeDurationMap: Record<number, number> | undefined =
        r.singleEpNum && r.durationSec ? { [r.singleEpNum]: r.durationSec } : undefined;
      return {
        id: `xlsx-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        rawInput: [r.code, r.title, r.episodeRaw, r.explicitSource].filter(Boolean).join(' | '),
        queryTitle: r.title,
        mediaCode: r.code || undefined,
        episodeCodeMap,
        iptvDurationSec: r.durationSec || undefined,
        episodeDurationMap,
        expectedEpisodeCount: r.singleEpNum ? 1 : undefined,
        fromExcel: true,
        mode: isUrl ? 'url' : isMatch ? 'match' : 'search',
        episodeFilter: r.singleEpNum ? String(r.singleEpNum) : r.episodeRaw,
        explicitSource: r.explicitSource,
        selected: true,
        status: 'idle',
        candidates: [],
        resolvedEpisodes: [],
        downloadedCount: 0,
        totalToDownload: 0,
      };
    });
  }

  // Group rows by normalized title + explicitSource when multiple rows belong to the same series
  const groups: Array<{
    key: string;
    title: string;
    explicitSource?: string;
    rows: RawRowItem[];
  }> = [];
  const groupMap = new Map<string, (typeof groups)[number]>();

  for (const r of parsedRows) {
    const isUrl = /^https?:\/\//i.test(r.title);
    const key = isUrl
      ? `__url__${r.rowIdx}`
      : `${r.title.toLowerCase()}@@${(r.explicitSource || '').toLowerCase()}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.rows.push(r);
    } else {
      const grp = {
        key,
        title: r.title,
        explicitSource: r.explicitSource,
        rows: [r],
      };
      groupMap.set(key, grp);
      groups.push(grp);
    }
  }

  return groups.map((grp, idx) => {
    const first = grp.rows[0];
    const isUrl = /^https?:\/\//i.test(grp.title);
    const isMatch =
      !isUrl &&
      grp.rows.length === 1 &&
      (VIDEO_EXT_RE.test(grp.title) || SEASON_EP_RE.test(grp.title));

    const epNums: number[] = [];
    const episodeCodeMap: Record<number, string> = {};
    const episodeDurationMap: Record<number, number> = {};
    let fallbackMediaCode = '';
    let fallbackIptvDurationSec: number | undefined;
    const extraFilters: string[] = [];

    for (const r of grp.rows) {
      if (r.singleEpNum) {
        epNums.push(r.singleEpNum);
        if (r.code) {
          episodeCodeMap[r.singleEpNum] = r.code;
        }
        if (r.durationSec) {
          episodeDurationMap[r.singleEpNum] = r.durationSec;
        }
      } else {
        if (r.episodeRaw) extraFilters.push(r.episodeRaw);
        if (r.code && !fallbackMediaCode) fallbackMediaCode = r.code;
        if (r.durationSec && !fallbackIptvDurationSec) fallbackIptvDurationSec = r.durationSec;
      }
    }

    // If only 1 row had a code/duration, also keep it at series level for display & fallback
    if (!fallbackMediaCode && grp.rows.length === 1 && first.code) {
      fallbackMediaCode = first.code;
    }
    if (!fallbackIptvDurationSec && grp.rows.length === 1 && first.durationSec) {
      fallbackIptvDurationSec = first.durationSec;
    }

    const uniqueEpNums = Array.from(new Set(epNums));
    const expectedEpisodeCount =
      uniqueEpNums.length > 0 && extraFilters.length === 0 ? uniqueEpNums.length : undefined;

    const compactRange = compactEpisodeNumbers(epNums);
    const episodeFilter = [compactRange, ...extraFilters].filter(Boolean).join(',');

    return {
      id: `xlsx-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      rawInput:
        grp.rows.length > 1
          ? `${grp.title} (${grp.rows.length} 行清单)`
          : [first.code, first.title, first.episodeRaw].filter(Boolean).join(' | '),
      queryTitle: grp.title,
      mediaCode: fallbackMediaCode || undefined,
      episodeCodeMap: Object.keys(episodeCodeMap).length > 0 ? episodeCodeMap : undefined,
      iptvDurationSec: fallbackIptvDurationSec,
      episodeDurationMap:
        Object.keys(episodeDurationMap).length > 0 ? episodeDurationMap : undefined,
      expectedEpisodeCount,
      fromExcel: true,
      mode: isUrl ? 'url' : isMatch ? 'match' : 'search',
      episodeFilter,
      explicitSource: grp.explicitSource,
      selected: true,
      status: 'idle',
      candidates: [],
      resolvedEpisodes: [],
      downloadedCount: 0,
      totalToDownload: 0,
    };
  });
}

/**
 * Extract the 1-based episode number from an EpisodeItem (used for binding per-episode IPTV codes
 * and aligning episodes when overriding a single episode to another platform).
 */
export function extractEpisodeNumber(ep: EpisodeItem, fallback1Based: number): number {
  if (typeof ep.episodeNumber === 'number' && Number.isFinite(ep.episodeNumber) && ep.episodeNumber > 0) {
    return Math.floor(ep.episodeNumber);
  }
  if (typeof ep.episodeNumber === 'string') {
    const n = parseInt(ep.episodeNumber.trim(), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const title = (ep.episodeTitle || '').trim();
  const m =
    title.match(/第\s*(\d{1,4})\s*[集话期回]/) ||
    title.match(/[Ee][Pp]?\s*(\d{1,4})/) ||
    title.match(/^(\d{1,4})(?:\s|$|[-_.：:])/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback1Based;
}

/**
 * Generate a downloadable .xlsx template for IPTV media asset catalogs.
 */
export function createIptvExcelTemplateBlob(): Blob {
  const rows = [
    ['code', '片名', '集数', '指定平台(可选)', 'IPTV片长(可选)'],
    ['IPTV_2025_000101', '庆余年 第二季', '1', '腾讯视频', '45:20'],
    ['IPTV_2025_000102', '庆余年 第二季', '2', '腾讯视频', '44:15'],
    ['IPTV_2025_000103', '庆余年 第二季', '3', '腾讯视频', '45:10'],
    ['IPTV_2025_000201', '葬送的芙莉莲', '1-5', '', '24:00'],
    ['IPTV_2025_000301', '赴山海', '1', '爱奇艺', '45:00'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{ wch: 22 }, { wch: 24 }, { wch: 12 }, { wch: 16 }, { wch: 16 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'IPTV媒资清单');
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  return new Blob([out], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}
