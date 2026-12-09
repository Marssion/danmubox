import React, { useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileUp,
  FolderArchive,
  ListPlus,
  Loader2,
  Play,
  SlidersHorizontal,
  Square,
  Trash2,
  AlertCircle,
} from 'lucide-react';
import type {
  AppSettings,
  BatchCandidateAnime,
  BatchMediaEntry,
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
  getFormatMeta,
  sanitizeFileName,
  triggerBrowserDownload,
} from '../lib/danmuFormats';
import {
  detectItemSource,
  sortAnimesBySourcePriority,
} from '../lib/storage';

interface BatchImportViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onOpenSettings: () => void;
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

  const chosenIndices = new Set<number>();
  const tokens = clean.split(/[,，\s]+/).filter(Boolean);
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-~到至]\s*(\d+)$/);
    if (rangeMatch) {
      const start = Math.max(1, parseInt(rangeMatch[1], 10));
      const end = Math.min(episodes.length, parseInt(rangeMatch[2], 10));
      for (let i = start; i <= end; i++) {
        chosenIndices.add(i - 1);
      }
    } else if (/^\d+$/.test(token)) {
      const num = parseInt(token, 10);
      if (num >= 1 && num <= episodes.length) {
        chosenIndices.add(num - 1);
      }
    }
  }

  if (chosenIndices.size === 0) return episodes;
  return episodes.filter((_, idx) => chosenIndices.has(idx));
}

/**
 * Parse lines from pasted text, TXT, CSV, or JSON into BatchMediaEntry items
 */
function parseMediaListText(rawText: string): BatchMediaEntry[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  // Try JSON array first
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
              const epRange = String(
                item.episodes || item.episode || item.range || ''
              ).trim();
              const src = String(item.source || '').replace(/^@/, '').trim();
              const combined = [title, epRange, src ? `@${src}` : '']
                .filter(Boolean)
                .join(' | ');
              return parseSingleLine(combined, idx);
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

  // Skip CSV header row if detected
  const filteredLines = lines.filter((line, idx) => {
    if (idx === 0 && /^(片名|标题|影视名称|title|name)[,\t|]/i.test(line)) {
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

  // Check if direct video URL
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
    };
  }

  // Extract explicit @source anywhere in line
  const sourceMatch = clean.match(/@([a-zA-Z0-9_-]+)/);
  const explicitSource = sourceMatch ? sourceMatch[1] : undefined;
  const withoutSource = clean.replace(/\s*@[a-zA-Z0-9_-]+/g, '').trim();

  // Split by pipe, tab, or comma (CSV)
  const columns = withoutSource
    .split(/[|\t,，]/)
    .map((c) => c.trim())
    .filter(Boolean);

  let queryTitle = columns[0] || withoutSource;
  let episodeFilter = columns[1] || '';

  // Also detect inline range at end of title like "庆余年 1-12"
  if (!episodeFilter) {
    const trailingRange = queryTitle.match(/\s+(\d+\s*[-~]\s*\d+)$/);
    if (trailingRange) {
      episodeFilter = trailingRange[1].replace(/\s+/g, '');
      queryTitle = queryTitle.slice(0, trailingRange.index).trim();
    }
  }

  // Decide search vs match mode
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
  onAddDownloadLog,
  onUpdateDownloadLog,
  onNotify,
}) => {
  const [importText, setImportText] = useState('');
  const [entries, setEntries] = useState<BatchMediaEntry[]>([]);
  const [running, setRunning] = useState<'idle' | 'resolving' | 'downloading'>(
    'idle'
  );
  const [showPriorityDrawer, setShowPriorityDrawer] = useState(false);
  const abortRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const enabledSources = useMemo(
    () => settings.sourcePriority.filter((s) => s.enabled),
    [settings.sourcePriority]
  );

  const selectedEntries = useMemo(
    () => entries.filter((e) => e.selected),
    [entries]
  );

  const totalResolvedEpisodes = useMemo(
    () =>
      selectedEntries.reduce(
        (acc, item) =>
          acc + (item.mode === 'url' ? 1 : item.resolvedEpisodes.length),
        0
      ),
    [selectedEntries]
  );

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
      const text = await file.text();
      const parsed = parseMediaListText(text);
      allNew.push(...parsed);
      totalAdded += parsed.length;
    }
    if (totalAdded > 0) {
      setEntries((prev) => [...prev, ...allNew]);
      onNotify(`从文件导入了 ${totalAdded} 项影视名单`, 'success');
    } else {
      onNotify('文件中未找到有效条目（支持 TXT / CSV / JSON）', 'error');
    }
  };

  const handleDownloadCsvTemplate = () => {
    const csv = [
      '片名,集数范围,指定来源(可选)',
      '葬送的芙莉莲,1-12,',
      '庆余年 第二季,1-5,@tencent',
      '赴山海S01E01,,@iqiyi',
    ].join('\r\n');
    triggerBrowserDownload(
      '\uFEFF' + csv,
      'danmubox_影视名单模板.csv',
      'text/csv;charset=utf-8'
    );
    onNotify('已下载 CSV 名单模板', 'info');
  };

  const updateEntry = (id: string, patch: Partial<BatchMediaEntry>) => {
    setEntries((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
    );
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
      // Mode 1: Direct URL
      if (entry.mode === 'url') {
        const updated: BatchMediaEntry = {
          ...entry,
          status: 'resolved',
          matchedSource: entry.explicitSource || '直链',
          totalToDownload: 1,
        };
        updateEntry(entry.id, updated);
        return updated;
      }

      // Mode 2: Filename / SxxExx auto-match (/api/v2/match)
      if (entry.mode === 'match') {
        const tryPlatforms: Array<string | undefined> = entry.explicitSource
          ? [entry.explicitSource]
          : settings.sourcePriorityMode === 'sequential' &&
              enabledSources.length > 0
            ? [...enabledSources.map((s) => s.id), undefined]
            : [undefined];

        let bestMatches: BatchCandidateAnime[] = [];
        let matchedSourceLabel = '';

        for (const platform of tryPlatforms) {
          if (abortRef.current) break;
          const fileNamePayload = platform
            ? `${entry.queryTitle} @${platform}`
            : entry.queryTitle;
          try {
            const { result } = await matchVideoFile(profile, {
              fileName: fileNamePayload,
            });
            if (result.matches.length > 0) {
              // Group matches by animeId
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
            // Try next platform in sequential fallback mode
          }
        }

        if (bestMatches.length === 0) {
          throw new Error('未匹配到对应剧集');
        }

        const primary = bestMatches[0];
        const eps = primary.episodes || [];
        const updated: BatchMediaEntry = {
          ...entry,
          status: 'resolved',
          candidates: bestMatches,
          selectedCandidateId: primary.animeId,
          matchedSource: matchedSourceLabel,
          resolvedEpisodes: eps,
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
        // Query top priority platforms sequentially until we hit a match
        for (const src of enabledSources) {
          if (abortRef.current) break;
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
            // continue to next priority source
          }
        }
        // Fallback to plain search if @platform returned nothing
        if (rawCandidates.length === 0 && !abortRef.current) {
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
        // Default: Global search then rank strictly by sourcePriority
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

      const updated: BatchMediaEntry = {
        ...entry,
        status: 'resolved',
        candidates: rawCandidates.map((c) =>
          c.animeId === best.animeId
            ? { ...c, episodeCount: bangumi.episodes.length }
            : c
        ),
        selectedCandidateId: best.animeId,
        matchedSource: best.sourceHint,
        resolvedEpisodes: filteredEps,
        totalToDownload: filteredEps.length,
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
      if (cand.episodes && cand.episodes.length > 0) {
        const filtered = filterEpisodesByRange(
          cand.episodes,
          entry.episodeFilter
        );
        updateEntry(entry.id, {
          status: 'resolved',
          resolvedEpisodes: filtered,
          totalToDownload: filtered.length,
        });
      } else {
        const { bangumi } = await getBangumiDetail(profile, newAnimeId);
        const filtered = filterEpisodesByRange(
          bangumi.episodes,
          entry.episodeFilter
        );
        updateEntry(entry.id, {
          status: 'resolved',
          resolvedEpisodes: filtered,
          totalToDownload: filtered.length,
        });
      }
    } catch (err) {
      updateEntry(entry.id, {
        status: 'error',
        error: err instanceof Error ? err.message : '切换源失败',
      });
    }
  };

  const handleBatchResolve = async (): Promise<BatchMediaEntry[]> => {
    const targets = entries.filter((e) => e.selected);
    if (targets.length === 0) {
      onNotify('请先勾选需要解析的影视条目', 'error');
      return [];
    }

    abortRef.current = false;
    setRunning('resolving');
    const results: BatchMediaEntry[] = [];
    const concurrency = Math.max(1, Math.min(6, settings.batchConcurrency || 3));

    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (cursor < targets.length && !abortRef.current) {
        const item = targets[cursor++];
        const resolved = await resolveSingleEntry(item);
        results.push(resolved);
      }
    });

    await Promise.all(workers);
    setRunning('idle');

    const okCount = results.filter((r) => r.status === 'resolved').length;
    onNotify(
      abortRef.current
        ? `已中止解析，完成 ${okCount}/${targets.length} 项`
        : `解析完成：成功 ${okCount}/${targets.length} 项`,
      okCount > 0 ? 'success' : 'error'
    );
    return results;
  };

  const handleBatchDownload = async (preResolved?: BatchMediaEntry[]) => {
    const sourceList = preResolved || entries;
    const ready = sourceList.filter(
      (e) =>
        e.selected &&
        (e.status === 'resolved' || e.status === 'done') &&
        (e.mode === 'url' || e.resolvedEpisodes.length > 0)
    );

    if (ready.length === 0) {
      onNotify('请先执行「批量匹配解析」，确认已有匹配剧集后再下载', 'error');
      return;
    }

    abortRef.current = false;
    setRunning('downloading');
    const format = settings.defaultFormat;
    const meta = getFormatMeta(format);
    const useZip = settings.batchAsZip;
    const zip = useZip ? new JSZip() : null;
    let totalFilesDownloaded = 0;

    for (const entry of ready) {
      if (abortRef.current) break;

      const selectedCand = entry.candidates.find(
        (c) => c.animeId === entry.selectedCandidateId
      );
      const animeName = selectedCand?.animeTitle || entry.queryTitle;

      updateEntry(entry.id, {
        status: 'downloading',
        downloadedCount: 0,
        error: undefined,
      });

      if (entry.mode === 'url') {
        const fileName = `${sanitizeFileName(entry.queryTitle.slice(0, 60))}.${meta.extension}`;
        const logId = onAddDownloadLog({
          title: entry.queryTitle,
          fileName,
          format,
          status: 'downloading',
        });
        try {
          const res = await fetchCommentByUrl(profile, {
            endpoint: 'comment',
            url: entry.queryTitle,
            source: entry.explicitSource,
            format,
            duration: settings.includeDurationParam,
            assConfig: settings.assConfig,
            iptvConfig: settings.iptvConfig,
            iptvMeta: {
              title: entry.queryTitle,
              episode: '直链剧集',
              stem: fileName.replace(/\.[^/.]+$/, ''),
              keyword: entry.queryTitle,
              source: formatProvenanceSource(profile, entry.matchedSource),
            },
          });
          if (zip) {
            zip.file(fileName, res.content);
          } else {
            triggerBrowserDownload(res.content, fileName, res.mimeType);
          }
          onUpdateDownloadLog(logId, {
            status: 'done',
            count: res.count,
            sizeBytes:
              res.content instanceof Blob
                ? res.content.size
                : new Blob([res.content]).size,
          });
          totalFilesDownloaded++;
          updateEntry(entry.id, { status: 'done', downloadedCount: 1 });
        } catch (err) {
          const msg = err instanceof Error ? err.message : '直链抓取失败';
          onUpdateDownloadLog(logId, { status: 'error', error: msg });
          updateEntry(entry.id, { status: 'error', error: msg });
        }
        continue;
      }

      let okForEntry = 0;
      const folder =
        zip && settings.zipSubfolders
          ? zip.folder(sanitizeFileName(animeName))
          : zip;

      for (let i = 0; i < entry.resolvedEpisodes.length; i++) {
        if (abortRef.current) break;
        const ep = entry.resolvedEpisodes[i];
        const fileName = buildExportFileName(
          settings.filenameTemplate,
          {
            anime: animeName,
            episode: ep.episodeTitle,
            index: i + 1,
            videoName: VIDEO_EXT_RE.test(entry.queryTitle)
              ? entry.queryTitle
              : undefined,
          },
          format
        );
        const logId = onAddDownloadLog({
          title: `${animeName} · ${ep.episodeTitle}`,
          fileName,
          format,
          status: 'downloading',
        });

        try {
          const res = await fetchCommentById(profile, ep.episodeId, {
            format,
            duration: settings.includeDurationParam,
            assConfig: settings.assConfig,
            iptvConfig: settings.iptvConfig,
            iptvMeta: {
              title: animeName,
              episode: ep.episodeTitle,
              stem: fileName.replace(/\.[^/.]+$/, ''),
              animeId: selectedCand?.animeId,
              episodeId: ep.episodeId,
              keyword: entry.queryTitle,
              source: formatProvenanceSource(
                profile,
                selectedCand?.sourceHint || entry.matchedSource
              ),
            },
            title: `${animeName} - ${ep.episodeTitle}`,
          });
          if (folder) {
            folder.file(fileName, res.content);
          } else {
            triggerBrowserDownload(res.content, fileName, res.mimeType);
          }
          onUpdateDownloadLog(logId, {
            status: 'done',
            count: res.count,
            sizeBytes:
              res.content instanceof Blob
                ? res.content.size
                : new Blob([res.content]).size,
          });
          okForEntry++;
          totalFilesDownloaded++;
          updateEntry(entry.id, { downloadedCount: okForEntry });
        } catch (err) {
          onUpdateDownloadLog(logId, {
            status: 'error',
            error: err instanceof Error ? err.message : '下载失败',
          });
        }
      }

      updateEntry(entry.id, {
        status: okForEntry > 0 ? 'done' : 'error',
        error: okForEntry === 0 ? '所有剧集下载均失败' : undefined,
      });
    }

    if (zip && totalFilesDownloaded > 0) {
      const blob = await zip.generateAsync({ type: 'blob' });
      const dateStamp = new Date().toISOString().slice(0, 10);
      const zipName = `DanmuBox_批量弹幕_${dateStamp}_${meta.extension}.zip`;
      triggerBrowserDownload(blob, zipName, 'application/zip');
      onNotify(
        `批量打包完成：共 ${totalFilesDownloaded} 个弹幕文件（${zipName}）`,
        'success'
      );
    } else if (totalFilesDownloaded > 0) {
      onNotify(`批量下载完成：共 ${totalFilesDownloaded} 个弹幕文件`, 'success');
    }

    setRunning('idle');
  };

  const handleOneClickResolveAndDownload = async () => {
    const resolved = await handleBatchResolve();
    if (!abortRef.current && resolved.some((r) => r.status === 'resolved')) {
      await handleBatchDownload(resolved);
    }
  };

  const formatMeta = getFormatMeta(settings.defaultFormat);

  return (
    <div className="flex flex-col h-full min-h-0">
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
                onClick={() =>
                  onUpdateSettings({ sourcePriorityMode: 'rank' })
                }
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
                onClick={() =>
                  onUpdateSettings({ sourcePriorityMode: 'sequential' })
                }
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

      {/* Main Split Workspace: Left Import Panel + Right Batch Queue Table */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Import Pane */}
        <div className="lg:col-span-4 flex flex-col min-h-0 p-5 bg-slate-50/50 dark:bg-[#0D131F] overflow-y-auto space-y-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              导入影视名单
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              每行一条，支持纯剧名、集数范围（如{' '}
              <code className="font-mono text-slate-700 dark:text-slate-300">
                庆余年 | 1-12
              </code>
              ）、强制平台（
              <code className="font-mono text-slate-700 dark:text-slate-300">
                @tencent
              </code>
              ）、视频文件名或视频链接。
            </p>
          </div>

          <textarea
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            rows={8}
            placeholder={`示例格式（每行一条）：\n葬送的芙莉莲\n庆余年 第二季 | 1-12\n赴山海S01E28 @iqiyi\nhttps://v.qq.com/x/cover/...`}
            className="w-full p-3 text-xs font-mono leading-relaxed bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600 resize-y"
          />

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleImportText}
              disabled={!importText.trim()}
              className="flex-1 h-9 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <ListPlus className="w-4 h-4" />
              添加到下载队列
            </button>
          </div>

          {/* File Import Dropzone */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void handleFileUpload(e.dataTransfer.files);
            }}
            className="p-4 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900/60 text-center space-y-2"
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.csv,.json"
              multiple
              onChange={(e) => void handleFileUpload(e.target.files)}
              className="hidden"
            />
            <FileUp className="w-5 h-5 text-slate-400 mx-auto" />
            <p className="text-xs text-slate-600 dark:text-slate-300">
              拖入 <code className="font-mono">.txt</code> /{' '}
              <code className="font-mono">.csv</code> /{' '}
              <code className="font-mono">.json</code> 影视名单文件
            </p>
            <div className="flex items-center justify-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
              >
                选择本地文件
              </button>
              <span className="text-slate-300 dark:text-slate-700">|</span>
              <button
                type="button"
                onClick={handleDownloadCsvTemplate}
                className="text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 inline-flex items-center gap-1 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                下载 CSV 模板
              </button>
            </div>
          </div>

          {/* Packaging Options Summary */}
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
              <span>打包为单个 ZIP 文件</span>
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
          </div>
        </div>

        {/* Right Batch Queue Pane */}
        <div className="lg:col-span-8 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {/* Action Toolbar */}
          <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              队列共 <strong className="text-slate-900 dark:text-slate-100">{entries.length}</strong> 项 · 已选{' '}
              <strong className="text-slate-900 dark:text-slate-100">{selectedEntries.length}</strong> 项 · 待下载{' '}
              <strong className="text-slate-900 dark:text-slate-100">{totalResolvedEpisodes}</strong> 集
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {entries.length > 0 && running === 'idle' && (
                <button
                  type="button"
                  onClick={() => setEntries([])}
                  className="h-8 px-2.5 text-xs text-slate-600 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  清空队列
                </button>
              )}

              {running !== 'idle' ? (
                <button
                  type="button"
                  onClick={() => {
                    abortRef.current = true;
                  }}
                  className="h-8 px-3 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5" />
                  停止任务
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={selectedEntries.length === 0}
                    onClick={() => void handleBatchResolve()}
                    className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    1. 批量匹配解析
                  </button>
                  <button
                    type="button"
                    disabled={totalResolvedEpisodes === 0}
                    onClick={() => void handleBatchDownload()}
                    className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {settings.batchAsZip ? (
                      <FolderArchive className="w-3.5 h-3.5" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    2. 批量下载
                  </button>
                  <button
                    type="button"
                    disabled={selectedEntries.length === 0}
                    onClick={() => void handleOneClickResolveAndDownload()}
                    className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    一键匹配并下载
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Queue Data Grid */}
          <div className="flex-1 overflow-y-auto">
            {entries.length === 0 ? (
              <div className="p-12 text-center space-y-2">
                <FolderArchive className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  批量队列为空
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  在左侧粘贴多行影视名单或拖入 CSV / TXT 文件，系统将按您设置的弹幕来源优先级自动匹配并批量下载。
                </p>
              </div>
            ) : (
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="w-10 px-4 py-2.5">
                      <input
                        type="checkbox"
                        checked={
                          entries.length > 0 &&
                          entries.every((e) => e.selected)
                        }
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setEntries((prev) =>
                            prev.map((item) => ({ ...item, selected: checked }))
                          );
                        }}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                    </th>
                    <th className="py-2.5">影视名称 / 模式</th>
                    <th className="w-28 py-2.5">集数范围</th>
                    <th className="py-2.5">命中作品与弹幕源</th>
                    <th className="w-32 py-2.5">状态</th>
                    <th className="w-16 px-4 py-2.5 text-right">移除</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
                  {entries.map((item) => (
                    <tr
                      key={item.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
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
                      <td className="py-3 pr-3 align-top">
                        <div className="font-medium text-sm text-slate-900 dark:text-slate-100 break-all">
                          {item.queryTitle}
                        </div>
                        <div className="mt-0.5 text-slate-500 dark:text-slate-400">
                          {item.mode === 'url'
                            ? '直链抓取'
                            : item.mode === 'match'
                              ? '文件名智能匹配'
                              : '番剧关键词搜索'}
                          {item.explicitSource && (
                            <>
                              {' '}
                              · 指定 @{item.explicitSource}
                            </>
                          )}
                        </div>
                      </td>
                      <td className="py-3 pr-3 align-top">
                        {item.mode === 'search' ? (
                          <input
                            type="text"
                            value={item.episodeFilter}
                            onChange={(e) =>
                              updateEntry(item.id, {
                                episodeFilter: e.target.value,
                              })
                            }
                            placeholder="全部"
                            className="w-24 h-7 px-2 font-mono text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                          />
                        ) : (
                          <span className="text-slate-400">单集</span>
                        )}
                      </td>
                      <td className="py-3 pr-3 align-top">
                        {item.candidates.length > 0 ? (
                          <div className="space-y-1">
                            <select
                              value={item.selectedCandidateId}
                              onChange={(e) =>
                                void handleSwitchCandidate(
                                  item,
                                  Number(e.target.value)
                                )
                              }
                              className="w-full max-w-[260px] h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                            >
                              {item.candidates.map((c) => (
                                <option key={c.animeId} value={c.animeId}>
                                  [{c.sourceHint}] {c.animeTitle}
                                  {c.episodeCount > 0
                                    ? ` (${c.episodeCount}集)`
                                    : ''}
                                </option>
                              ))}
                            </select>
                            <div className="text-slate-500 dark:text-slate-400 tabular-nums">
                              将下载 {item.resolvedEpisodes.length} 集
                              {item.matchedSource
                                ? ` · 来源 ${item.matchedSource}`
                                : ''}
                            </div>
                          </div>
                        ) : item.mode === 'url' && item.status !== 'idle' ? (
                          <span className="text-slate-600 dark:text-slate-300">
                            直链单集就绪
                          </span>
                        ) : (
                          <span className="text-slate-400">待解析</span>
                        )}
                      </td>
                      <td className="py-3 pr-3 align-top">
                        {item.status === 'idle' && (
                          <span className="text-slate-500">等待解析</span>
                        )}
                        {item.status === 'resolving' && (
                          <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            解析中
                          </span>
                        )}
                        {item.status === 'resolved' && (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            已匹配
                          </span>
                        )}
                        {item.status === 'downloading' && (
                          <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 font-mono tabular-nums">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            {item.downloadedCount}/{item.totalToDownload}
                          </span>
                        )}
                        {item.status === 'done' && (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium tabular-nums">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            已完成 ({item.downloadedCount})
                          </span>
                        )}
                        {item.status === 'error' && (
                          <span
                            className="inline-flex items-start gap-1 text-red-600 dark:text-red-400"
                            title={item.error}
                          >
                            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span className="line-clamp-2">
                              {item.error || '失败'}
                            </span>
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right align-top">
                        <button
                          type="button"
                          onClick={() =>
                            setEntries((prev) =>
                              prev.filter((e) => e.id !== item.id)
                            )
                          }
                          className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                          title="移除条目"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
