import React, { useMemo, useState } from 'react';
import JSZip from 'jszip';
import {
  BookmarkPlus,
  Check,
  Copy,
  Download,
  Eye,
  Film,
  Loader2,
  Package,
  Search,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type {
  AnimeSearchItem,
  AppSettings,
  BangumiDetail,
  DanmuInspectionPayload,
  EpisodeItem,
  EpisodeSearchAnime,
  ServerProfile,
} from '../types/danmu';
import {
  addFavorite,
  buildDirectApiUrl,
  fetchCommentById,
  formatProvenanceSource,
  getBangumiDetail,
  searchAnime,
  searchEpisodes,
} from '../lib/danmuApi';
import {
  buildExportFileName,
  getFormatMeta,
  parseDanmuText,
  PLATFORM_TAGS,
  triggerBrowserDownload,
} from '../lib/danmuFormats';
import {
  detectItemSource,
  sortAnimesBySourcePriority,
} from '../lib/storage';

interface SearchViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onInspect: (payload: DanmuInspectionPayload) => void;
  onDownloadAndClean: (payload: DanmuInspectionPayload, autoStart?: boolean) => void;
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
  onOpenSettings: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export const SearchView: React.FC<SearchViewProps> = ({
  profile,
  settings,
  onUpdateSettings,
  onInspect,
  onDownloadAndClean,
  onAddDownloadLog,
  onUpdateDownloadLog,
  onOpenSettings,
  onNotify,
}) => {
  const [customLimitMode, setCustomLimitMode] = useState(false);
  const [searchMode, setSearchMode] = useState<'anime' | 'episodes'>('anime');
  const [keyword, setKeyword] = useState('');
  const [episodeFilterInput, setEpisodeFilterInput] = useState('');
  const [applyPrioritySort, setApplyPrioritySort] = useState(true);
  const [searching, setSearching] = useState(false);
  const [searchLatency, setSearchLatency] = useState<number | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [animeResults, setAnimeResults] = useState<AnimeSearchItem[]>([]);
  const [episodeSearchResults, setEpisodeSearchResults] = useState<
    EpisodeSearchAnime[]
  >([]);

  const [selectedAnimeId, setSelectedAnimeId] = useState<number | null>(null);
  const [bangumiDetail, setBangumiDetail] = useState<BangumiDetail | null>(
    null
  );
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [selectedEpisodeIds, setSelectedEpisodeIds] = useState<Set<number>>(
    new Set()
  );
  const [busyEpisodeId, setBusyEpisodeId] = useState<number | null>(null);
  const [batchDownloading, setBatchDownloading] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [favoriting, setFavoriting] = useState(false);

  const enabledSources = useMemo(
    () => settings.sourcePriority.filter((s) => s.enabled),
    [settings.sourcePriority]
  );

  const sortedAnimeList = useMemo(() => {
    const rawList =
      searchMode === 'anime' ? animeResults : episodeSearchResults;
    if (!applyPrioritySort) return rawList;
    return sortAnimesBySourcePriority(rawList, settings.sourcePriority, false);
  }, [
    animeResults,
    episodeSearchResults,
    searchMode,
    applyPrioritySort,
    settings.sourcePriority,
  ]);

  const activeEpisodes: EpisodeItem[] = useMemo(() => {
    if (searchMode === 'episodes') {
      const found = episodeSearchResults.find(
        (a) => a.animeId === selectedAnimeId
      );
      return found?.episodes || [];
    }
    return bangumiDetail?.episodes || [];
  }, [searchMode, episodeSearchResults, selectedAnimeId, bangumiDetail]);

  const activeAnimeTitle = useMemo(() => {
    if (searchMode === 'episodes') {
      return (
        episodeSearchResults.find((a) => a.animeId === selectedAnimeId)
          ?.animeTitle || ''
      );
    }
    return bangumiDetail?.animeTitle || '';
  }, [searchMode, episodeSearchResults, selectedAnimeId, bangumiDetail]);

  const activeAnimeSummary = useMemo(() => {
    if (searchMode === 'episodes') {
      return (
        episodeSearchResults.find((a) => a.animeId === selectedAnimeId)
          ?.summary || ''
      );
    }
    return bangumiDetail?.summary || '';
  }, [searchMode, episodeSearchResults, selectedAnimeId, bangumiDetail]);

  const activeAnimeSourceLabel = useMemo(() => {
    const found =
      searchMode === 'episodes'
        ? episodeSearchResults.find((a) => a.animeId === selectedAnimeId)
        : bangumiDetail ||
          animeResults.find((a) => a.animeId === selectedAnimeId);
    if (!found) return undefined;
    return (
      detectItemSource(found, settings.sourcePriority)?.label ||
      found.source ||
      found.typeDescription
    );
  }, [
    searchMode,
    episodeSearchResults,
    animeResults,
    bangumiDetail,
    selectedAnimeId,
    settings.sourcePriority,
  ]);

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const q = keyword.trim();
    if (!q) return;

    setSearching(true);
    setSearchError(null);
    setSelectedEpisodeIds(new Set());

    try {
      if (searchMode === 'anime') {
        const res = await searchAnime(profile, q);
        setAnimeResults(res.animes);
        setSearchLatency(res.latencyMs);
        const ordered = applyPrioritySort
          ? sortAnimesBySourcePriority(res.animes, settings.sourcePriority)
          : res.animes;
        if (ordered.length > 0) {
          void handleSelectAnime(ordered[0]);
        } else {
          setSelectedAnimeId(null);
          setBangumiDetail(null);
        }
      } else {
        const res = await searchEpisodes(
          profile,
          q,
          episodeFilterInput.trim() || undefined
        );
        setEpisodeSearchResults(res.animes);
        setSearchLatency(res.latencyMs);
        const ordered = applyPrioritySort
          ? sortAnimesBySourcePriority(res.animes, settings.sourcePriority)
          : res.animes;
        if (ordered.length > 0) {
          setSelectedAnimeId(ordered[0].animeId);
        } else {
          setSelectedAnimeId(null);
        }
      }
    } catch (err) {
      setSearchError(
        err instanceof Error ? err.message : '搜索失败，请检查服务器设置'
      );
    } finally {
      setSearching(false);
    }
  };

  const handleSelectAnime = async (item: AnimeSearchItem) => {
    setSelectedAnimeId(item.animeId);
    setSelectedEpisodeIds(new Set());
    if (searchMode === 'episodes') {
      return;
    }

    setLoadingDetail(true);
    setDetailError(null);
    try {
      const { bangumi } = await getBangumiDetail(profile, item.animeId);
      setBangumiDetail({
        ...bangumi,
        animeTitle: bangumi.animeTitle || item.animeTitle,
        imageUrl: bangumi.imageUrl || item.imageUrl,
        source: bangumi.source || item.source,
      });
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : '获取剧集详情失败');
      setBangumiDetail(null);
    } finally {
      setLoadingDetail(false);
    }
  };

  const togglePlatformTag = (tag: string) => {
    const cleaned = keyword.replace(/\s*@[a-zA-Z0-9_-]+/g, '').trim();
    if (keyword.includes(tag)) {
      setKeyword(cleaned);
    } else {
      setKeyword(cleaned ? `${cleaned} ${tag}` : tag);
    }
  };

  const toggleEpisodeSelection = (episodeId: number) => {
    setSelectedEpisodeIds((prev) => {
      const next = new Set(prev);
      if (next.has(episodeId)) next.delete(episodeId);
      else next.add(episodeId);
      return next;
    });
  };

  const toggleSelectAllEpisodes = () => {
    if (selectedEpisodeIds.size === activeEpisodes.length) {
      setSelectedEpisodeIds(new Set());
    } else {
      setSelectedEpisodeIds(new Set(activeEpisodes.map((ep) => ep.episodeId)));
    }
  };

  const handleDownloadSingle = async (ep: EpisodeItem, idx: number) => {
    const format = settings.defaultFormat;
    const fileName = buildExportFileName(
      settings.filenameTemplate,
      {
        anime: activeAnimeTitle,
        episode: ep.episodeTitle,
        index: idx + 1,
      },
      format
    );
    const logId = onAddDownloadLog({
      title: `${activeAnimeTitle} · ${ep.episodeTitle}`,
      fileName,
      format,
      status: 'downloading',
    });

    setBusyEpisodeId(ep.episodeId);
    try {
      const stem = fileName.replace(/\.[^/.]+$/, '');
      const res = await fetchCommentById(profile, ep.episodeId, {
        format,
        duration: settings.includeDurationParam,
        assConfig: settings.assConfig,
        iptvConfig: settings.iptvConfig,
        iptvMeta: {
          title: activeAnimeTitle || `作品 #${selectedAnimeId ?? ep.episodeId}`,
          episode: ep.episodeTitle,
          stem,
          animeId: selectedAnimeId ?? undefined,
          episodeId: ep.episodeId,
          keyword: keyword.trim() || undefined,
          source: formatProvenanceSource(profile, activeAnimeSourceLabel),
        },
        title: `${activeAnimeTitle} - ${ep.episodeTitle}`,
      });
      triggerBrowserDownload(res.content, fileName, res.mimeType);
      const sizeBytes =
        res.content instanceof Blob
          ? res.content.size
          : new Blob([res.content]).size;
      onUpdateDownloadLog(logId, {
        status: 'done',
        count: res.count,
        sizeBytes,
      });
      onNotify(
        `已下载 ${fileName}${
          res.count !== undefined
            ? res.sampled && res.downloadedCount
              ? `（均匀采样 ${res.count.toLocaleString()} / 全量 ${res.downloadedCount.toLocaleString()} 条）`
              : `（全量 ${res.count.toLocaleString()} 条弹幕）`
            : ''
        }`,
        'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '下载弹幕失败';
      onUpdateDownloadLog(logId, { status: 'error', error: msg });
      onNotify(msg, 'error');
    } finally {
      setBusyEpisodeId(null);
    }
  };

  const handleInspectSingle = async (ep: EpisodeItem) => {
    setBusyEpisodeId(ep.episodeId);
    try {
      const res = await fetchCommentById(profile, ep.episodeId, {
        format: 'json',
        duration: true,
      });
      const rawText = res.rawText || (typeof res.content === 'string' ? res.content : '');
      const parsed = parseDanmuText(rawText);
      onInspect({
        title: activeAnimeTitle || `剧集 #${ep.episodeId}`,
        subtitle: ep.episodeTitle,
        sourceLabel: formatProvenanceSource(profile, activeAnimeSourceLabel),
        animeId: selectedAnimeId ?? undefined,
        commentId: ep.episodeId,
        keyword: keyword.trim() || undefined,
        videoDuration: res.videoDuration ?? parsed.videoDuration,
        rawText,
        rawFormat: 'json',
        items: parsed.items,
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '加载弹幕预览失败', 'error');
    } finally {
      setBusyEpisodeId(null);
    }
  };

  const handleDownloadAndCleanSingle = async (ep: EpisodeItem, idx: number) => {
    const format = settings.defaultFormat;
    const fileName = buildExportFileName(
      settings.filenameTemplate,
      {
        anime: activeAnimeTitle,
        episode: ep.episodeTitle,
        index: idx + 1,
      },
      format
    );
    const logId = onAddDownloadLog({
      title: `${activeAnimeTitle} · ${ep.episodeTitle}`,
      fileName,
      format,
      status: 'downloading',
    });

    setBusyEpisodeId(ep.episodeId);
    try {
      const stem = fileName.replace(/\.[^/.]+$/, '');
      const sourceLabel = formatProvenanceSource(profile, activeAnimeSourceLabel);
      const res = await fetchCommentById(profile, ep.episodeId, {
        format,
        duration: true,
        assConfig: settings.assConfig,
        iptvConfig: settings.iptvConfig,
        iptvMeta: {
          title: activeAnimeTitle || `作品 #${selectedAnimeId ?? ep.episodeId}`,
          episode: ep.episodeTitle,
          stem,
          animeId: selectedAnimeId ?? undefined,
          episodeId: ep.episodeId,
          keyword: keyword.trim() || undefined,
          source: sourceLabel,
        },
        title: `${activeAnimeTitle} - ${ep.episodeTitle}`,
      });

      // Save raw file locally as part of 1-click download & clean
      triggerBrowserDownload(res.content, fileName, res.mimeType);
      const sizeBytes =
        res.content instanceof Blob
          ? res.content.size
          : new Blob([res.content]).size;
      onUpdateDownloadLog(logId, {
        status: 'done',
        count: res.count,
        sizeBytes,
      });

      const parseSource =
        typeof res.content === 'string' && format !== 'ass'
          ? res.content
          : res.rawText || '';
      const parsed = parseDanmuText(parseSource);
      if (parsed.items.length === 0) {
        onNotify('该剧集未解析出可清洗弹幕（原始文件已下载）', 'error');
        return;
      }

      onDownloadAndClean(
        {
          title: activeAnimeTitle || `剧集 #${ep.episodeId}`,
          subtitle: ep.episodeTitle,
          sourceLabel,
          animeId: selectedAnimeId ?? undefined,
          commentId: ep.episodeId,
          keyword: keyword.trim() || undefined,
          videoDuration: res.videoDuration ?? parsed.videoDuration,
          rawText: parseSource,
          rawFormat: parsed.iptvMeta ? 'iptv-raw-v1' : format,
          items: parsed.items,
          iptvMeta: parsed.iptvMeta,
        },
        false
      );
      onNotify(
        `已下载 ${fileName}（${
          res.sampled && res.downloadedCount
            ? `采样 ${parsed.items.length.toLocaleString()} / 全量 ${res.downloadedCount.toLocaleString()} 条`
            : `全量 ${parsed.items.length.toLocaleString()} 条`
        }）并导入弹幕清洗，可调整参数后开始清洗`,
        'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '下载并导入清洗失败';
      onUpdateDownloadLog(logId, { status: 'error', error: msg });
      onNotify(msg, 'error');
    } finally {
      setBusyEpisodeId(null);
    }
  };

  const handleCopyDirectUrl = (ep: EpisodeItem) => {
    const meta = getFormatMeta(settings.defaultFormat);
    const url = buildDirectApiUrl(profile, `/api/v2/comment/${ep.episodeId}`, {
      format: meta.apiFormatParam,
      duration: settings.includeDurationParam ? 'true' : undefined,
    });
    navigator.clipboard.writeText(url);
    setCopiedId(ep.episodeId);
    onNotify('已复制直链（可直接粘贴到 Infuse / VidHub / PotPlayer）', 'info');
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleBatchDownloadSelected = async () => {
    const chosen = activeEpisodes
      .map((ep, idx) => ({ ep, idx }))
      .filter(({ ep }) => selectedEpisodeIds.has(ep.episodeId));

    if (chosen.length === 0) return;

    setBatchDownloading(true);
    setBatchProgress({ done: 0, total: chosen.length });
    const format = settings.defaultFormat;
    const useZip = settings.batchAsZip && chosen.length > 1;
    const zip = useZip ? new JSZip() : null;
    let successCount = 0;

    for (let i = 0; i < chosen.length; i++) {
      const { ep, idx } = chosen[i];
      const fileName = buildExportFileName(
        settings.filenameTemplate,
        {
          anime: activeAnimeTitle,
          episode: ep.episodeTitle,
          index: idx + 1,
        },
        format
      );
      const logId = onAddDownloadLog({
        title: `${activeAnimeTitle} · ${ep.episodeTitle}`,
        fileName,
        format,
        status: 'downloading',
      });

      try {
        const stem = fileName.replace(/\.[^/.]+$/, '');
        const res = await fetchCommentById(profile, ep.episodeId, {
          format,
          duration: settings.includeDurationParam,
          assConfig: settings.assConfig,
          iptvConfig: settings.iptvConfig,
          iptvMeta: {
            title: activeAnimeTitle || `作品 #${selectedAnimeId ?? ep.episodeId}`,
            episode: ep.episodeTitle,
            stem,
            animeId: selectedAnimeId ?? undefined,
            episodeId: ep.episodeId,
            keyword: keyword.trim() || undefined,
            source: formatProvenanceSource(profile, activeAnimeSourceLabel),
          },
          title: `${activeAnimeTitle} - ${ep.episodeTitle}`,
        });
        const sizeBytes =
          res.content instanceof Blob
            ? res.content.size
            : new Blob([res.content]).size;

        if (zip) {
          zip.file(fileName, res.content);
        } else {
          triggerBrowserDownload(res.content, fileName, res.mimeType);
        }
        onUpdateDownloadLog(logId, {
          status: 'done',
          count: res.count,
          sizeBytes,
        });
        successCount++;
      } catch (err) {
        onUpdateDownloadLog(logId, {
          status: 'error',
          error: err instanceof Error ? err.message : '下载失败',
        });
      }
      setBatchProgress({ done: i + 1, total: chosen.length });
    }

    if (zip && successCount > 0) {
      const blob = await zip.generateAsync({ type: 'blob' });
      const zipName = `${activeAnimeTitle || 'danmu_batch'}_${getFormatMeta(format).extension}.zip`;
      triggerBrowserDownload(blob, zipName, 'application/zip');
      onNotify(`已打包下载 ${successCount} 集弹幕至 ${zipName}`, 'success');
    } else if (successCount > 0) {
      onNotify(`已完成 ${successCount}/${chosen.length} 集弹幕下载`, 'success');
    }

    setBatchDownloading(false);
    setBatchProgress(null);
  };

  const handleAddCurrentFavorite = async () => {
    const q = keyword.trim();
    if (!q) return;
    setFavoriting(true);
    try {
      await addFavorite(profile, q);
      onNotify(`已将「${q}」加入服务器收藏与持久缓存`, 'success');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '收藏失败', 'error');
    } finally {
      setFavoriting(false);
    }
  };

  const defaultFormatMeta = getFormatMeta(settings.defaultFormat);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Search Bar & Platform Helper */}
      <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 space-y-3">
        <form onSubmit={handleSearch} className="flex flex-wrap items-center gap-3">
          <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800/80 rounded-lg border border-slate-200/80 dark:border-slate-700/80 shrink-0">
            <button
              type="button"
              onClick={() => setSearchMode('anime')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                searchMode === 'anime'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              番剧搜索
            </button>
            <button
              type="button"
              onClick={() => setSearchMode('episodes')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                searchMode === 'episodes'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              剧集直搜
            </button>
          </div>

          <div className="relative flex-1 min-w-[260px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="输入剧名、番剧名或关键词（支持后缀 @tencent / @iqiyi / @bilibili 等）"
              className="w-full h-9 pl-9 pr-3 text-sm bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
            />
          </div>

          {searchMode === 'episodes' && (
            <input
              type="text"
              value={episodeFilterInput}
              onChange={(e) => setEpisodeFilterInput(e.target.value)}
              placeholder="可选集数（如 1）"
              className="w-36 h-9 px-3 text-sm bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
            />
          )}

          <button
            type="submit"
            disabled={searching || !keyword.trim()}
            className="h-9 px-4 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {searching ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Search className="w-4 h-4" />
            )}
            搜索
          </button>

          {keyword.trim() && (
            <button
              type="button"
              onClick={handleAddCurrentFavorite}
              disabled={favoriting}
              title="加入 /api/v2/favorite 持久化缓存"
              className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {favoriting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <BookmarkPlus className="w-3.5 h-3.5" />
              )}
              收藏缓存
            </button>
          )}
        </form>

        {/* Source Quick-Append & Priority Bar */}
        <div className="space-y-1.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-slate-500 dark:text-slate-400 mr-0.5">
                指定平台：
              </span>
              {enabledSources.slice(0, 8).map((src) => {
                const active = keyword.includes(src.tag);
                const meta = PLATFORM_TAGS.find((p) => p.id === src.id);
                return (
                  <button
                    key={src.id}
                    type="button"
                    title={meta?.poolNote || `${src.label} (${src.tag})`}
                    onClick={() => togglePlatformTag(src.tag)}
                    className={`px-2 py-1 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer inline-flex items-baseline gap-1 ${
                      active
                        ? 'bg-blue-600 text-white font-medium'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    <span>{src.label}</span>
                    {meta?.shortCap && (
                      <span
                        className={`text-[10px] font-mono ${
                          active
                            ? 'text-blue-100'
                            : 'text-slate-400 dark:text-slate-500'
                        }`}
                      >
                        {meta.shortCap}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={applyPrioritySort}
                  onChange={(e) => setApplyPrioritySort(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                按来源优先级排序
              </label>
              <button
                type="button"
                onClick={onOpenSettings}
                className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                调整优先级
              </button>
            </div>
          </div>

          {/* Dynamic platform danmu pool limit note */}
          {(() => {
            const activeMeta = PLATFORM_TAGS.find((p) => keyword.includes(p.tag));
            return (
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                {activeMeta ? (
                  <>
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      {activeMeta.label}弹幕池上限说明：
                    </span>
                    {activeMeta.poolNote}
                  </>
                ) : (
                  <>
                    各平台上游全量拉取参考：
                    <span className="text-slate-700 dark:text-slate-300 font-medium">
                      腾讯视频
                    </span>
                    按 30 秒分段全量拉取（短番约 6,000+ 条，剧集/电影可达 3～10 万+ 条，需全量优先选）；
                    <span className="text-slate-700 dark:text-slate-300 font-medium">
                      爱奇艺
                    </span>
                    全量约 1,100～20,000+ 条；
                    <span className="text-slate-700 dark:text-slate-300 font-medium">
                      B站
                    </span>
                    受公开池时长限制（短番 ~1,400 / 长片 ~9,600 条）。右侧剧集栏下载时可直接选择「全量」或指定弹幕总量。
                  </>
                )}
              </p>
            );
          })()}
        </div>
      </div>

      {/* Error Notice */}
      {searchError && (
        <div className="mx-6 mt-4 px-4 py-3 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg flex items-center justify-between gap-4">
          <span>{searchError}</span>
          <button
            type="button"
            onClick={onOpenSettings}
            className="text-xs font-medium underline whitespace-nowrap shrink-0 cursor-pointer"
          >
            检查 API 服务器配置
          </button>
        </div>
      )}

      {/* Split Results & Episode Table */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Pane: Matched Animes */}
        <div className="lg:col-span-4 flex flex-col min-h-0 bg-slate-50/50 dark:bg-[#0D131F]">
          <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 shrink-0">
            <span>
              匹配作品 · <strong className="font-mono tabular-nums text-slate-900 dark:text-slate-100">{sortedAnimeList.length}</strong>
            </span>
            {searchLatency !== null && (
              <span className="font-mono tabular-nums">{searchLatency} ms</span>
            )}
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70">
            {searching ? (
              <div className="p-5 space-y-3">
                {[1, 2, 3, 4].map((n) => (
                  <div
                    key={n}
                    className="h-14 rounded-lg bg-slate-200/60 dark:bg-slate-800/60 animate-pulse"
                  />
                ))}
              </div>
            ) : sortedAnimeList.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <Film className="w-8 h-8 text-slate-300 dark:text-slate-700 mx-auto" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  输入影视或番剧关键词开始搜索
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  当前接口：{profile.baseUrl}
                  <br />
                  默认下载格式：{defaultFormatMeta.label}
                </p>
              </div>
            ) : (
              sortedAnimeList.map((anime) => {
                const isSelected = anime.animeId === selectedAnimeId;
                const detectedSource = detectItemSource(
                  anime,
                  settings.sourcePriority
                );
                return (
                  <button
                    key={anime.animeId}
                    type="button"
                    onClick={() => handleSelectAnime(anime)}
                    className={`w-full text-left px-5 py-3.5 transition-colors flex items-start gap-3 cursor-pointer ${
                      isSelected
                        ? 'bg-blue-50/70 dark:bg-blue-950/30'
                        : 'hover:bg-white dark:hover:bg-slate-900/50'
                    }`}
                  >
                    {anime.imageUrl ? (
                      <img
                        src={anime.imageUrl}
                        alt={anime.animeTitle}
                        referrerPolicy="no-referrer"
                        className="w-10 h-14 object-cover rounded border border-slate-200 dark:border-slate-800 shrink-0 bg-slate-100 dark:bg-slate-800"
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).style.display =
                            'none';
                        }}
                      />
                    ) : (
                      <div className="w-10 h-14 rounded border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800/80 flex items-center justify-center shrink-0 text-slate-400">
                        <Film className="w-4 h-4" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div
                        className={`text-sm font-medium truncate ${
                          isSelected
                            ? 'text-blue-700 dark:text-blue-300'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {anime.animeTitle}
                      </div>
                      <div className="mt-1 flex items-center flex-wrap gap-x-1.5 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                        <span className="font-mono tabular-nums">
                          #{anime.animeId}
                        </span>
                        {detectedSource && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-slate-700 dark:text-slate-300 font-medium">
                              {detectedSource.label}
                            </span>
                          </>
                        )}
                        {anime.typeDescription && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{anime.typeDescription}</span>
                          </>
                        )}
                        {anime.episodeCount !== undefined && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">
                              {anime.episodeCount} 集
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Pane: Episode Grid & Batch Download Toolbar */}
        <div className="lg:col-span-8 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
                {activeAnimeTitle || '剧集列表'}
              </h2>
              {activeEpisodes.length > 0 && (
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                  共 {activeEpisodes.length} 集 · 已选 {selectedEpisodeIds.size}{' '}
                  集 · 格式 {defaultFormatMeta.label} · 总量{' '}
                  {settings.iptvConfig.maxComments === 0
                    ? '全量不限'
                    : `上限 ${settings.iptvConfig.maxComments.toLocaleString()} 条`}
                </p>
              )}
            </div>

            {activeEpisodes.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap shrink-0">
                {/* Per-download Danmaku Quantity Selector */}
                <div className="inline-flex items-center gap-1.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md px-2 h-8 text-xs">
                  <span className="text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
                    弹幕总量
                  </span>
                  <select
                    aria-label="选择下载弹幕总量"
                    value={
                      customLimitMode ||
                      ![0, 3000, 5000, 10000, 20000].includes(settings.iptvConfig.maxComments)
                        ? 'custom'
                        : String(settings.iptvConfig.maxComments)
                    }
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === 'custom') {
                        setCustomLimitMode(true);
                        if (settings.iptvConfig.maxComments === 0) {
                          onUpdateSettings({
                            iptvConfig: {
                              ...settings.iptvConfig,
                              maxComments: 8000,
                            },
                          });
                        }
                      } else {
                        setCustomLimitMode(false);
                        onUpdateSettings({
                          iptvConfig: {
                            ...settings.iptvConfig,
                            maxComments: Number(val) || 0,
                          },
                        });
                      }
                    }}
                    className="bg-transparent text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none cursor-pointer"
                  >
                    <option value="0">全量</option>
                    <option value="3000">3,000 条</option>
                    <option value="5000">5,000 条</option>
                    <option value="10000">10,000 条</option>
                    <option value="20000">20,000 条</option>
                    <option value="custom">自定义</option>
                  </select>
                  {(customLimitMode ||
                    ![0, 3000, 5000, 10000, 20000].includes(settings.iptvConfig.maxComments)) && (
                    <input
                      type="number"
                      min={0}
                      max={200000}
                      step={500}
                      aria-label="自定义下载弹幕条数"
                      value={settings.iptvConfig.maxComments}
                      onChange={(e) =>
                        onUpdateSettings({
                          iptvConfig: {
                            ...settings.iptvConfig,
                            maxComments: Math.max(0, Math.min(200000, Number(e.target.value) || 0)),
                          },
                        })
                      }
                      className="w-20 h-6 px-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                      placeholder="0=全量"
                    />
                  )}
                </div>

                <button
                  type="button"
                  disabled={busyEpisodeId !== null || batchDownloading}
                  onClick={() => {
                    const targetIdx =
                      selectedEpisodeIds.size > 0
                        ? activeEpisodes.findIndex((ep) =>
                            selectedEpisodeIds.has(ep.episodeId)
                          )
                        : 0;
                    const safeIdx = targetIdx >= 0 ? targetIdx : 0;
                    const targetEp = activeEpisodes[safeIdx];
                    if (targetEp) {
                      void handleDownloadAndCleanSingle(targetEp, safeIdx);
                    }
                  }}
                  className="h-8 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/60 disabled:opacity-50 rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {busyEpisodeId !== null ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  一键下载并清洗
                </button>
                <button
                  type="button"
                  onClick={toggleSelectAllEpisodes}
                  className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {selectedEpisodeIds.size === activeEpisodes.length
                    ? '取消全选'
                    : '全选剧集'}
                </button>
                <button
                  type="button"
                  disabled={selectedEpisodeIds.size === 0 || batchDownloading}
                  onClick={handleBatchDownloadSelected}
                  className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {batchDownloading ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      下载中 {batchProgress?.done}/{batchProgress?.total}
                    </>
                  ) : settings.batchAsZip && selectedEpisodeIds.size > 1 ? (
                    <>
                      <Package className="w-3.5 h-3.5" />
                      打包下载所选 ({selectedEpisodeIds.size})
                    </>
                  ) : (
                    <>
                      <Download className="w-3.5 h-3.5" />
                      批量下载 ({selectedEpisodeIds.size})
                    </>
                  )}
                </button>
              </div>
            )}
          </div>

          {activeAnimeSummary && (
            <div className="px-6 py-2.5 text-xs text-slate-600 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800/80 line-clamp-2 shrink-0">
              {activeAnimeSummary}
            </div>
          )}

          <div className="flex-1 overflow-y-auto">
            {loadingDetail ? (
              <div className="p-6 space-y-2.5">
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <div
                    key={n}
                    className="h-10 rounded bg-slate-100 dark:bg-slate-800/70 animate-pulse"
                  />
                ))}
              </div>
            ) : detailError ? (
              <div className="p-8 text-center text-sm text-red-600 dark:text-red-400">
                {detailError}
              </div>
            ) : activeEpisodes.length === 0 ? (
              <div className="p-12 text-center text-sm text-slate-500 dark:text-slate-400">
                在左侧选择一部作品以查看全部剧集并下载弹幕
              </div>
            ) : (
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="w-10 px-4 py-2.5">
                      <input
                        type="checkbox"
                        checked={
                          activeEpisodes.length > 0 &&
                          selectedEpisodeIds.size === activeEpisodes.length
                        }
                        onChange={toggleSelectAllEpisodes}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                    </th>
                    <th className="w-14 py-2.5">序号</th>
                    <th className="py-2.5">剧集标题</th>
                    <th className="w-28 py-2.5 font-mono">Comment ID</th>
                    <th className="w-64 px-4 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-sm">
                  {activeEpisodes.map((ep, idx) => {
                    const checked = selectedEpisodeIds.has(ep.episodeId);
                    const isBusy = busyEpisodeId === ep.episodeId;
                    return (
                      <tr
                        key={ep.episodeId}
                        className={`transition-colors ${
                          checked
                            ? 'bg-blue-50/40 dark:bg-blue-950/20'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="px-4 py-2.5">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              toggleEpisodeSelection(ep.episodeId)
                            }
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                          />
                        </td>
                        <td className="py-2.5 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {String(idx + 1).padStart(2, '0')}
                        </td>
                        <td className="py-2.5 text-slate-900 dark:text-slate-100 font-medium">
                          {ep.episodeTitle}
                        </td>
                        <td className="py-2.5 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {ep.episodeId}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDownloadAndCleanSingle(ep, idx)}
                              title="下载原弹幕并自动导入到弹幕清洗栏开始 AI 分析清洗"
                              className="px-2 py-1 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50/80 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              {isBusy ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Sparkles className="w-3.5 h-3.5" />
                              )}
                              下载并清洗
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleInspectSingle(ep)}
                              title="在线预览弹幕与转换格式"
                              className="px-2 py-1 text-xs text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              预览
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCopyDirectUrl(ep)}
                              title="复制 API 直链"
                              className="px-2 py-1 text-xs text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              {copiedId === ep.episodeId ? (
                                <Check className="w-3.5 h-3.5 text-emerald-600" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              直链
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDownloadSingle(ep, idx)}
                              className="px-2 py-1 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" />
                              下载
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
