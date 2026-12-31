import React, { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clapperboard,
  Clock,
  Copy,
  Download,
  Edit3,
  Eye,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Flag,
  GitCompareArrows,
  Globe,
  Hash,
  Loader2,
  Package,
  RefreshCw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  EpisodeItem,
  ServerProfile,
  TimelineAlignConfig,
} from '../types/danmu';
import {
  fetchCommentById,
  formatProvenanceSource,
  getBangumiDetail,
} from '../lib/danmuApi';
import {
  buildExportFileName,
  buildMd5SumsText,
  computeTextMd5,
  getFormatMeta,
  IPTV_DANMU_RAW_FORMAT,
  sanitizeFileName,
  triggerBrowserDownload,
  validateIptvRawV1Json,
} from '../lib/danmuFormats';
import {
  analyzeOffsetPattern,
  createDefaultAlignConfig,
  diagnoseDurationMismatch,
  formatDeltaSec,
  formatDurationClock,
  hasEffectiveAlignment,
  parseDurationToSeconds,
  serializeAnomalyFeedbackToXlsx,
} from '../lib/timelineAlign';
import type {
  AnomalyFeedbackRow,
  DurationDiagnosis,
  OffsetPatternAnalysis,
} from '../lib/timelineAlign';
import {
  parseVideoFilename,
  readLocalVideoDurationSec,
} from '../lib/videoFilenameParser';
import type { ParsedVideoFilename } from '../lib/videoFilenameParser';
import {
  autoRaceBestPlatformSource,
  pickEpisodeByNumber,
  probeEpisodeDanmuAndDiagnose,
  resolveSmartVideoMatch,
} from '../lib/smartVideoMatch';
import type {
  OnlineSeasonAliasInfo,
  SmartAnimeCandidate,
} from '../lib/smartVideoMatch';
import { TimelineAlignPanel } from './TimelineAlignPanel';
import { IptvValidationModal } from './IptvValidationModal';
import { VideoSyncModal } from './VideoSyncModal';
import type { VideoDiffHandoff } from '../lib/videoVersionDiff';

type MatchTaskStatus =
  | 'queued'
  | 'reading_duration'
  | 'hashing'
  | 'lookup'
  | 'matching'
  | 'probing_danmu'
  | 'racing_sources'
  | 'matched'
  | 'unmatched'
  | 'error';

interface MatchTask {
  id: string;
  file?: File;
  pairedSubtitleFile?: File;
  fileName: string;
  fileSize?: number;
  fileHash?: string;
  parsed: ParsedVideoFilename;
  status: MatchTaskStatus;
  statusDetail?: string;

  // Local IPTV video duration
  iptvDurationSec?: number;
  durationMethod?: 'html5' | 'mp4-mvhd' | 'mpegts' | 'manual';
  durationNote?: string;

  // Online alias/season lookup & multi-source race metadata
  aliasInfo?: OnlineSeasonAliasInfo;
  aliasNote?: string;
  autoRaceNote?: string;

  // Matched anime / platform candidates & episodes
  animeCandidates: SmartAnimeCandidate[];
  selectedAnimeId?: number;
  episodes: EpisodeItem[];
  selectedEpisodeId?: number;
  selectedEpisodeTitle?: string;
  selectedSourceLabel?: string;
  triedAnimeIds: number[];
  usedKeyword?: string;
  episodeMismatch?: boolean;
  episodeMismatchNote?: string;

  // Probed danmu source duration & cached payload
  netDurationSec?: number;
  commentCount?: number;
  cachedPayload?: DanmuInspectionPayload;
  cachedRawIptvJson?: string;
  diagnosis?: DurationDiagnosis;
  offsetPattern?: OffsetPatternAnalysis | null;

  // Pre-cleaning alignment config & UI state
  alignConfig: TimelineAlignConfig;
  alignScenario?: 'head_tail' | 'mid_segment';
  alignExpanded?: boolean;
  flaggedForOps?: boolean;
  error?: string;
}

interface MatchViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  onInspect: (payload: DanmuInspectionPayload) => void;
  onSendToCleaner: (payload: DanmuInspectionPayload, autoStart?: boolean) => void;
  onSendBatchToCleaner: (
    items: Array<{ fileName: string; payload: DanmuInspectionPayload }>
  ) => void;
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
  onOpenVideoDiff?: (handoff: Omit<VideoDiffHandoff, 'nonce'>) => void;
  incomingDiffAlign?: {
    nonce: number;
    matchTaskId: string;
    alignConfig: TimelineAlignConfig;
    verdictTitle: string;
  } | null;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

function makeSegmentId(): string {
  return `seg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export const MatchView: React.FC<MatchViewProps> = ({
  profile,
  settings,
  onInspect,
  onSendToCleaner,
  onSendBatchToCleaner,
  onAddDownloadLog,
  onUpdateDownloadLog,
  onOpenVideoDiff,
  incomingDiffAlign,
  onNotify,
}) => {
  const [manualName, setManualName] = useState('');
  const [platformOverride, setPlatformOverride] = useState('');
  const [computeHash, setComputeHash] = useState(false);
  const [matchMode, setMatchMode] = useState<'hashAndFileName' | 'fileNameOnly'>(
    'hashAndFileName'
  );
  const [tasks, setTasks] = useState<MatchTask[]>([]);
  const [busyBatch, setBusyBatch] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [editingParseId, setEditingParseId] = useState<string | null>(null);
  const [editTitleDraft, setEditTitleDraft] = useState('');
  const [editEpDraft, setEditEpDraft] = useState('');
  const [durationDrafts, setDurationDrafts] = useState<Record<string, string>>({});
  const [validationAlert, setValidationAlert] = useState<{
    title: string;
    errors: string[];
  } | null>(null);
  const [syncModalState, setSyncModalState] = useState<{
    taskId: string;
    initialTab: 'visual' | 'auto';
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const tasksRef = useRef<MatchTask[]>(tasks);
  tasksRef.current = tasks;
  const lastIncomingAlignNonceRef = useRef<number>(0);

  const enabledSources = useMemo(
    () => settings.sourcePriority.filter((s) => s.enabled),
    [settings.sourcePriority]
  );

  const updateTask = (
    id: string,
    patch: Partial<MatchTask> | ((prev: MatchTask) => Partial<MatchTask>)
  ) => {
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== id) return t;
        const resolved = typeof patch === 'function' ? patch(t) : patch;
        return { ...t, ...resolved };
      })
    );
  };

  // Receive generated TimelineAlignConfig back from VideoDiffView
  useEffect(() => {
    if (
      !incomingDiffAlign ||
      incomingDiffAlign.nonce === lastIncomingAlignNonceRef.current
    ) {
      return;
    }
    lastIncomingAlignNonceRef.current = incomingDiffAlign.nonce;
    const target = tasksRef.current.find((t) => t.id === incomingDiffAlign.matchTaskId);
    if (!target) return;

    updateTask(target.id, {
      alignConfig: {
        ...incomingDiffAlign.alignConfig,
        enabled: true,
      },
      iptvDurationSec:
        incomingDiffAlign.alignConfig.iptvDurationSec ?? target.iptvDurationSec,
      flaggedForOps: false,
    });
    onNotify(
      `已将版本差异校时规则（${incomingDiffAlign.verdictTitle}，偏移 ${formatDeltaSec(incomingDiffAlign.alignConfig.headOffsetSec)}）回填到「${target.parsed.cleanTitle}」`,
      'success'
    );
  }, [incomingDiffAlign, onNotify]);

  const launchVideoDiffForTask = (task: MatchTask) => {
    if (!onOpenVideoDiff) return;
    const selectedAnime = task.animeCandidates.find(
      (c) => c.animeId === task.selectedAnimeId
    );
    onOpenVideoDiff({
      matchTaskId: task.id,
      localVideoFile: task.file,
      localVideoFileName: task.fileName,
      localVideoDurationSec: task.iptvDurationSec,
      animeTitle: selectedAnime?.animeTitle || task.parsed.cleanTitle,
      episodeTitle: task.selectedEpisodeTitle,
      sourceLabel: task.selectedSourceLabel || selectedAnime?.sourceLabel,
      episodeId: task.selectedEpisodeId,
      netDurationSec: task.netDurationSec,
      cachedPayload: task.cachedPayload,
    });
  };

  /**
   * Probe danmu for a chosen anime + episode and compute duration diagnosis & tail/head offset analysis.
   */
  const probeAndDiagnoseTask = async (
    taskId: string,
    params: {
      animeId?: number;
      animeTitle: string;
      episodeId: number;
      episodeTitle: string;
      sourceLabel?: string;
      keyword: string;
      fileName: string;
      iptvDurationSec?: number;
      enableAutoRace?: boolean;
      parsed?: ParsedVideoFilename;
      animeCandidates?: SmartAnimeCandidate[];
    }
  ) => {
    updateTask(taskId, {
      status: 'probing_danmu',
      statusDetail: '拉取弹幕源时长并比对 ΔT…',
      error: undefined,
    });

    try {
      const stem = sanitizeFileName(
        params.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, '').replace(/\.[^/.]+$/, '')
      );
      const initialProbe = await probeEpisodeDanmuAndDiagnose({
        profile,
        settings,
        animeId: params.animeId,
        animeTitle: params.animeTitle,
        episodeId: params.episodeId,
        episodeTitle: params.episodeTitle,
        sourceLabel: params.sourceLabel,
        keyword: params.keyword,
        stem,
        iptvDurationSec: params.iptvDurationSec,
      });

      let finalProbe = initialProbe;
      let finalAnimeId = params.animeId;
      let finalEpisodeId = params.episodeId;
      let finalEpisodeTitle = params.episodeTitle;
      let finalSourceLabel = params.sourceLabel;
      let finalEpisodes: EpisodeItem[] | undefined;
      let finalCandidates = params.animeCandidates;
      let autoRaceNote: string | undefined;

      // Multi-platform Auto-Race when initial source has |ΔT| > 5s and alternatives exist
      if (
        params.enableAutoRace &&
        params.iptvDurationSec &&
        params.iptvDurationSec > 0 &&
        initialProbe.diagnosis.status !== 'ok' &&
        params.parsed &&
        params.animeCandidates &&
        params.animeCandidates.length > 1
      ) {
        const initCand = params.animeCandidates.find((c) => c.animeId === params.animeId);
        if (initCand) {
          updateTask(taskId, {
            status: 'racing_sources',
            statusDetail: `时长偏差 ${formatDeltaSec(initialProbe.diagnosis.deltaSec)}，正在多源赛马比对其他平台…`,
          });
          const race = await autoRaceBestPlatformSource({
            profile,
            settings,
            parsed: params.parsed,
            stem,
            keyword: params.keyword,
            iptvDurationSec: params.iptvDurationSec,
            animeCandidates: params.animeCandidates,
            initialCandidate: initCand,
            initialEpisode: {
              episodeId: params.episodeId,
              episodeTitle: params.episodeTitle,
            },
            initialProbe,
          });
          finalCandidates = race.updatedCandidates;
          autoRaceNote = race.autoRaceNote;
          if (race.switched) {
            finalProbe = race.bestProbe;
            finalAnimeId = race.bestCandidate.animeId;
            finalEpisodeId = race.bestEpisode.episodeId;
            finalEpisodeTitle = race.bestEpisode.episodeTitle;
            finalSourceLabel = race.bestCandidate.sourceLabel;
            finalEpisodes = race.bestCandidate.episodes;
          }
        }
      }

      updateTask(taskId, (prev) => {
        const nextAlign = createDefaultAlignConfig(
          params.iptvDurationSec ?? prev.iptvDurationSec
        );
        const updatedCands =
          finalCandidates ||
          prev.animeCandidates.map((c) =>
            c.animeId === finalAnimeId
              ? {
                  ...c,
                  probedNetDurationSec: finalProbe.netDurationSec,
                  probedDeltaSec: finalProbe.diagnosis.deltaSec,
                  probedStatus: finalProbe.diagnosis.status,
                }
              : c
          );
        return {
          status: 'matched',
          statusDetail: undefined,
          animeCandidates: updatedCands,
          selectedAnimeId: finalAnimeId ?? prev.selectedAnimeId,
          selectedEpisodeId: finalEpisodeId,
          selectedEpisodeTitle: finalEpisodeTitle,
          selectedSourceLabel: finalSourceLabel ?? prev.selectedSourceLabel,
          episodes: finalEpisodes && finalEpisodes.length > 0 ? finalEpisodes : prev.episodes,
          triedAnimeIds: Array.from(
            new Set([
              ...prev.triedAnimeIds,
              ...updatedCands
                .filter((c) => c.probedDeltaSec !== undefined)
                .map((c) => c.animeId),
            ])
          ),
          autoRaceNote: autoRaceNote ?? prev.autoRaceNote,
          netDurationSec: finalProbe.netDurationSec,
          commentCount: finalProbe.commentCount,
          cachedPayload: finalProbe.payload,
          cachedRawIptvJson: finalProbe.rawContent,
          diagnosis: finalProbe.diagnosis,
          offsetPattern: finalProbe.offsetPattern ?? null,
          alignConfig: nextAlign,
          alignExpanded: false,
          alignScenario: undefined,
          flaggedForOps:
            finalProbe.diagnosis.status === 'version_mismatch'
              ? prev.flaggedForOps
              : false,
          error: undefined,
        };
      });
    } catch (err) {
      updateTask(taskId, {
        status: 'matched',
        statusDetail: undefined,
        cachedPayload: undefined,
        cachedRawIptvJson: undefined,
        netDurationSec: undefined,
        commentCount: undefined,
        offsetPattern: null,
        diagnosis: diagnoseDurationMismatch({
          iptvDurationSec: params.iptvDurationSec,
          netDurationSec: undefined,
        }),
        error:
          err instanceof Error
            ? `已匹配剧集，但探测弹幕时长失败：${err.message}`
            : '已匹配剧集，但探测弹幕时长失败',
      });
    }
  };

  /**
   * Full automatic pipeline for a single imported video:
   * 1. Read local video duration (HTML5 / MP4 mvhd / MPEG-TS PCR/PTS)
   * 2. Smart match parsed title + online alias/season lookup + episode resolution
   * 3. Automatically probe danmu source duration, auto-race alternative platforms if |ΔT| > 5s, & analyze tail/head pattern
   */
  const runSingleMatch = async (
    task: MatchTask,
    overrideParsed?: ParsedVideoFilename
  ) => {
    const parsed = overrideParsed || task.parsed;
    let iptvDurationSec = task.iptvDurationSec;
    let durationMethod = task.durationMethod;
    let durationNote = task.durationNote;

    // Step 1: Read real local video duration (if file exists and not already known)
    if (task.file && iptvDurationSec === undefined) {
      updateTask(task.id, {
        status: 'reading_duration',
        statusDetail: '读取本地视频时长…',
        error: undefined,
      });
      const durRes = await readLocalVideoDurationSec(task.file);
      if (durRes.durationSec !== undefined) {
        iptvDurationSec = durRes.durationSec;
        durationMethod = durRes.method;
        durationNote = undefined;
      } else {
        durationNote = durRes.note;
      }
      updateTask(task.id, {
        iptvDurationSec,
        durationMethod,
        durationNote,
        alignConfig: createDefaultAlignConfig(iptvDurationSec),
      });
    }

    // Step 2: Smart multi-stage search + online season/alias lookup + bangumi episode resolution
    updateTask(task.id, {
      parsed,
      status: 'matching',
      statusDetail: `检索「${parsed.cleanTitle}」${parsed.episodeNumber ? `第 ${parsed.episodeNumber} 集` : ''}…`,
      error: undefined,
      autoRaceNote: undefined,
      episodeMismatch: false,
      episodeMismatchNote: undefined,
    });

    try {
      const res = await resolveSmartVideoMatch({
        profile,
        settings,
        parsed,
        platformOverride: platformOverride || undefined,
        computeHash,
        matchMode,
        file: task.file,
        fileSize: task.fileSize,
        existingFileHash: task.fileHash,
        iptvDurationSec,
        onStage: (stage) => {
          updateTask(task.id, {
            status: stage,
            statusDetail:
              stage === 'hashing'
                ? '计算前 16MB MD5…'
                : stage === 'lookup'
                  ? `联网查证「${parsed.cleanTitle}」季数与别名…`
                  : '智能检索并匹配剧集…',
          });
        },
      });

      const selectedCand = res.animeCandidates.find(
        (c) => c.animeId === res.selectedAnimeId
      );

      updateTask(task.id, {
        fileHash: res.fileHash || task.fileHash,
        usedKeyword: res.usedKeyword,
        aliasInfo: res.aliasInfo,
        aliasNote: res.aliasNote,
        animeCandidates: res.animeCandidates,
        selectedAnimeId: res.selectedAnimeId,
        episodes: res.episodes,
        selectedEpisodeId: res.selectedEpisodeId,
        selectedEpisodeTitle: res.selectedEpisodeTitle,
        selectedSourceLabel: res.selectedSourceLabel,
        triedAnimeIds: res.selectedAnimeId ? [res.selectedAnimeId] : [],
        episodeMismatch: res.episodeMismatch,
        episodeMismatchNote: res.episodeMismatchNote,
      });

      if (!res.matched || !res.selectedEpisodeId) {
        updateTask(task.id, {
          status: 'unmatched',
          statusDetail: undefined,
          cachedPayload: undefined,
          cachedRawIptvJson: undefined,
          netDurationSec: undefined,
          commentCount: undefined,
          diagnosis: undefined,
          offsetPattern: null,
          error: res.error || '未找到匹配的剧集',
        });
        return;
      }

      // Step 3: Automatically fetch matched danmu duration, auto-race best platform source, & run 4-scenario diagnosis
      await probeAndDiagnoseTask(task.id, {
        animeId: res.selectedAnimeId,
        animeTitle: selectedCand?.animeTitle || parsed.cleanTitle,
        episodeId: res.selectedEpisodeId,
        episodeTitle: res.selectedEpisodeTitle || `第${parsed.episodeNumber || 1}集`,
        sourceLabel: res.selectedSourceLabel,
        keyword: res.usedKeyword || parsed.cleanTitle,
        fileName: task.fileName,
        iptvDurationSec,
        enableAutoRace: true,
        parsed,
        animeCandidates: res.animeCandidates,
      });
    } catch (err) {
      updateTask(task.id, {
        status: 'error',
        statusDetail: undefined,
        error: err instanceof Error ? err.message : '智能匹配请求失败',
      });
    }
  };

  /**
   * Run a batch of tasks automatically with concurrency = 2 so files start matching immediately on import.
   */
  const runTasksQueue = async (targetTasks: MatchTask[]) => {
    if (targetTasks.length === 0) return;
    setBusyBatch(true);
    const CONCURRENCY = 2;
    let cursor = 0;

    const worker = async () => {
      while (cursor < targetTasks.length) {
        const idx = cursor++;
        const snapshot =
          tasksRef.current.find((t) => t.id === targetTasks[idx].id) ||
          targetTasks[idx];
        await runSingleMatch(snapshot);
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, targetTasks.length) }, () =>
          worker()
        )
      );
    } finally {
      setBusyBatch(false);
    }
  };

  /**
   * Import local video files (and optional paired .srt/.ass/.vtt subtitles!)
   * and AUTOMATICALLY start smart parsing + duration reading + matching!
   */
  const addVideoFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const allFiles = Array.from(files);
    const subRe = /\.(srt|ass|ssa|vtt)$/i;
    const subFiles = allFiles.filter((f) => subRe.test(f.name));
    const videoFiles = allFiles.filter((f) => !subRe.test(f.name));

    const stemOf = (name: string) =>
      name.replace(/\.[^/.]+$/, '').trim().toLowerCase();

    const subMap = new Map<string, File>();
    for (const sf of subFiles) {
      subMap.set(stemOf(sf.name), sf);
    }

    // Attach dropped subtitle files to existing tasks if matching stem found
    let pairedExisting = 0;
    if (subFiles.length > 0 && tasksRef.current.length > 0) {
      setTasks((prev) =>
        prev.map((t) => {
          const matchSub = subMap.get(stemOf(t.fileName));
          if (matchSub) {
            pairedExisting++;
            return { ...t, pairedSubtitleFile: matchSub };
          }
          return t;
        })
      );
    }

    if (videoFiles.length === 0) {
      if (subFiles.length > 0) {
        onNotify(
          pairedExisting > 0
            ? `已自动为 ${pairedExisting} 个视频配对本地字幕文件，点击「画面对点 / 自动对齐」即可 1 秒自动锚定`
            : `已收到 ${subFiles.length} 个字幕文件（文件名与当前列表视频不一致，请在目标剧集的「画面对点 / 自动对齐」弹窗中手动选择）`,
          pairedExisting > 0 ? 'success' : 'info'
        );
      }
      return;
    }

    const now = Date.now();
    const newTasks: MatchTask[] = videoFiles.map((file, i) => {
      const parsed = parseVideoFilename(file.name);
      return {
        id: `match-${now}-${i}`,
        file,
        pairedSubtitleFile: subMap.get(stemOf(file.name)),
        fileName: file.name,
        fileSize: file.size,
        parsed,
        status: 'queued',
        statusDetail: '等待自动匹配…',
        animeCandidates: [],
        episodes: [],
        triedAnimeIds: [],
        alignConfig: createDefaultAlignConfig(undefined),
      };
    });

    setTasks((prev) => [...newTasks, ...prev]);
    onNotify(
      `已导入 ${newTasks.length} 个视频${subFiles.length > 0 ? `（含 ${subFiles.length} 个字幕自动配对）` : ''}，正在自动拆解片名、联网查证季数并多源比对时长…`,
      'info'
    );
    void runTasksQueue(newTasks);
  };

  const addManualEntry = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualName.trim();
    if (!clean) return;
    const parsed = parseVideoFilename(clean);
    const task: MatchTask = {
      id: `manual-${Date.now()}`,
      fileName: clean,
      parsed,
      status: 'queued',
      statusDetail: '等待自动匹配…',
      animeCandidates: [],
      episodes: [],
      triedAnimeIds: [],
      alignConfig: createDefaultAlignConfig(undefined),
    };
    setTasks((prev) => [task, ...prev]);
    setManualName('');
    void runTasksQueue([task]);
  };

  /**
   * Switch a task to another matched platform source (e.g. from 芒果TV -> 360 / 腾讯 / 爱奇艺)
   * and immediately re-pick the episode + re-probe danmu duration!
   */
  const handleSwitchAnimeSource = async (taskId: string, nextAnimeId: number) => {
    const task = tasksRef.current.find((t) => t.id === taskId);
    if (!task) return;
    const cand = task.animeCandidates.find((c) => c.animeId === nextAnimeId);
    if (!cand) return;

    updateTask(taskId, {
      status: 'matching',
      statusDetail: `切换至 ${cand.sourceLabel} 并拉取分集…`,
      selectedAnimeId: nextAnimeId,
      selectedSourceLabel: cand.sourceLabel,
      triedAnimeIds: Array.from(new Set([...task.triedAnimeIds, nextAnimeId])),
      error: undefined,
      episodeMismatch: false,
      episodeMismatchNote: undefined,
    });

    try {
      let episodes = cand.episodes;
      if (!episodes || episodes.length === 0) {
        const { bangumi } = await getBangumiDetail(profile, nextAnimeId);
        episodes = bangumi.episodes || [];
      }

      // Cache loaded episodes back onto candidate
      updateTask(taskId, (prev) => ({
        animeCandidates: prev.animeCandidates.map((c) =>
          c.animeId === nextAnimeId
            ? { ...c, episodes, episodeCount: episodes!.length || c.episodeCount }
            : c
        ),
        episodes: episodes || [],
      }));

      const picked = pickEpisodeByNumber(episodes || [], task.parsed.episodeNumber);
      if (!picked.episode || !picked.exactMatch) {
        updateTask(taskId, {
          status: 'unmatched',
          statusDetail: undefined,
          selectedEpisodeId: undefined,
          selectedEpisodeTitle: undefined,
          cachedPayload: undefined,
          cachedRawIptvJson: undefined,
          netDurationSec: undefined,
          commentCount: undefined,
          diagnosis: undefined,
          episodeMismatch: true,
          episodeMismatchNote: picked.mismatchNote,
          error: picked.mismatchNote || '该平台源找不到对应集数',
        });
        return;
      }

      updateTask(taskId, {
        selectedEpisodeId: picked.episode.episodeId,
        selectedEpisodeTitle: picked.episode.episodeTitle,
      });

      await probeAndDiagnoseTask(taskId, {
        animeId: nextAnimeId,
        animeTitle: cand.animeTitle,
        episodeId: picked.episode.episodeId,
        episodeTitle: picked.episode.episodeTitle,
        sourceLabel: cand.sourceLabel,
        keyword: task.usedKeyword || task.parsed.cleanTitle,
        fileName: task.fileName,
        iptvDurationSec: task.iptvDurationSec,
      });
    } catch (err) {
      updateTask(taskId, {
        status: 'error',
        statusDetail: undefined,
        error: err instanceof Error ? err.message : '切换平台源失败',
      });
    }
  };

  /**
   * One-click "换下一个平台源" for version_mismatch / episodeMismatch tasks.
   */
  const handleTryNextPlatformSource = (task: MatchTask) => {
    if (task.animeCandidates.length <= 1) return;
    const untried = task.animeCandidates.find(
      (c) => !task.triedAnimeIds.includes(c.animeId)
    );
    if (untried) {
      void handleSwitchAnimeSource(task.id, untried.animeId);
      return;
    }
    // Cycle to next candidate in list
    const currIdx = task.animeCandidates.findIndex(
      (c) => c.animeId === task.selectedAnimeId
    );
    const nextCand =
      task.animeCandidates[(currIdx + 1) % task.animeCandidates.length];
    if (nextCand) {
      void handleSwitchAnimeSource(task.id, nextCand.animeId);
    }
  };

  /**
   * Switch episode within current anime source and immediately re-probe danmu duration.
   */
  const handleSwitchEpisode = async (taskId: string, nextEpisodeId: number) => {
    const task = tasksRef.current.find((t) => t.id === taskId);
    if (!task) return;
    const ep = task.episodes.find((e) => e.episodeId === nextEpisodeId);
    const cand = task.animeCandidates.find(
      (c) => c.animeId === task.selectedAnimeId
    );
    if (!ep) return;

    updateTask(taskId, {
      selectedEpisodeId: ep.episodeId,
      selectedEpisodeTitle: ep.episodeTitle,
      episodeMismatch: false,
      episodeMismatchNote: undefined,
    });

    await probeAndDiagnoseTask(taskId, {
      animeId: task.selectedAnimeId,
      animeTitle: cand?.animeTitle || task.parsed.cleanTitle,
      episodeId: ep.episodeId,
      episodeTitle: ep.episodeTitle,
      sourceLabel: cand?.sourceLabel || task.selectedSourceLabel,
      keyword: task.usedKeyword || task.parsed.cleanTitle,
      fileName: task.fileName,
      iptvDurationSec: task.iptvDurationSec,
    });
  };

  /**
   * Commit inline manual edit of local video duration and re-diagnose immediately.
   */
  const commitManualDuration = (taskId: string, raw: string) => {
    setDurationDrafts((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
    const trimmed = raw.trim();
    const parsedSec = trimmed ? parseDurationToSeconds(trimmed) : null;
    updateTask(taskId, (prev) => {
      const nextIptv = parsedSec ?? undefined;
      const nextDiag = diagnoseDurationMismatch({
        netDurationSec: prev.netDurationSec,
        iptvDurationSec: nextIptv,
      });
      const nextPattern =
        nextDiag.status === 'diff' && prev.cachedPayload?.items
          ? analyzeOffsetPattern({
              items: prev.cachedPayload.items,
              iptvDurationSec: nextIptv,
              netDurationSec: prev.netDurationSec,
            })
          : null;
      return {
        iptvDurationSec: nextIptv,
        durationMethod: nextIptv !== undefined ? 'manual' : prev.durationMethod,
        durationNote: nextIptv !== undefined ? undefined : prev.durationNote,
        diagnosis: nextDiag,
        offsetPattern: nextPattern,
        alignConfig: {
          ...prev.alignConfig,
          iptvDurationSec: nextIptv,
        },
        cachedPayload: prev.cachedPayload
          ? { ...prev.cachedPayload, iptvDurationSec: nextIptv }
          : undefined,
      };
    });
  };

  /**
   * Count sibling tasks belonging to the same series (same cleanTitle or same selectedAnimeId).
   */
  const getSiblingTasks = (sourceTask: MatchTask, list: MatchTask[] = tasks): MatchTask[] => {
    const targetNorm = sourceTask.parsed.cleanTitle.trim().toLowerCase();
    return list.filter((t) => {
      if (t.id === sourceTask.id) return false;
      if (sourceTask.selectedAnimeId && t.selectedAnimeId === sourceTask.selectedAnimeId) {
        return true;
      }
      return Boolean(targetNorm && t.parsed.cleanTitle.trim().toLowerCase() === targetNorm);
    });
  };

  /**
   * Apply a calibrated alignment strategy (headOffsetSec, tailTrimToIptv, segments)
   * to the source task AND all sibling episodes of the same series in 1 click!
   */
  const applyAlignConfigToSeries = (
    sourceTaskId: string,
    config: TimelineAlignConfig
  ) => {
    const source = tasksRef.current.find((t) => t.id === sourceTaskId);
    if (!source) return;
    const siblingIds = new Set(getSiblingTasks(source, tasksRef.current).map((s) => s.id));
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id === sourceTaskId) {
          return {
            ...t,
            alignConfig: {
              ...config,
              enabled: true,
              iptvDurationSec: config.iptvDurationSec ?? t.iptvDurationSec,
              segments: config.segments.map((s) => ({ ...s })),
            },
          };
        }
        if (siblingIds.has(t.id)) {
          return {
            ...t,
            alignConfig: {
              ...config,
              enabled: true,
              iptvDurationSec: t.iptvDurationSec ?? config.iptvDurationSec,
              segments: config.segments.map((s) => ({
                ...s,
                id: makeSegmentId(),
              })),
            },
          };
        }
        return t;
      })
    );
    onNotify(
      `已将校时规则（偏移 ${formatDeltaSec(config.headOffsetSec)}${config.segments.length > 0 ? `，${config.segments.length} 条中段规则` : ''}）套用到本集及同剧其余 ${siblingIds.size} 集`,
      'success'
    );
  };

  /**
   * One-click quick fix for 'tail_only' pattern: 0 head offset + trim excess outro/preview.
   */
  const applyTailOnlyTrim = (task: MatchTask) => {
    const nextCfg: TimelineAlignConfig = {
      enabled: true,
      iptvDurationSec: task.iptvDurationSec ?? task.alignConfig.iptvDurationSec,
      headOffsetSec: 0,
      tailTrimToIptv: true,
      segments: [],
    };
    updateTask(task.id, {
      alignConfig: nextCfg,
      alignScenario: 'head_tail',
    });
    onNotify(
      `已应用「片头 0 偏移 + 直接裁切多余片尾」：${task.parsed.cleanTitle}，可直接送入清洗`,
      'success'
    );
  };

  /**
   * Open inline alignment drawer pre-configured for either:
   * - 'head_tail': 片头/尾广告或龙标 (auto-prefill ΔT + tailTrimToIptv)
   * - 'mid_segment': 中间删减或插广告 (auto-add starter cut/insert segment)
   */
  const openScenarioAlign = (
    task: MatchTask,
    scenario: 'head_tail' | 'mid_segment'
  ) => {
    const delta = task.diagnosis?.deltaSec ?? 0;
    const baseIptv = task.iptvDurationSec ?? task.alignConfig.iptvDurationSec;
    let nextConfig: TimelineAlignConfig;

    if (scenario === 'head_tail') {
      nextConfig = {
        ...task.alignConfig,
        enabled: true,
        iptvDurationSec: baseIptv,
        headOffsetSec:
          task.alignConfig.headOffsetSec !== 0
            ? task.alignConfig.headOffsetSec
            : delta,
        tailTrimToIptv: true,
      };
    } else {
      const existingSegments = task.alignConfig.segments || [];
      const defaultType: 'cut' | 'insert' = delta < 0 ? 'cut' : 'insert';
      const defaultEnd =
        delta < 0 && task.netDurationSec
          ? Math.min(Math.abs(delta), Math.max(1, task.netDurationSec - 1))
          : Math.min(Math.abs(delta) || 30, 600);
      const nextSegments =
        existingSegments.length > 0
          ? existingSegments
          : [
              {
                id: makeSegmentId(),
                type: defaultType,
                startSec: 0,
                endSec: defaultEnd,
                note: defaultType === 'cut' ? '删减前半段/中段画面' : '中段插播广告/空白',
              },
            ];
      nextConfig = {
        ...task.alignConfig,
        enabled: true,
        iptvDurationSec: baseIptv,
        tailTrimToIptv: true,
        segments: nextSegments,
      };
    }

    updateTask(task.id, {
      alignConfig: nextConfig,
      alignScenario: scenario,
      alignExpanded: true,
    });
  };

  /**
   * Build the final payload (carrying iptvDurationSec & alignConfig) and send a single task to CleanerView.
   */
  const handleSendSingleToCleaner = async (task: MatchTask) => {
    if (!task.selectedEpisodeId) return;
    let payload = task.cachedPayload;

    if (!payload) {
      setDownloadingId(task.id);
      try {
        const cand = task.animeCandidates.find(
          (c) => c.animeId === task.selectedAnimeId
        );
        const stem = sanitizeFileName(
          task.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, '').replace(/\.[^/.]+$/, '')
        );
        const probe = await probeEpisodeDanmuAndDiagnose({
          profile,
          settings,
          animeId: task.selectedAnimeId,
          animeTitle: cand?.animeTitle || task.parsed.cleanTitle,
          episodeId: task.selectedEpisodeId,
          episodeTitle: task.selectedEpisodeTitle || `第${task.parsed.episodeNumber || 1}集`,
          sourceLabel: cand?.sourceLabel || task.selectedSourceLabel,
          keyword: task.usedKeyword || task.parsed.cleanTitle,
          stem,
          iptvDurationSec: task.iptvDurationSec,
        });
        payload = probe.payload;
        updateTask(task.id, {
          cachedPayload: probe.payload,
          cachedRawIptvJson: probe.rawContent,
          netDurationSec: probe.netDurationSec,
          commentCount: probe.commentCount,
          diagnosis: probe.diagnosis,
        });
      } catch (err) {
        onNotify(err instanceof Error ? err.message : '拉取弹幕失败', 'error');
        return;
      } finally {
        setDownloadingId(null);
      }
    }

    const enriched: DanmuInspectionPayload = {
      ...payload,
      iptvDurationSec: task.iptvDurationSec,
      localVideoFile: task.file,
      localVideoFileName: task.fileName,
      alignConfig: hasEffectiveAlignment(task.alignConfig)
        ? {
            ...task.alignConfig,
            segments: task.alignConfig.segments.map((s) => ({ ...s })),
          }
        : undefined,
    };

    onSendToCleaner(enriched, false);
    onNotify(
      hasEffectiveAlignment(task.alignConfig)
        ? `已带时间轴校时配置送入「弹幕清洗」：${enriched.title} · ${enriched.subtitle || ''}`
        : `已送入「弹幕清洗」：${enriched.title} · ${enriched.subtitle || ''}`,
      'success'
    );
  };

  /**
   * Batch-send all ready tasks (normal <=5s OR configured with alignment) directly to CleanerView!
   */
  const readyForCleanTasks = useMemo(
    () =>
      tasks.filter(
        (t) =>
          t.status === 'matched' &&
          t.cachedPayload &&
          !t.flaggedForOps &&
          (t.diagnosis?.status === 'ok' ||
            t.diagnosis?.status === 'unknown' ||
            hasEffectiveAlignment(t.alignConfig))
      ),
    [tasks]
  );

  const handleBatchSendReadyToCleaner = () => {
    if (readyForCleanTasks.length === 0) {
      onNotify(
        '暂无可直接送入清洗的剧集（基本一致≤5s 或已完成校时配置的剧集可批量送入清洗）',
        'info'
      );
      return;
    }
    const items = readyForCleanTasks.map((t) => {
      const stem = sanitizeFileName(
        t.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, '').replace(/\.[^/.]+$/, '')
      );
      return {
        fileName: `${stem}.json`,
        payload: {
          ...t.cachedPayload!,
          iptvDurationSec: t.iptvDurationSec,
          alignConfig: hasEffectiveAlignment(t.alignConfig)
            ? {
                ...t.alignConfig,
                segments: t.alignConfig.segments.map((s) => ({ ...s })),
              }
            : undefined,
        },
      };
    });
    onSendBatchToCleaner(items);
    onNotify(`已批量导入 ${items.length} 集至「弹幕清洗」队列`, 'success');
  };

  /**
   * Build anomaly rows for media operations feedback Excel《异常剧目反馈表.xlsx》.
   */
  const anomalyRows = useMemo<AnomalyFeedbackRow[]>(() => {
    const rows: AnomalyFeedbackRow[] = [];
    for (const t of tasks) {
      const isProcessing =
        t.status === 'queued' ||
        t.status === 'reading_duration' ||
        t.status === 'hashing' ||
        t.status === 'lookup' ||
        t.status === 'matching' ||
        t.status === 'probing_danmu' ||
        t.status === 'racing_sources';
      if (isProcessing) continue;

      const epLabel = t.parsed.episodeNumber
        ? `第${t.parsed.episodeNumber}集`
        : t.selectedEpisodeTitle || '—';

      if (t.status === 'unmatched' || t.status === 'error' || t.episodeMismatch) {
        rows.push({
          mediaCode: '',
          title: t.parsed.cleanTitle || t.fileName,
          episode: epLabel,
          iptvDurationSec: t.iptvDurationSec,
          netDurationSec: t.netDurationSec,
          deltaSec: t.diagnosis?.deltaSec,
          statusLabel: t.episodeMismatch ? '集数对不上' : '未匹配到弹幕源',
          currentSource: t.selectedSourceLabel || '—',
          description: t.episodeMismatchNote || t.error || `本地文件「${t.fileName}」未匹配到对应弹幕`,
          suggestion:
            t.animeCandidates.length > 1
              ? '优先切换其他平台源重试；若均无对应集数，退回媒资运营核实片名/分集'
              : '退回媒资运营核实片名、分集编号及版权版本',
        });
      } else if (t.diagnosis?.status === 'version_mismatch' || t.flaggedForOps) {
        rows.push({
          mediaCode: '',
          title: t.parsed.cleanTitle || t.fileName,
          episode: epLabel,
          iptvDurationSec: t.iptvDurationSec,
          netDurationSec: t.netDurationSec,
          deltaSec: t.diagnosis?.deltaSec,
          statusLabel:
            t.diagnosis?.status === 'version_mismatch'
              ? `版本不符 (${formatDeltaSec(t.diagnosis.deltaSec)})`
              : '人工标记退回核实',
          currentSource: t.selectedSourceLabel || '—',
          description:
            t.diagnosis?.hint ||
            `本地视频「${t.fileName}」与弹幕源版本/集数存在明显差异`,
          suggestion: '先尝试切换其他平台源；若全部平台源仍不一致，退回媒资运营核实版本（如删减版/TV版/错集）',
        });
      } else if (t.diagnosis?.status === 'diff' && !hasEffectiveAlignment(t.alignConfig)) {
        rows.push({
          mediaCode: '',
          title: t.parsed.cleanTitle || t.fileName,
          episode: epLabel,
          iptvDurationSec: t.iptvDurationSec,
          netDurationSec: t.netDurationSec,
          deltaSec: t.diagnosis.deltaSec,
          statusLabel: `待校时 (${formatDeltaSec(t.diagnosis.deltaSec)})`,
          currentSource: t.selectedSourceLabel || '—',
          description: t.diagnosis.hint,
          suggestion: '确认属于片头/尾增删（算 Δt 偏移并裁片尾）还是中段删减/插广告（标注区间对齐）',
        });
      }
    }
    return rows;
  }, [tasks]);

  const handleExportAnomalyXlsx = () => {
    if (anomalyRows.length === 0) {
      onNotify('当前没有需要退回媒资运营核实的异常剧目', 'info');
      return;
    }
    const blob = serializeAnomalyFeedbackToXlsx(anomalyRows);
    const dateStamp = new Date().toISOString().slice(0, 10);
    const fileName = `异常剧目反馈表_${dateStamp}_${anomalyRows.length}条.xlsx`;
    triggerBrowserDownload(
      blob,
      fileName,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    onNotify(`已导出 ${anomalyRows.length} 条异常剧目反馈表：${fileName}`, 'success');
  };

  const downloadTaskDanmu = async (task: MatchTask) => {
    if (!task.selectedEpisodeId) return;
    const chosenCand = task.animeCandidates.find(
      (c) => c.animeId === task.selectedAnimeId
    );
    const format = settings.defaultFormat;
    const fileName = buildExportFileName(
      settings.filenameTemplate,
      {
        videoName: task.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, ''),
        anime: chosenCand?.animeTitle || task.parsed.cleanTitle,
        episode: task.selectedEpisodeTitle,
      },
      format
    );

    const logId = onAddDownloadLog({
      title: `${chosenCand?.animeTitle || task.parsed.cleanTitle} · ${task.selectedEpisodeTitle || ''}`,
      fileName,
      format,
      status: 'downloading',
    });

    setDownloadingId(task.id);
    try {
      let content: string | Blob;
      let mimeType: string;
      let count = task.commentCount || 0;

      if (format === 'iptv-raw-v1' && task.cachedRawIptvJson) {
        const check = validateIptvRawV1Json(task.cachedRawIptvJson, {
          videoDuration: task.netDurationSec,
          fileName,
        });
        if (!check.ok) {
          setValidationAlert({
            title: `IPTV JSON 校验失败（${fileName}），已阻止导出`,
            errors: check.errors,
          });
          onUpdateDownloadLog(logId, { status: 'error', error: check.errors[0] });
          onNotify(check.errors[0] || 'IPTV JSON 校验未通过', 'error');
          return;
        }
        content = task.cachedRawIptvJson;
        mimeType = 'application/json;charset=utf-8';
        count = check.commentCount;
      } else {
        const res = await fetchCommentById(profile, task.selectedEpisodeId, {
          format,
          duration: settings.includeDurationParam,
          assConfig: settings.assConfig,
          iptvConfig: { ...settings.iptvConfig, prependCloseHint: false },
          iptvMeta: {
            title: chosenCand?.animeTitle || task.parsed.cleanTitle,
            episode: task.selectedEpisodeTitle || task.fileName,
            stem: fileName.replace(/\.[^/.]+$/, ''),
            animeId: task.selectedAnimeId,
            episodeId: task.selectedEpisodeId,
            keyword: task.usedKeyword || task.parsed.cleanTitle,
            source: formatProvenanceSource(profile, chosenCand?.sourceLabel),
          },
          title: chosenCand?.animeTitle || task.parsed.cleanTitle,
        });
        if (format === 'iptv-raw-v1' && typeof res.content === 'string') {
          const check = validateIptvRawV1Json(res.content, {
            videoDuration: res.videoDuration,
            fileName,
          });
          if (!check.ok) {
            setValidationAlert({
              title: `IPTV JSON 校验失败（${fileName}），已阻止导出`,
              errors: check.errors,
            });
            onUpdateDownloadLog(logId, { status: 'error', error: check.errors[0] });
            onNotify(check.errors[0] || 'IPTV JSON 校验未通过', 'error');
            return;
          }
        }
        content = res.content;
        mimeType = res.mimeType;
        count = res.count ?? 0;
      }

      triggerBrowserDownload(content, fileName, mimeType);
      onUpdateDownloadLog(logId, {
        status: 'done',
        count,
        sizeBytes:
          content instanceof Blob ? content.size : new Blob([content]).size,
      });
      onNotify(`已下载同名弹幕：${fileName}`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '下载失败';
      onUpdateDownloadLog(logId, { status: 'error', error: msg });
      onNotify(msg, 'error');
    } finally {
      setDownloadingId(null);
    }
  };

  const inspectTaskDanmu = async (task: MatchTask) => {
    if (!task.selectedEpisodeId) return;
    if (task.cachedPayload) {
      onInspect({
        ...task.cachedPayload,
        localVideoFile: task.file,
        localVideoFileName: task.fileName,
      });
      return;
    }
    await handleSendSingleToCleaner(task);
  };

  const batchDownloadMatchedZip = async () => {
    const matched = tasks.filter(
      (t) => t.status === 'matched' && t.selectedEpisodeId
    );
    if (matched.length === 0) return;

    setBusyBatch(true);
    const format = settings.defaultFormat;
    const preparedFiles: Array<{ fileName: string; content: string }> = [];
    const validationErrors: string[] = [];

    for (const task of matched) {
      if (!task.selectedEpisodeId) continue;
      const chosenCand = task.animeCandidates.find(
        (c) => c.animeId === task.selectedAnimeId
      );
      const fileName = buildExportFileName(
        settings.filenameTemplate,
        {
          videoName: task.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, ''),
          anime: chosenCand?.animeTitle || task.parsed.cleanTitle,
          episode: task.selectedEpisodeTitle,
        },
        format
      );
      try {
        let contentStr = '';
        if (format === 'iptv-raw-v1' && task.cachedRawIptvJson) {
          contentStr = task.cachedRawIptvJson;
        } else {
          const res = await fetchCommentById(profile, task.selectedEpisodeId, {
            format,
            duration: settings.includeDurationParam,
            assConfig: settings.assConfig,
            iptvConfig: { ...settings.iptvConfig, prependCloseHint: false },
            iptvMeta: {
              title: chosenCand?.animeTitle || task.parsed.cleanTitle,
              episode: task.selectedEpisodeTitle || task.fileName,
              stem: fileName.replace(/\.[^/.]+$/, ''),
              animeId: task.selectedAnimeId,
              episodeId: task.selectedEpisodeId,
              keyword: task.usedKeyword || task.parsed.cleanTitle,
              source: formatProvenanceSource(profile, chosenCand?.sourceLabel),
            },
            title: chosenCand?.animeTitle || task.parsed.cleanTitle,
          });
          contentStr =
            typeof res.content === 'string'
              ? res.content
              : await res.content.text();
        }

        if (
          format === 'iptv-raw-v1' ||
          (fileName.toLowerCase().endsWith('.json') &&
            contentStr.includes(IPTV_DANMU_RAW_FORMAT))
        ) {
          const check = validateIptvRawV1Json(contentStr, {
            videoDuration: task.netDurationSec,
            fileName,
          });
          if (!check.ok) {
            validationErrors.push(...check.errors);
          }
        }
        preparedFiles.push({ fileName, content: contentStr });
      } catch {
        // skip failed item
      }
    }

    if (validationErrors.length > 0) {
      setValidationAlert({
        title: `批量打包同名弹幕校验失败（${validationErrors.length} 处异常），已阻止导出`,
        errors: validationErrors,
      });
      onNotify(
        `批量打包校验发现 ${validationErrors.length} 处异常，已阻止导出坏包`,
        'error'
      );
      setBusyBatch(false);
      return;
    }

    if (preparedFiles.length > 0) {
      const zip = new JSZip();
      const md5Entries: Array<{ path: string; md5: string }> = [];
      for (const item of preparedFiles) {
        zip.file(item.fileName, item.content);
        md5Entries.push({ path: item.fileName, md5: computeTextMd5(item.content) });
      }
      zip.file('md5sums.txt', buildMd5SumsText(md5Entries));
      const blob = await zip.generateAsync({ type: 'blob' });
      const zipName = `匹配同名弹幕_${getFormatMeta(format).extension}.zip`;
      triggerBrowserDownload(blob, zipName, 'application/zip');
      onNotify(
        `已打包 ${preparedFiles.length} 个同名弹幕文件 + md5sums.txt 至 ${zipName}`,
        'success'
      );
    }
    setBusyBatch(false);
  };

  // Scenario summary counts
  const summaryStats = useMemo(() => {
    let processing = 0;
    let ok = 0;
    let diff = 0;
    let mismatch = 0;
    for (const t of tasks) {
      if (
        t.status === 'queued' ||
        t.status === 'reading_duration' ||
        t.status === 'hashing' ||
        t.status === 'lookup' ||
        t.status === 'matching' ||
        t.status === 'probing_danmu' ||
        t.status === 'racing_sources'
      ) {
        processing++;
      } else if (t.status === 'unmatched' || t.status === 'error' || t.episodeMismatch) {
        mismatch++;
      } else if (t.diagnosis?.status === 'ok') {
        ok++;
      } else if (t.diagnosis?.status === 'diff') {
        diff++;
      } else if (t.diagnosis?.status === 'version_mismatch' || t.flaggedForOps) {
        mismatch++;
      }
    }
    return { processing, ok, diff, mismatch };
  }, [tasks]);

  const matchedCount = tasks.filter((t) => t.status === 'matched').length;

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Input & Options Bar */}
      <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 space-y-3">
        <form onSubmit={addManualEntry} className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[260px]">
            <FileVideo className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              placeholder="输入或粘贴视频文件名，自动拆分片名/规格/集数：如 哈小浪上学记之童趣时光(杜比)01.mp4 或 无常录01.ts"
              className="w-full h-9 pl-9 pr-3 text-sm bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
            />
          </div>

          <select
            value={platformOverride}
            onChange={(e) => setPlatformOverride(e.target.value)}
            className="h-9 px-3 text-xs bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200"
          >
            <option value="">不限定平台（按优先级自动优选）</option>
            {enabledSources.map((s) => (
              <option key={s.id} value={s.id}>
                优先 {s.label} ({s.tag})
              </option>
            ))}
          </select>

          <button
            type="submit"
            disabled={!manualName.trim()}
            className="h-9 px-4 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            立即智能匹配
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
          <div className="flex items-center gap-4 flex-wrap">
            <label
              className="inline-flex items-center gap-1.5 cursor-pointer"
              title="默认优先按智能拆分片名+集数精准检索并比对时长；勾选后仅在检索不到时额外计算 16MB MD5 兜底匹配"
            >
              <input
                type="checkbox"
                checked={computeHash}
                onChange={(e) => setComputeHash(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              检索不到时计算 16MB MD5 兜底
            </label>
            <div className="inline-flex items-center gap-1.5">
              <span>兜底模式：</span>
              <select
                value={matchMode}
                onChange={(e) =>
                  setMatchMode(
                    e.target.value as 'hashAndFileName' | 'fileNameOnly'
                  )
                }
                className="h-7 px-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-xs text-slate-800 dark:text-slate-200"
              >
                <option value="hashAndFileName">智能拆解 + Hash 兜底</option>
                <option value="fileNameOnly">仅智能拆解文件名</option>
              </select>
            </div>
            {summaryStats.processing > 0 && (
              <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 font-medium">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                自动匹配与时长比对中（剩余 {summaryStats.processing} 个）…
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            {anomalyRows.length > 0 && (
              <button
                type="button"
                onClick={handleExportAnomalyXlsx}
                className="h-7 px-2.5 text-xs font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-950/70 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                导出异常核实表 ({anomalyRows.length})
              </button>
            )}
            <button
              type="button"
              disabled={tasks.length === 0 || busyBatch}
              onClick={() => void runTasksQueue(tasks)}
              className="h-7 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {busyBatch ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              全部重配
            </button>
            <button
              type="button"
              disabled={readyForCleanTasks.length === 0 || busyBatch}
              onClick={handleBatchSendReadyToCleaner}
              className="h-7 px-3 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              批量送入清洗 ({readyForCleanTasks.length})
            </button>
            <button
              type="button"
              disabled={matchedCount === 0 || busyBatch}
              onClick={() => void batchDownloadMatchedZip()}
              className="h-7 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Package className="w-3.5 h-3.5" />
              打包下载 ({matchedCount})
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-4">
        {/* Dropzone */}
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            addVideoFiles(e.dataTransfer.files);
          }}
          className="p-5 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-[#111827] text-center space-y-2"
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="video/*,.mkv,.mp4,.avi,.mov,.ts,.m2ts,.webm,.flv,.srt,.ass,.ssa,.vtt"
            onChange={(e) => {
              addVideoFiles(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <Upload className="w-5 h-5 text-slate-400 mx-auto" />
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
            拖入或选择本地视频（可同时拖入同名 .srt / .ass 字幕），导入后自动拆解片名、联网查证季数并多源比对时长
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            智能识别如 <code className="font-mono">哈小浪上学记之童趣时光(杜比)01.mp4</code>、<code className="font-mono">无常录01.ts</code>；支持自动多平台赛马选最接近时长源、画面一键对点及 3 点自动锚定。
          </p>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-3.5 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded-md transition-colors cursor-pointer"
            >
              选择本地视频 / 字幕文件（支持多选）
            </button>
          </div>
        </div>

        {/* 4-Scenario Operational Guide & Live Counts */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
          <div className="px-3.5 py-2.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200/80 dark:border-emerald-900/60">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-emerald-800 dark:text-emerald-300">
                1. 基本一致（差≤5秒）
              </span>
              <span className="font-mono tabular-nums font-bold text-emerald-700 dark:text-emerald-300">
                {summaryStats.ok}
              </span>
            </div>
            <p className="text-[11px] text-emerald-700/80 dark:text-emerald-400/80 mt-0.5">
              时间轴对得上 → 直接进入清洗
            </p>
          </div>

          <div className="px-3.5 py-2.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-900/60">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-amber-800 dark:text-amber-300">
                2. 片头/尾广告或龙标
              </span>
              <span className="font-mono tabular-nums font-bold text-amber-700 dark:text-amber-300">
                {summaryStats.diff}
              </span>
            </div>
            <p className="text-[11px] text-amber-700/80 dark:text-amber-400/80 mt-0.5">
              对齐正片起点算 Δt → 整集提前/延后并裁片尾
            </p>
          </div>

          <div className="px-3.5 py-2.5 rounded-lg bg-blue-50/70 dark:bg-blue-950/20 border border-blue-200/80 dark:border-blue-900/60">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-blue-800 dark:text-blue-300">
                3. 中间删减或插广告
              </span>
              <span className="font-mono tabular-nums text-[11px] text-blue-700 dark:text-blue-300">
                分段对齐
              </span>
            </div>
            <p className="text-[11px] text-blue-700/80 dark:text-blue-400/80 mt-0.5">
              标出删减/插入区间 → 删对应弹幕，后段前/后挪
            </p>
          </div>

          <div className="px-3.5 py-2.5 rounded-lg bg-rose-50/70 dark:bg-rose-950/20 border border-rose-200/80 dark:border-rose-900/60">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-rose-800 dark:text-rose-300">
                4. 集数或版本对不上
              </span>
              <span className="font-mono tabular-nums font-bold text-rose-700 dark:text-rose-300">
                {summaryStats.mismatch}
              </span>
            </div>
            <p className="text-[11px] text-rose-700/80 dark:text-rose-400/80 mt-0.5">
              先换其他平台源；仍不行则退回媒资运营核实
            </p>
          </div>
        </div>

        {/* Matched Tasks Table */}
        {tasks.length > 0 && (
          <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <table className="w-full text-left border-collapse">
              <thead className="bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 w-[27%]">本地视频 / 智能拆解</th>
                  <th className="py-2.5 pr-3 w-[28%]">弹幕平台源与匹配分集</th>
                  <th className="py-2.5 pr-3 w-[27%]">时长比对与场景处置</th>
                  <th className="px-4 py-2.5 text-right w-[18%]">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
                {tasks.map((task) => {
                  const isBusy =
                    task.status === 'queued' ||
                    task.status === 'reading_duration' ||
                    task.status === 'hashing' ||
                    task.status === 'lookup' ||
                    task.status === 'matching' ||
                    task.status === 'probing_danmu' ||
                    task.status === 'racing_sources';
                  const diagStatus = task.diagnosis?.status;
                  const alignActive = hasEffectiveAlignment(task.alignConfig);
                  const siblingCount = getSiblingTasks(task).length;
                  const iptvInputVal =
                    task.id in durationDrafts
                      ? durationDrafts[task.id]
                      : task.iptvDurationSec !== undefined
                        ? formatDurationClock(task.iptvDurationSec)
                        : '';
                  const isEditingThis = editingParseId === task.id;
                  const hasOtherSources = task.animeCandidates.length > 1;

                  return (
                    <React.Fragment key={task.id}>
                      <tr className="hover:bg-slate-50/70 dark:hover:bg-slate-800/25">
                        {/* Col 1: Local File + Smart Parsed Title/Episode/Tags */}
                        <td className="px-4 py-3 align-top">
                          <div className="text-sm font-medium text-slate-900 dark:text-slate-100 break-all leading-snug">
                            {task.fileName}
                          </div>

                          {isEditingThis ? (
                            <div className="mt-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-1.5">
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={editTitleDraft}
                                  onChange={(e) => setEditTitleDraft(e.target.value)}
                                  placeholder="片名"
                                  className="flex-1 h-7 px-2 text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                                />
                                <input
                                  type="number"
                                  min={1}
                                  value={editEpDraft}
                                  onChange={(e) => setEditEpDraft(e.target.value)}
                                  placeholder="集数"
                                  className="w-16 h-7 px-2 font-mono text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                                />
                              </div>
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setEditingParseId(null)}
                                  className="h-6 px-2 text-[11px] text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 rounded cursor-pointer inline-flex items-center gap-0.5"
                                >
                                  <X className="w-3 h-3" />
                                  取消
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const nextTitle = editTitleDraft.trim() || task.parsed.cleanTitle;
                                    const epNum = editEpDraft.trim()
                                      ? Math.max(1, parseInt(editEpDraft.trim(), 10) || 1)
                                      : undefined;
                                    const nextParsed: ParsedVideoFilename = {
                                      ...task.parsed,
                                      cleanTitle: nextTitle,
                                      episodeNumber: epNum,
                                      searchCandidates: [nextTitle],
                                    };
                                    setEditingParseId(null);
                                    void runSingleMatch(task, nextParsed);
                                  }}
                                  className="h-6 px-2.5 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer inline-flex items-center gap-1"
                                >
                                  <Check className="w-3 h-3" />
                                  保存并重配
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="mt-1.5 flex items-center flex-wrap gap-1.5">
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-medium text-[11px]">
                                片名：{task.parsed.cleanTitle}
                              </span>
                              {task.parsed.episodeNumber !== undefined && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-mono text-[11px] font-medium">
                                  第 {task.parsed.episodeNumber} 集
                                </span>
                              )}
                              {task.parsed.mediaTags.map((tag) => (
                                <span
                                  key={tag}
                                  className="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-slate-800/80 text-slate-500 dark:text-slate-400 text-[10px]"
                                >
                                  {tag}
                                </span>
                              ))}
                              {task.parsed.extension && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 font-mono uppercase text-[10px]">
                                  {task.parsed.extension}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingParseId(task.id);
                                  setEditTitleDraft(task.parsed.cleanTitle);
                                  setEditEpDraft(
                                    task.parsed.episodeNumber !== undefined
                                      ? String(task.parsed.episodeNumber)
                                      : ''
                                  );
                                }}
                                className="p-0.5 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                                title="手动修正识别出的片名/集数"
                              >
                                <Edit3 className="w-3 h-3" />
                              </button>
                            </div>
                          )}

                          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center gap-2 flex-wrap">
                            {task.fileSize !== undefined && (
                              <span>
                                {(task.fileSize / (1024 * 1024)).toFixed(1)} MB
                              </span>
                            )}
                            {task.fileHash && (
                              <span className="inline-flex items-center gap-0.5">
                                <Hash className="w-3 h-3" />
                                {task.fileHash.slice(0, 10)}…
                              </span>
                            )}
                          </div>

                          {task.aliasNote && (
                            <div
                              className="mt-1.5 inline-flex items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300"
                              title={task.aliasInfo?.summary || task.aliasNote}
                            >
                              <Globe className="w-3 h-3 shrink-0" />
                              <span className="break-all">{task.aliasNote}</span>
                            </div>
                          )}

                          {task.pairedSubtitleFile && (
                            <div className="mt-1 inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                              <FileText className="w-3 h-3 shrink-0" />
                              已配对字幕：{task.pairedSubtitleFile.name}
                            </div>
                          )}
                        </td>

                        {/* Col 2: Matched Platform Source & Episode Selectors */}
                        <td className="py-3 pr-3 align-top space-y-1.5">
                          {isBusy ? (
                            <div className="inline-flex items-center gap-1.5 text-blue-600 dark:text-blue-400 font-medium py-1">
                              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                              <span>{task.statusDetail || '自动匹配中…'}</span>
                            </div>
                          ) : task.animeCandidates.length > 0 ? (
                            <>
                              <div className="flex items-center gap-1.5">
                                <select
                                  value={task.selectedAnimeId ?? ''}
                                  onChange={(e) =>
                                    void handleSwitchAnimeSource(
                                      task.id,
                                      Number(e.target.value)
                                    )
                                  }
                                  className="w-full h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                                >
                                  {task.animeCandidates.map((c) => (
                                    <option key={c.animeId} value={c.animeId}>
                                      [{c.sourceLabel}] {c.animeTitle}
                                      {c.episodeCount ? ` (${c.episodeCount}集)` : ''}
                                      {c.probedDeltaSec !== undefined
                                        ? ` · ΔT ${formatDeltaSec(c.probedDeltaSec)}`
                                        : ''}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              {task.episodes.length > 0 && (
                                <div className="flex items-center gap-1.5">
                                  <select
                                    value={task.selectedEpisodeId ?? ''}
                                    onChange={(e) =>
                                      void handleSwitchEpisode(
                                        task.id,
                                        Number(e.target.value)
                                      )
                                    }
                                    className="flex-1 min-w-0 h-7 px-2 text-[11px] bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                                  >
                                    {!task.selectedEpisodeId && (
                                      <option value="">-- 请选择对应分集 --</option>
                                    )}
                                    {task.episodes.map((ep, idx) => (
                                      <option key={ep.episodeId} value={ep.episodeId}>
                                        #{idx + 1} · {ep.episodeTitle} ({ep.episodeId})
                                      </option>
                                    ))}
                                  </select>
                                  {task.commentCount !== undefined && (
                                    <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                                      {task.commentCount.toLocaleString()} 条
                                    </span>
                                  )}
                                </div>
                              )}

                              {task.autoRaceNote && (
                                <div className="text-[10px] text-sky-700 dark:text-sky-400 leading-snug">
                                  {task.autoRaceNote}
                                </div>
                              )}

                              {task.error && (
                                <div className="text-[11px] text-rose-600 dark:text-rose-400 leading-snug">
                                  {task.error}
                                </div>
                              )}
                            </>
                          ) : (
                            <div className="text-rose-600 dark:text-rose-400 leading-snug py-0.5">
                              {task.error || '未找到匹配剧集'}
                            </div>
                          )}
                        </td>

                        {/* Col 3: Duration Comparison & 4-Scenario Action Routing */}
                        <td className="py-3 pr-3 align-top space-y-1.5">
                          {/* Local vs Danmu Source Duration Row */}
                          <div className="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-[11px]">
                            <span className="text-slate-500 dark:text-slate-400">本地</span>
                            <input
                              type="text"
                              value={iptvInputVal}
                              onChange={(e) =>
                                setDurationDrafts((prev) => ({
                                  ...prev,
                                  [task.id]: e.target.value,
                                }))
                              }
                              onBlur={(e) => commitManualDuration(task.id, e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') e.currentTarget.blur();
                              }}
                              placeholder="补录 MM:SS"
                              title={
                                task.durationNote ||
                                `本地视频真实时长（读取方式：${task.durationMethod || '手动'}），支持点击补录`
                              }
                              className="w-[70px] h-6 px-1.5 text-[11px] font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                            />
                            <span className="text-slate-400">vs</span>
                            <span className="text-slate-500 dark:text-slate-400">
                              源 {formatDurationClock(task.netDurationSec)}
                            </span>
                            {task.diagnosis?.deltaSec !== undefined && (
                              <span
                                className={`font-semibold ${
                                  diagStatus === 'ok'
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : diagStatus === 'diff'
                                      ? 'text-amber-600 dark:text-amber-400'
                                      : 'text-rose-600 dark:text-rose-400'
                                }`}
                              >
                                ΔT {formatDeltaSec(task.diagnosis.deltaSec)}
                              </span>
                            )}
                          </div>

                          {/* 4-Scenario Badge + Always-Selectable Action Toolkit */}
                          {!isBusy && (
                            <div className="space-y-1.5">
                              {/* Status Badge Row */}
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {task.status === 'matched' && diagStatus === 'ok' && (
                                  <>
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                      <CheckCircle2 className="w-3 h-3" />
                                      基本一致（差≤5秒）
                                    </span>
                                    {!alignActive && (
                                      <span className="text-[11px] text-emerald-700 dark:text-emerald-400">
                                        时间轴对得上，可直接清洗
                                      </span>
                                    )}
                                  </>
                                )}

                                {task.status === 'matched' && diagStatus === 'diff' && (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium font-mono bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                                    <Clock className="w-3 h-3" />
                                    需校时 {formatDeltaSec(task.diagnosis?.deltaSec)}
                                  </span>
                                )}

                                {(diagStatus === 'version_mismatch' ||
                                  task.episodeMismatch ||
                                  task.status === 'unmatched' ||
                                  task.status === 'error') && (
                                  <span
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800"
                                    title={task.diagnosis?.hint}
                                  >
                                    <AlertTriangle className="w-3 h-3" />
                                    {diagStatus === 'version_mismatch'
                                      ? task.diagnosis?.label ||
                                        `集数/版本不符 ${formatDeltaSec(task.diagnosis?.deltaSec)}`
                                      : task.episodeMismatch
                                        ? '集数对不上'
                                        : '未匹配到弹幕源'}
                                  </span>
                                )}

                                {task.status === 'matched' && diagStatus === 'unknown' && (
                                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                    {task.iptvDurationSec === undefined
                                      ? '未读到本地片长，可手动补录后比对'
                                      : '待获取弹幕源片长'}
                                  </span>
                                )}

                                {alignActive && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                                    已配校时（Δt {formatDeltaSec(task.alignConfig.headOffsetSec)}
                                    {task.alignConfig.segments.length > 0
                                      ? ` + ${task.alignConfig.segments.length}段`
                                      : ''}
                                    ）
                                  </span>
                                )}
                              </div>

                              {/* Smart Tail-Only Detection Banner */}
                              {task.status === 'matched' &&
                                task.offsetPattern?.pattern === 'tail_only' &&
                                !alignActive && (
                                  <div className="rounded-md border border-emerald-200 bg-emerald-50/70 px-2 py-1.5 text-[11px] text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-300">
                                    <div className="font-medium">
                                      智能研判：{task.offsetPattern.title}
                                    </div>
                                    <div className="mt-0.5 text-[10px] text-emerald-700/90 dark:text-emerald-400/90 leading-snug">
                                      {task.offsetPattern.reason}
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => applyTailOnlyTrim(task)}
                                      className="mt-1.5 h-6 px-2 text-[11px] font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <Wand2 className="w-3 h-3" />
                                      一键：片头 0 偏移直接裁片尾
                                    </button>
                                  </div>
                                )}

                              {/* Auto Duration-Mismatch Prompt -> 1-Click Version Diff */}
                              {task.status === 'matched' &&
                                (diagStatus === 'diff' || diagStatus === 'version_mismatch') &&
                                !alignActive &&
                                onOpenVideoDiff && (
                                  <div className="rounded-md border border-indigo-200 bg-indigo-50/80 px-2.5 py-1.5 text-[11px] text-indigo-900 dark:border-indigo-500/40 dark:bg-indigo-950/35 dark:text-indigo-200">
                                    <div className="font-medium flex items-center gap-1">
                                      <GitCompareArrows className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                                      <span>
                                        时长不符（ΔT {formatDeltaSec(task.diagnosis?.deltaSec)}）· 建议开启版本差异比对
                                      </span>
                                    </div>
                                    <div className="mt-0.5 text-[10px] text-indigo-700/90 dark:text-indigo-300/90 leading-snug">
                                      自动带入本视频与网播弹幕，支持双视频 / 网页 10 秒听音定位，一键生成校时规则并清洗
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => launchVideoDiffForTask(task)}
                                      className="mt-1.5 h-6 px-2.5 text-[11px] font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <GitCompareArrows className="w-3 h-3" />
                                      开始版本差异比对并生成校时
                                      <ArrowRight className="w-3 h-3" />
                                    </button>
                                  </div>
                                )}

                              {/* All 4 Scenario Tools — Always Selectable for Any Row */}
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {task.status === 'matched' && task.cachedPayload && (
                                  <>
                                    {onOpenVideoDiff && (
                                      <button
                                        type="button"
                                        onClick={() => launchVideoDiffForTask(task)}
                                        className="h-6 px-2 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/40 hover:bg-indigo-100 dark:hover:bg-indigo-950/70 border border-indigo-200 dark:border-indigo-800 rounded inline-flex items-center gap-1 cursor-pointer"
                                      >
                                        <GitCompareArrows className="w-3 h-3" />
                                        版本差异比对
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setSyncModalState({
                                          taskId: task.id,
                                          initialTab: task.pairedSubtitleFile ? 'auto' : 'visual',
                                        })
                                      }
                                      className="h-6 px-2 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <Clapperboard className="w-3 h-3" />
                                      画面对点 / 自动对齐
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => openScenarioAlign(task, 'head_tail')}
                                      className="h-6 px-2 text-[11px] font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-950/70 border border-amber-200 dark:border-amber-800 rounded inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <SlidersHorizontal className="w-3 h-3" />
                                      片头/尾校时
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => openScenarioAlign(task, 'mid_segment')}
                                      className="h-6 px-2 text-[11px] font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-950/70 border border-blue-200 dark:border-blue-800 rounded inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <Scissors className="w-3 h-3" />
                                      删减/拆集/插广告
                                    </button>
                                  </>
                                )}

                                {hasOtherSources && (
                                  <button
                                    type="button"
                                    onClick={() => handleTryNextPlatformSource(task)}
                                    className="h-6 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <RefreshCw className="w-3 h-3" />
                                    换平台源 ({task.triedAnimeIds.length}/{task.animeCandidates.length})
                                  </button>
                                )}

                                {(diagStatus !== 'ok' || task.flaggedForOps || task.status !== 'matched') && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateTask(task.id, {
                                        flaggedForOps: !task.flaggedForOps,
                                      })
                                    }
                                    className={`h-6 px-2 text-[11px] font-medium rounded border inline-flex items-center gap-1 cursor-pointer ${
                                      task.flaggedForOps
                                        ? 'bg-rose-600 text-white border-rose-600'
                                        : 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 hover:bg-rose-100'
                                    }`}
                                  >
                                    <Flag className="w-3 h-3" />
                                    {task.flaggedForOps ? '已标记退回媒资' : '退回媒资核实'}
                                  </button>
                                )}

                                {alignActive && siblingCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      applyAlignConfigToSeries(task.id, task.alignConfig)
                                    }
                                    className="h-6 px-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 border border-emerald-200 dark:border-emerald-800 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <Copy className="w-3 h-3" />
                                    套用到同剧其余 {siblingCount} 集
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </td>

                        {/* Col 4: Primary & Secondary Actions */}
                        <td className="px-4 py-3 text-right align-top">
                          <div className="inline-flex flex-col items-end gap-1.5">
                            {task.status === 'matched' && task.selectedEpisodeId && (
                              <button
                                type="button"
                                disabled={downloadingId === task.id || isBusy}
                                onClick={() => void handleSendSingleToCleaner(task)}
                                className={`h-7 px-2.5 text-xs font-medium text-white rounded-md inline-flex items-center gap-1 whitespace-nowrap cursor-pointer disabled:opacity-50 ${
                                  diagStatus === 'ok'
                                    ? 'bg-emerald-600 hover:bg-emerald-700'
                                    : alignActive
                                      ? 'bg-blue-600 hover:bg-blue-700'
                                      : 'bg-slate-700 hover:bg-slate-800 dark:bg-slate-700 dark:hover:bg-slate-600'
                                }`}
                              >
                                {downloadingId === task.id ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Sparkles className="w-3.5 h-3.5" />
                                )}
                                {alignActive
                                  ? '带校时进清洗'
                                  : diagStatus === 'ok'
                                    ? '直接进入清洗'
                                    : '送入清洗'}
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            )}

                            <div className="inline-flex items-center gap-0.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void runSingleMatch(task)}
                                className="px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 rounded cursor-pointer"
                                title="重新智能匹配"
                              >
                                重配
                              </button>
                              {task.selectedEpisodeId && (
                                <>
                                  <button
                                    type="button"
                                    disabled={downloadingId === task.id || isBusy}
                                    onClick={() => void inspectTaskDanmu(task)}
                                    className="px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded inline-flex items-center gap-0.5 cursor-pointer"
                                    title="预览弹幕"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                    预览
                                  </button>
                                  <button
                                    type="button"
                                    disabled={downloadingId === task.id || isBusy}
                                    onClick={() => void downloadTaskDanmu(task)}
                                    className="px-1.5 py-1 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/50 rounded inline-flex items-center gap-0.5 cursor-pointer"
                                    title="下载同名弹幕"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                    下载
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setTasks((prev) =>
                                    prev.filter((t) => t.id !== task.id)
                                  )
                                }
                                className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                                title="移除"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>

                      {/* Expandable Inline Timeline Alignment Drawer for Scenarios 2 & 3 */}
                      {task.alignExpanded && task.cachedPayload && (
                        <tr>
                          <td colSpan={4} className="p-0 bg-slate-50/70 dark:bg-[#0B111C]">
                            <div className="border-t border-slate-200/80 dark:border-slate-800">
                              <div className="px-5 py-2 flex flex-wrap items-center justify-between gap-2 bg-slate-100/70 dark:bg-slate-900/70 border-b border-slate-200/70 dark:border-slate-800 text-[11px]">
                                <span className="text-slate-700 dark:text-slate-300 font-medium">
                                  {task.alignScenario === 'head_tail'
                                    ? '场景二 · 片头/尾广告或龙标：输入 IPTV 与弹幕源的正片第一句/开头时间算 Δt（或一键填入总时长差），整集提前/延后并裁掉多余片尾'
                                    : '场景三 · 中间删减或插广告：按原弹幕源时间轴标出删减/插入区间，删掉对应弹幕并将后段整体往前/往后挪'}
                                </span>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => void handleSendSingleToCleaner(task)}
                                    className="h-6 px-2.5 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <Sparkles className="w-3 h-3" />
                                    应用校时并进入清洗
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateTask(task.id, { alignExpanded: false })
                                    }
                                    className="h-6 px-2 text-[11px] text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 rounded cursor-pointer"
                                  >
                                    收起
                                  </button>
                                </div>
                              </div>
                              <TimelineAlignPanel
                                items={task.cachedPayload.items}
                                netDurationSec={task.netDurationSec}
                                config={task.alignConfig}
                                defaultExpanded={true}
                                onChange={(nextCfg) =>
                                  updateTask(task.id, {
                                    alignConfig: nextCfg,
                                    iptvDurationSec: nextCfg.iptvDurationSec,
                                    diagnosis: diagnoseDurationMismatch({
                                      netDurationSec: task.netDurationSec,
                                      iptvDurationSec: nextCfg.iptvDurationSec,
                                    }),
                                  })
                                }
                              />
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {validationAlert && (
        <IptvValidationModal
          title={validationAlert.title}
          errors={validationAlert.errors}
          onClose={() => setValidationAlert(null)}
        />
      )}

      {syncModalState &&
        (() => {
          const modalTask = tasks.find((t) => t.id === syncModalState.taskId);
          if (!modalTask || !modalTask.cachedPayload) return null;
          const modalSiblings = getSiblingTasks(modalTask).length;
          return (
            <VideoSyncModal
              open={true}
              onClose={() => setSyncModalState(null)}
              title={`${modalTask.parsed.cleanTitle}${modalTask.parsed.episodeNumber ? ` 第${modalTask.parsed.episodeNumber}集` : ''}`}
              fileName={modalTask.fileName}
              file={modalTask.file}
              pairedSubtitleFile={modalTask.pairedSubtitleFile}
              iptvDurationSec={modalTask.iptvDurationSec}
              netDurationSec={modalTask.netDurationSec}
              danmuItems={modalTask.cachedPayload.items}
              initialAlignConfig={modalTask.alignConfig}
              aiConfig={settings.aiConfig}
              siblingCount={modalSiblings}
              initialTab={syncModalState.initialTab}
              onApply={(nextCfg) => {
                updateTask(modalTask.id, {
                  alignConfig: { ...nextCfg, enabled: true },
                  iptvDurationSec: nextCfg.iptvDurationSec ?? modalTask.iptvDurationSec,
                });
                onNotify(
                  `已更新「${modalTask.parsed.cleanTitle}」时间轴校时配置（偏移 ${formatDeltaSec(nextCfg.headOffsetSec)}）`,
                  'success'
                );
              }}
              onApplyToSeries={(nextCfg) =>
                applyAlignConfigToSeries(modalTask.id, nextCfg)
              }
            />
          );
        })()}
    </div>
  );
};
