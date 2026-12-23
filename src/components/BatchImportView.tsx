import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  FileSpreadsheet,
  FileUp,
  FolderArchive,
  ListPlus,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BatchCandidateAnime,
  BatchEpisodeItem,
  BatchMediaEntry,
  DanmuInspectionPayload,
  EpisodeItem,
  ServerProfile,
} from '../types/danmu';
import {
  fetchCommentById,
  fetchCommentByUrl,
  formatProvenanceSource,
  getBangumiDetail,
  matchVideoFile,
  searchAnime,
} from '../lib/danmuApi';
import {
  buildExportFileName,
  buildMd5SumsText,
  computeTextMd5,
  getFormatMeta,
  IPTV_DANMU_RAW_FORMAT,
  parseDanmuText,
  sanitizeFileName,
  triggerBrowserDownload,
  validateIptvRawV1Json,
} from '../lib/danmuFormats';
import { IptvValidationModal } from './IptvValidationModal';
import {
  detectItemSource,
  sortAnimesBySourcePriority,
} from '../lib/storage';
import {
  buildDownloadedPayloadKey,
  clearPersistedBatchManifest,
  deleteDownloadedPayloadByKey,
  deleteDownloadedPayloadsByEntry,
  loadAllDownloadedBatchPayloads,
  loadPersistedBatchManifest,
  saveDownloadedBatchPayload,
  savePersistedBatchManifest,
} from '../lib/batchManifestStore';
import type { DownloadedBatchPayloadRecord } from '../lib/batchManifestStore';
import {
  autoDetectExcelMapping,
  buildBatchEntriesFromExcel,
  createIptvExcelTemplateBlob,
  extractEpisodeNumber,
  parseExcelFile,
} from '../lib/excelManifest';
import type {
  ExcelColumnMapping,
  ParsedExcelWorkbook,
} from '../lib/excelManifest';
import {
  diagnoseDurationMismatch,
  formatDeltaSec,
  formatDurationClock,
  parseDurationToSeconds,
  serializeAnomalyFeedbackToXlsx,
} from '../lib/timelineAlign';
import type { AnomalyFeedbackRow } from '../lib/timelineAlign';

interface BatchImportViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onOpenSettings: () => void;
  onSendBatchToCleaner: (
    items: Array<{ fileName: string; payload: DanmuInspectionPayload }>
  ) => void;
  onActiveStatusChange?: (status: { label: string; running: boolean } | null) => void;
  onAddDownloadLog: (entry: {
    title: string;
    fileName: string;
    format: AppSettings['defaultFormat'];
    status: 'pending' | 'downloading' | 'done' | 'error';
    count?: number;
    sizeBytes?: number;
    error?: string;
  }) => string;
  onUpdateDownloadLog: (
    id: string,
    patch: {
      status?: 'pending' | 'downloading' | 'done' | 'error';
      count?: number;
      sizeBytes?: number;
      error?: string;
    }
  ) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|flv|wmv|ts|webm|m4v|rmvb)$/i;
const SEASON_EP_RE = /S\d{1,2}E\d{1,3}/i;

/**
 * Parse an episode range expression like "1-12", "1,3,5-8", "all" against an episodes array
 */
function filterEpisodesByRange(
  episodes: EpisodeItem[],
  rangeExpr: string
): EpisodeItem[] {
  const clean = rangeExpr.trim().toLowerCase();
  if (!clean || clean === 'all' || clean === '全部') return episodes;

  const chosenNums = new Set<number>();
  const tokens = clean.split(/[,，\s]+/).filter(Boolean);
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-~到至]\s*(\d+)$/);
    if (rangeMatch) {
      const start = Math.max(1, parseInt(rangeMatch[1], 10));
      const end = parseInt(rangeMatch[2], 10);
      for (let i = start; i <= end; i++) {
        chosenNums.add(i);
      }
    } else if (/^\d+$/.test(token)) {
      const num = parseInt(token, 10);
      if (num >= 1) {
        chosenNums.add(num);
      }
    }
  }

  if (chosenNums.size === 0) return episodes;

  // Prefer matching by actual extracted episode number; fall back to 1-based array index if none matched
  const byNumber = episodes.filter((ep, idx) =>
    chosenNums.has(extractEpisodeNumber(ep, idx + 1))
  );
  if (byNumber.length > 0) return byNumber;

  return episodes.filter((_, idx) => chosenNums.has(idx + 1));
}

/**
 * Bind IPTV mediaCode from entry.episodeCodeMap or entry.mediaCode onto resolved episodes
 */
function decorateResolvedEpisodes(
  episodes: EpisodeItem[],
  entry: BatchMediaEntry,
  preserveExisting?: BatchEpisodeItem[]
): BatchEpisodeItem[] {
  const existingByEpId = new Map<number, BatchEpisodeItem>();
  if (preserveExisting) {
    for (const prev of preserveExisting) {
      existingByEpId.set(prev.episodeId, prev);
    }
  }

  return episodes.map((ep, idx) => {
    const epNum = extractEpisodeNumber(ep, idx + 1);
    const prev = existingByEpId.get(ep.episodeId);
    const mappedCode =
      entry.episodeCodeMap?.[epNum] ??
      entry.episodeCodeMap?.[idx + 1] ??
      entry.mediaCode;
    const mappedDuration =
      entry.episodeDurationMap?.[epNum] ??
      entry.episodeDurationMap?.[idx + 1] ??
      entry.iptvDurationSec;
    const iptvDurationSec = prev?.iptvDurationSec ?? mappedDuration;
    const netDurationSec = prev?.netDurationSec;
    const diag =
      netDurationSec !== undefined
        ? diagnoseDurationMismatch({ netDurationSec, iptvDurationSec })
        : null;

    return {
      ...ep,
      mediaCode: prev?.mediaCode || mappedCode || undefined,
      iptvDurationSec,
      netDurationSec,
      durationStatus: diag ? diag.status : prev?.durationStatus,
      durationDeltaSec: diag ? diag.deltaSec : prev?.durationDeltaSec,
      overrideAnimeId: prev?.overrideAnimeId,
      overrideAnimeTitle: prev?.overrideAnimeTitle,
      overrideSourceHint: prev?.overrideSourceHint,
      overrideEpisodeId: prev?.overrideEpisodeId,
      overrideEpisodeTitle: prev?.overrideEpisodeTitle,
      downloadStatus: prev?.downloadStatus || 'pending',
      downloadCount: prev?.downloadCount,
      downloadFileName: prev?.downloadFileName,
      downloadError: prev?.downloadError,
    };
  });
}

/**
 * Parse lines from pasted text, TXT, CSV, or JSON into BatchMediaEntry items
 */
function parseMediaListText(rawText: string): BatchMediaEntry[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        return arr
          .map((item, idx) => {
            if (typeof item === 'string') return parseSingleLine(item, idx);
            if (item && typeof item === 'object') {
              const title = String(
                item.title || item.name || item.anime || item.url || ''
              ).trim();
              if (!title) return null;
              const code = String(item.code || item.mediaCode || '').trim();
              const epRange = String(
                item.episodes || item.episode || item.range || ''
              ).trim();
              const src = String(item.source || '').replace(/^@/, '').trim();
              const combined = [title, epRange, src ? `@${src}` : '']
                .filter(Boolean)
                .join(' | ');
              const entry = parseSingleLine(combined, idx);
              if (entry && code) {
                entry.mediaCode = code;
              }
              return entry;
            }
            return null;
          })
          .filter((x): x is BatchMediaEntry => x !== null);
      }
    } catch {
      // Fall through to line-by-line parser
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  const filteredLines = lines.filter((line, idx) => {
    if (idx === 0 && /^(code|媒资编码|片名|标题|影视名称|title|name)[,\t|]/i.test(line)) {
      return false;
    }
    return true;
  });

  return filteredLines
    .map((line, idx) => parseSingleLine(line, idx))
    .filter((x): x is BatchMediaEntry => x !== null);
}

function parseSingleLine(line: string, idx: number): BatchMediaEntry | null {
  const clean = line.trim();
  if (!clean) return null;

  if (/^https?:\/\//i.test(clean)) {
    const parts = clean.split(/[|\t]/).map((p) => p.trim());
    const urlPart = parts[0];
    const sourceMatch = clean.match(/@([a-zA-Z0-9_-]+)/);
    return {
      id: `batch-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      rawInput: clean,
      queryTitle: urlPart,
      mode: 'url',
      episodeFilter: '',
      explicitSource: sourceMatch ? sourceMatch[1] : undefined,
      selected: true,
      status: 'idle',
      candidates: [],
      resolvedEpisodes: [],
      downloadedCount: 0,
      totalToDownload: 0,
      urlDownloadStatus: 'pending',
    };
  }

  const sourceMatch = clean.match(/@([a-zA-Z0-9_-]+)/);
  const explicitSource = sourceMatch ? sourceMatch[1] : undefined;
  const withoutSource = clean.replace(/\s*@[a-zA-Z0-9_-]+/g, '').trim();

  const columns = withoutSource
    .split(/[|\t,，]/)
    .map((c) => c.trim())
    .filter(Boolean);

  let queryTitle = columns[0] || withoutSource;
  let episodeFilter = columns[1] || '';

  if (!episodeFilter) {
    const trailingRange = queryTitle.match(/\s+(\d+\s*[-~]\s*\d+)$/);
    if (trailingRange) {
      episodeFilter = trailingRange[1].replace(/\s+/g, '');
      queryTitle = queryTitle.slice(0, trailingRange.index).trim();
    }
  }

  const isFileOrSpecificEp =
    VIDEO_EXT_RE.test(queryTitle) || SEASON_EP_RE.test(queryTitle);

  return {
    id: `batch-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
    rawInput: clean,
    queryTitle,
    mode: isFileOrSpecificEp ? 'match' : 'search',
    episodeFilter,
    explicitSource,
    selected: true,
    status: 'idle',
    candidates: [],
    resolvedEpisodes: [],
    downloadedCount: 0,
    totalToDownload: 0,
  };
}

export const BatchImportView: React.FC<BatchImportViewProps> = ({
  profile,
  settings,
  onUpdateSettings,
  onOpenSettings,
  onSendBatchToCleaner,
  onActiveStatusChange,
  onAddDownloadLog,
  onUpdateDownloadLog,
  onNotify,
}) => {
  const [importText, setImportText] = useState('');
  const [entries, setEntries] = useState<BatchMediaEntry[]>([]);
  const [sourceFileName, setSourceFileName] = useState<string | undefined>(undefined);
  const [running, setRunning] = useState<'idle' | 'resolving' | 'downloading'>('idle');
  const [pausing, setPausing] = useState(false);
  const [showPriorityDrawer, setShowPriorityDrawer] = useState(false);
  const [expandedEntryIds, setExpandedEntryIds] = useState<Record<string, boolean>>({});
  const [loadingMoreForId, setLoadingMoreForId] = useState<string | null>(null);
  const [switchingEpKey, setSwitchingEpKey] = useState<string | null>(null);

  // Inline single-entry title & platform edit state (for failed/custom re-search)
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [editingExplicitSource, setEditingExplicitSource] = useState('');
  const [retryingEntryId, setRetryingEntryId] = useState<string | null>(null);

  // Excel Column Mapping Modal State
  const [pendingWorkbook, setPendingWorkbook] = useState<ParsedExcelWorkbook | null>(null);
  const [selectedSheetIdx, setSelectedSheetIdx] = useState(0);
  const [excelMapping, setExcelMapping] = useState<ExcelColumnMapping>({
    codeCol: -1,
    titleCol: 0,
    episodeCol: -1,
    sourceCol: -1,
    durationCol: -1,
    groupByTitle: true,
  });
  const [durationDrafts, setDurationDrafts] = useState<Record<string, string>>({});

  // Downloaded payloads metadata (stored in IndexedDB so refresh preserves full downloadable/cleanable files)
  const [downloadedPayloadCount, setDownloadedPayloadCount] = useState(0);
  const [cleanPromptModal, setCleanPromptModal] = useState<{
    downloadedCount: number;
    codedCount: number;
    zipName?: string;
  } | null>(null);
  const [sendingToCleaner, setSendingToCleaner] = useState(false);
  const [validationAlert, setValidationAlert] = useState<{
    title: string;
    errors: string[];
  } | null>(null);

  const pauseRequestedRef = useRef(false);
  const hydratedRef = useRef(false);
  const entriesRef = useRef<BatchMediaEntry[]>(entries);
  entriesRef.current = entries;

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Hydrate manifest + downloaded payload count from IndexedDB on initial mount
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      loadPersistedBatchManifest(),
      loadAllDownloadedBatchPayloads(),
    ]).then(([saved, payloads]) => {
      if (cancelled) return;
      hydratedRef.current = true;
      if (saved && saved.entries.length > 0) {
        setEntries((prev) => (prev.length > 0 ? prev : saved.entries));
        if (saved.sourceFileName) setSourceFileName(saved.sourceFileName);
      }
      setDownloadedPayloadCount(Object.keys(payloads).length);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-persist manifest to IndexedDB
  useEffect(() => {
    if (!hydratedRef.current) return;
    const timer = window.setTimeout(() => {
      void savePersistedBatchManifest(entries, sourceFileName);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [entries, sourceFileName]);

  // Warn before page unload if actively matching/downloading
  useEffect(() => {
    if (running === 'idle') return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [running]);

  const enabledSources = useMemo(
    () => settings.sourcePriority.filter((s) => s.enabled),
    [settings.sourcePriority]
  );

  const selectedEntries = useMemo(
    () => entries.filter((e) => e.selected),
    [entries]
  );

  const stats = useMemo(() => {
    let resolvedEntriesCount = 0;
    let pendingResolveCount = 0;
    let totalEpisodes = 0;
    let downloadedEpisodes = 0;
    let pendingDownloadEpisodes = 0;
    let overriddenEpisodes = 0;

    for (const item of selectedEntries) {
      if (item.status === 'idle' || item.status === 'error') {
        pendingResolveCount++;
      } else if (item.status === 'resolved' || item.status === 'done' || item.status === 'downloading') {
        resolvedEntriesCount++;
      }

      if (item.mode === 'url') {
        if (item.status === 'resolved' || item.status === 'done' || item.status === 'downloading') {
          totalEpisodes++;
          if (item.urlDownloadStatus === 'done') downloadedEpisodes++;
          else pendingDownloadEpisodes++;
        }
      } else {
        totalEpisodes += item.resolvedEpisodes.length;
        for (const ep of item.resolvedEpisodes) {
          if (ep.downloadStatus === 'done') downloadedEpisodes++;
          else pendingDownloadEpisodes++;
          if (ep.overrideAnimeId || ep.overrideEpisodeId) overriddenEpisodes++;
        }
      }
    }

    return {
      resolvedEntriesCount,
      pendingResolveCount,
      totalEpisodes,
      downloadedEpisodes,
      pendingDownloadEpisodes,
      overriddenEpisodes,
    };
  }, [selectedEntries]);

  // Report live sidebar status badge to App.tsx
  useEffect(() => {
    if (!onActiveStatusChange) return;
    if (running === 'resolving') {
      onActiveStatusChange({
        label: `匹配 ${stats.resolvedEntriesCount}/${selectedEntries.length}`,
        running: true,
      });
    } else if (running === 'downloading') {
      onActiveStatusChange({
        label: `下载 ${stats.downloadedEpisodes}/${stats.totalEpisodes}`,
        running: true,
      });
    } else if (entries.length > 0) {
      onActiveStatusChange({
        label: `清单 ${entries.length}`,
        running: false,
      });
    } else {
      onActiveStatusChange(null);
    }
  }, [
    running,
    stats.resolvedEntriesCount,
    stats.downloadedEpisodes,
    stats.totalEpisodes,
    selectedEntries.length,
    entries.length,
    onActiveStatusChange,
  ]);

  const updateEntry = (
    id: string,
    updater: Partial<BatchMediaEntry> | ((prev: BatchMediaEntry) => BatchMediaEntry)
  ) => {
    setEntries((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        return typeof updater === 'function' ? updater(item) : { ...item, ...updater };
      })
    );
  };

  const handleImportText = () => {
    const parsed = parseMediaListText(importText);
    if (parsed.length === 0) {
      onNotify('未解析到有效影视名称，请检查输入格式', 'error');
      return;
    }
    setEntries((prev) => [...prev, ...parsed]);
    setImportText('');
    onNotify(`已导入 ${parsed.length} 项影视名单`, 'success');
  };

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    let totalAdded = 0;
    const allNew: BatchMediaEntry[] = [];

    for (const file of Array.from(files)) {
      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      if (ext === 'xlsx' || ext === 'xls') {
        try {
          const wb = await parseExcelFile(file);
          if (wb.sheets.length === 0) {
            onNotify(`Excel 文件「${file.name}」未读取到有效数据行`, 'error');
            continue;
          }
          setPendingWorkbook(wb);
          setSelectedSheetIdx(0);
          setExcelMapping(autoDetectExcelMapping(wb.sheets[0].headers));
          return; // Open column mapping confirmation dialog
        } catch (err) {
          onNotify(
            `解析 Excel 失败：${err instanceof Error ? err.message : '文件格式异常'}`,
            'error'
          );
          continue;
        }
      }

      if (ext === 'csv') {
        // Also support column mapping if CSV has a code column header
        try {
          const wb = await parseExcelFile(file);
          if (wb.sheets.length > 0) {
            const detected = autoDetectExcelMapping(wb.sheets[0].headers);
            if (detected.codeCol >= 0) {
              setPendingWorkbook(wb);
              setSelectedSheetIdx(0);
              setExcelMapping(detected);
              return;
            }
          }
        } catch {
          // fall back to plain text parser
        }
      }

      const text = await file.text();
      const parsed = parseMediaListText(text);
      allNew.push(...parsed);
      totalAdded += parsed.length;
    }

    if (totalAdded > 0) {
      setEntries((prev) => [...prev, ...allNew]);
      onNotify(`从文件导入了 ${totalAdded} 项影视名单`, 'success');
    } else {
      onNotify('文件中未找到有效条目（支持 Excel .xlsx/.xls / CSV / TXT / JSON）', 'error');
    }
  };

  const handleConfirmExcelImport = () => {
    if (!pendingWorkbook) return;
    const sheet = pendingWorkbook.sheets[selectedSheetIdx];
    if (!sheet) return;
    const built = buildBatchEntriesFromExcel(sheet, excelMapping);
    if (built.length === 0) {
      onNotify('当前列映射未解析到有效片名，请检查「片名栏」设置', 'error');
      return;
    }
    setEntries((prev) => [...prev, ...built]);
    setSourceFileName(pendingWorkbook.fileName);
    setPendingWorkbook(null);
    onNotify(
      `已从「${pendingWorkbook.fileName}」导入 ${built.length} 项 IPTV 媒资清单（已自动保存断点）`,
      'success'
    );
  };

  const handleDownloadExcelTemplate = () => {
    const blob = createIptvExcelTemplateBlob();
    triggerBrowserDownload(
      blob,
      'DanmuBox_IPTV媒资清单模板.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    onNotify('已下载 Excel 媒资清单模板 (.xlsx)', 'info');
  };

  const handleDownloadCsvTemplate = () => {
    const csv = [
      'code,片名,集数,指定平台(可选)',
      'IPTV_2025_000101,庆余年 第二季,1,腾讯视频',
      'IPTV_2025_000102,庆余年 第二季,2,腾讯视频',
      'IPTV_2025_000201,葬送的芙莉莲,1-5,',
    ].join('\r\n');
    triggerBrowserDownload(
      '\uFEFF' + csv,
      'DanmuBox_IPTV媒资清单模板.csv',
      'text/csv;charset=utf-8'
    );
    onNotify('已下载 CSV 清单模板', 'info');
  };

  const moveSourcePriority = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= settings.sourcePriority.length) return;
    const next = [...settings.sourcePriority];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    onUpdateSettings({ sourcePriority: next });
  };

  const toggleSourceEnabled = (id: string) => {
    onUpdateSettings({
      sourcePriority: settings.sourcePriority.map((s) =>
        s.id === id ? { ...s, enabled: !s.enabled } : s
      ),
    });
  };

  /**
   * Resolve a single entry against danmu_api using the configured sourcePriority
   */
  const resolveSingleEntry = async (
    entry: BatchMediaEntry
  ): Promise<BatchMediaEntry> => {
    updateEntry(entry.id, { status: 'resolving', error: undefined });

    try {
      if (entry.mode === 'url') {
        const updated: BatchMediaEntry = {
          ...entry,
          status: entry.urlDownloadStatus === 'done' ? 'done' : 'resolved',
          matchedSource: entry.explicitSource || '直链',
          totalToDownload: 1,
        };
        updateEntry(entry.id, updated);
        return updated;
      }

      if (entry.mode === 'match') {
        const tryPlatforms: Array<string | undefined> = entry.explicitSource
          ? [entry.explicitSource]
          : settings.sourcePriorityMode === 'sequential' && enabledSources.length > 0
            ? [...enabledSources.map((s) => s.id), undefined]
            : [undefined];

        let bestMatches: BatchCandidateAnime[] = [];
        let matchedSourceLabel = '';

        for (const platform of tryPlatforms) {
          if (pauseRequestedRef.current) break;
          const fileNamePayload = platform
            ? `${entry.queryTitle} @${platform}`
            : entry.queryTitle;
          try {
            const { result } = await matchVideoFile(profile, {
              fileName: fileNamePayload,
            });
            if (result.matches.length > 0) {
              const grouped = new Map<number, BatchCandidateAnime>();
              for (const m of result.matches) {
                const detected = detectItemSource(m, settings.sourcePriority);
                const srcLabel =
                  platform || detected?.label || m.typeDescription || '默认源';
                const existing = grouped.get(m.animeId);
                const ep: EpisodeItem = {
                  episodeId: m.episodeId,
                  episodeTitle: m.episodeTitle,
                };
                if (existing) {
                  existing.episodes?.push(ep);
                  existing.episodeCount = existing.episodes?.length || 0;
                } else {
                  grouped.set(m.animeId, {
                    animeId: m.animeId,
                    animeTitle: m.animeTitle,
                    sourceHint: srcLabel,
                    episodeCount: 1,
                    episodes: [ep],
                  });
                }
              }
              bestMatches = Array.from(grouped.values());
              matchedSourceLabel =
                bestMatches[0]?.sourceHint || platform || '自动匹配';
              break;
            }
          } catch {
            // Try next platform
          }
        }

        if (bestMatches.length === 0) {
          throw new Error('未匹配到对应剧集');
        }

        const primary = bestMatches[0];
        const eps = decorateResolvedEpisodes(primary.episodes || [], entry);
        const updated: BatchMediaEntry = {
          ...entry,
          status: 'resolved',
          candidates: bestMatches,
          selectedCandidateId: primary.animeId,
          matchedSource: matchedSourceLabel,
          resolvedEpisodes: eps,
          downloadedCount: eps.filter((e) => e.downloadStatus === 'done').length,
          totalToDownload: eps.length,
        };
        updateEntry(entry.id, updated);
        return updated;
      }

      // Mode 3: Anime Search (/api/v2/search/anime -> /api/v2/bangumi/:animeId)
      let rawCandidates: BatchCandidateAnime[] = [];

      if (entry.explicitSource) {
        const res = await searchAnime(
          profile,
          `${entry.queryTitle} @${entry.explicitSource}`
        );
        rawCandidates = res.animes.map((a) => ({
          animeId: a.animeId,
          animeTitle: a.animeTitle,
          sourceHint:
            detectItemSource(a, settings.sourcePriority)?.label ||
            entry.explicitSource ||
            '指定源',
          episodeCount: a.episodeCount || 0,
        }));
      } else if (
        settings.sourcePriorityMode === 'sequential' &&
        enabledSources.length > 0
      ) {
        for (const src of enabledSources) {
          if (pauseRequestedRef.current) break;
          try {
            const res = await searchAnime(
              profile,
              `${entry.queryTitle} ${src.tag}`
            );
            if (res.animes.length > 0) {
              rawCandidates = res.animes.map((a) => ({
                animeId: a.animeId,
                animeTitle: a.animeTitle,
                sourceHint: src.label,
                episodeCount: a.episodeCount || 0,
              }));
              break;
            }
          } catch {
            // continue
          }
        }
        if (rawCandidates.length === 0 && !pauseRequestedRef.current) {
          const res = await searchAnime(profile, entry.queryTitle);
          const sorted = sortAnimesBySourcePriority(
            res.animes,
            settings.sourcePriority,
            false
          );
          rawCandidates = sorted.map((a) => ({
            animeId: a.animeId,
            animeTitle: a.animeTitle,
            sourceHint:
              detectItemSource(a, settings.sourcePriority)?.label || '聚合源',
            episodeCount: a.episodeCount || 0,
          }));
        }
      } else {
        const res = await searchAnime(profile, entry.queryTitle);
        const sorted = sortAnimesBySourcePriority(
          res.animes,
          settings.sourcePriority,
          false
        );
        rawCandidates = sorted.map((a) => ({
          animeId: a.animeId,
          animeTitle: a.animeTitle,
          sourceHint:
            detectItemSource(a, settings.sourcePriority)?.label || '聚合源',
          episodeCount: a.episodeCount || 0,
        }));
      }

      if (rawCandidates.length === 0) {
        throw new Error('未搜索到相关影视作品');
      }

      const best = rawCandidates[0];
      const { bangumi } = await getBangumiDetail(profile, best.animeId);
      const filteredEps = filterEpisodesByRange(
        bangumi.episodes,
        entry.episodeFilter
      );
      const decoratedEps = decorateResolvedEpisodes(filteredEps, entry);

      const updated: BatchMediaEntry = {
        ...entry,
        status: 'resolved',
        candidates: rawCandidates.map((c) =>
          c.animeId === best.animeId
            ? { ...c, episodeCount: bangumi.episodes.length, episodes: bangumi.episodes }
            : c
        ),
        selectedCandidateId: best.animeId,
        matchedSource: best.sourceHint,
        resolvedEpisodes: decoratedEps,
        downloadedCount: 0,
        totalToDownload: decoratedEps.length,
      };
      updateEntry(entry.id, updated);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : '匹配解析失败';
      const failed: BatchMediaEntry = {
        ...entry,
        status: 'error',
        error: message,
      };
      updateEntry(entry.id, failed);
      return failed;
    }
  };

  /**
   * Open inline title & platform editor for a single entry
   */
  const handleStartEditEntry = (entry: BatchMediaEntry) => {
    setEditingEntryId(entry.id);
    setEditingTitle(entry.queryTitle);
    setEditingExplicitSource(entry.explicitSource || '');
  };

  /**
   * Re-search a single entry immediately (optionally with an updated title and/or cleared/changed platform)
   */
  const handleResearchSingleEntry = async (
    entry: BatchMediaEntry,
    overrides?: {
      queryTitle?: string;
      explicitSource?: string | undefined;
    }
  ) => {
    const nextTitle = (overrides?.queryTitle ?? entry.queryTitle).trim();
    if (!nextTitle) {
      onNotify('片名不能为空，请输入有效的搜索片名', 'error');
      return;
    }

    const hasExplicitOverride = overrides !== undefined && 'explicitSource' in overrides;
    const rawSource = hasExplicitOverride ? overrides.explicitSource : entry.explicitSource;
    const nextExplicitSource = rawSource
      ? rawSource.trim().replace(/^@/, '') || undefined
      : undefined;

    const nextMode: BatchMediaEntry['mode'] = /^https?:\/\//i.test(nextTitle)
      ? 'url'
      : VIDEO_EXT_RE.test(nextTitle) || SEASON_EP_RE.test(nextTitle)
        ? 'match'
        : 'search';

    const changedQuery =
      nextTitle !== entry.queryTitle ||
      nextExplicitSource !== entry.explicitSource ||
      nextMode !== entry.mode;

    if (changedQuery) {
      await deleteDownloadedPayloadsByEntry(entry.id);
      const allPayloads = await loadAllDownloadedBatchPayloads();
      setDownloadedPayloadCount(Object.keys(allPayloads).length);
    }

    const preparedEntry: BatchMediaEntry = {
      ...entry,
      queryTitle: nextTitle,
      explicitSource: nextExplicitSource,
      mode: nextMode,
      status: 'idle',
      error: undefined,
      candidates: [],
      selectedCandidateId: undefined,
      matchedSource: undefined,
      resolvedEpisodes: [],
      downloadedCount: 0,
      totalToDownload: 0,
      urlDownloadStatus: nextMode === 'url' ? 'pending' : entry.urlDownloadStatus,
    };

    if (editingEntryId === entry.id) {
      setEditingEntryId(null);
    }

    // Ensure any previous batch pause flag does not abort a standalone single-entry search
    pauseRequestedRef.current = false;
    setRetryingEntryId(entry.id);
    updateEntry(entry.id, preparedEntry);

    try {
      const result = await resolveSingleEntry(preparedEntry);
      if (result.status === 'resolved' || result.status === 'done') {
        const picked = result.candidates.find((c) => c.animeId === result.selectedCandidateId);
        onNotify(
          `「${nextTitle}」重新搜索成功：已匹配 [${result.matchedSource || '默认源'}] ${
            picked?.animeTitle || nextTitle
          }${result.totalToDownload > 0 ? `（${result.totalToDownload} 集）` : ''}`,
          'success'
        );
      } else {
        onNotify(
          `「${nextTitle}」${nextExplicitSource ? `（@${nextExplicitSource}）` : ''}仍未搜索到相关影视：${
            result.error || '请尝试简化片名或去除指定平台'
          }`,
          'error'
        );
      }
    } finally {
      setRetryingEntryId((curr) => (curr === entry.id ? null : curr));
    }
  };

  /**
   * Fetch all available platform versions for a series so user can override any episode to another platform
   */
  const handleLoadAllPlatformCandidates = async (entry: BatchMediaEntry) => {
    setLoadingMoreForId(entry.id);
    try {
      const res = await searchAnime(profile, entry.queryTitle);
      const sorted = sortAnimesBySourcePriority(
        res.animes,
        settings.sourcePriority,
        false
      );
      const existingById = new Map(entry.candidates.map((c) => [c.animeId, c]));
      const merged: BatchCandidateAnime[] = [...entry.candidates];
      let addedCount = 0;

      for (const a of sorted) {
        if (!existingById.has(a.animeId)) {
          merged.push({
            animeId: a.animeId,
            animeTitle: a.animeTitle,
            sourceHint:
              detectItemSource(a, settings.sourcePriority)?.label || '聚合源',
            episodeCount: a.episodeCount || 0,
          });
          addedCount++;
        }
      }

      updateEntry(entry.id, { candidates: merged });
      onNotify(
        addedCount > 0
          ? `已为「${entry.queryTitle}」补充检索到 ${addedCount} 个其他平台候选源`
          : `「${entry.queryTitle}」当前已列出全部可用平台候选源`,
        'info'
      );
    } catch (err) {
      onNotify(
        `检索其他平台失败：${err instanceof Error ? err.message : '请求异常'}`,
        'error'
      );
    } finally {
      setLoadingMoreForId(null);
    }
  };

  /**
   * Switch series-level primary platform candidate
   */
  const handleSwitchCandidate = async (
    entry: BatchMediaEntry,
    newAnimeId: number
  ) => {
    const cand = entry.candidates.find((c) => c.animeId === newAnimeId);
    if (!cand) return;
    updateEntry(entry.id, {
      status: 'resolving',
      selectedCandidateId: newAnimeId,
      matchedSource: cand.sourceHint,
    });

    try {
      let fullEps = cand.episodes;
      if (!fullEps || fullEps.length === 0) {
        const { bangumi } = await getBangumiDetail(profile, newAnimeId);
        fullEps = bangumi.episodes;
      }
      const filtered = filterEpisodesByRange(fullEps, entry.episodeFilter);
      const decorated = decorateResolvedEpisodes(filtered, entry);
      await deleteDownloadedPayloadsByEntry(entry.id);
      const allPayloads = await loadAllDownloadedBatchPayloads();
      setDownloadedPayloadCount(Object.keys(allPayloads).length);

      updateEntry(entry.id, (prev) => ({
        ...prev,
        status: 'resolved',
        candidates: prev.candidates.map((c) =>
          c.animeId === newAnimeId
            ? { ...c, episodeCount: fullEps!.length, episodes: fullEps }
            : c
        ),
        resolvedEpisodes: decorated,
        downloadedCount: 0,
        totalToDownload: decorated.length,
        error: undefined,
      }));
    } catch (err) {
      updateEntry(entry.id, {
        status: 'error',
        error: err instanceof Error ? err.message : '切换源失败',
      });
    }
  };

  /**
   * Override a SINGLE episode's danmaku source platform (and auto-align its episodeId on that platform)
   */
  const handleOverrideEpisodeCandidate = async (
    entry: BatchMediaEntry,
    epIndex: number,
    targetAnimeIdStr: string
  ) => {
    const ep = entry.resolvedEpisodes[epIndex];
    if (!ep) return;
    const epKey = `${entry.id}::${epIndex}`;

    // Reset back to series default
    if (!targetAnimeIdStr || Number(targetAnimeIdStr) === entry.selectedCandidateId) {
      await deleteDownloadedPayloadByKey(buildDownloadedPayloadKey(entry.id, epIndex));
      const allPayloads = await loadAllDownloadedBatchPayloads();
      setDownloadedPayloadCount(Object.keys(allPayloads).length);
      updateEntry(entry.id, (prev) => {
        const nextEps = prev.resolvedEpisodes.map((item, i) =>
          i === epIndex
            ? {
                ...item,
                overrideAnimeId: undefined,
                overrideAnimeTitle: undefined,
                overrideSourceHint: undefined,
                overrideEpisodeId: undefined,
                overrideEpisodeTitle: undefined,
                downloadStatus: 'pending' as const,
                downloadError: undefined,
              }
            : item
        );
        const doneCount = nextEps.filter((e) => e.downloadStatus === 'done').length;
        return {
          ...prev,
          status: doneCount >= nextEps.length && nextEps.length > 0 ? 'done' : 'resolved',
          resolvedEpisodes: nextEps,
          downloadedCount: doneCount,
        };
      });
      return;
    }

    const targetAnimeId = Number(targetAnimeIdStr);
    const targetCand = entry.candidates.find((c) => c.animeId === targetAnimeId);
    if (!targetCand) return;

    setSwitchingEpKey(epKey);
    try {
      let candEpisodes = targetCand.episodes;
      if (!candEpisodes || candEpisodes.length === 0) {
        const { bangumi } = await getBangumiDetail(profile, targetAnimeId);
        candEpisodes = bangumi.episodes;
      }

      if (!candEpisodes || candEpisodes.length === 0) {
        throw new Error(`目标平台「${targetCand.sourceHint}」未返回剧集列表`);
      }

      // Align by episode number first, then by same array index, else first episode
      const desiredEpNum = extractEpisodeNumber(ep, epIndex + 1);
      const matchedTargetEp =
        candEpisodes.find((ce, cIdx) => extractEpisodeNumber(ce, cIdx + 1) === desiredEpNum) ||
        candEpisodes[Math.min(epIndex, candEpisodes.length - 1)] ||
        candEpisodes[0];

      await deleteDownloadedPayloadByKey(buildDownloadedPayloadKey(entry.id, epIndex));
      const allPayloads = await loadAllDownloadedBatchPayloads();
      setDownloadedPayloadCount(Object.keys(allPayloads).length);

      updateEntry(entry.id, (prev) => {
        const nextCandidates = prev.candidates.map((c) =>
          c.animeId === targetAnimeId
            ? { ...c, episodeCount: candEpisodes!.length, episodes: candEpisodes }
            : c
        );
        const nextEps = prev.resolvedEpisodes.map((item, i) =>
          i === epIndex
            ? {
                ...item,
                overrideAnimeId: targetCand.animeId,
                overrideAnimeTitle: targetCand.animeTitle,
                overrideSourceHint: targetCand.sourceHint,
                overrideEpisodeId: matchedTargetEp.episodeId,
                overrideEpisodeTitle: matchedTargetEp.episodeTitle,
                downloadStatus: 'pending' as const,
                downloadError: undefined,
              }
            : item
        );
        const doneCount = nextEps.filter((e) => e.downloadStatus === 'done').length;
        return {
          ...prev,
          status: doneCount >= nextEps.length && nextEps.length > 0 ? 'done' : 'resolved',
          candidates: nextCandidates,
          resolvedEpisodes: nextEps,
          downloadedCount: doneCount,
        };
      });

      onNotify(
        `已将「${ep.episodeTitle}」单集切换至 ${targetCand.sourceHint}（${matchedTargetEp.episodeTitle}）`,
        'success'
      );
    } catch (err) {
      onNotify(
        `单集切换弹幕源失败：${err instanceof Error ? err.message : '请求异常'}`,
        'error'
      );
    } finally {
      setSwitchingEpKey(null);
    }
  };

  /**
   * Fine-tune which exact episode from the overridden platform maps to this episode
   */
  const handleSelectOverrideEpisode = async (
    entry: BatchMediaEntry,
    epIndex: number,
    newOverrideEpisodeId: number
  ) => {
    const ep = entry.resolvedEpisodes[epIndex];
    if (!ep?.overrideAnimeId) return;
    const cand = entry.candidates.find((c) => c.animeId === ep.overrideAnimeId);
    const targetEp = cand?.episodes?.find((e) => e.episodeId === newOverrideEpisodeId);
    if (!targetEp) return;

    await deleteDownloadedPayloadByKey(buildDownloadedPayloadKey(entry.id, epIndex));
    const allPayloads = await loadAllDownloadedBatchPayloads();
    setDownloadedPayloadCount(Object.keys(allPayloads).length);

    updateEntry(entry.id, (prev) => {
      const nextEps = prev.resolvedEpisodes.map((item, i) =>
        i === epIndex
          ? {
              ...item,
              overrideEpisodeId: targetEp.episodeId,
              overrideEpisodeTitle: targetEp.episodeTitle,
              downloadStatus: 'pending' as const,
              downloadError: undefined,
            }
          : item
      );
      const doneCount = nextEps.filter((e) => e.downloadStatus === 'done').length;
      return {
        ...prev,
        status: doneCount >= nextEps.length && nextEps.length > 0 ? 'done' : 'resolved',
        resolvedEpisodes: nextEps,
        downloadedCount: doneCount,
      };
    });
  };

  /**
   * Batch resolve selected entries (checkpoint-aware: skips already resolved/done unless forceAll=true)
   */
  const handleBatchResolve = async (forceAll = false): Promise<BatchMediaEntry[]> => {
    const targets = entriesRef.current.filter(
      (e) =>
        e.selected &&
        (forceAll || e.status === 'idle' || e.status === 'error')
    );
    if (targets.length === 0) {
      onNotify(
        forceAll
          ? '请先勾选需要匹配的影视条目'
          : '所有勾选项均已完成匹配，可直接核对平台并点击「确认批量下载」',
        'info'
      );
      return entriesRef.current.filter((e) => e.selected);
    }

    pauseRequestedRef.current = false;
    setPausing(false);
    setRunning('resolving');
    const results: BatchMediaEntry[] = [];
    const concurrency = Math.max(1, Math.min(6, settings.batchConcurrency || 3));

    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, targets.length) },
      async () => {
        while (cursor < targets.length && !pauseRequestedRef.current) {
          const item = targets[cursor++];
          const resolved = await resolveSingleEntry(item);
          results.push(resolved);
        }
      }
    );

    await Promise.all(workers);
    setRunning('idle');
    setPausing(false);

    const okCount = results.filter((r) => r.status === 'resolved' || r.status === 'done').length;
    onNotify(
      pauseRequestedRef.current
        ? `已暂停批量匹配（本轮完成 ${okCount}/${targets.length} 项，已自动保存断点）`
        : `批量匹配完成：成功 ${okCount}/${targets.length} 项，请核对平台版本（可展开修改单集源）后下载`,
      okCount > 0 ? 'success' : 'error'
    );
    return results;
  };

  /**
   * Batch download selected resolved entries with per-episode checkpointing & Pause/Resume
   */
  const handleBatchDownload = async (forceRedownload = false) => {
    const ready = entriesRef.current.filter(
      (e) =>
        e.selected &&
        (e.status === 'resolved' || e.status === 'done') &&
        (e.mode === 'url' || e.resolvedEpisodes.length > 0)
    );

    if (ready.length === 0) {
      onNotify('请先执行「1. 批量搜索匹配」，确认已有匹配剧集后再下载', 'error');
      return;
    }

    pauseRequestedRef.current = false;
    setPausing(false);
    setRunning('downloading');

    const format = settings.defaultFormat;
    const meta = getFormatMeta(format);
    const downloadConcurrency =
      settings.batchDownloadParallel !== false
        ? Math.max(1, Math.min(6, Number(settings.batchDownloadConcurrency) || 3))
        : 1;
    let newlyDownloadedCount = 0;
    let failedCount = 0;

    type DownloadTask =
      | { kind: 'url'; entryId: string }
      | { kind: 'episode'; entryId: string; epIndex: number };

    const tasks: DownloadTask[] = [];
    const activeEntryIds = new Set<string>();

    for (const entrySnapshot of ready) {
      const entry =
        entriesRef.current.find((e) => e.id === entrySnapshot.id) || entrySnapshot;
      if (entry.mode === 'url') {
        if (!forceRedownload && entry.urlDownloadStatus === 'done') continue;
        tasks.push({ kind: 'url', entryId: entry.id });
        activeEntryIds.add(entry.id);
      } else {
        let hasPending = false;
        for (let i = 0; i < entry.resolvedEpisodes.length; i++) {
          const ep = entry.resolvedEpisodes[i];
          if (!ep) continue;
          if (!forceRedownload && ep.downloadStatus === 'done') continue;
          tasks.push({ kind: 'episode', entryId: entry.id, epIndex: i });
          hasPending = true;
        }
        if (hasPending) {
          activeEntryIds.add(entry.id);
        } else {
          updateEntry(entry.id, {
            status: 'done',
            downloadedCount: entry.resolvedEpisodes.length,
          });
        }
      }
    }

    for (const entryId of activeEntryIds) {
      updateEntry(entryId, {
        status: 'downloading',
        error: undefined,
      });
    }

    const executeDownloadTask = async (task: DownloadTask) => {
      if (pauseRequestedRef.current) return;
      const latestEntry = entriesRef.current.find((e) => e.id === task.entryId);
      if (!latestEntry) return;
      const selectedCand = latestEntry.candidates.find(
        (c) => c.animeId === latestEntry.selectedCandidateId
      );
      const animeName = selectedCand?.animeTitle || latestEntry.queryTitle;

      if (task.kind === 'url') {
        updateEntry(latestEntry.id, {
          status: 'downloading',
          urlDownloadStatus: 'downloading',
          error: undefined,
        });
        const fileName = `${sanitizeFileName(latestEntry.queryTitle.slice(0, 60))}.${meta.extension}`;
        const logId = onAddDownloadLog({
          title: latestEntry.queryTitle,
          fileName,
          format,
          status: 'downloading',
        });
        try {
          const itemCode = latestEntry.fromExcel ? (latestEntry.mediaCode || '').trim() : '';
          const res = await fetchCommentByUrl(profile, {
            endpoint: 'comment',
            url: latestEntry.queryTitle,
            source: latestEntry.explicitSource,
            format,
            duration: settings.includeDurationParam,
            assConfig: settings.assConfig,
            iptvConfig: settings.iptvConfig,
            iptvMeta: {
              code: itemCode || undefined,
              title: latestEntry.queryTitle,
              episode: '直链剧集',
              stem: fileName.replace(/\.[^/.]+$/, ''),
              keyword: latestEntry.queryTitle,
              source: formatProvenanceSource(profile, latestEntry.matchedSource),
            },
          });

          if (!settings.batchAsZip) {
            triggerBrowserDownload(res.content, fileName, res.mimeType);
          }

          if (typeof res.content === 'string') {
            const parsed = parseDanmuText(res.rawText || res.content);
            const payload: DanmuInspectionPayload = {
              title: latestEntry.queryTitle,
              subtitle: '直链剧集',
              sourceLabel: formatProvenanceSource(profile, latestEntry.matchedSource),
              keyword: latestEntry.queryTitle,
              videoDuration: res.videoDuration,
              iptvDurationSec: latestEntry.iptvDurationSec,
              rawText: res.rawText || res.content,
              rawFormat: format,
              items: parsed.items,
              iptvMeta: res.iptvMeta || parsed.iptvMeta,
            };
            await saveDownloadedBatchPayload({
              key: buildDownloadedPayloadKey(latestEntry.id, 'url'),
              entryId: latestEntry.id,
              fileName,
              mimeType: res.mimeType,
              rawContent: res.content,
              payload,
              downloadedAt: Date.now(),
            });
          }

          onUpdateDownloadLog(logId, {
            status: 'done',
            count: res.count,
            sizeBytes:
              res.content instanceof Blob
                ? res.content.size
                : new Blob([res.content]).size,
          });
          newlyDownloadedCount++;
          updateEntry(latestEntry.id, {
            status: 'done',
            downloadedCount: 1,
            urlDownloadStatus: 'done',
            urlDownloadFileName: fileName,
          });
        } catch (err) {
          failedCount++;
          const msg = err instanceof Error ? err.message : '直链抓取失败';
          onUpdateDownloadLog(logId, { status: 'error', error: msg });
          updateEntry(latestEntry.id, {
            status: 'error',
            urlDownloadStatus: 'error',
            error: msg,
          });
        }
        return;
      }

      const i = task.epIndex;
      const ep = latestEntry.resolvedEpisodes[i];
      if (!ep) return;
      if (!forceRedownload && ep.downloadStatus === 'done') return;

      const effectiveEpisodeId = ep.overrideEpisodeId ?? ep.episodeId;
      const effectiveAnimeId = ep.overrideAnimeId ?? selectedCand?.animeId;
      const effectiveAnimeTitle = ep.overrideAnimeTitle || animeName;
      const effectiveEpTitle = ep.overrideEpisodeTitle || ep.episodeTitle;
      const effectiveSourceHint =
        ep.overrideSourceHint || selectedCand?.sourceHint || latestEntry.matchedSource;
      const effectiveCode = (
        ep.mediaCode ||
        (latestEntry.fromExcel ? latestEntry.mediaCode : '') ||
        ''
      ).trim();

      const fileName = buildExportFileName(
        settings.filenameTemplate,
        {
          anime: animeName,
          episode: ep.episodeTitle,
          index: i + 1,
          videoName: VIDEO_EXT_RE.test(latestEntry.queryTitle)
            ? latestEntry.queryTitle
            : undefined,
        },
        format
      );

      updateEntry(latestEntry.id, (prev) => ({
        ...prev,
        resolvedEpisodes: prev.resolvedEpisodes.map((item, idx) =>
          idx === i
            ? { ...item, downloadStatus: 'downloading', downloadError: undefined }
            : item
        ),
      }));

      const logId = onAddDownloadLog({
        title: `${animeName} · ${ep.episodeTitle}${effectiveCode ? ` [${effectiveCode}]` : ''}`,
        fileName,
        format,
        status: 'downloading',
      });

      try {
        const res = await fetchCommentById(profile, effectiveEpisodeId, {
          format,
          duration: settings.includeDurationParam,
          assConfig: settings.assConfig,
          iptvConfig: settings.iptvConfig,
          iptvMeta: {
            code: effectiveCode || undefined,
            title: effectiveAnimeTitle,
            episode: effectiveEpTitle,
            stem: fileName.replace(/\.[^/.]+$/, ''),
            animeId: effectiveAnimeId,
            episodeId: effectiveEpisodeId,
            keyword: latestEntry.queryTitle,
            source: formatProvenanceSource(profile, effectiveSourceHint),
          },
          title: `${animeName} - ${ep.episodeTitle}`,
        });

        if (!settings.batchAsZip) {
          triggerBrowserDownload(res.content, fileName, res.mimeType);
        }

        let parsedMaxTime: number | undefined;
        if (typeof res.content === 'string') {
          const parsed = parseDanmuText(res.rawText || res.content);
          if (parsed.items.length > 0) {
            const maxT = parsed.items.reduce(
              (acc, it) => (it.time > acc ? it.time : acc),
              0
            );
            if (maxT > 0) parsedMaxTime = Math.round(maxT);
          }
          const iptvMetaWithCode = res.iptvMeta
            ? { ...res.iptvMeta, code: effectiveCode || res.iptvMeta.code || '' }
            : parsed.iptvMeta
              ? { ...parsed.iptvMeta, code: effectiveCode || parsed.iptvMeta.code || '' }
              : effectiveCode
                ? {
                    format: 'iptv-danmu-raw/v1',
                    code: effectiveCode,
                    title: effectiveAnimeTitle,
                    episode: effectiveEpTitle,
                  }
                : undefined;

          const payload: DanmuInspectionPayload = {
            title: animeName,
            subtitle: ep.episodeTitle,
            sourceLabel: formatProvenanceSource(profile, effectiveSourceHint),
            animeId: effectiveAnimeId,
            commentId: effectiveEpisodeId,
            keyword: latestEntry.queryTitle,
            videoDuration: res.videoDuration,
            iptvDurationSec: ep.iptvDurationSec,
            rawText: res.rawText || res.content,
            rawFormat: format,
            items: parsed.items,
            iptvMeta: iptvMetaWithCode,
          };

          await saveDownloadedBatchPayload({
            key: buildDownloadedPayloadKey(latestEntry.id, i),
            entryId: latestEntry.id,
            fileName,
            mimeType: res.mimeType,
            rawContent: res.content,
            payload,
            downloadedAt: Date.now(),
          });
        }

        const netDurationSec =
          typeof res.videoDuration === 'number' && res.videoDuration > 0
            ? Math.round(res.videoDuration)
            : parsedMaxTime;

        onUpdateDownloadLog(logId, {
          status: 'done',
          count: res.count,
          sizeBytes:
            res.content instanceof Blob
              ? res.content.size
              : new Blob([res.content]).size,
        });
        newlyDownloadedCount++;

        updateEntry(latestEntry.id, (prev) => {
          const nextEps = prev.resolvedEpisodes.map((item, idx) => {
            if (idx !== i) return item;
            const baselineIptv = item.iptvDurationSec ?? ep.iptvDurationSec;
            const diag = diagnoseDurationMismatch({
              netDurationSec,
              iptvDurationSec: baselineIptv,
            });
            return {
              ...item,
              downloadStatus: 'done' as const,
              downloadCount: res.count,
              downloadFileName: fileName,
              downloadError: undefined,
              netDurationSec,
              durationStatus: diag.status,
              durationDeltaSec: diag.deltaSec,
            };
          });
          return {
            ...prev,
            resolvedEpisodes: nextEps,
            downloadedCount: nextEps.filter((e) => e.downloadStatus === 'done').length,
          };
        });
      } catch (err) {
        failedCount++;
        const msg = err instanceof Error ? err.message : '下载失败';
        onUpdateDownloadLog(logId, { status: 'error', error: msg });
        updateEntry(latestEntry.id, (prev) => ({
          ...prev,
          resolvedEpisodes: prev.resolvedEpisodes.map((item, idx) =>
            idx === i
              ? { ...item, downloadStatus: 'error', downloadError: msg }
              : item
          ),
        }));
      }
    };

    if (tasks.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(downloadConcurrency, tasks.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!pauseRequestedRef.current) {
            const idx = cursor++;
            if (idx >= tasks.length) break;
            await executeDownloadTask(tasks[idx]);
          }
        })
      );
    }

    // Finalize all touched series entry statuses based on per-episode checkpoints
    for (const entryId of activeEntryIds) {
      updateEntry(entryId, (prev) => {
        if (prev.mode === 'url') return prev;
        const doneCount = prev.resolvedEpisodes.filter((e) => e.downloadStatus === 'done').length;
        const allDone =
          prev.resolvedEpisodes.length > 0 && doneCount >= prev.resolvedEpisodes.length;
        return {
          ...prev,
          downloadedCount: doneCount,
          status: allDone ? 'done' : 'resolved',
          error:
            !pauseRequestedRef.current && doneCount === 0
              ? '该条目所有剧集下载均失败'
              : undefined,
        };
      });
    }

    const allPayloads = await loadAllDownloadedBatchPayloads();
    const selectedIdSet = new Set(ready.map((r) => r.id));
    const selectedPayloadRecords = Object.values(allPayloads).filter((rec) =>
      selectedIdSet.has(rec.entryId)
    );
    setDownloadedPayloadCount(Object.keys(allPayloads).length);

    setRunning('idle');
    setPausing(false);

    if (pauseRequestedRef.current) {
      onNotify(
        `已暂停批量下载（本轮新下载 ${newlyDownloadedCount} 集，已保存断点，点击「继续下载」可续传）`,
        'info'
      );
      return;
    }

    let generatedZipName: string | undefined;
    if (settings.batchAsZip && selectedPayloadRecords.length > 0) {
      const validationErrors: string[] = [];
      const preparedItems: Array<{
        subDir: string;
        fileName: string;
        content: string;
      }> = [];

      for (const rec of selectedPayloadRecords) {
        const parentEntry = entriesRef.current.find((e) => e.id === rec.entryId);
        const selectedCand = parentEntry?.candidates.find(
          (c) => c.animeId === parentEntry.selectedCandidateId
        );
        const folderName = sanitizeFileName(
          selectedCand?.animeTitle || parentEntry?.queryTitle || rec.payload.title
        );
        const subDir = settings.zipSubfolders && ready.length > 1 ? folderName : '';
        const relPath = subDir ? `${subDir}/${rec.fileName}` : rec.fileName;

        const isIptvJson =
          rec.payload.rawFormat === 'iptv-raw-v1' ||
          (rec.fileName.toLowerCase().endsWith('.json') &&
            rec.rawContent.includes(IPTV_DANMU_RAW_FORMAT));
        if (isIptvJson) {
          const check = validateIptvRawV1Json(rec.rawContent, {
            videoDuration: rec.payload.videoDuration,
            fileName: relPath,
          });
          if (!check.ok) {
            validationErrors.push(...check.errors);
          }
        }
        preparedItems.push({ subDir, fileName: rec.fileName, content: rec.rawContent });
      }

      if (validationErrors.length > 0) {
        setValidationAlert({
          title: `批量打包 IPTV JSON 严格校验未通过（${validationErrors.length} 处异常），已阻止导出`,
          errors: validationErrors,
        });
        onNotify(
          `批量导出校验发现 ${validationErrors.length} 处异常，已阻止生成损坏 ZIP 包`,
          'error'
        );
      } else {
        const zip = new JSZip();
        const md5Entries: Array<{ path: string; md5: string }> = [];
        for (const item of preparedItems) {
          const folder = item.subDir ? zip.folder(item.subDir) || zip : zip;
          folder.file(item.fileName, item.content);
          const relPath = item.subDir ? `${item.subDir}/${item.fileName}` : item.fileName;
          md5Entries.push({ path: relPath, md5: computeTextMd5(item.content) });
        }
        if (md5Entries.length > 0) {
          zip.file('md5sums.txt', buildMd5SumsText(md5Entries));
        }
        const blob = await zip.generateAsync({ type: 'blob' });
        const dateStamp = new Date().toISOString().slice(0, 10);
        generatedZipName = `DanmuBox_批量弹幕_${dateStamp}_${meta.extension}.zip`;
        triggerBrowserDownload(blob, generatedZipName, 'application/zip');
      }
    }

    if (selectedPayloadRecords.length > 0) {
      const codedCount = selectedPayloadRecords.filter(
        (r) => Boolean(r.payload.iptvMeta?.code?.trim())
      ).length;
      onNotify(
        generatedZipName
          ? `批量下载并打包完成：共 ${selectedPayloadRecords.length} 个弹幕文件${failedCount > 0 ? `（失败 ${failedCount} 集）` : ''}`
          : `批量下载完成：共 ${selectedPayloadRecords.length} 个弹幕文件${failedCount > 0 ? `（失败 ${failedCount} 集）` : ''}`,
        'success'
      );
      setCleanPromptModal({
        downloadedCount: selectedPayloadRecords.length,
        codedCount,
        zipName: generatedZipName,
      });
    } else if (failedCount > 0) {
      onNotify(`批量下载未成功获取任何弹幕（失败 ${failedCount} 集）`, 'error');
    }
  };

  /**
   * Push all downloaded payloads (for selected entries, or all entries if none selected) into CleanerView batch queue
   */
  const handleSendDownloadedToCleaner = async (onlySelected = true) => {
    setSendingToCleaner(true);
    try {
      const allPayloads = await loadAllDownloadedBatchPayloads();
      const selectedIds = new Set(entries.filter((e) => e.selected).map((e) => e.id));
      const orderedRecords: DownloadedBatchPayloadRecord[] = [];

      // Preserve manifest order + episode order, syncing any inline-edited iptvDurationSec
      for (const entry of entries) {
        if (onlySelected && selectedIds.size > 0 && !selectedIds.has(entry.id)) continue;
        if (entry.mode === 'url') {
          const rec = allPayloads[buildDownloadedPayloadKey(entry.id, 'url')];
          if (rec) {
            orderedRecords.push({
              ...rec,
              payload: {
                ...rec.payload,
                iptvDurationSec: entry.iptvDurationSec ?? rec.payload.iptvDurationSec,
              },
            });
          }
        } else {
          entry.resolvedEpisodes.forEach((ep, idx) => {
            const rec = allPayloads[buildDownloadedPayloadKey(entry.id, idx)];
            if (rec) {
              orderedRecords.push({
                ...rec,
                payload: {
                  ...rec.payload,
                  iptvDurationSec: ep.iptvDurationSec ?? rec.payload.iptvDurationSec,
                },
              });
            }
          });
        }
      }

      if (orderedRecords.length === 0) {
        onNotify('暂无已下载完成的弹幕文件可导入清洗', 'info');
        return;
      }

      setCleanPromptModal(null);
      onSendBatchToCleaner(
        orderedRecords.map((r) => ({
          fileName: r.fileName,
          payload: r.payload,
        }))
      );
    } finally {
      setSendingToCleaner(false);
    }
  };

  const handleExportSavedZip = async () => {
    const allPayloads = await loadAllDownloadedBatchPayloads();
    const records = Object.values(allPayloads);
    if (records.length === 0) {
      onNotify('当前没有已缓存的下载文件可打包', 'info');
      return;
    }

    const validationErrors: string[] = [];
    const preparedItems: Array<{
      subDir: string;
      fileName: string;
      content: string;
    }> = [];

    for (const rec of records) {
      const parentEntry = entries.find((e) => e.id === rec.entryId);
      const selectedCand = parentEntry?.candidates.find(
        (c) => c.animeId === parentEntry.selectedCandidateId
      );
      const folderName = sanitizeFileName(
        selectedCand?.animeTitle || parentEntry?.queryTitle || rec.payload.title
      );
      const subDir = settings.zipSubfolders ? folderName : '';
      const relPath = subDir ? `${subDir}/${rec.fileName}` : rec.fileName;

      const isIptvJson =
        rec.payload.rawFormat === 'iptv-raw-v1' ||
        (rec.fileName.toLowerCase().endsWith('.json') &&
          rec.rawContent.includes(IPTV_DANMU_RAW_FORMAT));
      if (isIptvJson) {
        const check = validateIptvRawV1Json(rec.rawContent, {
          videoDuration: rec.payload.videoDuration,
          fileName: relPath,
        });
        if (!check.ok) {
          validationErrors.push(...check.errors);
        }
      }
      preparedItems.push({ subDir, fileName: rec.fileName, content: rec.rawContent });
    }

    if (validationErrors.length > 0) {
      setValidationAlert({
        title: `批量打包 IPTV JSON 严格校验未通过（${validationErrors.length} 处异常），已阻止导出`,
        errors: validationErrors,
      });
      onNotify(
        `批量导出校验发现 ${validationErrors.length} 处异常，已阻止打包`,
        'error'
      );
      return;
    }

    const zip = new JSZip();
    const md5Entries: Array<{ path: string; md5: string }> = [];
    for (const item of preparedItems) {
      const folder = item.subDir ? zip.folder(item.subDir) || zip : zip;
      folder.file(item.fileName, item.content);
      const relPath = item.subDir ? `${item.subDir}/${item.fileName}` : item.fileName;
      md5Entries.push({ path: relPath, md5: computeTextMd5(item.content) });
    }
    if (md5Entries.length > 0) {
      zip.file('md5sums.txt', buildMd5SumsText(md5Entries));
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const dateStamp = new Date().toISOString().slice(0, 10);
    const meta = getFormatMeta(settings.defaultFormat);
    const zipName = `DanmuBox_批量弹幕_${dateStamp}_${meta.extension}.zip`;
    triggerBrowserDownload(blob, zipName, 'application/zip');
    onNotify(
      `已打包导出 ${records.length} 个已下载弹幕文件 + md5sums.txt（${zipName}）`,
      'success'
    );
  };

  const commitEpisodeIptvDuration = (entryId: string, epIdx: number, raw: string) => {
    const epKey = `${entryId}::${epIdx}`;
    setDurationDrafts((prev) => {
      if (!(epKey in prev)) return prev;
      const next = { ...prev };
      delete next[epKey];
      return next;
    });

    const trimmed = raw.trim();
    if (!trimmed) {
      updateEntry(entryId, (prev) => ({
        ...prev,
        resolvedEpisodes: prev.resolvedEpisodes.map((row, idx) => {
          if (idx !== epIdx) return row;
          const diag = diagnoseDurationMismatch({
            netDurationSec: row.netDurationSec,
            iptvDurationSec: undefined,
          });
          return {
            ...row,
            iptvDurationSec: undefined,
            durationStatus: diag.status,
            durationDeltaSec: diag.deltaSec,
          };
        }),
      }));
      return;
    }

    const parsedSec = parseDurationToSeconds(trimmed);
    if (parsedSec === null) {
      onNotify('片长格式无法识别，请输入如 45:20、1:02:10、45分20秒 或纯秒数', 'error');
      return;
    }

    updateEntry(entryId, (prev) => ({
      ...prev,
      resolvedEpisodes: prev.resolvedEpisodes.map((row, idx) => {
        if (idx !== epIdx) return row;
        const diag = diagnoseDurationMismatch({
          netDurationSec: row.netDurationSec,
          iptvDurationSec: parsedSec,
        });
        return {
          ...row,
          iptvDurationSec: parsedSec,
          durationStatus: diag.status,
          durationDeltaSec: diag.deltaSec,
        };
      }),
    }));
  };

  const anomalyRows = useMemo<AnomalyFeedbackRow[]>(() => {
    const rows: AnomalyFeedbackRow[] = [];
    for (const entry of entries) {
      const selectedCand = entry.candidates.find(
        (c) => c.animeId === entry.selectedCandidateId
      );
      const sourceText =
        selectedCand?.sourceHint || entry.matchedSource || entry.explicitSource || '—';

      if (entry.status === 'error' && entry.resolvedEpisodes.length === 0) {
        rows.push({
          mediaCode: entry.mediaCode || '',
          title: entry.queryTitle,
          episode: entry.episodeFilter || '全部',
          iptvDurationSec: entry.iptvDurationSec,
          statusLabel: '匹配失败',
          currentSource: sourceText,
          description: entry.error || '未能检索到匹配的网播剧目',
          suggestion: '核对片名/别名，或指定来源平台后重试检索',
        });
        continue;
      }

      if (
        typeof entry.expectedEpisodeCount === 'number' &&
        entry.expectedEpisodeCount > 0 &&
        entry.resolvedEpisodes.length > 0 &&
        entry.resolvedEpisodes.length !== entry.expectedEpisodeCount
      ) {
        rows.push({
          mediaCode: entry.mediaCode || '',
          title: entry.queryTitle,
          episode: `清单 ${entry.expectedEpisodeCount} 集 / 匹配 ${entry.resolvedEpisodes.length} 集`,
          iptvDurationSec: entry.iptvDurationSec,
          statusLabel: '集数不符',
          currentSource: sourceText,
          description: `清单要求 ${entry.expectedEpisodeCount} 集，当前来源仅匹配到 ${entry.resolvedEpisodes.length} 集`,
          suggestion: '核对 IPTV 清单集数或切换其他平台版本补齐分集',
        });
      }

      for (const ep of entry.resolvedEpisodes) {
        const epCode = ep.mediaCode || entry.mediaCode || '';
        const epSource = ep.overrideSourceHint || sourceText;
        if (ep.downloadStatus === 'error') {
          rows.push({
            mediaCode: epCode,
            title: entry.queryTitle,
            episode: ep.episodeTitle,
            iptvDurationSec: ep.iptvDurationSec,
            netDurationSec: ep.netDurationSec,
            deltaSec: ep.durationDeltaSec,
            statusLabel: '下载失败',
            currentSource: epSource,
            description: ep.downloadError || '单集弹幕下载失败',
            suggestion: '在分集列表中切换该集弹幕源后重试下载',
          });
        } else if (
          ep.durationStatus === 'diff' ||
          ep.durationStatus === 'version_mismatch'
        ) {
          const isSevere = ep.durationStatus === 'version_mismatch';
          rows.push({
            mediaCode: epCode,
            title: entry.queryTitle,
            episode: ep.episodeTitle,
            iptvDurationSec: ep.iptvDurationSec,
            netDurationSec: ep.netDurationSec,
            deltaSec: ep.durationDeltaSec,
            statusLabel: isSevere ? '版本不符' : '需校时',
            currentSource: epSource,
            description: `IPTV 基准片长 ${formatDurationClock(ep.iptvDurationSec)} 与网播片长 ${formatDurationClock(ep.netDurationSec)} 相差 ${formatDeltaSec(ep.durationDeltaSec)}`,
            suggestion: isSevere
              ? '时长差超过 5 分钟，疑似不同剪辑版/特别版/剧集错配，请退回媒资核对或更换来源'
              : '建议在洗前「时间轴对齐」中配置片头偏移或删减区间后再清洗',
          });
        }
      }
    }
    return rows;
  }, [entries]);

  const handleExportAnomalyXlsx = () => {
    if (anomalyRows.length === 0) {
      onNotify('当前清单没有检测到异常剧目', 'info');
      return;
    }
    const blob = serializeAnomalyFeedbackToXlsx(anomalyRows);
    const dateStamp = new Date().toISOString().slice(0, 10);
    const fileName = `异常剧目反馈表_${dateStamp}.xlsx`;
    triggerBrowserDownload(
      blob,
      fileName,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    onNotify(`已导出 ${anomalyRows.length} 条异常反馈记录（${fileName}）`, 'success');
  };

  const handleClearManifest = async () => {
    setEntries([]);
    setSourceFileName(undefined);
    setExpandedEntryIds({});
    setDurationDrafts({});
    setDownloadedPayloadCount(0);
    await clearPersistedBatchManifest();
    onNotify('已清空批量清单及本地断点缓存', 'info');
  };

  const handleRemoveEntry = async (entryId: string) => {
    setEntries((prev) => prev.filter((x) => x.id !== entryId));
    await deleteDownloadedPayloadsByEntry(entryId);
    const allPayloads = await loadAllDownloadedBatchPayloads();
    setDownloadedPayloadCount(Object.keys(allPayloads).length);
  };

  const formatMeta = getFormatMeta(settings.defaultFormat);
  const activeSheet = pendingWorkbook?.sheets[selectedSheetIdx];

  return (
    <div className="flex flex-col h-full min-h-0 relative">
      {/* Top Source Priority & Strategy Bar */}
      <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0 text-xs">
            <span className="font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0">
              弹幕来源优先级：
            </span>
            <span className="text-slate-600 dark:text-slate-400 truncate">
              {enabledSources.length > 0
                ? enabledSources
                    .slice(0, 6)
                    .map((s) => s.label)
                    .join(' > ') + (enabledSources.length > 6 ? ' ...' : '')
                : '未启用任何特定源（使用服务器默认）'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md border border-slate-200/80 dark:border-slate-700/80">
              <button
                type="button"
                onClick={() => onUpdateSettings({ sourcePriorityMode: 'rank' })}
                className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  settings.sourcePriorityMode === 'rank'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                搜索后按优先级优选
              </button>
              <button
                type="button"
                onClick={() => onUpdateSettings({ sourcePriorityMode: 'sequential' })}
                className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  settings.sourcePriorityMode === 'sequential'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                按优先级依次 @平台 尝试
              </button>
            </div>

            <button
              type="button"
              onClick={() => setShowPriorityDrawer((v) => !v)}
              className="h-7 px-2.5 text-xs font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded-md transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              {showPriorityDrawer ? '收起排序' : '快速调整顺序'}
            </button>
          </div>
        </div>

        {/* Inline Quick Source Priority Editor */}
        {showPriorityDrawer && (
          <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
            {settings.sourcePriority.map((src, idx) => (
              <div
                key={src.id}
                className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border text-xs ${
                  src.enabled
                    ? 'bg-slate-50 dark:bg-slate-900/70 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
                    : 'bg-slate-50/40 dark:bg-slate-900/30 border-slate-200/50 dark:border-slate-800 text-slate-400'
                }`}
              >
                <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={src.enabled}
                    onChange={() => toggleSourceEnabled(src.id)}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span className="font-mono tabular-nums text-slate-400 w-4">
                    {idx + 1}.
                  </span>
                  <span className="truncate font-medium">{src.label}</span>
                </label>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveSourcePriority(idx, -1)}
                    className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white disabled:opacity-30 cursor-pointer"
                    title="上移优先级"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === settings.sourcePriority.length - 1}
                    onClick={() => moveSourcePriority(idx, 1)}
                    className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white disabled:opacity-30 cursor-pointer"
                    title="下移优先级"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Main Split Workspace: Left Import Panel + Right Batch Review & Checkpoint Table */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Import Pane */}
        <div className="lg:col-span-4 xl:col-span-3 flex flex-col min-h-0 p-5 bg-slate-50/50 dark:bg-[#0D131F] overflow-y-auto space-y-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              导入 IPTV 媒资清单
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              支持导入 Excel（<code className="font-mono">.xlsx/.xls</code>）媒资清单并自动映射{' '}
              <code className="font-mono">code</code>、片名与集数；导入后的批量下载与清洗会自动将对应{' '}
              <code className="font-mono">code</code> 写入 IPTV JSON 抬头。
            </p>
          </div>

          {/* Excel / File Import Dropzone (Primary) */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void handleFileUpload(e.dataTransfer.files);
            }}
            className="p-4 border border-dashed border-blue-300 dark:border-blue-800/80 rounded-lg bg-white dark:bg-slate-900/70 text-center space-y-2.5"
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls,.csv,.txt,.json"
              multiple
              onChange={(e) => {
                void handleFileUpload(e.target.files);
                e.target.value = '';
              }}
              className="hidden"
            />
            <FileSpreadsheet className="w-6 h-6 text-blue-600 dark:text-blue-400 mx-auto" />
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-slate-800 dark:text-slate-200">
                拖入或选择 Excel 媒资清单
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                支持 <code className="font-mono">.xlsx</code> / <code className="font-mono">.xls</code> /{' '}
                <code className="font-mono">.csv</code> / <code className="font-mono">.txt</code>
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FileUp className="w-3.5 h-3.5" />
                导入 Excel / 清单文件
              </button>
            </div>
            <div className="flex items-center justify-center gap-3 pt-1 text-[11px]">
              <button
                type="button"
                onClick={handleDownloadExcelTemplate}
                className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
              >
                下载 Excel 模板 (.xlsx)
              </button>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <button
                type="button"
                onClick={handleDownloadCsvTemplate}
                className="text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer"
              >
                CSV 模板
              </button>
            </div>
          </div>

          {/* Manual Quick Paste */}
          <div className="space-y-2 pt-2 border-t border-slate-200/80 dark:border-slate-800">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
              或快速粘贴文本名单
            </div>
            <textarea
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              rows={5}
              placeholder={`每行一条：\n庆余年 第二季 | 1-12\n葬送的芙莉莲 | 1-5 @bilibili\n赴山海S01E01 @iqiyi`}
              className="w-full p-2.5 text-xs font-mono leading-relaxed bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600 resize-y"
            />
            <button
              type="button"
              onClick={handleImportText}
              disabled={!importText.trim()}
              className="w-full h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md transition-colors inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <ListPlus className="w-3.5 h-3.5" />
              添加到清单队列
            </button>
          </div>

          {/* Packaging & Checkpoint Info */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2 text-xs text-slate-600 dark:text-slate-400">
            <div className="flex items-center justify-between">
              <span>当前默认下载格式</span>
              <button
                type="button"
                onClick={onOpenSettings}
                className="font-medium text-slate-900 dark:text-slate-100 hover:text-blue-600 cursor-pointer"
              >
                {formatMeta.label}
              </button>
            </div>
            <label className="flex items-center justify-between cursor-pointer">
              <span>批量下载完成后打包 ZIP</span>
              <input
                type="checkbox"
                checked={settings.batchAsZip}
                onChange={(e) =>
                  onUpdateSettings({ batchAsZip: e.target.checked })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
            </label>
            {settings.batchAsZip && (
              <label className="flex items-center justify-between cursor-pointer">
                <span>ZIP 内按影视名称分子文件夹</span>
                <input
                  type="checkbox"
                  checked={settings.zipSubfolders}
                  onChange={(e) =>
                    onUpdateSettings({ zipSubfolders: e.target.checked })
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
              </label>
            )}
            <div className="pt-1.5 border-t border-slate-200/70 dark:border-slate-800 space-y-2">
              <label className="flex items-center justify-between cursor-pointer">
                <span>开启多集并发下载</span>
                <input
                  type="checkbox"
                  disabled={running !== 'idle'}
                  checked={settings.batchDownloadParallel !== false}
                  onChange={(e) =>
                    onUpdateSettings({ batchDownloadParallel: e.target.checked })
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
              </label>
              {settings.batchDownloadParallel !== false && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    同时下载集数
                  </span>
                  <select
                    disabled={running !== 'idle'}
                    value={Math.max(2, Math.min(6, settings.batchDownloadConcurrency || 3))}
                    onChange={(e) =>
                      onUpdateSettings({
                        batchDownloadConcurrency: Math.max(
                          2,
                          Math.min(6, Number(e.target.value) || 3)
                        ),
                      })
                    }
                    className="h-6 px-1.5 text-[11px] font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                  >
                    <option value={2}>2 集并发</option>
                    <option value={3}>3 集并发（推荐）</option>
                    <option value={4}>4 集并发</option>
                    <option value={5}>5 集并发</option>
                    <option value={6}>6 集并发</option>
                  </select>
                </div>
              )}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-1 leading-relaxed">
              清单、匹配结果、单集改源及已下载弹幕均自动保存在本地浏览器断点中，刷新或关闭页面后可随时继续。
            </p>
          </div>
        </div>

        {/* Right Batch Review & Execution Table */}
        <div className="lg:col-span-8 xl:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {/* Action Toolbar */}
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0 bg-slate-50/40 dark:bg-[#0D131F]">
            <div className="space-y-0.5 min-w-0">
              <div className="text-xs text-slate-600 dark:text-slate-300 tabular-nums flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>
                  清单 <strong className="text-slate-900 dark:text-slate-100">{entries.length}</strong> 项
                </span>
                <span className="text-slate-300 dark:text-slate-700">·</span>
                <span>
                  已匹配 <strong className="text-slate-900 dark:text-slate-100">{stats.resolvedEntriesCount}/{selectedEntries.length}</strong>
                </span>
                <span className="text-slate-300 dark:text-slate-700">·</span>
                <span>
                  分集下载 <strong className="text-emerald-600 dark:text-emerald-400">{stats.downloadedEpisodes}</strong>/{stats.totalEpisodes}
                </span>
                {stats.overriddenEpisodes > 0 && (
                  <>
                    <span className="text-slate-300 dark:text-slate-700">·</span>
                    <span className="text-blue-600 dark:text-blue-400 font-medium">
                      单集改源 {stats.overriddenEpisodes} 集
                    </span>
                  </>
                )}
              </div>
              {sourceFileName && (
                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  当前清单：{sourceFileName} · 断点已自动保存
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {entries.length > 0 && running === 'idle' && (
                <button
                  type="button"
                  onClick={() => void handleClearManifest()}
                  className="h-8 px-2.5 text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  清空清单
                </button>
              )}

              {running !== 'idle' ? (
                <button
                  type="button"
                  disabled={pausing}
                  onClick={() => {
                    pauseRequestedRef.current = true;
                    setPausing(true);
                  }}
                  className="h-8 px-3.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-70 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {pausing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Pause className="w-3.5 h-3.5" />
                  )}
                  {pausing
                    ? '正在保存断点暂停…'
                    : running === 'resolving'
                      ? '暂停匹配'
                      : '暂停下载'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={selectedEntries.length === 0}
                    onClick={() =>
                      void handleBatchResolve(stats.pendingResolveCount === 0)
                    }
                    className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {stats.pendingResolveCount > 0 && stats.resolvedEntriesCount > 0 ? (
                      <>
                        <Play className="w-3.5 h-3.5 text-blue-600" />
                        继续匹配 ({stats.pendingResolveCount})
                      </>
                    ) : stats.pendingResolveCount === 0 && selectedEntries.length > 0 ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5" />
                        重新匹配
                      </>
                    ) : (
                      <>
                        <Search className="w-3.5 h-3.5" />
                        1. 批量搜索匹配
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={stats.totalEpisodes === 0}
                    onClick={() =>
                      void handleBatchDownload(stats.pendingDownloadEpisodes === 0)
                    }
                    className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {stats.downloadedEpisodes > 0 && stats.pendingDownloadEpisodes > 0 ? (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        继续下载 ({stats.pendingDownloadEpisodes} 集)
                      </>
                    ) : stats.totalEpisodes > 0 && stats.pendingDownloadEpisodes === 0 ? (
                      <>
                        <RotateCcw className="w-3.5 h-3.5" />
                        重新批量下载
                      </>
                    ) : (
                      <>
                        <Download className="w-3.5 h-3.5" />
                        2. 确认批量下载 ({stats.totalEpisodes} 集)
                      </>
                    )}
                  </button>

                  {anomalyRows.length > 0 && (
                    <button
                      type="button"
                      onClick={handleExportAnomalyXlsx}
                      title="导出集数不符、匹配/下载失败及片长差异的异常剧目反馈表"
                      className="h-8 px-3 text-xs font-medium text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-950/70 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      导出异常表 ({anomalyRows.length})
                    </button>
                  )}

                  {downloadedPayloadCount > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleExportSavedZip()}
                        className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <FolderArchive className="w-3.5 h-3.5" />
                        打包 ZIP
                      </button>
                      <button
                        type="button"
                        disabled={sendingToCleaner}
                        onClick={() => void handleSendDownloadedToCleaner(true)}
                        className="h-8 px-3.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {sendingToCleaner ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        3. 导入弹幕清洗 ({downloadedPayloadCount})
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Queue Data Grid */}
          <div className="flex-1 overflow-y-auto">
            {entries.length === 0 ? (
              <div className="p-12 text-center space-y-2.5">
                <FileSpreadsheet className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  批量媒资清单为空
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                  在左侧导入 IPTV 媒资清单 Excel（含 <code className="font-mono">code</code>、片名、集数），系统将批量搜索并列出每部影片匹配的平台版本，支持展开修改单集弹幕源，确认后断点续传下载并一键转入批量清洗。
                </p>
              </div>
            ) : (
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="w-10 px-4 py-2.5">
                      <input
                        type="checkbox"
                        checked={entries.length > 0 && entries.every((e) => e.selected)}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setEntries((prev) =>
                            prev.map((item) => ({ ...item, selected: checked }))
                          );
                        }}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                    </th>
                    <th className="py-2.5">片名 / IPTV code</th>
                    <th className="w-28 py-2.5">集数范围</th>
                    <th className="py-2.5">匹配平台版本与单集源</th>
                    <th className="w-36 py-2.5">进度与状态</th>
                    <th className="w-24 px-4 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
                  {entries.map((item) => {
                    const isExpanded = Boolean(expandedEntryIds[item.id]);
                    const epCodeCount = item.episodeCodeMap
                      ? Object.keys(item.episodeCodeMap).length
                      : 0;
                    const overrideCount = item.resolvedEpisodes.filter(
                      (e) => Boolean(e.overrideAnimeId || e.overrideEpisodeId)
                    ).length;

                    return (
                      <React.Fragment key={item.id}>
                        <tr className="hover:bg-slate-50/80 dark:hover:bg-slate-800/30 transition-colors">
                          <td className="px-4 py-3 align-top">
                            <input
                              type="checkbox"
                              checked={item.selected}
                              onChange={(e) =>
                                updateEntry(item.id, { selected: e.target.checked })
                              }
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 mt-0.5"
                            />
                          </td>

                          <td className="py-3 pr-3 align-top min-w-0">
                            {editingEntryId === item.id ? (
                              <div className="space-y-2 max-w-[300px]">
                                <input
                                  type="text"
                                  autoFocus
                                  value={editingTitle}
                                  onChange={(e) => setEditingTitle(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void handleResearchSingleEntry(item, {
                                        queryTitle: editingTitle,
                                        explicitSource: editingExplicitSource || undefined,
                                      });
                                    }
                                    if (e.key === 'Escape') {
                                      setEditingEntryId(null);
                                    }
                                  }}
                                  placeholder="输入修改后的片名或关键词…"
                                  className="w-full h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-blue-500 rounded text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/30"
                                />
                                <div className="flex items-center gap-1.5">
                                  <select
                                    value={editingExplicitSource}
                                    onChange={(e) => setEditingExplicitSource(e.target.value)}
                                    className="flex-1 min-w-0 h-7 px-2 text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                                  >
                                    <option value="">不指定平台（全平台按优先级搜索）</option>
                                    {settings.sourcePriority.map((src) => (
                                      <option key={src.id} value={src.id}>
                                        仅搜 {src.label} (@{src.id})
                                      </option>
                                    ))}
                                    {editingExplicitSource &&
                                      !settings.sourcePriority.some(
                                        (s) => s.id === editingExplicitSource
                                      ) && (
                                        <option value={editingExplicitSource}>
                                          仅搜 @{editingExplicitSource}
                                        </option>
                                      )}
                                  </select>
                                  {editingExplicitSource && (
                                    <button
                                      type="button"
                                      onClick={() => setEditingExplicitSource('')}
                                      title="去除指定平台"
                                      className="h-7 px-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 hover:bg-amber-100 dark:hover:bg-amber-950/70 rounded shrink-0 cursor-pointer"
                                    >
                                      去平台
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleResearchSingleEntry(item, {
                                        queryTitle: editingTitle,
                                        explicitSource: editingExplicitSource || undefined,
                                      })
                                    }
                                    className="h-7 px-2.5 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <Search className="w-3 h-3" />
                                    保存并重搜
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingEntryId(null)}
                                    className="h-7 px-2 text-[11px] text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                                  >
                                    取消
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="flex items-start gap-1.5 min-w-0">
                                  <div
                                    onDoubleClick={() => {
                                      if (running === 'idle' && retryingEntryId !== item.id) {
                                        handleStartEditEntry(item);
                                      }
                                    }}
                                    title="双击可修改片名或平台"
                                    className="font-medium text-sm text-slate-900 dark:text-slate-100 break-all"
                                  >
                                    {item.queryTitle}
                                  </div>
                                </div>
                                <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                  {epCodeCount > 0 ? (
                                    <span className="font-mono tabular-nums text-blue-600 dark:text-blue-400">
                                      已绑 {epCodeCount} 集 code
                                    </span>
                                  ) : item.mediaCode ? (
                                    <span className="font-mono tabular-nums text-blue-600 dark:text-blue-400">
                                      code: {item.mediaCode}
                                    </span>
                                  ) : (
                                    <span>无 code</span>
                                  )}
                                  <span>·</span>
                                  <span>
                                    {item.mode === 'url'
                                      ? '直链'
                                      : item.mode === 'match'
                                        ? '文件名匹配'
                                        : '片名搜索'}
                                  </span>
                                  {item.explicitSource && (
                                    <>
                                      <span>·</span>
                                      <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300">
                                        <span>指定 @{item.explicitSource}</span>
                                        {running === 'idle' && retryingEntryId !== item.id && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              void handleResearchSingleEntry(item, {
                                                explicitSource: undefined,
                                              })
                                            }
                                            title={`去除指定平台 @${item.explicitSource} 并全平台重新搜索`}
                                            className="p-0.5 text-amber-600 dark:text-amber-400 hover:text-red-600 dark:hover:text-red-400 rounded cursor-pointer"
                                          >
                                            <X className="w-3 h-3" />
                                          </button>
                                        )}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </>
                            )}
                          </td>

                          <td className="py-3 pr-3 align-top">
                            {item.mode === 'search' ? (
                              <input
                                type="text"
                                disabled={running !== 'idle'}
                                value={item.episodeFilter}
                                onChange={(e) =>
                                  updateEntry(item.id, {
                                    episodeFilter: e.target.value,
                                  })
                                }
                                placeholder="全部"
                                className="w-24 h-7 px-2 font-mono text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 disabled:opacity-60"
                              />
                            ) : (
                              <span className="text-slate-400">单集</span>
                            )}
                          </td>

                          <td className="py-3 pr-3 align-top">
                            {item.candidates.length > 0 ? (
                              <div className="space-y-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <select
                                    disabled={running !== 'idle'}
                                    value={item.selectedCandidateId}
                                    onChange={(e) =>
                                      void handleSwitchCandidate(
                                        item,
                                        Number(e.target.value)
                                      )
                                    }
                                    className="max-w-[280px] h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 disabled:opacity-60"
                                  >
                                    {item.candidates.map((cand) => (
                                      <option key={cand.animeId} value={cand.animeId}>
                                        [{cand.sourceHint}] {cand.animeTitle}
                                        {cand.episodeCount > 0
                                          ? ` (${cand.episodeCount}集)`
                                          : ''}
                                      </option>
                                    ))}
                                  </select>

                                  {item.resolvedEpisodes.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedEntryIds((prev) => ({
                                          ...prev,
                                          [item.id]: !prev[item.id],
                                        }))
                                      }
                                      className="h-7 px-2 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      {isExpanded ? (
                                        <ChevronDown className="w-3.5 h-3.5" />
                                      ) : (
                                        <ChevronRight className="w-3.5 h-3.5" />
                                      )}
                                      {isExpanded
                                        ? '收起分集'
                                        : `展开分集 (${item.resolvedEpisodes.length})`}
                                    </button>
                                  )}
                                </div>

                                <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                  主平台：{item.matchedSource || '默认源'} · 共{' '}
                                  {item.resolvedEpisodes.length} 集
                                  {overrideCount > 0 && (
                                    <span className="text-blue-600 dark:text-blue-400 font-medium">
                                      {' '}
                                      · 已单集改源 {overrideCount} 集
                                    </span>
                                  )}
                                </div>
                              </div>
                            ) : item.mode === 'url' &&
                              (item.status === 'resolved' || item.status === 'done') ? (
                              <span className="text-slate-600 dark:text-slate-300">
                                直链源（{item.matchedSource || '自动识别'}）
                              </span>
                            ) : item.status === 'error' ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={running !== 'idle' || retryingEntryId === item.id}
                                  onClick={() => handleStartEditEntry(item)}
                                  className="h-7 px-2.5 text-[11px] font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 hover:bg-blue-100 dark:hover:bg-blue-950/70 disabled:opacity-50 rounded inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Edit3 className="w-3 h-3" />
                                  修改片名重搜
                                </button>
                                {item.explicitSource && (
                                  <button
                                    type="button"
                                    disabled={running !== 'idle' || retryingEntryId === item.id}
                                    onClick={() =>
                                      void handleResearchSingleEntry(item, {
                                        explicitSource: undefined,
                                      })
                                    }
                                    className="h-7 px-2.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 hover:bg-amber-100 dark:hover:bg-amber-950/70 disabled:opacity-50 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <X className="w-3 h-3" />
                                    去除 @{item.explicitSource} 重搜
                                  </button>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400">待搜索匹配</span>
                            )}
                          </td>

                          <td className="py-3 pr-3 align-top tabular-nums">
                            {item.status === 'idle' && (
                              <span className="text-slate-400">待匹配</span>
                            )}
                            {item.status === 'resolving' && (
                              <span className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400">
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                匹配中…
                              </span>
                            )}
                            {item.status === 'resolved' && (
                              <div className="space-y-0.5">
                                <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  已匹配
                                </span>
                                {item.downloadedCount > 0 && (
                                  <div className="text-[11px] font-mono text-slate-500">
                                    已下载 {item.downloadedCount}/{item.totalToDownload}
                                  </div>
                                )}
                              </div>
                            )}
                            {item.status === 'downloading' && (
                              <span className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400 font-mono">
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                {item.downloadedCount}/{item.totalToDownload}
                              </span>
                            )}
                            {item.status === 'done' && (
                              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium font-mono">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                完成 {item.downloadedCount}/{item.totalToDownload || 1}
                              </span>
                            )}
                            {item.status === 'error' && (
                              <div className="space-y-0.5">
                                <span
                                  className="inline-flex items-center gap-1 text-red-600 dark:text-red-400"
                                  title={item.error}
                                >
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span className="truncate max-w-[110px]">
                                    {item.error || '失败'}
                                  </span>
                                </span>
                                {running === 'idle' && (
                                  <button
                                    type="button"
                                    disabled={retryingEntryId === item.id}
                                    onClick={() => void handleResearchSingleEntry(item)}
                                    className="block text-[11px] text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50 cursor-pointer"
                                  >
                                    重试匹配
                                  </button>
                                )}
                              </div>
                            )}
                          </td>

                          <td className="px-4 py-3 text-right align-top whitespace-nowrap">
                            <div className="inline-flex items-center gap-0.5">
                              <button
                                type="button"
                                disabled={running !== 'idle' || retryingEntryId === item.id}
                                onClick={() => handleStartEditEntry(item)}
                                title="修改片名或平台并重搜"
                                className="p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 disabled:opacity-40 cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={running !== 'idle' || retryingEntryId === item.id}
                                onClick={() => void handleResearchSingleEntry(item)}
                                title="单独重新搜索匹配"
                                className="p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 disabled:opacity-40 cursor-pointer"
                              >
                                <RefreshCw
                                  className={`w-3.5 h-3.5 ${
                                    retryingEntryId === item.id ? 'animate-spin text-blue-600' : ''
                                  }`}
                                />
                              </button>
                              <button
                                type="button"
                                disabled={running !== 'idle' || retryingEntryId === item.id}
                                onClick={() => void handleRemoveEntry(item.id)}
                                title="移除该项"
                                className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-40 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>

                        {/* Expandable Per-Episode Source Override & IPTV Code Drawer */}
                        {isExpanded && item.resolvedEpisodes.length > 0 && (
                          <tr className="bg-slate-50/70 dark:bg-[#0B111C]">
                            <td colSpan={6} className="px-6 py-3">
                              <div className="space-y-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                  <div className="text-slate-600 dark:text-slate-300 font-medium">
                                    分集清单与单集弹幕源调整（共 {item.resolvedEpisodes.length} 集）
                                  </div>
                                  <button
                                    type="button"
                                    disabled={running !== 'idle' || loadingMoreForId === item.id}
                                    onClick={() => void handleLoadAllPlatformCandidates(item)}
                                    className="h-6 px-2 text-[11px] font-medium text-blue-600 dark:text-blue-400 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                                  >
                                    {loadingMoreForId === item.id ? (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    ) : (
                                      <Search className="w-3 h-3" />
                                    )}
                                    检索该片更多平台源
                                  </button>
                                </div>

                                <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-[#111827]">
                                  <table className="w-full text-left border-collapse text-[11px]">
                                    <thead className="bg-slate-50 dark:bg-slate-900/70 border-b border-slate-200 dark:border-slate-800 text-slate-500">
                                      <tr>
                                        <th className="w-12 px-3 py-2 font-mono">#</th>
                                        <th className="py-2 pr-2">分集名称</th>
                                        <th className="w-40 py-2 pr-2">IPTV code</th>
                                        <th className="w-56 py-2 pr-2">IPTV片长 / 时长比对</th>
                                        <th className="py-2 pr-2">单集弹幕源（可独立修改）</th>
                                        <th className="w-28 px-3 py-2 text-right">下载状态</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                                      {item.resolvedEpisodes.map((ep, epIdx) => {
                                        const epKey = `${item.id}::${epIdx}`;
                                        const isSwitching = switchingEpKey === epKey;
                                        const overriddenCand = ep.overrideAnimeId
                                          ? item.candidates.find(
                                              (c) => c.animeId === ep.overrideAnimeId
                                            )
                                          : undefined;
                                        const draftValue =
                                          epKey in durationDrafts
                                            ? durationDrafts[epKey]
                                            : ep.iptvDurationSec !== undefined
                                              ? formatDurationClock(ep.iptvDurationSec)
                                              : '';

                                        return (
                                          <tr
                                            key={`${ep.episodeId}-${epIdx}`}
                                            className="hover:bg-slate-50/60 dark:hover:bg-slate-800/20"
                                          >
                                            <td className="px-3 py-2 font-mono tabular-nums text-slate-400">
                                              {epIdx + 1}
                                            </td>
                                            <td className="py-2 pr-2 text-slate-800 dark:text-slate-200 font-medium">
                                              <div className="truncate max-w-[180px]" title={ep.episodeTitle}>
                                                {ep.episodeTitle}
                                              </div>
                                            </td>
                                            <td className="py-2 pr-2">
                                              <input
                                                type="text"
                                                disabled={running !== 'idle'}
                                                value={ep.mediaCode || ''}
                                                onChange={(e) => {
                                                  const nextCode = e.target.value;
                                                  updateEntry(item.id, (prev) => ({
                                                    ...prev,
                                                    resolvedEpisodes: prev.resolvedEpisodes.map(
                                                      (row, idx) =>
                                                        idx === epIdx
                                                          ? { ...row, mediaCode: nextCode }
                                                          : row
                                                    ),
                                                  }));
                                                }}
                                                placeholder="可选填入 code"
                                                className="w-36 h-6 px-2 font-mono text-[11px] bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200 disabled:opacity-60"
                                              />
                                            </td>
                                            <td className="py-2 pr-2">
                                              <div className="flex items-center gap-1.5 flex-wrap">
                                                <input
                                                  type="text"
                                                  disabled={running !== 'idle'}
                                                  value={draftValue}
                                                  onChange={(e) =>
                                                    setDurationDrafts((prev) => ({
                                                      ...prev,
                                                      [epKey]: e.target.value,
                                                    }))
                                                  }
                                                  onBlur={(e) =>
                                                    commitEpisodeIptvDuration(
                                                      item.id,
                                                      epIdx,
                                                      e.target.value
                                                    )
                                                  }
                                                  onKeyDown={(e) => {
                                                    if (e.key === 'Enter') {
                                                      e.currentTarget.blur();
                                                    }
                                                  }}
                                                  placeholder="45:20"
                                                  title={
                                                    ep.netDurationSec !== undefined
                                                      ? `网播片长 ${formatDurationClock(ep.netDurationSec)}（支持输入 MM:SS、HH:MM:SS 或秒数）`
                                                      : '输入 IPTV 基准片长（如 45:20 或 2720）'
                                                  }
                                                  className="w-20 h-6 px-1.5 font-mono text-[11px] bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200 disabled:opacity-60"
                                                />
                                                {ep.durationStatus === 'ok' ? (
                                                  <span
                                                    title={`网播 ${formatDurationClock(ep.netDurationSec)} vs IPTV ${formatDurationClock(ep.iptvDurationSec)}`}
                                                    className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 whitespace-nowrap"
                                                  >
                                                    一致
                                                  </span>
                                                ) : ep.durationStatus === 'diff' ? (
                                                  <span
                                                    title={`网播 ${formatDurationClock(ep.netDurationSec)} vs IPTV ${formatDurationClock(ep.iptvDurationSec)}`}
                                                    className="px-1.5 py-0.5 rounded text-[10px] font-medium font-mono bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 whitespace-nowrap"
                                                  >
                                                    需校时 {formatDeltaSec(ep.durationDeltaSec)}
                                                  </span>
                                                ) : ep.durationStatus === 'version_mismatch' ? (
                                                  <span
                                                    title={`网播 ${formatDurationClock(ep.netDurationSec)} vs IPTV ${formatDurationClock(ep.iptvDurationSec)}（相差超 5 分钟）`}
                                                    className="px-1.5 py-0.5 rounded text-[10px] font-medium font-mono bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 whitespace-nowrap"
                                                  >
                                                    版本不符 {formatDeltaSec(ep.durationDeltaSec)}
                                                  </span>
                                                ) : ep.netDurationSec !== undefined ? (
                                                  <span className="text-[10px] font-mono text-slate-400 whitespace-nowrap">
                                                    网播 {formatDurationClock(ep.netDurationSec)}
                                                  </span>
                                                ) : null}
                                              </div>
                                            </td>
                                            <td className="py-2 pr-2">
                                              <div className="flex flex-wrap items-center gap-1.5">
                                                <select
                                                  disabled={running !== 'idle' || isSwitching}
                                                  value={
                                                    ep.overrideAnimeId
                                                      ? String(ep.overrideAnimeId)
                                                      : ''
                                                  }
                                                  onChange={(e) =>
                                                    void handleOverrideEpisodeCandidate(
                                                      item,
                                                      epIdx,
                                                      e.target.value
                                                    )
                                                  }
                                                  className={`h-6 px-1.5 text-[11px] rounded border disabled:opacity-60 max-w-[210px] ${
                                                    ep.overrideAnimeId
                                                      ? 'bg-blue-50 dark:bg-blue-950/40 border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300 font-medium'
                                                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                                                  }`}
                                                >
                                                  <option value="">
                                                    跟随主源（{item.matchedSource || '默认'}）
                                                  </option>
                                                  {item.candidates
                                                    .filter(
                                                      (c) => c.animeId !== item.selectedCandidateId
                                                    )
                                                    .map((cand) => (
                                                      <option
                                                        key={cand.animeId}
                                                        value={String(cand.animeId)}
                                                      >
                                                        改用 [{cand.sourceHint}] {cand.animeTitle}
                                                      </option>
                                                    ))}
                                                </select>

                                                {isSwitching && (
                                                  <Loader2 className="w-3 h-3 animate-spin text-blue-600" />
                                                )}

                                                {overriddenCand?.episodes &&
                                                  overriddenCand.episodes.length > 0 && (
                                                    <select
                                                      disabled={running !== 'idle'}
                                                      value={String(ep.overrideEpisodeId || '')}
                                                      onChange={(e) =>
                                                        void handleSelectOverrideEpisode(
                                                          item,
                                                          epIdx,
                                                          Number(e.target.value)
                                                        )
                                                      }
                                                      title="微调目标平台对应的分集"
                                                      className="h-6 px-1.5 text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-700 dark:text-slate-300 max-w-[160px]"
                                                    >
                                                      {overriddenCand.episodes.map((ce) => (
                                                        <option
                                                          key={ce.episodeId}
                                                          value={String(ce.episodeId)}
                                                        >
                                                          {ce.episodeTitle}
                                                        </option>
                                                      ))}
                                                    </select>
                                                  )}
                                              </div>
                                            </td>
                                            <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                              {ep.downloadStatus === 'done' ? (
                                                <span className="text-emerald-600 dark:text-emerald-400">
                                                  已下载
                                                  {typeof ep.downloadCount === 'number'
                                                    ? ` (${ep.downloadCount.toLocaleString()})`
                                                    : ''}
                                                </span>
                                              ) : ep.downloadStatus === 'downloading' ? (
                                                <span className="text-blue-600 dark:text-blue-400">
                                                  下载中…
                                                </span>
                                              ) : ep.downloadStatus === 'error' ? (
                                                <span
                                                  className="text-red-600 dark:text-red-400"
                                                  title={ep.downloadError}
                                                >
                                                  失败
                                                </span>
                                              ) : (
                                                <span className="text-slate-400">待下载</span>
                                              )}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Excel Column Mapping Modal */}
      {pendingWorkbook && activeSheet && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-3xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  确认 Excel 媒资清单列映射
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  文件：{pendingWorkbook.fileName} · 共 {activeSheet.rows.length} 行数据
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPendingWorkbook(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {pendingWorkbook.sheets.length > 1 && (
                <div className="flex items-center gap-2">
                  <span className="text-slate-600 dark:text-slate-300 font-medium">
                    选择工作表：
                  </span>
                  <select
                    value={selectedSheetIdx}
                    onChange={(e) => {
                      const nextIdx = Number(e.target.value);
                      setSelectedSheetIdx(nextIdx);
                      setExcelMapping(
                        autoDetectExcelMapping(pendingWorkbook.sheets[nextIdx].headers)
                      );
                    }}
                    className="h-8 px-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  >
                    {pendingWorkbook.sheets.map((s, idx) => (
                      <option key={s.sheetName} value={idx}>
                        {s.sheetName} ({s.rows.length} 行)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Column Mapping Controls */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-600 dark:text-slate-300 font-medium block">
                    IPTV code 栏
                  </span>
                  <select
                    value={excelMapping.codeCol}
                    onChange={(e) =>
                      setExcelMapping((m) => ({ ...m, codeCol: Number(e.target.value) }))
                    }
                    className="w-full h-8 px-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  >
                    <option value={-1}>（不包含 code 列）</option>
                    {activeSheet.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-slate-600 dark:text-slate-300 font-medium block">
                    片名 / 剧名栏（必填）
                  </span>
                  <select
                    value={excelMapping.titleCol}
                    onChange={(e) =>
                      setExcelMapping((m) => ({ ...m, titleCol: Number(e.target.value) }))
                    }
                    className="w-full h-8 px-2 bg-white dark:bg-slate-900 border border-blue-400 dark:border-blue-700 rounded-md text-slate-900 dark:text-slate-100"
                  >
                    {activeSheet.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-slate-600 dark:text-slate-300 font-medium block">
                    集数 / 集数范围栏
                  </span>
                  <select
                    value={excelMapping.episodeCol}
                    onChange={(e) =>
                      setExcelMapping((m) => ({
                        ...m,
                        episodeCol: Number(e.target.value),
                      }))
                    }
                    className="w-full h-8 px-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  >
                    <option value={-1}>（全集 / 无集数列）</option>
                    {activeSheet.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-slate-600 dark:text-slate-300 font-medium block">
                    指定平台栏（可选）
                  </span>
                  <select
                    value={excelMapping.sourceCol}
                    onChange={(e) =>
                      setExcelMapping((m) => ({
                        ...m,
                        sourceCol: Number(e.target.value),
                      }))
                    }
                    className="w-full h-8 px-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  >
                    <option value={-1}>（按全局优先级自动选）</option>
                    {activeSheet.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-slate-600 dark:text-slate-300 font-medium block">
                    IPTV 片长栏（可选）
                  </span>
                  <select
                    value={excelMapping.durationCol}
                    onChange={(e) =>
                      setExcelMapping((m) => ({
                        ...m,
                        durationCol: Number(e.target.value),
                      }))
                    }
                    className="w-full h-8 px-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  >
                    <option value={-1}>（不包含片长列）</option>
                    {activeSheet.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={excelMapping.groupByTitle}
                  onChange={(e) =>
                    setExcelMapping((m) => ({ ...m, groupByTitle: e.target.checked }))
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>
                  同名影片自动合并为一条检索任务，并按集数逐集绑定各自的{' '}
                  <code className="font-mono">code</code>（推荐，避免重复搜索同一部剧）
                </span>
              </label>

              {/* Preview First 6 Rows */}
              <div className="space-y-1.5">
                <div className="text-slate-500 dark:text-slate-400">
                  数据预览（前 {Math.min(6, activeSheet.rows.length)} 行）：
                </div>
                <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-900/70 border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <tr>
                        <th className="px-3 py-2 font-mono">IPTV code</th>
                        <th className="px-3 py-2">片名</th>
                        <th className="px-3 py-2 font-mono">集数</th>
                        <th className="px-3 py-2">指定平台</th>
                        <th className="px-3 py-2 font-mono">IPTV 片长</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {activeSheet.rows.slice(0, 6).map((row, rIdx) => {
                        const rawDur =
                          excelMapping.durationCol >= 0
                            ? row[excelMapping.durationCol]
                            : undefined;
                        const parsedDur =
                          rawDur !== undefined ? parseDurationToSeconds(rawDur) : null;
                        return (
                          <tr key={rIdx}>
                            <td className="px-3 py-2 font-mono tabular-nums text-blue-600 dark:text-blue-400">
                              {excelMapping.codeCol >= 0
                                ? row[excelMapping.codeCol] || '—'
                                : '—'}
                            </td>
                            <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100">
                              {row[excelMapping.titleCol] || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                              {excelMapping.episodeCol >= 0
                                ? row[excelMapping.episodeCol] || '全部'
                                : '全部'}
                            </td>
                            <td className="px-3 py-2 text-slate-600 dark:text-slate-300">
                              {excelMapping.sourceCol >= 0
                                ? row[excelMapping.sourceCol] || '自动优先级'
                                : '自动优先级'}
                            </td>
                            <td className="px-3 py-2 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                              {parsedDur !== null
                                ? formatDurationClock(parsedDur)
                                : rawDur || '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingWorkbook(null)}
                className="h-8 px-3 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmExcelImport}
                className="h-8 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
              >
                确认导入清单
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Post-Download Prompt Modal: Ask whether to batch-import into Cleaner */}
      {cleanPromptModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl overflow-hidden">
            <div className="p-5 space-y-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    批量下载已完成，是否立即导入「弹幕清洗」？
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed tabular-nums">
                    本次共就绪 <strong>{cleanPromptModal.downloadedCount}</strong> 集弹幕文件
                    {cleanPromptModal.codedCount > 0
                      ? `（其中 ${cleanPromptModal.codedCount} 集已绑定 IPTV code，清洗成片将自动保留 code 抬头）`
                      : ''}
                    。
                  </p>
                  {cleanPromptModal.zipName && (
                    <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                      已自动导出：{cleanPromptModal.zipName}
                    </p>
                  )}
                </div>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                导入「弹幕清洗」批量队列后，支持逐集自动检索影视设定、随时暂停与继续，并自动保存清洗断点。
              </p>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setCleanPromptModal(null)}
                className="h-8 px-3 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
              >
                暂不导入
              </button>
              <button
                type="button"
                disabled={sendingToCleaner}
                onClick={() => void handleSendDownloadedToCleaner(true)}
                className="h-8 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
              >
                {sendingToCleaner ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                批量导入「弹幕清洗」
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
