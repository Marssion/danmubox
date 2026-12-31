import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  FileUp,
  FolderArchive,
  Globe,
  Layers,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  AppSettings,
  CleaningConfig,
  CleaningGenreSelection,
  CleaningRunReport,
  DanmuInspectionPayload,
  MediaLookupProfile,
  TimelineAlignConfig,
  VerifiedMediaContext,
} from '../types/danmu';
import {
  buildMd5SumsText,
  computeTextMd5,
  convertToAss,
  formatSeconds,
  IPTV_DANMU_RAW_FORMAT,
  parseDanmuText,
  sanitizeFileName,
  serializeToBiliXml,
  triggerBrowserDownload,
  validateIptvRawV1Json,
} from '../lib/danmuFormats';
import { IptvValidationModal } from './IptvValidationModal';
import {
  clearCleaningCheckpoint,
  computeAutoPerEventCaps,
  draftEpisodeDossierWithAi,
  exportEventMappingCsv,
  extractImportPreviewKeywords,
  GENRE_PROFILES,
  hasCleaningCheckpoint,
  lookupMediaMetadata,
  normalizeGenreTag,
  PRESET_GENRE_TAGS,
  runDanmakuCleaningPipeline,
} from '../lib/danmuCleaner';
import type { CleaningProgressUpdate } from '../lib/danmuCleaner';
import {
  auditCategoryLabel,
  clusteringMethodText,
  generateCleaningAuditHtml,
} from '../lib/cleaningReport';
import { MediaDossierWorkbench } from './MediaDossierWorkbench';
import { TimelineAlignPanel } from './TimelineAlignPanel';
import {
  applyTimelineAlignment,
  createDefaultAlignConfig,
  formatDurationClock,
  hasEffectiveAlignment,
} from '../lib/timelineAlign';
import {
  clearPersistedBatchQueue,
  loadPersistedBatchQueue,
  savePersistedBatchQueue,
} from '../lib/batchQueueStore';
import type { BatchCleanTask } from '../lib/batchQueueStore';

type BatchExportFormat = 'iptv-raw-v1' | 'xml' | 'ass';

interface CleanerViewProps {
  sourcePayload: DanmuInspectionPayload | null;
  initialReport?: CleaningRunReport | null;
  viewReportNonce?: number;
  autoStartNonce?: number;
  incomingBatchTasks?: Array<{ fileName: string; payload: DanmuInspectionPayload }> | null;
  incomingBatchNonce?: number;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onLoadSourcePayload: (payload: DanmuInspectionPayload) => void;
  onReportCompleted?: (report: CleaningRunReport, options?: { fromBatch?: boolean }) => void;
  onInspectCleaned: (payload: DanmuInspectionPayload) => void;
  onActiveStatusChange?: (status: { label: string; running: boolean } | null) => void;
  onOpenSettings: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

const PIPELINE_STAGES: Array<{ id: 0 | 1 | 2 | 3 | 4 | 5; name: string }> = [
  { id: 0, name: '段 0 · 第一步预清理（点赞/复读/表情码）' },
  { id: 1, name: '段 1 · 合规过滤、去重与联网检索影视简介' },
  { id: 2, name: '段 2 · AI 结合官方简介构建专有名词库' },
  { id: 3, name: '段 3 · 纯规则 A/B/C 分流' },
  { id: 4, name: '段 4 · AI 原创改写与五道机审闸' },
  { id: 5, name: '段 5 · IPTV 3 轨时间轴回注' },
];

type ResultTab = 'report' | 'dossier' | 'events' | 'audit' | 'comments';

function buildDossierFromProfile(
  rawTitle: string,
  rawEpisode: string,
  items: DanmuInspectionPayload['items'],
  prof: MediaLookupProfile | null
): {
  dossier: VerifiedMediaContext;
  danmakuCandidates: Array<{ term: string; count: number }>;
} {
  const preview = extractImportPreviewKeywords(items, rawTitle, rawEpisode, prof);
  const fallbackProfile: MediaLookupProfile = prof || {
    matched: false,
    queryTitle: rawTitle,
    matchedTitle: rawTitle,
    countries: [],
    genres: [],
    directors: [],
    actors: [],
    synopsis: '',
    episodeTitle: rawEpisode,
    episodeSynopsis: '',
    settingNotes: '',
    keywords: preview.keywords,
    sources: [],
    fetchedAt: Date.now(),
  };

  return {
    dossier: {
      profile: fallbackProfile,
      genreOverride: 'auto',
      settingNotes: fallbackProfile.settingNotes || '',
      synopsis: fallbackProfile.synopsis || '',
      episodeTitle: fallbackProfile.episodeTitle || rawEpisode || '第1集',
      episodeSynopsis: fallbackProfile.episodeSynopsis || '',
      actors: [...(fallbackProfile.actors || [])],
      keywords: preview.keywords,
      userModified: false,
    },
    danmakuCandidates: preview.danmakuCandidates,
  };
}

export const CleanerView: React.FC<CleanerViewProps> = ({
  sourcePayload,
  initialReport = null,
  viewReportNonce = 0,
  autoStartNonce = 0,
  incomingBatchTasks = null,
  incomingBatchNonce = 0,
  settings,
  onUpdateSettings,
  onLoadSourcePayload,
  onReportCompleted,
  onInspectCleaned,
  onActiveStatusChange,
  onOpenSettings,
  onNotify,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const batchFileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const lastAutoStartRef = useRef<number>(0);
  const lastViewReportNonceRef = useRef<number>(0);
  const lastIncomingBatchNonceRef = useRef<number>(0);
  const autoDraftedKeyRef = useRef<string>('');
  const batchHydratedRef = useRef<boolean>(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<CleaningProgressUpdate | null>(null);
  const [report, setReport] = useState<CleaningRunReport | null>(initialReport);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showTuning, setShowTuning] = useState(false);
  const [dossier, setDossier] = useState<VerifiedMediaContext | null>(null);
  const [baselineDossier, setBaselineDossier] = useState<VerifiedMediaContext | null>(null);
  const [danmakuCandidates, setDanmakuCandidates] = useState<Array<{ term: string; count: number }>>(
    []
  );
  const [loadingMedia, setLoadingMedia] = useState(false);
  const [draftingAi, setDraftingAi] = useState(false);
  const [alignConfig, setAlignConfig] = useState<TimelineAlignConfig>(() =>
    createDefaultAlignConfig(sourcePayload?.iptvDurationSec)
  );

  // Batch Cleaning Queue & Batch Export State (persisted in IndexedDB across refreshes)
  const [batchMode, setBatchMode] = useState(false);
  const [batchTasks, setBatchTasks] = useState<BatchCleanTask[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchExportFormat, setBatchExportFormat] = useState<BatchExportFormat>('iptv-raw-v1');
  const [batchIncludeHtml, setBatchIncludeHtml] = useState(true);
  const [batchIncludeCsv, setBatchIncludeCsv] = useState(false);
  const [batchExporting, setBatchExporting] = useState(false);

  // Result view state
  const [resultTab, setResultTab] = useState<ResultTab>('report');
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'ai' | 'meme' | 'template' | 'original'>('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'A' | 'B' | 'C'>('all');
  const [auditFilter, setAuditFilter] = useState<
    'all' | 'preclean' | 'platform_term' | 'iptv_noncompliant' | 'stage4_gate' | 'stage5_llm_audit'
  >('all');
  const [validationAlert, setValidationAlert] = useState<{
    title: string;
    errors: string[];
  } | null>(null);

  const { aiConfig, cleaningConfig } = settings;
  const customGenreTags = cleaningConfig.customGenreTags || [];
  const autoDraftEnabled = cleaningConfig.autoDraftEpisodeDossier !== false;
  const canUseLlmNow =
    aiConfig.mode !== 'rules-only' &&
    Boolean(aiConfig.baseUrl.trim()) &&
    Boolean(aiConfig.model.trim());

  const patchCleaning = (patch: Partial<CleaningConfig>) => {
    onUpdateSettings({
      cleaningConfig: {
        ...cleaningConfig,
        ...patch,
      },
    });
  };

  const addCustomGenreTags = (tags: string[]) => {
    const presetSet = new Set(PRESET_GENRE_TAGS);
    const existing = cleaningConfig.customGenreTags || [];
    const merged = Array.from(
      new Set([
        ...existing,
        ...tags.map((t) => normalizeGenreTag(t)).filter((t) => t && !presetSet.has(t)),
      ])
    ).slice(0, 60);
    if (merged.length !== existing.length) {
      patchCleaning({ customGenreTags: merged });
    }
  };

  const sourceNetDurationSec = useMemo(() => {
    if (!sourcePayload) return undefined;
    if (typeof sourcePayload.videoDuration === 'number' && sourcePayload.videoDuration > 0) {
      return Math.round(sourcePayload.videoDuration);
    }
    if (sourcePayload.items.length > 0) {
      let maxT = 0;
      for (const it of sourcePayload.items) {
        if (it.time > maxT) maxT = it.time;
      }
      if (maxT > 0) return Math.round(maxT);
    }
    return undefined;
  }, [sourcePayload]);

  // Reset / initialize pre-cleaning timeline alignment whenever sourcePayload switches
  useEffect(() => {
    if (!sourcePayload) {
      setAlignConfig(createDefaultAlignConfig(undefined));
      return;
    }
    setAlignConfig(
      sourcePayload.alignConfig
        ? {
            ...sourcePayload.alignConfig,
            segments: sourcePayload.alignConfig.segments.map((s) => ({ ...s })),
          }
        : createDefaultAlignConfig(sourcePayload.iptvDurationSec)
    );
  }, [sourcePayload]);

  const checkpointExists = useMemo(() => {
    if (!sourcePayload || sourcePayload.items.length === 0) return false;
    return hasCleaningCheckpoint(
      sourcePayload.iptvMeta?.title || sourcePayload.title,
      sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集',
      sourcePayload.items,
      cleaningConfig.genre,
      aiConfig.mode === 'rules-only' ? 'rules-only' : aiConfig.model
    );
  }, [sourcePayload, cleaningConfig.genre, aiConfig.mode, aiConfig.model, running]);

  // Hydrate persisted batch queue from IndexedDB on initial mount
  useEffect(() => {
    let cancelled = false;
    void loadPersistedBatchQueue().then((saved) => {
      if (cancelled) return;
      batchHydratedRef.current = true;
      if (saved && saved.tasks.length > 0) {
        setBatchTasks((prev) => (prev.length > 0 ? prev : saved.tasks));
        if (saved.batchMode) {
          setBatchMode(true);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-persist batch queue to IndexedDB (debounced slightly during rapid progress ticks)
  useEffect(() => {
    if (!batchHydratedRef.current) return;
    const timer = window.setTimeout(() => {
      void savePersistedBatchQueue(batchTasks, batchMode);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [batchTasks, batchMode]);

  // Warn before accidental browser refresh/close while cleaning is actively running
  useEffect(() => {
    if (!running && !batchRunning) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [running, batchRunning]);

  // Ingest batch payloads sent over from BatchImportView (IPTV Excel manifest flow)
  useEffect(() => {
    if (
      incomingBatchNonce > 0 &&
      incomingBatchNonce !== lastIncomingBatchNonceRef.current &&
      incomingBatchTasks &&
      incomingBatchTasks.length > 0
    ) {
      lastIncomingBatchNonceRef.current = incomingBatchNonce;
      const now = Date.now();
      const added: BatchCleanTask[] = incomingBatchTasks.map((item, idx) => {
        const hasAlign = hasEffectiveAlignment(item.payload.alignConfig);
        return {
          id: `bclean-imp-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          fileName: item.fileName,
          payload: item.payload,
          selected: true,
          status: 'pending',
          percent: 0,
          statusText: hasAlign
            ? `待清洗（${item.payload.items.length.toLocaleString()} 条 · 已附带洗前时间轴校时）`
            : `待清洗（${item.payload.items.length.toLocaleString()} 条原始弹幕）`,
        };
      });
      setBatchTasks((prev) => [...prev, ...added]);
      setBatchMode(true);
      onNotify(
        `已从批量清单导入 ${added.length} 集弹幕到批量清洗队列（支持随时暂停与断点续洗）`,
        'success'
      );
    }
  }, [incomingBatchNonce, incomingBatchTasks, onNotify]);

  // Report live background cleaning / batch queue status to App sidebar badge
  useEffect(() => {
    if (!onActiveStatusChange) return;
    if (batchRunning) {
      const done = batchTasks.filter((t) => t.status === 'done').length;
      const total = batchTasks.filter((t) => t.selected).length || batchTasks.length;
      onActiveStatusChange({ label: `批量 ${done}/${total}`, running: true });
    } else if (running) {
      onActiveStatusChange({
        label: progress ? `${progress.percent}%` : '清洗中',
        running: true,
      });
    } else if (batchTasks.some((t) => t.status === 'paused')) {
      const done = batchTasks.filter((t) => t.status === 'done').length;
      onActiveStatusChange({ label: `已暂停 ${done}/${batchTasks.length}`, running: false });
    } else if (batchTasks.length > 0) {
      onActiveStatusChange({ label: `队列 ${batchTasks.length}`, running: false });
    } else {
      onActiveStatusChange(null);
    }
  }, [batchRunning, running, progress, batchTasks, onActiveStatusChange]);

  useEffect(() => {
    setErrorMsg(null);
    if (initialReport) {
      setReport(initialReport);
      setResultTab('report');
    }
  }, [initialReport]);

  // Explicitly exit batchMode only when user clicks "查看报告" from History tab
  useEffect(() => {
    if (viewReportNonce > 0 && viewReportNonce !== lastViewReportNonceRef.current) {
      lastViewReportNonceRef.current = viewReportNonce;
      if (initialReport) {
        setReport(initialReport);
        setResultTab('report');
        setBatchMode(false);
      }
    }
  }, [viewReportNonce, initialReport]);

  const prevSourcePayloadRef = useRef<DanmuInspectionPayload | null>(sourcePayload);
  useEffect(() => {
    setErrorMsg(null);
    if (sourcePayload && sourcePayload !== prevSourcePayloadRef.current) {
      prevSourcePayloadRef.current = sourcePayload;
      setBatchMode(false);
    }
    // Clear previous run report when a brand-new episode is imported so user tunes params fresh
    if (sourcePayload && (!initialReport || initialReport.title !== (sourcePayload.iptvMeta?.title || sourcePayload.title))) {
      setReport(null);
    }
  }, [sourcePayload, initialReport]);

  // Immediately build editable dossier, fetch live media metadata, and AUTO-RUN AI episode synopsis/keywords extraction
  useEffect(() => {
    const rawTitle = (sourcePayload?.iptvMeta?.title || sourcePayload?.title || '').trim();
    const rawEpisode = (sourcePayload?.iptvMeta?.episode || sourcePayload?.subtitle || '').trim();
    if (!sourcePayload || !rawTitle) {
      setDossier(null);
      setBaselineDossier(null);
      setDanmakuCandidates([]);
      setLoadingMedia(false);
      setDraftingAi(false);
      return;
    }

    const sourceKey = `${rawTitle}|${rawEpisode}|${sourcePayload.items.length}|${sourcePayload.items[0]?.text || ''}`;

    // Immediate instant skeleton from imported danmaku (no blank screen while network loads)
    const initialBuilt = buildDossierFromProfile(rawTitle, rawEpisode, sourcePayload.items, null);
    setDossier(initialBuilt.dossier);
    setBaselineDossier(initialBuilt.dossier);
    setDanmakuCandidates(initialBuilt.danmakuCandidates);

    const ctrl = new AbortController();
    setLoadingMedia(true);

    const runAutoLookupAndDraft = async () => {
      let prof: MediaLookupProfile | null = null;
      try {
        prof = await lookupMediaMetadata(rawTitle, rawEpisode, ctrl.signal);
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
      }
      if (ctrl.signal.aborted) return;

      const built = buildDossierFromProfile(rawTitle, rawEpisode, sourcePayload.items, prof);
      setDossier(built.dossier);
      setBaselineDossier(built.dossier);
      setDanmakuCandidates(built.danmakuCandidates);
      setLoadingMedia(false);

      // Automatically run AI Episode Synopsis, Keywords & Precise Genre extraction on import
      if (
        autoDraftEnabled &&
        canUseLlmNow &&
        sourcePayload.items.length > 0 &&
        autoDraftedKeyRef.current !== sourceKey
      ) {
        autoDraftedKeyRef.current = sourceKey;
        setDraftingAi(true);
        try {
          const drafted = await draftEpisodeDossierWithAi({
            title: built.dossier.profile.matchedTitle || rawTitle,
            episode: built.dossier.episodeTitle || rawEpisode || '第1集',
            items: sourcePayload.items,
            mediaProfile: built.dossier.profile,
            currentSynopsis: built.dossier.synopsis,
            existingGenrePool: cleaningConfig.customGenreTags || [],
            aiConfig,
            signal: ctrl.signal,
          });
          if (ctrl.signal.aborted) return;
          if (drafted.newGenreTags.length > 0) {
            addCustomGenreTags(drafted.newGenreTags);
          }
          setDossier((prev) => {
            if (!prev || prev.userModified) return prev;
            const mergedGenres = Array.from(
              new Set([...(drafted.preciseGenres || []), ...prev.profile.genres])
            ).slice(0, 8);
            const nextDossier: VerifiedMediaContext = {
              ...prev,
              aiDrafted: true,
              aiAddedGenreTags: drafted.newGenreTags,
              aiDraftUsage: drafted.usage,
              genreOverride: drafted.recommendedGenre,
              settingNotes: drafted.settingNotes || prev.settingNotes,
              episodeTitle: drafted.episodeTitle || prev.episodeTitle,
              episodeSynopsis: drafted.episodeSynopsis || prev.episodeSynopsis,
              profile: {
                ...prev.profile,
                genres: mergedGenres,
              },
              keywords:
                drafted.keywords.length > 0
                  ? Array.from(new Set([...drafted.keywords, ...prev.actors.slice(0, 6)])).slice(0, 32)
                  : prev.keywords,
              promptPlaybook: drafted.promptPlaybook || prev.promptPlaybook,
            };
            setBaselineDossier(nextDossier);
            return nextDossier;
          });
        } catch (err) {
          if ((err as Error).name !== 'AbortError') {
            // Silent fallback: user still has the fetched/rule dossier & can retry manually
          }
        } finally {
          if (!ctrl.signal.aborted) {
            setDraftingAi(false);
          }
        }
      }
    };

    void runAutoLookupAndDraft();
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourcePayload]);

  const handleRelookupMedia = async (customTitle: string) => {
    if (!sourcePayload) return;
    const rawEpisode = (sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '').trim();
    setLoadingMedia(true);
    try {
      const prof = await lookupMediaMetadata(customTitle, rawEpisode, undefined, true);
      const built = buildDossierFromProfile(customTitle, rawEpisode, sourcePayload.items, prof);
      setDossier(built.dossier);
      setBaselineDossier(built.dossier);
      setDanmakuCandidates(built.danmakuCandidates);
      if (prof?.matched) {
        onNotify(
          `已重新检索到《${prof.matchedTitle}》（${prof.sources.join(' · ')}），可继续在工作台核对修改`,
          'success'
        );
      } else {
        onNotify(`未在公开资料库找到「${customTitle}」，可直接在下方手动补充简介与关键词`, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重新联网检索失败';
      onNotify(msg, 'error');
    } finally {
      setLoadingMedia(false);
    }
  };

  const handleDraftDossierWithAi = async () => {
    if (!sourcePayload || !dossier) return;
    if (aiConfig.mode === 'rules-only' || !aiConfig.baseUrl.trim() || !aiConfig.model.trim()) {
      onNotify('请先在「模型配置」中选择本地模型或云端 API', 'error');
      return;
    }
    const rawTitle = (
      dossier.profile.matchedTitle ||
      sourcePayload.iptvMeta?.title ||
      sourcePayload.title ||
      ''
    ).trim();
    const rawEpisode = (
      dossier.episodeTitle ||
      sourcePayload.iptvMeta?.episode ||
      sourcePayload.subtitle ||
      '第1集'
    ).trim();
    setDraftingAi(true);
    try {
      const drafted = await draftEpisodeDossierWithAi({
        title: rawTitle,
        episode: rawEpisode,
        items: sourcePayload.items,
        mediaProfile: dossier.profile,
        currentSynopsis: dossier.synopsis,
        existingGenrePool: cleaningConfig.customGenreTags || [],
        aiConfig,
      });
      if (drafted.newGenreTags.length > 0) {
        addCustomGenreTags(drafted.newGenreTags);
      }
      setDossier((prev) => {
        if (!prev) return prev;
        const mergedGenres = Array.from(
          new Set([...(drafted.preciseGenres || []), ...prev.profile.genres])
        ).slice(0, 8);
        return {
          ...prev,
          aiDrafted: true,
          aiAddedGenreTags: Array.from(
            new Set([...(prev.aiAddedGenreTags || []), ...drafted.newGenreTags])
          ),
          aiDraftUsage: drafted.usage,
          userModified: true,
          genreOverride: drafted.recommendedGenre,
          settingNotes: drafted.settingNotes || prev.settingNotes,
          episodeTitle: drafted.episodeTitle || prev.episodeTitle,
          episodeSynopsis: drafted.episodeSynopsis || prev.episodeSynopsis,
          profile: {
            ...prev.profile,
            genres: mergedGenres,
          },
          keywords:
            drafted.keywords.length > 0
              ? Array.from(new Set([...drafted.keywords, ...prev.actors.slice(0, 6)])).slice(0, 32)
              : prev.keywords,
          promptPlaybook: drafted.promptPlaybook || prev.promptPlaybook,
        };
      });
      onNotify(
        drafted.newGenreTags.length > 0
          ? `已提炼当集简介与关键词，并自动新增精准类型词：${drafted.newGenreTags.join('、')}`
          : '已结合全剧简介与本集弹幕时间轴提炼当集简介、设定与关键词，请核对后开始清洗',
        'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'AI 提炼当集简介失败';
      onNotify(msg, 'error');
    } finally {
      setDraftingAi(false);
    }
  };

  const handleResetDossier = () => {
    if (baselineDossier) {
      setDossier(baselineDossier);
      onNotify('已还原为联网检索初始档案', 'info');
    }
  };

  const parseFileToPayload = async (file: File): Promise<DanmuInspectionPayload | null> => {
    const text = await file.text();
    const parsed = parseDanmuText(text);
    if (parsed.validationError || parsed.items.length === 0) {
      return null;
    }
    const isIptv = Boolean(parsed.iptvMeta);
    return {
      title: parsed.iptvMeta?.title || file.name.replace(/\.[^/.]+$/, ''),
      subtitle: parsed.iptvMeta?.episode || '第1集',
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      keyword: parsed.iptvMeta?.keyword,
      videoDuration: parsed.videoDuration,
      rawText: text,
      rawFormat: isIptv ? 'iptv-raw-v1' : file.name.endsWith('.xml') ? 'xml' : 'json',
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
    };
  };

  const handleAddBatchFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const added: BatchCleanTask[] = [];
    let failedCount = 0;
    for (const file of Array.from(files)) {
      try {
        const payload = await parseFileToPayload(file);
        if (!payload) {
          failedCount++;
          continue;
        }
        added.push({
          id: `bclean-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: file.name,
          payload,
          selected: true,
          status: 'pending',
          percent: 0,
          statusText: `待清洗（${payload.items.length} 条原始弹幕）`,
        });
      } catch {
        failedCount++;
      }
    }
    if (added.length > 0) {
      setBatchTasks((prev) => [...prev, ...added]);
      setBatchMode(true);
      onNotify(
        `已加入批量清洗队列 ${added.length} 个文件${failedCount > 0 ? `（跳过 ${failedCount} 个无效文件）` : ''}`,
        'success'
      );
    } else {
      onNotify('所选文件未能解析出有效弹幕（支持 IPTV JSON / XML / JSON）', 'error');
    }
  };

  const handleRunBatchCleaning = async () => {
    const queue = batchTasks.filter(
      (t) =>
        t.selected &&
        (t.status === 'paused' || t.status === 'pending' || t.status === 'error')
    );
    if (queue.length === 0) {
      onNotify('请先勾选至少一个「待清洗」、「已暂停」或「失败」的任务', 'info');
      return;
    }

    const ctrl = new AbortController();
    batchAbortRef.current = ctrl;
    setBatchRunning(true);
    let okCount = 0;
    let errCount = 0;

    const patchTask = (id: string, patch: Partial<BatchCleanTask>) => {
      setBatchTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
    };

    const requestedParallel = settings.batchCleanParallel
      ? Math.max(1, Math.min(3, Number(settings.batchCleanConcurrency) || 2))
      : 1;
    const workerCount = Math.min(requestedParallel, queue.length);
    // When cleaning multiple episodes concurrently, divide per-episode LLM concurrency cleanly so API rate limits stay stable
    const effectiveCleaningConfig =
      workerCount > 1
        ? {
            ...cleaningConfig,
            concurrency: Math.max(
              4,
              Math.floor((cleaningConfig.concurrency || 10) / workerCount)
            ),
          }
        : cleaningConfig;

    let cursor = 0;

    const processOneTask = async (task: BatchCleanTask) => {
      if (ctrl.signal.aborted) return;
      const title = task.payload.iptvMeta?.title || task.payload.title || '未命名作品';
      const episode = task.payload.iptvMeta?.episode || task.payload.subtitle || '第1集';

      patchTask(task.id, {
        status: 'preparing',
        percent: 5,
        error: undefined,
        statusText: '正在联网检索作品简介并自动 AI 提炼当集档案…',
      });

      try {
        let prof: MediaLookupProfile | null = null;
        try {
          prof = await lookupMediaMetadata(title, episode, ctrl.signal);
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
        }
        const built = buildDossierFromProfile(title, episode, task.payload.items, prof);
        let taskDossier = built.dossier;

        if (autoDraftEnabled && canUseLlmNow && task.payload.items.length > 0) {
          try {
            const drafted = await draftEpisodeDossierWithAi({
              title: taskDossier.profile.matchedTitle || title,
              episode: taskDossier.episodeTitle || episode,
              items: task.payload.items,
              mediaProfile: taskDossier.profile,
              currentSynopsis: taskDossier.synopsis,
              existingGenrePool: cleaningConfig.customGenreTags || [],
              aiConfig,
              signal: ctrl.signal,
            });
            if (drafted.newGenreTags.length > 0) {
              addCustomGenreTags(drafted.newGenreTags);
            }
            taskDossier = {
              ...taskDossier,
              aiDrafted: true,
              aiAddedGenreTags: drafted.newGenreTags,
              aiDraftUsage: drafted.usage,
              genreOverride: drafted.recommendedGenre,
              settingNotes: drafted.settingNotes || taskDossier.settingNotes,
              episodeTitle: drafted.episodeTitle || taskDossier.episodeTitle,
              episodeSynopsis: drafted.episodeSynopsis || taskDossier.episodeSynopsis,
              profile: {
                ...taskDossier.profile,
                genres: Array.from(
                  new Set([...(drafted.preciseGenres || []), ...taskDossier.profile.genres])
                ).slice(0, 8),
              },
              keywords:
                drafted.keywords.length > 0
                  ? Array.from(new Set([...drafted.keywords, ...taskDossier.actors.slice(0, 6)])).slice(
                      0,
                      32
                    )
                  : taskDossier.keywords,
              promptPlaybook: drafted.promptPlaybook || taskDossier.promptPlaybook,
            };
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        }

        let batchAlignSummary: ReturnType<typeof applyTimelineAlignment>['summary'] | undefined;
        let pipelineItems = task.payload.items;
        let pipelineDuration = task.payload.iptvDurationSec || task.payload.videoDuration;
        if (hasEffectiveAlignment(task.payload.alignConfig)) {
          const aligned = applyTimelineAlignment(
            task.payload.items,
            task.payload.alignConfig!,
            task.payload.videoDuration
          );
          pipelineItems = aligned.items;
          batchAlignSummary = aligned.summary;
          const targetDur =
            task.payload.alignConfig!.iptvDurationSec && task.payload.alignConfig!.iptvDurationSec > 0
              ? Math.round(task.payload.alignConfig!.iptvDurationSec)
              : undefined;
          pipelineDuration = targetDur || aligned.summary.effectiveDurationSec || pipelineDuration;
        }

        patchTask(task.id, {
          status: 'cleaning',
          percent: 12,
          statusText: hasEffectiveAlignment(task.payload.alignConfig)
            ? `已应用洗前时间轴校时（${task.payload.items.length}→${pipelineItems.length}条），启动 14 道工序智能清洗…`
            : '启动 14 道工序智能清洗…',
        });

        const result = await runDanmakuCleaningPipeline({
          mediaCode: task.payload.iptvMeta?.code,
          title,
          episode,
          source: task.payload.iptvMeta?.source || task.payload.sourceLabel,
          animeId: task.payload.iptvMeta?.anime_id ?? task.payload.animeId,
          episodeId: task.payload.iptvMeta?.episode_id ?? task.payload.commentId,
          keyword: task.payload.iptvMeta?.keyword ?? task.payload.keyword,
          videoDuration: pipelineDuration,
          items: pipelineItems,
          aiConfig,
          cleaningConfig: effectiveCleaningConfig,
          iptvConfig: settings.iptvConfig,
          verifiedContext: taskDossier,
          resumeFromCheckpoint: true,
          signal: ctrl.signal,
          onProgress: (u) => {
            patchTask(task.id, {
              percent: u.percent,
              statusText: `${u.stageLabel} · ${u.percent}%`,
            });
          },
        });

        if (batchAlignSummary && task.payload.alignConfig) {
          result.alignSummary = batchAlignSummary;
          result.alignConfig = {
            ...task.payload.alignConfig,
            segments: task.payload.alignConfig.segments.map((s) => ({ ...s })),
          };
        }

        if (result.strategyAnalysis.preciseGenres && result.strategyAnalysis.preciseGenres.length > 0) {
          addCustomGenreTags(result.strategyAnalysis.preciseGenres);
        }

        okCount++;
        patchTask(task.id, {
          status: 'done',
          percent: 100,
          report: result,
          statusText: `完成：${result.stage0InputCount} → ${result.outputItems.length} 条（${result.actualPerMinute} 条/分）`,
        });
        onReportCompleted?.(result, { fromBatch: true });
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          patchTask(task.id, {
            status: 'paused',
            statusText: '已暂停，点击「继续批量清洗」可从当前断点续洗',
          });
          return;
        }
        errCount++;
        const msg = err instanceof Error ? err.message : '批量清洗失败';
        patchTask(task.id, {
          status: 'error',
          error: msg,
          statusText: `失败：${msg}`,
        });
      }
    };

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!ctrl.signal.aborted) {
          const idx = cursor++;
          if (idx >= queue.length) break;
          await processOneTask(queue[idx]);
        }
      })
    );

    setBatchRunning(false);
    batchAbortRef.current = null;
    onNotify(
      ctrl.signal.aborted
        ? `已暂停批量清洗（本次完成 ${okCount} 集，已自动保存断点，可随时继续）`
        : `批量清洗完成：成功 ${okCount} 集${errCount > 0 ? `，失败 ${errCount} 集` : ''}，可一键打包导出 ZIP`,
      ctrl.signal.aborted ? 'info' : okCount > 0 ? 'success' : 'error'
    );
  };

  const handleBatchExportZip = async () => {
    const doneTasks = batchTasks.filter((t) => t.selected && t.status === 'done' && t.report);
    if (doneTasks.length === 0) {
      onNotify('请先勾选至少一个已清洗完成的任务再批量导出', 'info');
      return;
    }

    // Strict pre-export validation for every IPTV raw v1 JSON before creating ZIP
    if (batchExportFormat === 'iptv-raw-v1') {
      const allErrors: string[] = [];
      for (const task of doneTasks) {
        const rep = task.report!;
        const stem = sanitizeFileName(`${rep.title}_${rep.episode}_cleaned`);
        const check = validateIptvRawV1Json(rep.outputIptvJson, {
          videoDuration: rep.episodeDurationSec,
          fileName: `${stem}.json`,
        });
        if (!check.ok) {
          allErrors.push(...check.errors);
        }
      }
      if (allErrors.length > 0) {
        setValidationAlert({
          title: `批量打包校验失败（共 ${allErrors.length} 处异常），已阻止导出坏包`,
          errors: allErrors,
        });
        onNotify(`导出前严格校验发现 ${allErrors.length} 处异常，已阻止打包`, 'error');
        return;
      }
    }

    setBatchExporting(true);
    try {
      const zip = new JSZip();
      const md5Entries: Array<{ path: string; md5: string }> = [];
      const addTextFile = (
        folder: JSZip,
        subDir: string,
        fileName: string,
        content: string
      ) => {
        folder.file(fileName, content);
        const relPath = subDir ? `${subDir}/${fileName}` : fileName;
        md5Entries.push({ path: relPath, md5: computeTextMd5(content) });
      };

      for (const task of doneTasks) {
        const rep = task.report!;
        const stem = sanitizeFileName(`${rep.title}_${rep.episode}_cleaned`);
        const subDir =
          settings.zipSubfolders && doneTasks.length > 1
            ? sanitizeFileName(rep.title || '未命名作品')
            : '';
        const folder = subDir ? zip.folder(subDir) || zip : zip;

        if (batchExportFormat === 'iptv-raw-v1') {
          addTextFile(folder, subDir, `${stem}.json`, rep.outputIptvJson);
        } else if (batchExportFormat === 'xml') {
          addTextFile(folder, subDir, `${stem}.xml`, serializeToBiliXml(rep.outputItems));
        } else if (batchExportFormat === 'ass') {
          addTextFile(
            folder,
            subDir,
            `${stem}.ass`,
            convertToAss(rep.outputItems, settings.assConfig, `${rep.title} - ${rep.episode}`)
          );
        }

        if (batchIncludeHtml) {
          const reportStem = sanitizeFileName(`${rep.title}_${rep.episode}_弹幕清洗审核报告`);
          addTextFile(folder, subDir, `${reportStem}.html`, generateCleaningAuditHtml(rep));
        }
        if (batchIncludeCsv) {
          const csvStem = sanitizeFileName(`${rep.title}_${rep.episode}_弹幕与审核明细`);
          addTextFile(folder, subDir, `${csvStem}.csv`, exportEventMappingCsv(rep));
        }
      }

      if (md5Entries.length > 0) {
        zip.file('md5sums.txt', buildMd5SumsText(md5Entries));
      }

      const blob = await zip.generateAsync({ type: 'blob' });
      const dateStamp = new Date().toISOString().slice(0, 10);
      const extLabel =
        batchExportFormat === 'iptv-raw-v1'
          ? 'iptv_json'
          : batchExportFormat;
      const zipName = `DanmuBox_批量清洗成片_${dateStamp}_${doneTasks.length}集_${extLabel}.zip`;
      triggerBrowserDownload(blob, zipName, 'application/zip');
      onNotify(
        `批量导出完成：已打包 ${doneTasks.length} 集清洗成片${batchIncludeHtml ? ' + HTML 审核报告' : ''}${batchIncludeCsv ? ' + 明细 CSV' : ''} + md5sums.txt（${zipName}）`,
        'success'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '批量打包 ZIP 失败', 'error');
    } finally {
      setBatchExporting(false);
    }
  };

  const handleOpenLocalFile = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    if (files.length > 1) {
      await handleAddBatchFiles(files);
      return;
    }
    const file = files[0];
    setErrorMsg(null);
    const text = await file.text();
    const parsed = parseDanmuText(text);
    if (parsed.validationError) {
      setErrorMsg(parsed.validationError);
      onNotify(parsed.validationError, 'error');
      return;
    }
    if (parsed.items.length === 0) {
      const msg = '未能从文件中解析出有效弹幕（支持 iptv-danmu-raw/v1、XML、JSON）';
      setErrorMsg(msg);
      onNotify(msg, 'error');
      return;
    }
    const isIptv = Boolean(parsed.iptvMeta);
    setBatchMode(false);
    onLoadSourcePayload({
      title: parsed.iptvMeta?.title || file.name.replace(/\.[^/.]+$/, ''),
      subtitle: parsed.iptvMeta?.episode || '第1集',
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      keyword: parsed.iptvMeta?.keyword,
      videoDuration: parsed.videoDuration,
      rawText: text,
      rawFormat: isIptv ? 'iptv-raw-v1' : file.name.endsWith('.xml') ? 'xml' : 'json',
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
    });
    setReport(null);
    onNotify(
      `已导入待清洗弹幕 ${file.name}（${parsed.items.length} 条），正在自动联网检索并提炼当集简介与关键词`,
      'success'
    );
  };

  const handleLoadSampleFile = async () => {
    setErrorMsg(null);
    try {
      const res = await fetch('/assets/aistudio/_____2026________1__clean_2422c5fb.json');
      if (!res.ok) throw new Error('示例弹幕文件不可用');
      const text = await res.text();
      const parsed = parseDanmuText(text);
      if (parsed.validationError || parsed.items.length === 0) {
        throw new Error(parsed.validationError || '示例文件解析为空');
      }
      onLoadSourcePayload({
        title: parsed.iptvMeta?.title || '兰香如故(2026)',
        subtitle: parsed.iptvMeta?.episode || '兰香如故 第1集',
        sourceLabel: parsed.iptvMeta?.source,
        animeId: parsed.iptvMeta?.anime_id,
        commentId: parsed.iptvMeta?.episode_id,
        keyword: parsed.iptvMeta?.keyword,
        videoDuration: parsed.videoDuration,
        rawText: text,
        rawFormat: 'iptv-raw-v1',
        items: parsed.items,
        iptvMeta: parsed.iptvMeta,
      });
      setReport(null);
      onNotify(`已加载示例弹幕（${parsed.items.length} 条），请确认参数后开始清洗`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载示例失败';
      setErrorMsg(msg);
      onNotify(msg, 'error');
    }
  };

  const handleRunCleaning = async (
    resume: boolean,
    overrideAlignConfig?: TimelineAlignConfig
  ) => {
    if (!sourcePayload || sourcePayload.items.length === 0) {
      onNotify('请先在「搜索与下载」点击下载并清洗，或导入本地弹幕文件', 'error');
      return;
    }

    const title = sourcePayload.iptvMeta?.title || sourcePayload.title || '未命名作品';
    const episode = sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集';
    const activeAlignConfig = overrideAlignConfig ?? alignConfig;

    let effectiveItems = sourcePayload.items;
    let effectiveDuration = sourcePayload.iptvDurationSec || sourcePayload.videoDuration;
    let alignSummary: ReturnType<typeof applyTimelineAlignment>['summary'] | null = null;

    if (hasEffectiveAlignment(activeAlignConfig)) {
      const aligned = applyTimelineAlignment(
        sourcePayload.items,
        activeAlignConfig,
        sourceNetDurationSec
      );
      if (aligned.items.length === 0) {
        onNotify(
          '时间轴对齐裁剪后剩余 0 条弹幕，请检查片头偏移、删减区间或 IPTV 基准片长设置',
          'error'
        );
        return;
      }
      effectiveItems = aligned.items;
      const targetIptvDur =
        activeAlignConfig.iptvDurationSec && activeAlignConfig.iptvDurationSec > 0
          ? Math.round(activeAlignConfig.iptvDurationSec)
          : undefined;
      effectiveDuration =
        targetIptvDur ||
        aligned.summary.effectiveDurationSec ||
        sourcePayload.iptvDurationSec ||
        sourcePayload.videoDuration;
      alignSummary = aligned.summary;
    }

    if (!resume) {
      clearCleaningCheckpoint(
        title,
        episode,
        effectiveItems,
        cleaningConfig.genre,
        aiConfig.mode === 'rules-only' ? 'rules-only' : aiConfig.model
      );
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setErrorMsg(null);
    setProgress({
      stage: 0,
      stageLabel: '段 0 · 初始化',
      percent: 2,
      detail: alignSummary
        ? `已完成洗前时间轴对齐（${alignSummary.inputCount} → ${alignSummary.outputCount} 条），启动清洗引擎…`
        : '准备启动 14 道工序合规清洗与 AI 改写引擎…',
    });

    try {
      const result = await runDanmakuCleaningPipeline({
        mediaCode: sourcePayload.iptvMeta?.code,
        title,
        episode,
        source: sourcePayload.iptvMeta?.source || sourcePayload.sourceLabel,
        animeId: sourcePayload.iptvMeta?.anime_id ?? sourcePayload.animeId,
        episodeId: sourcePayload.iptvMeta?.episode_id ?? sourcePayload.commentId,
        keyword: sourcePayload.iptvMeta?.keyword ?? sourcePayload.keyword,
        videoDuration: effectiveDuration,
        items: effectiveItems,
        aiConfig,
        cleaningConfig,
        iptvConfig: settings.iptvConfig,
        verifiedContext: dossier,
        resumeFromCheckpoint: resume,
        signal: controller.signal,
        onProgress: (u) => setProgress(u),
      });
      if (alignSummary) {
        result.alignSummary = alignSummary;
        result.alignConfig = {
          ...activeAlignConfig,
          segments: activeAlignConfig.segments.map((s) => ({ ...s })),
        };
      }
      if (result.strategyAnalysis.preciseGenres && result.strategyAnalysis.preciseGenres.length > 0) {
        addCustomGenreTags(result.strategyAnalysis.preciseGenres);
      }
      setReport(result);
      setResultTab('report');
      onReportCompleted?.(result);
      const alignNote = alignSummary
        ? `（洗前对齐 ${alignSummary.inputCount} → ${alignSummary.outputCount} 条）`
        : '';
      onNotify(
        `清洗完成${alignNote}：${result.stage0InputCount} → ${result.outputItems.length} 条（${result.actualPerMinute} 条/分，消耗 ${result.usage.totalTokens.toLocaleString()} Tokens），已写入处理记录`,
        'success'
      );
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        onNotify('已中止清洗，已完成批次已保存在本地断点中', 'info');
      } else {
        const msg = err instanceof Error ? err.message : '弹幕清洗执行失败';
        setErrorMsg(msg);
        onNotify(msg, 'error');
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  // Optional auto-start only if explicitly triggered (passes incoming alignConfig directly to avoid stale state closure!)
  useEffect(() => {
    if (
      autoStartNonce > 0 &&
      autoStartNonce !== lastAutoStartRef.current &&
      sourcePayload &&
      sourcePayload.items.length > 0 &&
      !running
    ) {
      lastAutoStartRef.current = autoStartNonce;
      setReport(null);
      const incomingAlign = sourcePayload.alignConfig
        ? {
            ...sourcePayload.alignConfig,
            segments: sourcePayload.alignConfig.segments.map((s) => ({ ...s })),
          }
        : createDefaultAlignConfig(sourcePayload.iptvDurationSec);
      setAlignConfig(incomingAlign);
      void handleRunCleaning(false, incomingAlign);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartNonce, sourcePayload]);

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const handleExportHtmlReport = () => {
    if (!report) return;
    const stem = sanitizeFileName(`${report.title}_${report.episode}_弹幕清洗审核报告`);
    const html = generateCleaningAuditHtml(report);
    triggerBrowserDownload(html, `${stem}.html`, 'text/html;charset=utf-8');
    onNotify(`已下载可视化审核报告：${stem}.html（浏览器打开可查看及打印 PDF）`, 'success');
  };

  const handleExportIptvJson = () => {
    if (!report) return;
    const stem = sanitizeFileName(`${report.title}_${report.episode}_cleaned`);
    const fileName = `${stem}.json`;
    const check = validateIptvRawV1Json(report.outputIptvJson, {
      videoDuration: report.episodeDurationSec,
      fileName,
    });
    if (!check.ok) {
      setValidationAlert({
        title: `单集导出校验失败（${fileName}），已阻止导出`,
        errors: check.errors,
      });
      onNotify(check.errors[0] || 'IPTV 终版校验未通过，已阻止导出', 'error');
      return;
    }
    triggerBrowserDownload(
      report.outputIptvJson,
      fileName,
      'application/json;charset=utf-8'
    );
    onNotify(`已导出 ${IPTV_DANMU_RAW_FORMAT} 成片：${fileName}`, 'success');
  };

  const handleExportMappingCsv = () => {
    if (!report) return;
    const stem = sanitizeFileName(`${report.title}_${report.episode}_弹幕与审核明细`);
    const csv = exportEventMappingCsv(report);
    triggerBrowserDownload(csv, `${stem}.csv`, 'text/csv;charset=utf-8');
    onNotify(`已导出弹幕列表 CSV：${stem}.csv`, 'success');
  };

  const handleSendToInspector = () => {
    if (!report) return;
    const parsed = parseDanmuText(report.outputIptvJson);
    onInspectCleaned({
      title: report.title,
      subtitle: `${report.episode}（已清洗成片）`,
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      videoDuration:
        report.episodeDurationSec ||
        sourcePayload?.iptvDurationSec ||
        sourcePayload?.videoDuration,
      rawText: report.outputIptvJson,
      rawFormat: 'iptv-raw-v1',
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
      localVideoFile: sourcePayload?.localVideoFile,
      localVideoFileName: sourcePayload?.localVideoFileName,
    });
    onNotify('已送入「预览与转换」（IPTV 顶部 3 轨道模式）', 'info');
  };

  const filteredComments = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.finalComments.filter((c) => {
      if (sourceFilter !== 'all' && c.source !== sourceFilter) return false;
      if (
        q &&
        !c.text.toLowerCase().includes(q) &&
        !c.eventSummary.toLowerCase().includes(q) &&
        !c.momentId.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [report, searchQuery, sourceFilter]);

  const filteredMoments = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.moments.filter((m) => {
      if (tierFilter !== 'all' && m.tier !== tierFilter) return false;
      if (
        q &&
        !m.representativeText.toLowerCase().includes(q) &&
        !(m.eventCard?.event || '').toLowerCase().includes(q) &&
        !m.lockedEntities.some((e) => e.toLowerCase().includes(q))
      ) {
        return false;
      }
      return true;
    });
  }, [report, searchQuery, tierFilter]);

  const filteredAuditLogs = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.complianceAuditLogs.filter((log) => {
      if (auditFilter === 'stage4_gate' && log.stage !== 'stage4_gate') return false;
      if (auditFilter === 'stage5_llm_audit' && log.stage !== 'stage5_llm_audit') return false;
      if (auditFilter === 'preclean' && log.stage !== 'stage1_like_strip') return false;
      if (
        auditFilter !== 'all' &&
        auditFilter !== 'stage4_gate' &&
        auditFilter !== 'stage5_llm_audit' &&
        auditFilter !== 'preclean' &&
        log.category !== auditFilter
      ) {
        return false;
      }
      if (
        q &&
        !log.originalText.toLowerCase().includes(q) &&
        !(log.cleanedText || '').toLowerCase().includes(q) &&
        !log.reason.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [report, searchQuery, auditFilter]);

  const auditModelSuffix =
    aiConfig.mode !== 'rules-only' &&
    (aiConfig.auditModel || '').trim() &&
    (aiConfig.auditModel || '').trim() !== aiConfig.model.trim()
      ? ` · 终审/建档：${(aiConfig.auditModel || '').trim()}`
      : '';

  const engineLabel =
    aiConfig.mode === 'rules-only'
      ? '纯规则 + 原创模板池（零成本离线）'
      : aiConfig.mode === 'local'
        ? `本机模型 · ${aiConfig.model || '未填模型'}${auditModelSuffix}`
        : `云端 API · ${aiConfig.model || '未填模型'}${auditModelSuffix}`;

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Action Bar */}
      <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            {sourcePayload
              ? `${sourcePayload.iptvMeta?.title || sourcePayload.title} · ${sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集'}`
              : '全自动弹幕清洗与 IPTV 合规改写引擎'}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums truncate">
            {sourcePayload ? (
              <>
                待清洗 {sourcePayload.items.length} 条 · 目标密度 {cleaningConfig.targetPerMinute} 条/分 · 引擎：{engineLabel}
                {' · '}
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  切换模型 / API
                </button>
              </>
            ) : (
              '在「搜索与下载」点击下载并清洗即可导入此处，调整密度与规则后开始清洗并生成审核报告'
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".json,.xml,.txt"
            onChange={(e) => {
              void handleOpenLocalFile(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <input
            ref={batchFileInputRef}
            type="file"
            multiple
            accept=".json,.xml,.txt"
            onChange={(e) => {
              void handleAddBatchFiles(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={running || batchRunning}
            title="选择单个文件进入单集工作台，或多选多个文件直接进入批量清洗队列"
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <FileUp className="w-3.5 h-3.5" />
            导入本地弹幕
          </button>

          <button
            type="button"
            onClick={() => setBatchMode((v) => !v)}
            className={`h-8 px-3 text-xs font-medium rounded-md border inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              batchMode
                ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            批量清洗队列{batchTasks.length > 0 ? ` (${batchTasks.length})` : ''}
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5" />
            模型配置
          </button>

          {running ? (
            <button
              type="button"
              onClick={handleStop}
              className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5" />
              中止并保存断点
            </button>
          ) : (
            <>
              {checkpointExists && (
                <button
                  type="button"
                  onClick={() => void handleRunCleaning(true)}
                  className="h-8 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  续跑断点
                </button>
              )}
              <button
                type="button"
                disabled={!sourcePayload || sourcePayload.items.length === 0}
                onClick={() => void handleRunCleaning(false)}
                className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                {report ? '按新参数重新清洗' : '开始智能清洗'}
              </button>
            </>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="mx-6 mt-3 px-4 py-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg flex items-center gap-2 shrink-0">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Control Rail: Live Media Profile + Density + Compliance Filters + Tunable Logic Details */}
        <aside className="lg:col-span-4 xl:col-span-3 p-4 bg-slate-50/50 dark:bg-[#0D131F] overflow-y-auto space-y-4">
          {/* 0. Compact Dossier Status Card (Full Editable Workbench is in Main Panel) */}
          {sourcePayload && (
            <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                  <Globe className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                  <span>核实档案状态</span>
                </div>
                {loadingMedia ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-blue-600 dark:text-blue-400">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    检索中…
                  </span>
                ) : dossier?.userModified ? (
                  <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                    已人工核实
                  </span>
                ) : dossier?.profile.matched ? (
                  <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    已自动匹配
                  </span>
                ) : (
                  <span className="text-[11px] text-slate-400">待手动补充</span>
                )}
              </div>

              {dossier && (
                <div className="space-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                  <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                    《{dossier.profile.matchedTitle || sourcePayload.title}》
                    {dossier.profile.year ? ` (${dossier.profile.year})` : ''}
                  </div>
                  <div className="tabular-nums text-slate-500 dark:text-slate-400">
                    关键词 {dossier.keywords.length} 个 · {dossier.synopsis.trim() ? '含全剧简介' : '无全剧简介'} ·{' '}
                    {dossier.episodeSynopsis.trim() ? '含当集简介' : '未填当集简介'}
                  </div>
                  {report && (
                    <button
                      type="button"
                      onClick={() => setResultTab('dossier')}
                      className="mt-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      在右侧打开并修改核实档案 →
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 1. Target Density (Always Editable, Default 70/min) */}
          <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <label className="font-semibold text-slate-900 dark:text-slate-100">
                目标弹幕密度（条/分钟）
              </label>
              <span className="text-[11px] font-mono text-blue-600 dark:text-blue-400">
                优先按指定生效
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={5}
                max={200}
                disabled={running}
                value={cleaningConfig.targetPerMinute}
                onChange={(e) =>
                  patchCleaning({
                    targetPerMinute: Math.max(
                      5,
                      Math.min(200, Number(e.target.value) || 70)
                    ),
                  })
                }
                className="w-20 h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
              <div className="flex items-center gap-1 flex-1">
                {[30, 50, 70, 100].map((val) => {
                  const active = cleaningConfig.targetPerMinute === val;
                  return (
                    <button
                      key={val}
                      type="button"
                      disabled={running}
                      onClick={() => patchCleaning({ targetPerMinute: val })}
                      className={`flex-1 h-8 text-[11px] font-mono tabular-nums rounded-md border transition-colors cursor-pointer disabled:opacity-50 ${
                        active
                          ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {val}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
              默认 70 条/分钟，不由 AI 自动修改；清洗结果严格按此处设定控制密度。
            </p>
          </div>

          {/* 2. IPTV & Platform Compliance Cleaning Switches */}
          <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              合规清洗规则（实时生效）
            </div>
            <div className="space-y-2 text-slate-700 dark:text-slate-300">
              <div className="flex items-start gap-2 text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>
                  第一步强制剥离：点赞数（♡/👍/赞）、复读计数（x4/×22）、平台方括号表情码（[打call了]等）
                </span>
              </div>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={running}
                  checked={cleaningConfig.filterPlatformTerms !== false}
                  onChange={(e) => patchCleaning({ filterPlatformTerms: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>剔除平台特征词（一键三连/关注/追番/VIP/打卡等）</span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={running}
                  checked={cleaningConfig.filterIptvNonCompliant !== false}
                  onChange={(e) => patchCleaning({ filterIptvNonCompliant: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>
                  剔除广电 IPTV 敏感词（涉政/港澳台/地域打卡/低俗/引战/广告/倍速等）
                </span>
              </label>
            </div>
            <div>
              <label className="block text-[11px] text-slate-500 mb-1">
                自定义屏蔽词（逗号或空格分隔）
              </label>
              <input
                type="text"
                disabled={running}
                value={cleaningConfig.customBlockwordsText || ''}
                onChange={(e) => patchCleaning({ customBlockwordsText: e.target.value })}
                placeholder="例如：剧透, 原著党, 跳过, 弹幕护体"
                className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          {/* 3. AI Auto-Strategy + Intuitive Cleaning Logic Detail Tuning */}
          <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={running}
                checked={cleaningConfig.autoDetectStrategy}
                onChange={(e) =>
                  patchCleaning({
                    autoDetectStrategy: e.target.checked,
                    genre: e.target.checked ? 'auto' : cleaningConfig.genre,
                  })
                }
                className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  AI 自动研判题材与专有名词白名单
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                  无向量模型时自动调用当前 LLM 做语义窗口聚类。
                </p>
              </div>
            </label>

            <div className="border-t border-slate-100 dark:border-slate-800 pt-2">
              <button
                type="button"
                onClick={() => setShowTuning((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline py-0.5 cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  清洗与机审细节微调
                </span>
                {showTuning ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>

              {showTuning && (() => {
                const autoCaps = computeAutoPerEventCaps(cleaningConfig.targetPerMinute || 70);
                const rA = Math.max(0, Number(cleaningConfig.tierRatioA ?? 50));
                const rB = Math.max(0, Number(cleaningConfig.tierRatioB ?? 30));
                const rC = Math.max(0, Number(cleaningConfig.tierRatioC ?? 20));
                const rSum = rA + rB + rC || 100;
                const cropPct = Math.max(0, Math.min(85, Number(cleaningConfig.eventCropPercent || 0)));

                return (
                <div className="mt-3 space-y-3.5 text-xs">
                  {/* Group A: Event Budget, Crop Ratio & Per-Event Caps */}
                  <div className="p-2.5 rounded-md bg-slate-50/80 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800 space-y-3">
                    <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                      事件裁剪与单事件条数分配
                    </div>

                    {/* Per-event max comments (A / B / C) */}
                    <div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                        <span>单事件弹幕上限（0 = 随密度自动）</span>
                        <span className="font-mono text-[10px] text-blue-600 dark:text-blue-400">
                          自动: A≤{autoCaps.maxA} B≤{autoCaps.maxB} C≤{autoCaps.maxC}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        <div>
                          <label className="block text-[10px] text-blue-600 dark:text-blue-400 mb-0.5">
                            A 级上限
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={25}
                            disabled={running}
                            value={cleaningConfig.perEventMaxA || 0}
                            onChange={(e) =>
                              patchCleaning({
                                perEventMaxA: Math.max(0, Math.min(25, Number(e.target.value) || 0)),
                              })
                            }
                            className="w-full h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-emerald-600 dark:text-emerald-400 mb-0.5">
                            B 级上限
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={20}
                            disabled={running}
                            value={cleaningConfig.perEventMaxB || 0}
                            onChange={(e) =>
                              patchCleaning({
                                perEventMaxB: Math.max(0, Math.min(20, Number(e.target.value) || 0)),
                              })
                            }
                            className="w-full h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-amber-600 dark:text-amber-400 mb-0.5">
                            C 级上限
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={15}
                            disabled={running}
                            value={cleaningConfig.perEventMaxC || 0}
                            onChange={(e) =>
                              patchCleaning({
                                perEventMaxC: Math.max(0, Math.min(15, Number(e.target.value) || 0)),
                              })
                            }
                            className="w-full h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                          />
                        </div>
                      </div>
                      <p className="text-[10px] text-slate-400 mt-1 leading-relaxed">
                        填 0 时按「{cleaningConfig.targetPerMinute || 70} 条/分」并结合原事件热度与时长自动封顶（低热事件不硬凑水字数，高热事件不挤爆 3 轨）。
                      </p>
                    </div>

                    {/* Event crop ratio % */}
                    <div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                        <span>低频冗余事件裁剪比例</span>
                        <span className="font-mono text-slate-800 dark:text-slate-200">
                          {cropPct === 0
                            ? '0%（随密度自动）'
                            : `裁剪 ${cropPct}% · 保留 ${100 - cropPct}%`}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={85}
                        step={5}
                        disabled={running}
                        value={cropPct}
                        onChange={(e) =>
                          patchCleaning({ eventCropPercent: Number(e.target.value) })
                        }
                        className="w-full accent-blue-600"
                      />
                    </div>

                    {/* Stratified A/B/C tier retention percentages */}
                    <div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                        <span>A / B / C 分层保留权重（%）</span>
                        <span className="font-mono text-[10px] text-slate-400">
                          {Math.round((rA / rSum) * 100)}/{Math.round((rB / rSum) * 100)}/{Math.round((rC / rSum) * 100)}%
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          disabled={running}
                          value={cleaningConfig.tierRatioA ?? 50}
                          onChange={(e) =>
                            patchCleaning({
                              tierRatioA: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                            })
                          }
                          title="A 级占比权重"
                          className="w-full h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                        />
                        <input
                          type="number"
                          min={0}
                          max={100}
                          disabled={running}
                          value={cleaningConfig.tierRatioB ?? 30}
                          onChange={(e) =>
                            patchCleaning({
                              tierRatioB: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                            })
                          }
                          title="B 级占比权重"
                          className="w-full h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                        />
                        <input
                          type="number"
                          min={0}
                          max={100}
                          disabled={running}
                          value={cleaningConfig.tierRatioC ?? 20}
                          onChange={(e) =>
                            patchCleaning({
                              tierRatioC: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                            })
                          }
                          title="C 级占比权重"
                          className="w-full h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                        />
                      </div>
                      <div className="grid grid-cols-3 gap-1 mt-1.5">
                        {(
                          [
                            ['均衡', 50, 30, 20],
                            ['热梗优先', 65, 25, 10],
                            ['广覆盖', 40, 35, 25],
                          ] as const
                        ).map(([label, a, b, c]) => (
                          <button
                            key={label}
                            type="button"
                            disabled={running}
                            onClick={() =>
                              patchCleaning({ tierRatioA: a, tierRatioB: b, tierRatioC: c })
                            }
                            className="py-1 text-[10px] rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-400 hover:border-blue-500 hover:text-blue-600 cursor-pointer"
                          >
                            {label} {a}/{b}/{c}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Group B: Genre, Clustering & Audit Gate Thresholds */}
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      题材档位覆盖
                    </label>
                    <div className="grid grid-cols-4 gap-1">
                      {(
                        [
                          ['auto', 'AI自动'],
                          ['anime', '动画'],
                          ['costume', '古装'],
                          ['modern', '现代'],
                        ] as Array<[CleaningGenreSelection, string]>
                      ).map(([g, label]) => {
                        const active = cleaningConfig.genre === g;
                        return (
                          <button
                            key={g}
                            type="button"
                            disabled={running}
                            onClick={() =>
                              patchCleaning({
                                genre: g,
                                autoDetectStrategy: g === 'auto',
                              })
                            }
                            className={`py-1 text-[11px] rounded border text-center cursor-pointer ${
                              active
                                ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                                : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                      <span>检查1 相似度上限（越低越强制原创）</span>
                      <span className="font-mono text-slate-800 dark:text-slate-200">
                        {(cleaningConfig.similarityMaxJaccard || 0.42).toFixed(2)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.25}
                      max={0.7}
                      step={0.03}
                      disabled={running}
                      value={cleaningConfig.similarityMaxJaccard || 0.42}
                      onChange={(e) =>
                        patchCleaning({ similarityMaxJaccard: Number(e.target.value) })
                      }
                      className="w-full accent-blue-600"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        单条最小字数
                      </label>
                      <input
                        type="number"
                        min={2}
                        max={10}
                        disabled={running}
                        value={cleaningConfig.minTextLength || 3}
                        onChange={(e) =>
                          patchCleaning({
                            minTextLength: Math.max(
                              2,
                              Math.min(10, Number(e.target.value) || 3)
                            ),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        单条最大字数
                      </label>
                      <input
                        type="number"
                        min={12}
                        max={60}
                        disabled={running}
                        value={cleaningConfig.maxTextLength || 26}
                        onChange={(e) =>
                          patchCleaning({
                            maxTextLength: Math.max(
                              12,
                              Math.min(60, Number(e.target.value) || 26)
                            ),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        滑窗秒数（0=自动）
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={45}
                        disabled={running}
                        value={cleaningConfig.windowSecOverride || 0}
                        onChange={(e) =>
                          patchCleaning({
                            windowSecOverride: Math.max(
                              0,
                              Math.min(45, Number(e.target.value) || 0)
                            ),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        A 级热簇阈值（0=≥4）
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={12}
                        disabled={running}
                        value={cleaningConfig.tierAMinCount || 0}
                        onChange={(e) =>
                          patchCleaning({
                            tierAMinCount: Math.max(
                              0,
                              Math.min(12, Number(e.target.value) || 0)
                            ),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                  </div>

                  {/* Group C: AI Style, Entities & Execution Speed */}
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      补充 AI 改写风格指令（可选）
                    </label>
                    <input
                      type="text"
                      disabled={running}
                      value={cleaningConfig.customStylePrompt || ''}
                      onChange={(e) => patchCleaning({ customStylePrompt: e.target.value })}
                      placeholder="例如：多一点轻松可爱吐槽，口语更简短"
                      className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      额外补充专有名词白名单（自动与 AI 合并）
                    </label>
                    <input
                      type="text"
                      disabled={running}
                      value={cleaningConfig.customEntitiesText}
                      onChange={(e) => patchCleaning({ customEntitiesText: e.target.value })}
                      placeholder="例如：罗小黑, 无限, 哪吒, 会馆"
                      className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        LLM 打包粒度（组/批）
                      </label>
                      <input
                        type="number"
                        min={4}
                        max={20}
                        disabled={running}
                        value={cleaningConfig.batchSize}
                        onChange={(e) =>
                          patchCleaning({
                            batchSize: Math.max(4, Math.min(20, Number(e.target.value) || 16)),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        AI 并发请求数
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={12}
                        disabled={running}
                        value={cleaningConfig.concurrency || 10}
                        onChange={(e) =>
                          patchCleaning({
                            concurrency: Math.max(1, Math.min(12, Number(e.target.value) || 10)),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5 text-slate-700 dark:text-slate-300 pt-1">
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.enableFeedbackRewrite}
                        onChange={(e) =>
                          patchCleaning({ enableFeedbackRewrite: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>事件存活不足目标数时携带避坑清单 AI 反馈重写</span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.enableFinalLlmAudit !== false}
                        onChange={(e) =>
                          patchCleaning({ enableFinalLlmAudit: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>
                        上屏前启用大模型最终审核清理（按作品档案复核剔除漏网非剧情/违规弹幕，并修正专名错别字）
                      </span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.deepAiQualityAudit !== false}
                        onChange={(e) =>
                          patchCleaning({ deepAiQualityAudit: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>
                        深度 AI 质量精审（增加独立 AI 语义预筛非剧情簇 + 二轮口感精修与邻近套话去重，优先保证任何新剧清洗质量）
                      </span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.enforceIptv3TrackSpacing}
                        onChange={(e) =>
                          patchCleaning({ enforceIptv3TrackSpacing: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>按 IPTV 顶部 3 轨道入屏间距自动错峰回注</span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.allowMemeVerbatim !== false}
                        onChange={(e) =>
                          patchCleaning({ allowMemeVerbatim: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>
                        经典热梗原样直留（命中影视/剧集高频热梗且过合规时，直留 1 条原梗）
                      </span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.allowOriginalFallback}
                        onChange={(e) =>
                          patchCleaning({ allowOriginalFallback: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span className="text-slate-500 dark:text-slate-400">
                        允许原句保底（默认关闭，开启 AI 时全量由 AI 原创重写）
                      </span>
                    </label>
                  </div>

                  <div className="pt-1 border-t border-slate-100 dark:border-slate-800 flex justify-end">
                    <button
                      type="button"
                      disabled={running}
                      onClick={() =>
                        patchCleaning({
                          genre: 'auto',
                          autoDetectStrategy: true,
                          perEventMaxA: 0,
                          perEventMaxB: 0,
                          perEventMaxC: 0,
                          eventCropPercent: 0,
                          tierRatioA: 50,
                          tierRatioB: 30,
                          tierRatioC: 20,
                          tierAMinCount: 0,
                          similarityMaxJaccard: 0.42,
                          minTextLength: 3,
                          maxTextLength: 26,
                          windowSecOverride: 0,
                          batchSize: 16,
                          concurrency: 10,
                          allowMemeVerbatim: true,
                          enableFinalLlmAudit: true,
                          deepAiQualityAudit: true,
                        })
                      }
                      className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      恢复微调默认项
                    </button>
                  </div>
                </div>
                );
              })()}
            </div>
          </div>

          {/* 4. Pipeline Progress Stepper */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                流水线执行状态
              </span>
              <span className="font-mono tabular-nums text-slate-500">
                {progress ? `${progress.percent}%` : report ? '100%' : '待命'}
              </span>
            </div>
            <div className="h-1.5 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-600 transition-all duration-300"
                style={{
                  width: `${progress ? progress.percent : report ? 100 : 0}%`,
                }}
              />
            </div>
            {progress && (
              <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                {progress.detail}
              </p>
            )}
            <ol className="space-y-1 text-xs">
              {PIPELINE_STAGES.map((st) => {
                const currentStage = progress?.stage ?? (report ? 5 : -1);
                const isDone =
                  Boolean(report && !running) || (running && currentStage > st.id);
                const isCurrent = running && currentStage === st.id;
                return (
                  <li
                    key={st.id}
                    className={`flex items-center gap-2 py-0.5 ${
                      isCurrent
                        ? 'text-blue-700 dark:text-blue-300 font-medium'
                        : isDone
                          ? 'text-slate-800 dark:text-slate-200'
                          : 'text-slate-400 dark:text-slate-500'
                    }`}
                  >
                    {isCurrent ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : isDone ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : (
                      <span className="w-3.5 h-3.5 inline-flex items-center justify-center font-mono text-[10px]">
                        {st.id}
                      </span>
                    )}
                    <span className="truncate">{st.name}</span>
                  </li>
                );
              })}
            </ol>
          </div>

          {/* 5. Token Consumption Summary Card (Always visible after run) */}
          {report && (
            <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  本次 Token 消耗统计
                </span>
                <span className="font-mono text-[11px] text-blue-600 dark:text-blue-400">
                  ¥{report.usage.estimatedCostYuan.toFixed(4)}
                </span>
              </div>
              <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                {(
                  report.usage.totalTokens ??
                  report.usage.promptTokens +
                    report.usage.completionTokens +
                    report.usage.embeddingTokens
                ).toLocaleString()}{' '}
                <span className="text-[11px] font-normal text-slate-500">Tokens</span>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400 pt-1 border-t border-slate-100 dark:border-slate-800">
                <div>输入：{report.usage.promptTokens.toLocaleString()}</div>
                <div>输出：{report.usage.completionTokens.toLocaleString()}</div>
                <div>缓存：{report.usage.cachedTokens.toLocaleString()} ({report.usage.cacheHitRate}%)</div>
                <div>请求：{report.usage.llmRequests} 次</div>
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                模型：{report.usage.modelName || aiConfig.model}
              </div>
            </div>
          )}
        </aside>

        {/* Right Workspace: Batch Cleaning Queue / Editable Dossier Workbench / Running / Visual Audit Report */}
        <div className="lg:col-span-8 xl:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {batchMode ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void handleAddBatchFiles(e.dataTransfer.files);
              }}
              className="flex-1 flex flex-col min-h-0"
            >
              {/* Batch Queue Header & Export Controls */}
              <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] shrink-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                      <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                      <span>多集批量清洗与批量导出队列</span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                      共 {batchTasks.length} 个文件 · 已完成{' '}
                      {batchTasks.filter((t) => t.status === 'done').length} 集
                      {batchTasks.some((t) => t.status === 'paused')
                        ? ` · 已暂停 ${batchTasks.filter((t) => t.status === 'paused').length} 集`
                        : ''}
                      {' · '}待清洗{' '}
                      {batchTasks.filter((t) => t.status === 'pending' || t.status === 'error').length}{' '}
                      集（已自动保存断点，支持随时暂停与继续）
                    </p>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap shrink-0">
                    <button
                      type="button"
                      disabled={batchRunning}
                      onClick={() => batchFileInputRef.current?.click()}
                      className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <FileUp className="w-3.5 h-3.5" />
                      添加多集弹幕文件
                    </button>

                    {batchTasks.length > 0 && !batchRunning && (
                      <button
                        type="button"
                        onClick={() => {
                          setBatchTasks([]);
                          void clearPersistedBatchQueue();
                        }}
                        className="h-8 px-2.5 text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 rounded-md cursor-pointer"
                      >
                        清空队列
                      </button>
                    )}

                    {batchRunning ? (
                      <button
                        type="button"
                        onClick={() => batchAbortRef.current?.abort()}
                        className="h-8 px-3.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        暂停批量清洗
                      </button>
                    ) : (
                      (() => {
                        const runnableCount = batchTasks.filter(
                          (t) =>
                            t.selected &&
                            (t.status === 'paused' ||
                              t.status === 'pending' ||
                              t.status === 'error')
                        ).length;
                        const isResume =
                          batchTasks.some((t) => t.status === 'paused') ||
                          (batchTasks.some((t) => t.status === 'done') && runnableCount > 0);
                        return (
                          <button
                            type="button"
                            disabled={runnableCount === 0}
                            onClick={() => void handleRunBatchCleaning()}
                            className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Play className="w-3.5 h-3.5" />
                            {isResume
                              ? `继续批量清洗 (${runnableCount})`
                              : '开始批量清洗'}
                          </button>
                        );
                      })()
                    )}
                  </div>
                </div>

                {/* Batch Export ZIP Toolbar */}
                <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="inline-flex items-center gap-1.5">
                      <span className="text-slate-500">批量导出格式：</span>
                      <select
                        value={batchExportFormat}
                        onChange={(e) => setBatchExportFormat(e.target.value as BatchExportFormat)}
                        className="h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                      >
                        <option value="iptv-raw-v1">IPTV JSON (iptv-danmu-raw/v1)</option>
                        <option value="xml">B站标准 XML</option>
                        <option value="ass">ASS 字幕文件</option>
                      </select>
                    </div>
                    <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={batchIncludeHtml}
                        onChange={(e) => setBatchIncludeHtml(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>附带 HTML 审核报告</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={batchIncludeCsv}
                        onChange={(e) => setBatchIncludeCsv(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>附带弹幕明细 CSV</span>
                    </label>
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <div className="inline-flex items-center gap-1.5">
                      <label
                        className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer"
                        title="开启后将同时清洗多集，并自动均摊单集模型并发数以防 API 限流"
                      >
                        <input
                          type="checkbox"
                          disabled={batchRunning}
                          checked={Boolean(settings.batchCleanParallel)}
                          onChange={(e) =>
                            onUpdateSettings({ batchCleanParallel: e.target.checked })
                          }
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                        />
                        <span>多集并行清洗</span>
                      </label>
                      {settings.batchCleanParallel && (
                        <select
                          disabled={batchRunning}
                          value={Math.max(2, Math.min(3, settings.batchCleanConcurrency || 2))}
                          onChange={(e) =>
                            onUpdateSettings({
                              batchCleanConcurrency: Math.max(
                                2,
                                Math.min(3, Number(e.target.value) || 2)
                              ),
                            })
                          }
                          className="h-7 px-1.5 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                        >
                          <option value={2}>2 集并行</option>
                          <option value={3}>3 集并行</option>
                        </select>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={
                      batchExporting ||
                      batchTasks.filter((t) => t.selected && t.status === 'done' && t.report)
                        .length === 0
                    }
                    onClick={() => void handleBatchExportZip()}
                    className="h-8 px-3.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {batchExporting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <FolderArchive className="w-3.5 h-3.5" />
                    )}
                    批量导出已清洗内容 (ZIP ·{' '}
                    {batchTasks.filter((t) => t.selected && t.status === 'done' && t.report).length} 集)
                  </button>
                </div>
              </div>

              {/* Batch Queue Table */}
              <div className="flex-1 overflow-y-auto">
                {batchTasks.length === 0 ? (
                  <div className="h-full flex items-center justify-center p-8">
                    <div className="max-w-md w-full p-8 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50/40 dark:bg-slate-900/30 text-center space-y-3">
                      <Layers className="w-7 h-7 text-blue-600 dark:text-blue-400 mx-auto" />
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        拖入或多选多个弹幕文件，一键批量清洗并打包导出
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                        支持一次性导入多集 <code className="font-mono">.json</code> /{' '}
                        <code className="font-mono">.xml</code> 弹幕文件，逐集自动检索影视设定、自动 AI 提炼当集简介与关键词并清洗，完成后支持一键打包导出全套清洗成片与审核报告 ZIP。
                      </p>
                      <button
                        type="button"
                        onClick={() => batchFileInputRef.current?.click()}
                        className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileUp className="w-3.5 h-3.5" />
                        多选导入弹幕文件
                      </button>
                    </div>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500">
                      <tr>
                        <th className="w-10 px-4 py-2.5">
                          <input
                            type="checkbox"
                            checked={batchTasks.length > 0 && batchTasks.every((t) => t.selected)}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setBatchTasks((prev) => prev.map((t) => ({ ...t, selected: checked })));
                            }}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                          />
                        </th>
                        <th className="py-2.5">作品 / 集数 / 文件名</th>
                        <th className="w-24 py-2.5 font-mono">原始条数</th>
                        <th className="w-64 py-2.5">清洗进度与结果</th>
                        <th className="w-40 px-4 py-2.5 text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {batchTasks.map((task) => (
                        <tr
                          key={task.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-900/30"
                        >
                          <td className="px-4 py-3 align-top">
                            <input
                              type="checkbox"
                              disabled={batchRunning && task.status === 'cleaning'}
                              checked={task.selected}
                              onChange={(e) =>
                                setBatchTasks((prev) =>
                                  prev.map((t) =>
                                    t.id === task.id ? { ...t, selected: e.target.checked } : t
                                  )
                                )
                              }
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-600 mt-0.5"
                            />
                          </td>
                          <td className="py-3 pr-3 align-top min-w-0">
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-md">
                              {task.payload.iptvMeta?.title || task.payload.title} ·{' '}
                              {task.payload.iptvMeta?.episode || task.payload.subtitle || '第1集'}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 truncate max-w-md mt-0.5 flex items-center gap-2">
                              {task.payload.iptvMeta?.code && (
                                <span className="text-blue-600 dark:text-blue-400 tabular-nums shrink-0">
                                  code: {task.payload.iptvMeta.code}
                                </span>
                              )}
                              {task.payload.iptvMeta?.code && (
                                <span className="text-slate-300 dark:text-slate-700">·</span>
                              )}
                              <span className="truncate">{task.fileName}</span>
                            </div>
                          </td>
                          <td className="py-3 font-mono tabular-nums text-slate-600 dark:text-slate-300 align-top">
                            {task.payload.items.length.toLocaleString()}
                          </td>
                          <td className="py-3 pr-3 align-top space-y-1">
                            <div className="flex items-center gap-1.5">
                              {task.status === 'done' && (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                              )}
                              {(task.status === 'preparing' || task.status === 'cleaning') && (
                                <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin shrink-0" />
                              )}
                              {task.status === 'paused' && (
                                <Pause className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                              )}
                              {task.status === 'error' && (
                                <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                              )}
                              <span
                                className={
                                  task.status === 'done'
                                    ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                    : task.status === 'paused'
                                      ? 'text-amber-700 dark:text-amber-400 font-medium'
                                      : task.status === 'error'
                                        ? 'text-red-600 dark:text-red-400'
                                        : 'text-slate-600 dark:text-slate-300'
                                }
                              >
                                {task.statusText}
                              </span>
                            </div>
                            {(task.status === 'preparing' ||
                              task.status === 'cleaning' ||
                              (task.status === 'paused' && task.percent > 0)) && (
                              <div className="h-1.5 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                                <div
                                  className={`h-full transition-all duration-300 ${
                                    task.status === 'paused' ? 'bg-amber-500' : 'bg-blue-600'
                                  }`}
                                  style={{ width: `${task.percent}%` }}
                                />
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right align-top whitespace-nowrap space-x-1">
                            {task.report && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReport(task.report!);
                                    setResultTab('report');
                                    setBatchMode(false);
                                  }}
                                  className="h-7 px-2 text-[11px] font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded cursor-pointer"
                                >
                                  查看报告
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const parsed = parseDanmuText(task.report!.outputIptvJson);
                                    onInspectCleaned({
                                      title: task.report!.title,
                                      subtitle: `${task.report!.episode}（批量清洗成片）`,
                                      sourceLabel: parsed.iptvMeta?.source,
                                      videoDuration: task.report!.episodeDurationSec,
                                      rawText: task.report!.outputIptvJson,
                                      rawFormat: 'iptv-raw-v1',
                                      items: parsed.items,
                                      iptvMeta: parsed.iptvMeta,
                                      localVideoFile: task.payload.localVideoFile,
                                      localVideoFileName: task.payload.localVideoFileName,
                                    });
                                  }}
                                  className="h-7 px-2 text-[11px] text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded cursor-pointer"
                                >
                                  预览
                                </button>
                              </>
                            )}
                            {!batchRunning && (
                              <button
                                type="button"
                                onClick={() =>
                                  setBatchTasks((prev) => prev.filter((t) => t.id !== task.id))
                                }
                                title="从队列移除"
                                className="h-7 w-7 inline-flex items-center justify-center text-slate-400 hover:text-red-600 rounded cursor-pointer align-middle"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          ) : !report ? (
            sourcePayload && dossier && !running ? (
              <div className="flex-1 flex flex-col min-h-0">
                <TimelineAlignPanel
                  items={sourcePayload.items}
                  netDurationSec={sourceNetDurationSec}
                  config={alignConfig}
                  onChange={setAlignConfig}
                  disabled={running}
                />
                <MediaDossierWorkbench
                  rawTitle={sourcePayload.iptvMeta?.title || sourcePayload.title}
                  rawEpisode={sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集'}
                  itemCount={sourcePayload.items.length}
                  durationSec={
                    (alignConfig.enabled && alignConfig.iptvDurationSec) ||
                    sourcePayload.iptvDurationSec ||
                    sourcePayload.videoDuration ||
                    (sourcePayload.items.length > 0
                      ? sourcePayload.items[sourcePayload.items.length - 1].time
                      : 0)
                  }
                  targetPerMinute={cleaningConfig.targetPerMinute}
                  dossier={dossier}
                  danmakuCandidates={danmakuCandidates}
                  customGenreTags={customGenreTags}
                  autoDraftEnabled={autoDraftEnabled}
                  loadingMedia={loadingMedia}
                  draftingAi={draftingAi}
                  canUseLlm={canUseLlmNow}
                  running={running}
                  hasExistingReport={false}
                  onChangeDossier={(updater) => setDossier((prev) => (prev ? updater(prev) : prev))}
                  onAddCustomGenreTags={addCustomGenreTags}
                  onToggleAutoDraft={(enabled) => patchCleaning({ autoDraftEpisodeDossier: enabled })}
                  onRelookup={(q) => void handleRelookupMedia(q)}
                  onDraftWithAi={() => void handleDraftDossierWithAi()}
                  onResetDossier={handleResetDossier}
                  onStartCleaning={() => void handleRunCleaning(false)}
                  onOpenLocalFile={() => fileInputRef.current?.click()}
                />
              </div>
            ) : (
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleOpenLocalFile(e.dataTransfer.files);
                }}
                className="flex-1 flex items-center justify-center p-8"
              >
                <div className="max-w-lg w-full p-8 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50/40 dark:bg-slate-900/30 text-center space-y-4">
                  {running ? (
                    <Loader2 className="w-7 h-7 text-blue-600 dark:text-blue-400 mx-auto animate-spin" />
                  ) : (
                    <Sparkles className="w-7 h-7 text-blue-600 dark:text-blue-400 mx-auto" />
                  )}
                  <div className="space-y-1.5">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {running
                        ? progress?.stageLabel || '正在执行 14 道工序智能清洗…'
                        : '从「搜索与下载」点击下载并清洗，或拖入本地弹幕'}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      {running
                        ? progress?.detail || 'AI 正在结合核实档案、当集简介与关键词执行合规清洗与原创改写…'
                        : `导入原始弹幕后，系统将自动联网检索作品全剧简介、设定、当集简介与关键词并展示在此工作台，供你核实修改后再开始清洗。`}
                    </p>
                  </div>

                  {!running && (
                    <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileUp className="w-3.5 h-3.5" />
                        选择本地弹幕文件
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleLoadSampleFile()}
                        className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                      >
                        加载《兰香如故》示例（1922 条）
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          ) : (
            <>
              {/* Result Navigation & Download Toolbar */}
              <div className="px-5 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 shrink-0 bg-slate-50/40 dark:bg-[#0D131F]">
                <div className="inline-flex items-center p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-md text-xs flex-wrap">
                  {(
                    [
                      ['report', '审核报告'],
                      ...(sourcePayload && dossier ? ([['dossier', '核实档案与简介']] as Array<[ResultTab, string]>) : []),
                      ['events', `观影事件 (${report.moments.length})`],
                      ['audit', `审核明细 (${report.complianceAuditLogs.length})`],
                      ['comments', `弹幕列表 (${report.finalComments.length})`],
                    ] as Array<[ResultTab, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setResultTab(id)}
                      className={`px-2.5 py-1 rounded transition-colors cursor-pointer whitespace-nowrap ${
                        resultTab === id
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Export & Next-Step Actions */}
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  <button
                    type="button"
                    onClick={handleExportHtmlReport}
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-orange-600 dark:text-orange-400" />
                    下载审核报告 (HTML)
                  </button>
                  <button
                    type="button"
                    onClick={handleExportMappingCsv}
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    弹幕列表 CSV
                  </button>
                  <button
                    type="button"
                    onClick={handleExportIptvJson}
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    IPTV JSON
                  </button>
                  <button
                    type="button"
                    onClick={handleSendToInspector}
                    className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    下一步：预览与转换
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Search / Filter Bar for Table Tabs */}
              {resultTab !== 'report' && resultTab !== 'dossier' && (
                <div className="px-5 py-2 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-2.5 shrink-0">
                  <div className="relative w-56">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索文案、事件、实体或原因…"
                      className="w-full h-8 pl-8 pr-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {resultTab === 'comments' && (
                    <select
                      value={sourceFilter}
                      onChange={(e) =>
                        setSourceFilter(
                          e.target.value as 'all' | 'ai' | 'meme' | 'template' | 'original'
                        )
                      }
                      className="h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value="all">全部来源 ({report.finalComments.length})</option>
                      <option value="ai">仅 AI 原创 ({report.sourceBreakdown.ai})</option>
                      <option value="meme">仅热梗直留 ({report.sourceBreakdown.meme ?? 0})</option>
                      <option value="template">仅模板池 ({report.sourceBreakdown.template})</option>
                      <option value="original">仅原句保底 ({report.sourceBreakdown.original})</option>
                    </select>
                  )}

                  {resultTab === 'events' && (
                    <select
                      value={tierFilter}
                      onChange={(e) =>
                        setTierFilter(e.target.value as 'all' | 'A' | 'B' | 'C')
                      }
                      className="h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value="all">全部分级 ({report.moments.length})</option>
                      <option value="A">A 级 ({report.tierACount})</option>
                      <option value="B">B 级 ({report.tierBCount})</option>
                      <option value="C">C 级 ({report.tierCCount})</option>
                    </select>
                  )}

                  {resultTab === 'audit' && (
                    <select
                      value={auditFilter}
                      onChange={(e) =>
                        setAuditFilter(
                          e.target.value as
                            | 'all'
                            | 'preclean'
                            | 'platform_term'
                            | 'iptv_noncompliant'
                            | 'stage4_gate'
                            | 'stage5_llm_audit'
                        )
                      }
                      className="h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value="all">全部审核明细 ({report.complianceAuditLogs.length})</option>
                      <option value="stage5_llm_audit">
                        大模型终审清理 (剔除 {report.stepStats.s135LlmAuditRemoved ?? 0} / 纠错 {report.stepStats.s135LlmAuditFixed ?? 0})
                      </option>
                      <option value="preclean">
                        第一步符号预清理 ({report.stepStats.s01PreCleanedSymbols ?? report.stepStats.s02LikeStripped})
                      </option>
                      <option value="platform_term">
                        平台特征词剔除 ({report.stepStats.s02PlatformRemoved})
                      </option>
                      <option value="iptv_noncompliant">
                        IPTV 大屏不合规 ({report.stepStats.s02IptvNonCompliantRemoved})
                      </option>
                      <option value="stage4_gate">
                        机审退回 ({report.stepStats.s12MachineRejected})
                      </option>
                    </select>
                  )}
                </div>
              )}

              {/* Tab Content Body */}
              {resultTab === 'dossier' && sourcePayload && dossier ? (
                <div className="flex-1 flex flex-col min-h-0">
                  <TimelineAlignPanel
                    items={sourcePayload.items}
                    netDurationSec={sourceNetDurationSec}
                    config={alignConfig}
                    onChange={setAlignConfig}
                    disabled={running}
                  />
                  <MediaDossierWorkbench
                    rawTitle={sourcePayload.iptvMeta?.title || sourcePayload.title}
                    rawEpisode={sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集'}
                    itemCount={sourcePayload.items.length}
                    durationSec={
                      (alignConfig.enabled && alignConfig.iptvDurationSec) ||
                      sourcePayload.iptvDurationSec ||
                      sourcePayload.videoDuration ||
                      (sourcePayload.items.length > 0
                        ? sourcePayload.items[sourcePayload.items.length - 1].time
                        : 0)
                    }
                    targetPerMinute={cleaningConfig.targetPerMinute}
                    dossier={dossier}
                    danmakuCandidates={danmakuCandidates}
                    customGenreTags={customGenreTags}
                    autoDraftEnabled={autoDraftEnabled}
                    loadingMedia={loadingMedia}
                    draftingAi={draftingAi}
                    canUseLlm={canUseLlmNow}
                    running={running}
                    hasExistingReport={true}
                    onChangeDossier={(updater) =>
                      setDossier((prev) => (prev ? updater(prev) : prev))
                    }
                    onAddCustomGenreTags={addCustomGenreTags}
                    onToggleAutoDraft={(enabled) =>
                      patchCleaning({ autoDraftEpisodeDossier: enabled })
                    }
                    onRelookup={(q) => void handleRelookupMedia(q)}
                    onDraftWithAi={() => void handleDraftDossierWithAi()}
                    onResetDossier={handleResetDossier}
                    onStartCleaning={() => void handleRunCleaning(false)}
                    onOpenLocalFile={() => fileInputRef.current?.click()}
                  />
                </div>
              ) : (
              <div className="flex-1 overflow-y-auto">
                {resultTab === 'report' && (
                  <div className="p-5 space-y-6">
                    {/* 0. Verified Media Profile Card (Live Searched / User Verified Synopsis, Episode & Keywords) */}
                    {(report.strategyAnalysis.mediaProfile?.matched ||
                      report.strategyAnalysis.showBackgroundBrief ||
                      report.strategyAnalysis.episodeSynopsis) && (
                      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/40 p-4 space-y-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-900 dark:text-slate-100">
                            <Globe className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                            <span className="font-semibold text-sm">
                              《{report.strategyAnalysis.mediaProfile?.matchedTitle || report.title}》
                            </span>
                            {report.strategyAnalysis.mediaProfile?.year && (
                              <span className="font-mono tabular-nums text-slate-500">
                                {report.strategyAnalysis.mediaProfile.year}
                              </span>
                            )}
                            {report.strategyAnalysis.mediaProfile?.countries?.length ? (
                              <>
                                <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                                <span className="text-slate-600 dark:text-slate-300">
                                  {report.strategyAnalysis.mediaProfile.countries.join(' / ')}
                                </span>
                              </>
                            ) : null}
                            {report.strategyAnalysis.mediaProfile?.genres?.length ? (
                              <>
                                <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
                                <span className="text-blue-700 dark:text-blue-300 font-medium">
                                  {report.strategyAnalysis.mediaProfile.genres.join(' / ')}
                                </span>
                              </>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                            {report.strategyAnalysis.mediaProfile?.userVerified && (
                              <span className="text-blue-600 dark:text-blue-400 font-medium">
                                工作台人工核实
                              </span>
                            )}
                            {report.strategyAnalysis.mediaProfile?.sources?.length ? (
                              <span>
                                来源：{report.strategyAnalysis.mediaProfile.sources.join(' · ')}
                              </span>
                            ) : null}
                            {sourcePayload && dossier && (
                              <button
                                type="button"
                                onClick={() => setResultTab('dossier')}
                                className="text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                              >
                                修改档案并重跑
                              </button>
                            )}
                          </div>
                        </div>

                        {report.strategyAnalysis.mediaProfile?.settingNotes && (
                          <div className="text-slate-700 dark:text-slate-300 leading-relaxed">
                            <span className="font-medium text-slate-500">背景设定：</span>
                            {report.strategyAnalysis.mediaProfile.settingNotes}
                          </div>
                        )}

                        {report.strategyAnalysis.showBackgroundBrief && (
                          <div className="text-slate-800 dark:text-slate-200 leading-relaxed">
                            <span className="font-medium text-blue-700 dark:text-blue-300">
                              AI 提炼语境摘要：
                            </span>
                            {report.strategyAnalysis.showBackgroundBrief}
                          </div>
                        )}

                        {report.strategyAnalysis.episodeSynopsis && (
                          <div className="text-slate-800 dark:text-slate-200 leading-relaxed">
                            <span className="font-medium text-slate-500">当集简介：</span>
                            {report.strategyAnalysis.episodeSynopsis}
                          </div>
                        )}

                        {report.strategyAnalysis.mediaProfile?.actors?.length ? (
                          <div className="text-slate-600 dark:text-slate-400">
                            <span className="font-medium text-slate-500">主创 / 主演：</span>
                            {report.strategyAnalysis.mediaProfile.actors.slice(0, 12).join('、')}
                          </div>
                        ) : null}

                        {report.strategyAnalysis.verifiedKeywords?.length ? (
                          <div className="text-slate-600 dark:text-slate-400">
                            <span className="font-medium text-slate-500">已核实关键词：</span>
                            {report.strategyAnalysis.verifiedKeywords.join(' · ')}
                          </div>
                        ) : null}

                        {report.strategyAnalysis.promptPlaybook && (
                          <div className="text-[11px] text-slate-600 dark:text-slate-400 border-t border-slate-200/80 dark:border-slate-800 pt-2 space-y-1">
                            <div className="font-medium text-slate-700 dark:text-slate-300">
                              本集定向清洗策略简报：
                            </div>
                            {report.strategyAnalysis.promptPlaybook.toneGuidance && (
                              <div>
                                <span className="text-slate-500">语境与改写提醒：</span>
                                {report.strategyAnalysis.promptPlaybook.toneGuidance}
                              </div>
                            )}
                            {report.strategyAnalysis.promptPlaybook.typoPairs.length > 0 && (
                              <div>
                                <span className="text-slate-500">本剧专名纠偏：</span>
                                {report.strategyAnalysis.promptPlaybook.typoPairs
                                  .map((p) => `${p.wrong}→${p.right}`)
                                  .join('、')}
                              </div>
                            )}
                            {report.strategyAnalysis.promptPlaybook.plotSafeExemptions.length > 0 && (
                              <div>
                                <span className="text-slate-500">剧情安全豁免词：</span>
                                {report.strategyAnalysis.promptPlaybook.plotSafeExemptions.join('、')}
                              </div>
                            )}
                            {report.strategyAnalysis.promptPlaybook.memeAndCrossoverNotes && (
                              <div>
                                <span className="text-slate-500">本剧热梗 / 联动提示：</span>
                                {report.strategyAnalysis.promptPlaybook.memeAndCrossoverNotes}
                              </div>
                            )}
                            {report.strategyAnalysis.promptPlaybook.episodeNoiseTerms &&
                              report.strategyAnalysis.promptPlaybook.episodeNoiseTerms.length > 0 && (
                                <div>
                                  <span className="text-slate-500">本集自动诊断非剧情杂讯词：</span>
                                  {report.strategyAnalysis.promptPlaybook.episodeNoiseTerms.join('、')}
                                </div>
                              )}
                            {report.strategyAnalysis.promptPlaybook.aliasGroups &&
                              report.strategyAnalysis.promptPlaybook.aliasGroups.length > 0 && (
                                <div>
                                  <span className="text-slate-500">角色 / 译名等价别名组：</span>
                                  {report.strategyAnalysis.promptPlaybook.aliasGroups
                                    .map((g) => g.join('='))
                                    .join('；')}
                                </div>
                              )}
                          </div>
                        )}

                        {report.strategyAnalysis.mediaProfile?.synopsis && (
                          <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed border-t border-slate-200/80 dark:border-slate-800 pt-2">
                            {report.strategyAnalysis.mediaProfile.synopsis}
                          </p>
                        )}
                      </section>
                    )}

                    {report.alignSummary && (
                      <section className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/25 px-3.5 py-2.5 text-xs space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-semibold text-emerald-900 dark:text-emerald-200 flex items-center gap-1.5">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                            洗前时间轴校时已生效（本次清洗成片已按目标版本校准时间戳）
                          </div>
                          <span className="font-mono text-[11px] text-emerald-800 dark:text-emerald-300">
                            目标片长 {formatDurationClock(report.episodeDurationSec)} · 成片末条{' '}
                            {formatDurationClock(
                              report.outputItems.length > 0
                                ? report.outputItems[report.outputItems.length - 1].time
                                : 0
                            )}
                          </span>
                        </div>
                        <div className="text-[11px] text-emerald-800/90 dark:text-emerald-300/90 flex flex-wrap gap-x-3 gap-y-0.5 font-mono">
                          <span>
                            弹幕 {report.alignSummary.inputCount.toLocaleString()} →{' '}
                            {report.alignSummary.outputCount.toLocaleString()} 条
                          </span>
                          <span>
                            片头偏移{' '}
                            {report.alignSummary.headOffsetSec >= 0
                              ? `+${report.alignSummary.headOffsetSec}s`
                              : `${report.alignSummary.headOffsetSec}s`}
                          </span>
                          <span>中段规则 {report.alignSummary.segmentCount} 段</span>
                          {report.alignSummary.droppedCut > 0 && (
                            <span>删减区剔除 {report.alignSummary.droppedCut} 条</span>
                          )}
                          {report.alignSummary.droppedTail > 0 && (
                            <span>片尾裁切 {report.alignSummary.droppedTail} 条</span>
                          )}
                          {report.alignSummary.netDurationSec ? (
                            <span>
                              网播原长 {formatDurationClock(report.alignSummary.netDurationSec)} → 目标{' '}
                              {formatDurationClock(
                                report.alignSummary.iptvDurationSec || report.episodeDurationSec
                              )}
                            </span>
                          ) : null}
                        </div>
                      </section>
                    )}

                    {/* A. 14-Step Processing Overview (Modeled after Reference Screenshot 1) */}
                    <section className="space-y-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-orange-500 inline-block" />
                          处理流程：从原始弹幕到上屏的 14 道工序
                        </h3>
                        <span className="text-[11px] font-mono text-slate-500">
                          题材：{GENRE_PROFILES[report.strategyAnalysis.resolvedGenre].label} · 滑窗 {report.strategyAnalysis.windowSec}s · {clusteringMethodText(report.usage.clusteringMethod)} · 耗时 {(report.elapsedMs / 1000).toFixed(1)}s
                        </span>
                      </div>

                      <div className="space-y-2 text-xs">
                        {/* Row 1: 清洗去重 (01-04) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-slate-900 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第一步 清洗去重</div>
                            <div className="text-[11px] text-slate-300">4 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-2 lg:grid-cols-4 gap-2">
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">01</span>归一化与预清理
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                {report.stepStats.s01Normalized} 条 · 预清理{' '}
                                {report.stepStats.s01PreCleanedSymbols ?? report.stepStats.s02LikeStripped}
                              </div>
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">02</span>规则过滤
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                剔除 {report.stepStats.s02NoiseFiltered}（平台 {report.stepStats.s02PlatformRemoved} / 不合规 {report.stepStats.s02IptvNonCompliantRemoved}）
                              </div>
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">03</span>精确去重
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                {report.stepStats.s01Normalized - report.stepStats.s02NoiseFiltered} → {report.stepStats.s03AfterExactDedup} 组
                              </div>
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">04</span>近似去重
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                {report.stepStats.s03AfterExactDedup} → {report.stepStats.s04AfterNearDedup} 组
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Row 2: 归类整理 (05-09) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-blue-600 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第二步 归类整理</div>
                            <div className="text-[11px] text-blue-100">5 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-2 lg:grid-cols-5 gap-2">
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">05</span>专有名词
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                锁定 {report.stepStats.s05LockedEntityCount} 个实体
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">06</span>语义编码
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {report.stepStats.s06EncodedCount} 单元
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">07</span>语义聚类
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                归成 {report.stepStats.s07SemanticGroups} 组
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">08</span>按时间聚类
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                → {report.stepStats.s08TimeMoments} 个瞬间
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">09</span>合并重复
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                → {report.stepStats.s09MergedEvents} 个事件
                                {(report.stepStats.s095AiPreScreenDropped ?? 0) > 0
                                  ? ` · AI预筛-${report.stepStats.s095AiPreScreenDropped}`
                                  : ''}
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Row 3: AI 写作 (10-11) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-orange-600 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第三步 AI 写作</div>
                            <div className="text-[11px] text-orange-100">2 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <div className="rounded-lg border border-orange-200 dark:border-orange-900/60 bg-orange-50/60 dark:bg-orange-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-orange-600 mr-1 font-mono">10</span>意图结构化
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                覆盖 {report.stepStats.s10IntentEvents} 事件（A级 {report.tierACount} · B级 {report.tierBCount} · C级 {report.tierCCount}）
                              </div>
                            </div>
                            <div className="rounded-lg border border-orange-200 dark:border-orange-900/60 bg-orange-50/60 dark:bg-orange-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-orange-600 mr-1 font-mono">11</span>AI 原创生成
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {report.stepStats.s09MergedEvents} 事件 → {report.stepStats.s11AiRawGenerated} 条候选 · {(report.usage.totalTokens ?? report.usage.promptTokens + report.usage.completionTokens + report.usage.embeddingTokens).toLocaleString()} Tokens
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Row 4: 检查把关 (12-15) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-emerald-600 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第四步 检查把关</div>
                            <div className="text-[11px] text-emerald-100">4 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-1 sm:grid-cols-4 gap-2">
                            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-emerald-600 mr-1 font-mono">12</span>机器检查
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                通过 {report.stepStats.s12MachinePassed} · 退回 {report.stepStats.s12MachineRejected}
                              </div>
                            </div>
                            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-emerald-600 mr-1 font-mono">13</span>数量补足
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                为 {report.stepStats.s13ReplenishedGroups} 组补足 {report.stepStats.s13ReplenishedCount} 条
                              </div>
                            </div>
                            <div className="rounded-lg border border-purple-200 dark:border-purple-900/60 bg-purple-50/60 dark:bg-purple-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-purple-600 mr-1 font-mono">14</span>大模型终审
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {(report.stepStats.s135LlmAuditChecked ?? 0) > 0
                                  ? `审 ${report.stepStats.s135LlmAuditChecked} · 删 ${report.stepStats.s135LlmAuditRemoved ?? 0} · 改 ${report.stepStats.s135LlmAuditFixed ?? 0}${
                                      (report.stepStats.s136EditorialPolished ?? 0) > 0 ||
                                      (report.stepStats.s136EditorialDeduped ?? 0) > 0
                                        ? `（二轮精修 ${report.stepStats.s136EditorialPolished ?? 0}/去重 ${report.stepStats.s136EditorialDeduped ?? 0}）`
                                        : ''
                                    }`
                                  : '离线/未启用'}
                              </div>
                            </div>
                            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-emerald-600 mr-1 font-mono">15</span>排入时间轴
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {report.stepStats.s14FinalOnScreen} 条上屏（{report.actualPerMinute} 条/分）
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* B. Before / After & Compliance Summary */}
                    <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">处理前后条数对比</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          {report.stage0InputCount} →{' '}
                          <span className="text-blue-600 dark:text-blue-400">
                            {report.finalComments.length}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          指定 {report.strategyAnalysis.recommendedDensity} 条/分 · 实出 {report.actualPerMinute} 条/分
                        </div>
                      </div>

                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">第一步预清理（赞/复读/表情码）</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          {report.stepStats.s01PreCleanedSymbols ?? report.stepStats.s02LikeStripped} 条
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          赞 {report.stepStats.s01LikeStripped ?? report.stepStats.s02LikeStripped} · 复读 {report.stepStats.s01RepeatStripped ?? 0} · 表情码 {report.stepStats.s01StickerStripped ?? 0}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">平台特征词与大屏 IPTV 合规拦截</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          平台 {report.stepStats.s02PlatformRemoved} · 不合规 {report.stepStats.s02IptvNonCompliantRemoved}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          其他噪声 {report.stepStats.s02SpamRemoved} 条
                        </div>
                      </div>

                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">成片来源构成</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          AI {report.sourceBreakdown.ai} · 热梗 {report.sourceBreakdown.meme ?? 0}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          模板 {report.sourceBreakdown.template} · 保底 {report.sourceBreakdown.original} · LLM {report.usage.llmRequests} 次
                        </div>
                      </div>
                    </section>

                    {/* B2. Token Consumption & Model Cost Statistics */}
                    <section className="space-y-2.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-blue-600 inline-block" />
                          Token 消耗与模型成本统计
                        </h3>
                        <span className="text-[11px] font-mono text-slate-500">
                          模型：{report.usage.modelName || engineLabel} · LLM 调用 {report.usage.llmRequests} 次
                          {report.usage.embeddingRequests > 0
                            ? ` · 向量调用 ${report.usage.embeddingRequests} 次`
                            : ''}
                          {report.usage.budgetTriggered ? ' · 已触发预算上限' : ''}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                        <div className="p-3.5 rounded-lg border border-blue-200/80 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">总 Token 消耗</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-blue-700 dark:text-blue-300">
                            {(
                              report.usage.totalTokens ??
                              report.usage.promptTokens +
                                report.usage.completionTokens +
                                report.usage.embeddingTokens
                            ).toLocaleString()}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            均值{' '}
                            {report.finalComments.length > 0
                              ? Math.round(
                                  (report.usage.totalTokens ??
                                    report.usage.promptTokens +
                                      report.usage.completionTokens +
                                      report.usage.embeddingTokens) /
                                    report.finalComments.length
                                )
                              : 0}{' '}
                            Tokens/条
                          </div>
                        </div>
                        <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50">
                          <div className="text-[11px] text-slate-500">输入 Token (Prompt)</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                            {report.usage.promptTokens.toLocaleString()}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            缓存命中 {report.usage.cachedTokens.toLocaleString()} ({report.usage.cacheHitRate}%)
                          </div>
                        </div>
                        <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50">
                          <div className="text-[11px] text-slate-500">输出 Token (Completion)</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                            {report.usage.completionTokens.toLocaleString()}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            向量 Token：{report.usage.embeddingTokens.toLocaleString()}
                          </div>
                        </div>
                        <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50">
                          <div className="text-[11px] text-slate-500">估算单集费用</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                            ¥{report.usage.estimatedCostYuan.toFixed(4)}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {report.usage.degradedToRules ? '含零成本规则/模板池段' : '按模型单价实时核算'}
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* C. 5 Machine Check Gate Cards (Modeled after Reference Screenshot 2) */}
                    <section className="space-y-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-blue-600 inline-block" />
                          机器检查把关明细（检查 1 ~ 检查 5）
                        </h3>
                        <button
                          type="button"
                          onClick={() => {
                            setAuditFilter('stage4_gate');
                            setResultTab('audit');
                          }}
                          className="text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          查看全部拦截回溯明细 →
                        </button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3 text-xs">
                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-blue-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-blue-600">检查 1</div>
                          <div className="font-bold text-slate-900 dark:text-white">和原句不能太像</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            新文案若只是换了几个词，直接判定不合格退回。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate1Similarity} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-blue-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-blue-600">检查 2</div>
                          <div className="font-bold text-slate-900 dark:text-white">意思不能太偏</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            情绪极性或语义偏离原意太远不合格，需贴合观众反应。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate2Drift} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-orange-500 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-orange-600">检查 3</div>
                          <div className="font-bold text-slate-900 dark:text-white">不能改变剧情含义</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            观众在猜测不能写成确定事实；提问不能写成肯定答案。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate3Assertion} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-blue-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-blue-600">检查 4</div>
                          <div className="font-bold text-slate-900 dark:text-white">不能有书面语</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            拦截「这一幕」「令人」「扣人心弦」书面腔与内部字段泄漏。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate4AiTone} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-emerald-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-emerald-600">检查 5</div>
                          <div className="font-bold text-slate-900 dark:text-white">实体与大屏合规</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            拦截跨窗角色幻觉、超长文本、平台词及大屏不合规内容。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate5EntityOrLen} 条
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* D. High-Frequency Proper Nouns */}
                    <section className="space-y-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-orange-500 inline-block" />
                          高频专有名词（共锁定 {report.entityStats.length} 个）
                        </h3>
                        <span className="text-[11px] text-slate-500">
                          {report.strategyAnalysis.genreReason}
                        </span>
                      </div>
                      {report.entityStats.length > 0 ? (
                        <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead className="bg-slate-50 dark:bg-slate-900/60 text-slate-500">
                              <tr>
                                <th className="w-14 px-3 py-2 font-mono">排名</th>
                                <th className="py-2 pr-3">专有名词 / 角色 / 道具</th>
                                <th className="w-28 py-2 font-mono">原文提及频次</th>
                                <th className="w-32 py-2 pr-3">锁定来源</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                              {report.entityStats.slice(0, 20).map((ent, idx) => (
                                <tr key={ent.name}>
                                  <td className="px-3 py-1.5 font-mono text-slate-400">
                                    {String(idx + 1).padStart(2, '0')}
                                  </td>
                                  <td className="py-1.5 pr-3 font-medium text-slate-900 dark:text-slate-100">
                                    {ent.name}
                                  </td>
                                  <td className="py-1.5 font-mono text-slate-700 dark:text-slate-300">
                                    {ent.count} 次
                                  </td>
                                  <td className="py-1.5 pr-3 text-slate-500">
                                    {ent.source === 'custom' ? (
                                      <span className="text-amber-700 dark:text-amber-400 font-medium">
                                        手动白名单
                                      </span>
                                    ) : ent.source === 'show' ? (
                                      <span className="text-indigo-600 dark:text-indigo-400 font-medium">
                                        剧集专名库
                                      </span>
                                    ) : ent.source === 'ai' ? (
                                      <span className="text-blue-600 dark:text-blue-400 font-medium">
                                        弹幕 AI 甄别
                                      </span>
                                    ) : (
                                      <span>规则高频提取</span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          {report.strategyAnalysis.rejectedCandidates &&
                            report.strategyAnalysis.rejectedCandidates.length > 0 && (
                              <div className="px-3 py-2 bg-slate-50/70 dark:bg-slate-900/40 border-t border-slate-100 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
                                已自动拦截的高频非专名短语：
                                <span className="font-mono text-slate-600 dark:text-slate-300">
                                  {report.strategyAnalysis.rejectedCandidates.slice(0, 14).join('、')}
                                </span>
                              </div>
                            )}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-500">本集未检测到高频专有名词。</p>
                      )}
                    </section>

                    {/* E. Before/After Sampling Preview */}
                    <section className="space-y-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-emerald-600 inline-block" />
                          处理前后对照抽样（观影事件与原创弹幕）
                        </h3>
                        <button
                          type="button"
                          onClick={() => setResultTab('events')}
                          className="text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          查看全部 {report.moments.length} 个事件 →
                        </button>
                      </div>
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead className="bg-slate-50 dark:bg-slate-900/60 text-slate-500">
                            <tr>
                              <th className="w-32 px-3 py-2">时间 / 事件</th>
                              <th className="w-5/12 py-2 pr-3">处理前 · 原始弹幕样本</th>
                              <th className="py-2 pr-3">处理后 · 原创上屏弹幕</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                            {report.moments
                              .filter((m) => m.generated.length > 0)
                              .slice(0, 10)
                              .map((m) => (
                                <tr key={m.id}>
                                  <td className="px-3 py-2.5 align-top">
                                    <div className="font-mono text-blue-600 dark:text-blue-400">
                                      {formatSeconds(m.minTime)}–{formatSeconds(m.maxTime)}
                                    </div>
                                    <div className="font-medium text-slate-800 dark:text-slate-200 mt-0.5">
                                      {m.eventCard?.event || m.representativeText}
                                    </div>
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {m.tier}级 · 热度{m.rawCount} · {m.eventCard?.emotion}
                                    </div>
                                  </td>
                                  <td className="py-2.5 pr-3 align-top text-slate-500 dark:text-slate-400 space-y-1">
                                    {m.sampleTexts.slice(0, 3).map((t, i) => (
                                      <div key={i}>• {t}</div>
                                    ))}
                                  </td>
                                  <td className="py-2.5 pr-3 align-top text-slate-900 dark:text-slate-100 space-y-1">
                                    {m.generated.slice(0, 4).map((g) => (
                                      <div key={g.id}>
                                        <span
                                          className={
                                            g.source === 'meme'
                                              ? 'font-mono text-[10px] text-purple-600 dark:text-purple-400 mr-1.5'
                                              : 'font-mono text-[10px] text-blue-600 dark:text-blue-400 mr-1.5'
                                          }
                                        >
                                          [
                                          {g.source === 'ai'
                                            ? 'AI'
                                            : g.source === 'meme'
                                              ? '热梗'
                                              : g.source === 'template'
                                                ? '模板'
                                                : '原句'}
                                          ]
                                        </span>
                                        {g.text}
                                      </div>
                                    ))}
                                  </td>
                                </tr>
                              ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  </div>
                )}

                {resultTab === 'events' && (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {(() => {
                      const activeA = report.moments.filter((m) => m.tier === 'A' && m.generated.length > 0);
                      const activeB = report.moments.filter((m) => m.tier === 'B' && m.generated.length > 0);
                      const activeC = report.moments.filter((m) => m.tier === 'C' && m.generated.length > 0);
                      const cntA = activeA.reduce((s, m) => s + m.generated.length, 0);
                      const cntB = activeB.reduce((s, m) => s + m.generated.length, 0);
                      const cntC = activeC.reduce((s, m) => s + m.generated.length, 0);
                      return (
                        <div className="px-5 py-2.5 bg-slate-50/70 dark:bg-slate-900/40 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                          <span className="font-sans font-medium text-slate-700 dark:text-slate-300">
                            实际入选事件：共 {activeA.length + activeB.length + activeC.length} 个
                          </span>
                          <span className="text-blue-600 dark:text-blue-400">
                            A 级 {activeA.length} 事件（{cntA} 条）
                          </span>
                          <span className="text-emerald-600 dark:text-emerald-400">
                            B 级 {activeB.length} 事件（{cntB} 条）
                          </span>
                          <span className="text-amber-600 dark:text-amber-400">
                            C 级 {activeC.length} 事件（{cntC} 条）
                          </span>
                        </div>
                      );
                    })()}
                    {[...filteredMoments]
                      .sort((a, b) => (b.generated.length > 0 ? 1 : 0) - (a.generated.length > 0 ? 1 : 0) || a.centerTime - b.centerTime)
                      .slice(0, 250)
                      .map((m) => (
                      <div key={m.id} className="px-5 py-3.5 space-y-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-mono tabular-nums">
                            <span className="font-semibold text-slate-900 dark:text-slate-100">
                              {m.id}
                            </span>
                            <span
                              className={
                                m.tier === 'A'
                                  ? 'text-blue-600 dark:text-blue-400 font-semibold'
                                  : m.tier === 'B'
                                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                    : 'text-amber-600 dark:text-amber-400 font-semibold'
                              }
                            >
                              {m.tier} 级
                            </span>
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-600 dark:text-slate-400">
                              {formatSeconds(m.minTime)}–{formatSeconds(m.maxTime)}
                            </span>
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-600 dark:text-slate-400">
                              热度 {m.rawCount}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-500">{m.tierReason}</span>
                        </div>

                        {m.eventCard && (
                          <div className="text-slate-800 dark:text-slate-200">
                            <span className="font-medium">事件卡：</span>
                            {m.eventCard.event}{' '}
                            <span className="text-slate-400 font-mono">
                              · {m.eventCard.emotion}(强度{m.eventCard.emotion_strength}) ·{' '}
                              {m.eventCard.target} · {m.eventCard.assertion}
                            </span>
                          </div>
                        )}

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-0.5">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
                            <div className="font-medium text-slate-600 dark:text-slate-300">
                              原始代表弹幕：
                            </div>
                            {m.sampleTexts.slice(0, 4).map((t, i) => (
                              <div key={i}>
                                {i + 1}. {t}
                              </div>
                            ))}
                          </div>
                          <div className="text-[11px] text-slate-700 dark:text-slate-300 space-y-0.5">
                            <div className="font-medium text-slate-800 dark:text-slate-200">
                              原创上屏弹幕（{m.generated.length} 条）：
                            </div>
                            {m.generated.length === 0 ? (
                              <div className="text-slate-400">（{m.tierReason || '未入选本轮密度配额'}）</div>
                            ) : (
                              m.generated.map((g, i) => (
                                <div key={g.id}>
                                  {i + 1}. {g.text}{' '}
                                  <span
                                    className={
                                      g.source === 'meme'
                                        ? 'text-purple-600 dark:text-purple-400 font-mono'
                                        : 'text-slate-400 font-mono'
                                    }
                                  >
                                    [
                                    {g.source === 'ai'
                                      ? 'AI'
                                      : g.source === 'meme'
                                        ? '热梗'
                                        : g.source === 'template'
                                          ? '模板'
                                          : '原句'}
                                    ]
                                  </span>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {resultTab === 'audit' && (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="w-20 px-4 py-2 font-mono">时间</th>
                        <th className="w-36 py-2">审核分类</th>
                        <th className="py-2 pr-3">原文 / 候选文案</th>
                        <th className="w-64 py-2 pr-4">处置原因</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {filteredAuditLogs.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-slate-400">
                            当前筛选条件下无审核拦截记录
                          </td>
                        </tr>
                      ) : (
                        filteredAuditLogs.map((log) => (
                          <tr
                            key={log.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
                          >
                            <td className="px-4 py-2 font-mono tabular-nums text-slate-500 align-top">
                              {formatSeconds(log.time)}
                            </td>
                            <td className="py-2 align-top whitespace-nowrap">
                              <span
                                className={
                                  log.stage === 'stage5_llm_audit'
                                    ? 'text-purple-600 dark:text-purple-400 font-medium'
                                    : log.stage === 'stage1_like_strip'
                                      ? 'text-blue-600 dark:text-blue-400 font-medium'
                                      : log.stage === 'stage1_filter'
                                        ? 'text-red-600 dark:text-red-400 font-medium'
                                        : 'text-orange-600 dark:text-orange-400 font-medium'
                                }
                              >
                                {auditCategoryLabel(log.category)}
                              </span>
                            </td>
                            <td className="py-2 pr-3 align-top">
                              <div className="text-slate-900 dark:text-slate-100">
                                {log.originalText}
                              </div>
                              {log.cleanedText && (
                                <div className="text-[11px] text-emerald-600 dark:text-emerald-400 mt-0.5">
                                  → {log.category === 'llm_audit_fixed' ? '修正后' : '剥离后'}：{log.cleanedText}
                                </div>
                              )}
                            </td>
                            <td className="py-2 pr-4 text-slate-500 dark:text-slate-400 align-top">
                              {log.reason}
                              {log.momentId && (
                                <span className="font-mono text-slate-400 ml-1">
                                  ({log.momentId})
                                </span>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                )}

                {resultTab === 'comments' && (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="w-20 px-4 py-2 font-mono">p[1]</th>
                        <th className="py-2 pr-3">清洗成片文案 (m)</th>
                        <th className="w-20 py-2">来源</th>
                        <th className="w-56 py-2 pr-4 hidden md:table-cell">
                          观影事件 · 情绪 · 断言
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {filteredComments.slice(0, 800).map((rec) => (
                        <tr
                          key={rec.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
                        >
                          <td className="px-4 py-2 font-mono tabular-nums text-blue-600 dark:text-blue-400 align-top">
                            {formatSeconds(rec.time)}
                          </td>
                          <td className="py-2 pr-3 text-slate-900 dark:text-slate-100 align-top">
                            {rec.text}
                          </td>
                          <td className="py-2 align-top whitespace-nowrap">
                            <span
                              className={
                                rec.source === 'ai'
                                  ? 'text-blue-600 dark:text-blue-400 font-medium'
                                  : rec.source === 'meme'
                                    ? 'text-purple-600 dark:text-purple-400 font-medium'
                                    : rec.source === 'template'
                                      ? 'text-slate-600 dark:text-slate-400'
                                      : 'text-amber-600 dark:text-amber-400'
                              }
                            >
                              {rec.source === 'ai'
                                ? 'AI 原创'
                                : rec.source === 'meme'
                                  ? '热梗直留'
                                  : rec.source === 'template'
                                    ? '模板池'
                                    : '原句保底'}
                            </span>
                          </td>
                          <td className="py-2 pr-4 text-slate-500 dark:text-slate-400 hidden md:table-cell align-top">
                            <div className="truncate max-w-[230px]">{rec.eventSummary}</div>
                            <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                              {rec.emotion} · {rec.assertion} · {rec.momentId}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              )}
            </>
          )}
        </div>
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
