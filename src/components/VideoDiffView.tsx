import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  AudioLines,
  CheckCircle2,
  ClipboardCopy,
  ExternalLink,
  Eye,
  FileText,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Link2,
  Loader2,
  Mic,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  EpisodeItem,
  ServerProfile,
  TimelineAlignConfig,
} from '../types/danmu';
import type { SniffedMediaStream } from '../types/electron';
import {
  applyTimelineAlignment,
  formatDeltaSec,
  formatDurationClock,
  parseDurationToSeconds,
} from '../lib/timelineAlign';
import { parseDanmuText } from '../lib/danmuFormats';
import {
  parseVideoFilename,
  readLocalVideoDurationSec,
} from '../lib/videoFilenameParser';
import { getBangumiDetail } from '../lib/danmuApi';
import {
  pickEpisodeByNumber,
  probeEpisodeDanmuAndDiagnose,
  resolveSmartVideoMatch,
  type SmartAnimeCandidate,
} from '../lib/smartVideoMatch';
import {
  checkVideoAlignCapabilities,
  parseSubtitleFile,
  type TranscriptLine,
  type VideoAlignCapabilities,
} from '../lib/autoAnchorAlign';
import {
  analyzeDiffEventWithVisionAi,
  ASR_PROVIDER_PRESETS,
  buildDiffReportFromSpotAnchors,
  captureBrowserVideoThumbnails,
  captureWebTabAudioSnippet,
  chooseAutoStepSec,
  computeVideoVersionDiff,
  extractBrowserVisualFingerprints,
  extractLocalFfmpegFingerprints,
  extractOnlineUrlSpectralFingerprints,
  extractStreamingAudioSpectralBins,
  fetchLocalFfmpegFrameThumb,
  matchAudioSnippetAgainstTrack,
  openDisplayAudioStream,
  recordAudioSnippetFromStream,
  summarizeVideoDiffWithAi,
  transcribeDiffEventClips,
  type AudioSpectralBin,
  type DiffEvent,
  type DiffEventType,
  type MatchedSegment,
  type OnlineUrlExtractHeaders,
  type VideoDiffHandoff,
  type VideoDiffReport,
  type VideoMediaFeatures,
  type WebTabSpotAnchor,
} from '../lib/videoVersionDiff';
import { formatYuanCost } from '../lib/aiUsageLedger';

interface VideoDiffViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  handoff?: VideoDiffHandoff | null;
  onApplyAlignToMatch?: (data: {
    matchTaskId: string;
    alignConfig: TimelineAlignConfig;
    verdictTitle: string;
  }) => void;
  onLocalVideoSelected?: (file: File | null) => void;
  onSendToCleaner: (payload: DanmuInspectionPayload, autoStart?: boolean) => void;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface VideoSlotState {
  file: File | null;
  objectUrl: string | null;
  fileName: string;
  fileSizeBytes: number;
  durationSec: number | null;
  localPath: string;
  subtitleName: string;
  subtitles: TranscriptLine[];
  videoPlayableError: boolean;
}

const EMPTY_SLOT: VideoSlotState = {
  file: null,
  objectUrl: null,
  fileName: '',
  fileSizeBytes: 0,
  durationSec: null,
  localPath: '',
  subtitleName: '',
  subtitles: [],
  videoPlayableError: false,
};

function detectPlatformSourceHint(text?: string): string | null {
  const s = (text || '').toLowerCase();
  if (!s.trim()) return null;
  if (/腾讯|v\.qq\.com|\bqq\b|tencent|wetv/.test(s)) return 'tencent';
  if (/爱奇艺|iqiyi|qiyi/.test(s)) return 'iqiyi';
  if (/优酷|youku/.test(s)) return 'youku';
  if (/芒果|mgtv|hunantv/.test(s)) return 'mgtv';
  if (/哔哩哔哩|bilibili|b站/.test(s)) return 'bilibili';
  return null;
}

function isGenericVideoPlaceholderName(fileName?: string): boolean {
  const stem = (fileName || '')
    .replace(/\.[^/.]+$/, '')
    .replace(/[()（）【】[\]_\-\s]+/g, ' ')
    .trim()
    .toLowerCase();
  if (!stem) return true;
  const cleaned = stem
    .replace(
      /\b(video|download|index|playlist|stream|media|clip|movie|hd|1080p|720p|4k|mp4|ts|mkv)\b/g,
      ''
    )
    .replace(/(腾讯视频|爱奇艺|优酷|芒果tv|芒果|哔哩哔哩|b站|网播版|视频|下载|高清|超清|蓝光)/g, '')
    .trim();
  return cleaned.length < 2;
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function getDiffBadgeStyle(type: DiffEventType): {
  label: string;
  badgeClass: string;
  barClass: string;
} {
  switch (type) {
    case 'head_cut':
      return {
        label: '片头删减',
        badgeClass: 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300',
        barClass: 'bg-rose-500/85 hover:bg-rose-500',
      };
    case 'head_insert':
      return {
        label: '片头多出',
        badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
        barClass: 'bg-amber-500/85 hover:bg-amber-500',
      };
    case 'mid_cut':
      return {
        label: '中段删减',
        badgeClass: 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300',
        barClass: 'bg-rose-500/90 hover:bg-rose-500',
      };
    case 'mid_insert':
      return {
        label: '中段插播',
        badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
        barClass: 'bg-amber-500/90 hover:bg-amber-500',
      };
    case 'replace':
      return {
        label: '内容替换',
        badgeClass: 'bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300',
        barClass: 'bg-violet-500/85 hover:bg-violet-500',
      };
    case 'tail_cut':
      return {
        label: '片尾删减',
        badgeClass: 'bg-orange-100 text-orange-800 dark:bg-orange-500/20 dark:text-orange-300',
        barClass: 'bg-orange-500/85 hover:bg-orange-500',
      };
    case 'tail_insert':
      return {
        label: '片尾多出',
        badgeClass: 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300',
        barClass: 'bg-sky-500/85 hover:bg-sky-500',
      };
  }
}

export function VideoDiffView({
  profile,
  settings,
  handoff,
  onApplyAlignToMatch,
  onLocalVideoSelected,
  onSendToCleaner,
  onNotify,
}: VideoDiffViewProps) {
  const [slotA, setSlotA] = useState<VideoSlotState>(EMPTY_SLOT);
  const [slotB, setSlotB] = useState<VideoSlotState>(EMPTY_SLOT);
  const [dragOverSlot, setDragOverSlot] = useState<'A' | 'B' | null>(null);

  // Electron built-in desktop bridge (available in packaged Mac/Win desktop app)
  const electronBridge = typeof window !== 'undefined' ? window.danmuboxElectron : undefined;
  const isElectronDesktop = Boolean(electronBridge?.isElectron);

  // Video A source mode: local file | online stream URL / built-in sniffer | live web-tab audio capture
  const [videoAMode, setVideoAMode] = useState<'file' | 'url' | 'webtab'>('file');
  const [videoAUrl, setVideoAUrl] = useState('');
  const [urlFallbackHint, setUrlFallbackHint] = useState<string | null>(null);
  const [showUrlHeaders, setShowUrlHeaders] = useState(false);
  const [urlReferer, setUrlReferer] = useState('');
  const [urlCookie, setUrlCookie] = useState('');

  // Built-in Electron persistent-login web sniffer state
  const [snifferOpen, setSnifferOpen] = useState(false);
  const [snifferPageUrl, setSnifferPageUrl] = useState('');
  const [snifferPageTitle, setSnifferPageTitle] = useState('');
  const [sniffedStreams, setSniffedStreams] = useState<SniffedMediaStream[]>([]);
  const [selectedSniffedStream, setSelectedSniffedStream] = useState<SniffedMediaStream | null>(null);
  const [autoMultiRunning, setAutoMultiRunning] = useState(false);
  const autoMultiAbortRef = useRef(false);

  // Live 10-second web-tab audio spot-match state
  const [spotOnlineTimeText, setSpotOnlineTimeText] = useState('02:00');
  const [spotOnlineDurationText, setSpotOnlineDurationText] = useState('');
  const [spotAnchors, setSpotAnchors] = useState<WebTabSpotAnchor[]>([]);
  const [spotCapturing, setSpotCapturing] = useState(false);
  const [spotCountdownSec, setSpotCountdownSec] = useState<number | null>(null);
  const [spotStatusText, setSpotStatusText] = useState('');
  const cachedLocalBinsRef = useRef<{
    key: string;
    durationSec: number;
    bins: AudioSpectralBin[];
  } | null>(null);

  // Linked handoff state from MatchView
  const [linkedMatch, setLinkedMatch] = useState<VideoDiffHandoff | null>(null);
  const lastHandoffNonceRef = useRef<number>(0);

  // Auto Online Danmu Match state (Section 5)
  const [danmuKeyword, setDanmuKeyword] = useState('');
  const [danmuEpInput, setDanmuEpInput] = useState('');
  const [danmuMatching, setDanmuMatching] = useState(false);
  const [danmuMatchError, setDanmuMatchError] = useState<string | null>(null);
  const [onlineCandidates, setOnlineCandidates] = useState<SmartAnimeCandidate[]>([]);
  const [onlineSelectedAnimeId, setOnlineSelectedAnimeId] = useState<number | undefined>();
  const [onlineEpisodes, setOnlineEpisodes] = useState<EpisodeItem[]>([]);
  const [onlineSelectedEpisodeId, setOnlineSelectedEpisodeId] = useState<number | undefined>();
  const [onlineDanmuPayload, setOnlineDanmuPayload] = useState<DanmuInspectionPayload | null>(null);
  const [onlineDanmuCount, setOnlineDanmuCount] = useState<number | null>(null);
  const [onlineDanmuNetDur, setOnlineDanmuNetDur] = useState<number | undefined>();
  const autoMatchedReportRef = useRef<VideoDiffReport | null>(null);

  const [capabilities, setCapabilities] = useState<VideoAlignCapabilities>({
    isLocalhost: false,
    ffmpegAvailable: false,
    asrConfigured: false,
  });

  // Modality & Precision options (Direct 4Hz 8-Band Audio Spectral is primary!)
  const [enableAudio, setEnableAudio] = useState(true);
  const [enableVisual, setEnableVisual] = useState(true);
  const [enableAiSummary, setEnableAiSummary] = useState(false);
  const [precision, setPrecision] = useState<'auto' | 'fine' | 'fast'>('auto');
  const [showAdvancedLocal, setShowAdvancedLocal] = useState(false);

  // Free ASR presets & Vision AI model override
  const [showAsrConfig, setShowAsrConfig] = useState(false);
  const [asrPresetId, setAsrPresetId] = useState<string>('siliconflow-free');
  const [asrBaseUrl, setAsrBaseUrl] = useState('https://api.siliconflow.cn/v1');
  const [asrApiKey, setAsrApiKey] = useState('');
  const [asrModel, setAsrModel] = useState('FunAudioLLM/SenseVoiceSmall');
  const [visionModelOverride, setVisionModelOverride] = useState('');

  // Analysis progress & report
  const [analyzing, setAnalyzing] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [progressPct, setProgressPct] = useState(0);
  const [report, setReport] = useState<VideoDiffReport | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [transcribingEventId, setTranscribingEventId] = useState<string | null>(null);
  const [visionCheckingEventId, setVisionCheckingEventId] = useState<string | null>(null);
  const [generatingAiSummary, setGeneratingAiSummary] = useState(false);

  // Synced Dual Player state
  const videoARef = useRef<HTMLVideoElement | null>(null);
  const videoBRef = useRef<HTMLVideoElement | null>(null);
  const playerSectionRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const danmuInputRef = useRef<HTMLInputElement | null>(null);

  const [isPlayingSync, setIsPlayingSync] = useState(false);
  const [timeA, setTimeA] = useState(0);
  const [timeB, setTimeB] = useState(0);
  const [activeDeltaLabel, setActiveDeltaLabel] = useState<number>(0);

  useEffect(() => {
    void checkVideoAlignCapabilities().then((caps) => {
      setCapabilities(caps);
      if (caps.isLocalhost && caps.ffmpegAvailable) {
        setShowAdvancedLocal(true);
      }
    });
  }, []);

  // Subscribe to Electron built-in web sniffer updates when running in packaged desktop client
  useEffect(() => {
    if (!electronBridge?.isElectron) return;
    let active = true;

    void electronBridge.getSniffedStreams().then((list) => {
      if (active && Array.isArray(list)) {
        setSniffedStreams(list);
      }
    }).catch(() => {});

    void electronBridge.getWebPlayerStatus().then((st) => {
      if (active && st) {
        setSnifferOpen(Boolean(st.open));
        if (st.pageUrl) setSnifferPageUrl(st.pageUrl);
        if (st.pageTitle) setSnifferPageTitle(st.pageTitle);
      }
    }).catch(() => {});

    const unsubStreams = electronBridge.onSniffedStreamsUpdated((list) => {
      if (!active) return;
      setSniffedStreams(Array.isArray(list) ? list : []);
    });

    const unsubState = electronBridge.onSnifferStateChanged((state) => {
      if (!active) return;
      setSnifferOpen(Boolean(state.open));
      if (state.pageUrl !== undefined) setSnifferPageUrl(state.pageUrl);
      if (state.pageTitle !== undefined) setSnifferPageTitle(state.pageTitle);
    });

    return () => {
      active = false;
      unsubStreams?.();
      unsubState?.();
    };
  }, [electronBridge]);

  const slotARef = useRef(slotA);
  const slotBRef = useRef(slotB);
  slotARef.current = slotA;
  slotBRef.current = slotB;
  useEffect(() => {
    return () => {
      if (slotARef.current.objectUrl) URL.revokeObjectURL(slotARef.current.objectUrl);
      if (slotBRef.current.objectUrl) URL.revokeObjectURL(slotBRef.current.objectUrl);
      abortRef.current?.abort();
    };
  }, []);

  const handleSelectAsrPreset = (presetId: string) => {
    setAsrPresetId(presetId);
    const p = ASR_PROVIDER_PRESETS.find((x) => x.id === presetId);
    if (p) {
      setAsrBaseUrl(p.baseUrl);
      setAsrModel(p.model);
    }
  };

  const handleSelectVideo = useCallback(
    async (side: 'A' | 'B', file: File, preserveLinkedDanmu = false) => {
      const setter = side === 'A' ? setSlotA : setSlotB;
      const prevUrl = side === 'A' ? slotARef.current.objectUrl : slotBRef.current.objectUrl;
      if (prevUrl) URL.revokeObjectURL(prevUrl);

      const url = URL.createObjectURL(file);
      const electronPath = (file as File & { path?: string }).path || '';

      setter((prev) => ({
        ...prev,
        file,
        objectUrl: url,
        fileName: file.name,
        fileSizeBytes: file.size,
        durationSec: null,
        localPath: electronPath || prev.localPath,
        videoPlayableError: false,
      }));
      setReport(null);
      setSelectedEventId(null);
      autoMatchedReportRef.current = null;

      if (side === 'B' && !preserveLinkedDanmu) {
        cachedLocalBinsRef.current = null;
        setLinkedMatch(null);
        setOnlineDanmuPayload(null);
        setOnlineDanmuCount(null);
        setOnlineDanmuNetDur(undefined);
        setOnlineCandidates([]);
        setOnlineSelectedAnimeId(undefined);
        setOnlineEpisodes([]);
        setOnlineSelectedEpisodeId(undefined);
        setDanmuMatchError(null);

        if (!isGenericVideoPlaceholderName(file.name)) {
          const parsedB = parseVideoFilename(file.name);
          setDanmuKeyword(parsedB.cleanTitle || '');
          setDanmuEpInput(
            parsedB.episodeNumber !== undefined ? String(parsedB.episodeNumber) : ''
          );
        }
      }

      if (side === 'B') {
        onLocalVideoSelected?.(file);
      }

      const durRes = await readLocalVideoDurationSec(file);
      if (durRes.durationSec && durRes.durationSec > 0) {
        setter((prev) =>
          prev.file === file ? { ...prev, durationSec: durRes.durationSec! } : prev
        );
      }
    },
    [onLocalVideoSelected]
  );

  const handleSelectSubtitle = useCallback(
    async (side: 'A' | 'B', file: File) => {
      try {
        const text = await file.text();
        const lines = parseSubtitleFile(text, file.name);
        if (lines.length === 0) {
          onNotify(`字幕文件 ${file.name} 未解析出有效时间轴对白`, 'error');
          return;
        }
        const setter = side === 'A' ? setSlotA : setSlotB;
        setter((prev) => ({
          ...prev,
          subtitleName: file.name,
          subtitles: lines,
        }));
        onNotify(
          `视频 ${side} 已载入字幕 ${file.name}（${lines.length} 条对白）`,
          'success'
        );
      } catch {
        onNotify('读取字幕文件失败', 'error');
      }
    },
    [onNotify]
  );

  const handleClearSlot = useCallback((side: 'A' | 'B') => {
    const setter = side === 'A' ? setSlotA : setSlotB;
    const prevUrl = side === 'A' ? slotARef.current.objectUrl : slotBRef.current.objectUrl;
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    setter(EMPTY_SLOT);
    setReport(null);
    setSelectedEventId(null);
  }, []);

  const handleSwapSlots = useCallback(() => {
    const a = slotARef.current;
    const b = slotBRef.current;
    setSlotA(b);
    setSlotB(a);
    setReport(null);
    setSelectedEventId(null);
    onNotify('已互换视频 A（基准版）与视频 B（目标版）', 'info');
  }, [onNotify]);

  // Receive handoff from MatchView when duration mismatch triggers version diff
  useEffect(() => {
    if (!handoff || handoff.nonce === lastHandoffNonceRef.current) return;
    lastHandoffNonceRef.current = handoff.nonce;

    setLinkedMatch(handoff);
    setReport(null);
    setSelectedEventId(null);
    setSpotAnchors([]);
    setUrlFallbackHint(null);
    cachedLocalBinsRef.current = null;
    autoMatchedReportRef.current = null;

    if (handoff.netDurationSec && handoff.netDurationSec > 0) {
      setSpotOnlineDurationText(formatDurationClock(handoff.netDurationSec));
    }

    const parsed = parseVideoFilename(handoff.localVideoFileName || handoff.animeTitle || '');
    setDanmuKeyword(handoff.animeTitle || parsed.cleanTitle || '');
    setDanmuEpInput(parsed.episodeNumber !== undefined ? String(parsed.episodeNumber) : '');

    if (handoff.cachedPayload) {
      setOnlineDanmuPayload(handoff.cachedPayload);
      setOnlineDanmuCount(handoff.cachedPayload.items.length);
      setOnlineDanmuNetDur(handoff.netDurationSec ?? handoff.cachedPayload.videoDuration);
    }

    if (handoff.localVideoFile) {
      void handleSelectVideo('B', handoff.localVideoFile, true);
    } else if (handoff.localVideoFileName) {
      setSlotB((prev) => ({
        ...prev,
        fileName: handoff.localVideoFileName,
        durationSec: handoff.localVideoDurationSec ?? prev.durationSec,
      }));
    }

    onNotify(
      `已带入「${handoff.localVideoFileName}」到视频 B${handoff.cachedPayload ? ' 并关联已匹配的网播弹幕' : ''}，请补充网播版 A（或直接用「网页 10 秒听音定位」）`,
      'info'
    );
  }, [handoff, handleSelectVideo, onNotify]);

  const canStart = useMemo(() => {
    const hasA =
      videoAMode === 'url'
        ? Boolean(videoAUrl.trim())
        : videoAMode === 'file'
          ? Boolean(slotA.file || slotA.localPath.trim() || slotA.subtitles.length >= 3)
          : false;
    const hasB = Boolean(slotB.file || slotB.localPath.trim() || slotB.subtitles.length >= 3);
    return hasA && hasB && !analyzing;
  }, [videoAMode, videoAUrl, slotA, slotB, analyzing]);

  const extractOneSide = async (
    label: 'A' | 'B',
    slot: VideoSlotState,
    stepSec: number,
    signal: AbortSignal,
    pctOffset: number,
    pctWeight: number
  ): Promise<VideoMediaFeatures> => {
    const useFfmpeg = Boolean(
      slot.localPath.trim() && capabilities.isLocalhost && capabilities.ffmpegAvailable
    );

    if (useFfmpeg) {
      setProgressText(`本机 FFmpeg 极速提取视频 ${label} 的 4Hz 多频段声纹与中心画面指纹...`);
      setProgressPct(pctOffset + Math.round(pctWeight * 0.25));
      const res = await extractLocalFfmpegFingerprints({
        filePath: slot.localPath.trim(),
        durationSec: slot.durationSec || undefined,
        stepSec,
      });
      if (
        res.ok &&
        ((res.spectralBins && res.spectralBins.length > 0) ||
          (res.frames && res.frames.length > 0))
      ) {
        setProgressPct(pctOffset + pctWeight);
        return {
          durationSec: res.durationSec || slot.durationSec || 0,
          stepSec: res.stepSec || stepSec,
          frames: enableVisual ? res.frames || [] : [],
          spectralBins: enableAudio ? res.spectralBins || [] : [],
          subtitles: slot.subtitles,
          audioMethod: 'ffmpeg',
          sourceMethod: 'ffmpeg',
        };
      }
    }

    if (!slot.file) {
      return {
        durationSec:
          slot.durationSec ||
          (slot.subtitles.length > 0 ? slot.subtitles[slot.subtitles.length - 1].endSec : 0),
        stepSec,
        frames: [],
        spectralBins: [],
        subtitles: slot.subtitles,
        visualError: slot.subtitles.length > 0 ? undefined : `未选择视频 ${label} 文件`,
        sourceMethod: 'subtitle-only',
      };
    }

    let durationSec = slot.durationSec || 0;
    let spectralBins: VideoMediaFeatures['spectralBins'] = [];
    let audioNote: string | undefined;
    let audioMethod: string | undefined;

    // Step 1: Streaming Audio Spectral Extraction (works on 500MB~5GB MP4/TS without OOM!)
    if (enableAudio) {
      if (signal.aborted) throw new Error('分析已取消');
      const audioWeight = enableVisual ? Math.round(pctWeight * 0.55) : pctWeight;
      setProgressText(`正在流式提取视频 ${label} 的 4Hz 8频段声纹（无需转文字，不占大内存）...`);
      const aRes = await extractStreamingAudioSpectralBins(slot.file, {
        signal,
        onProgress: (p, detail) => {
          setProgressPct(pctOffset + Math.round((p / 100) * audioWeight));
          if (detail) setProgressText(`视频 ${label} · ${detail}`);
        },
      });
      if ((!durationSec || durationSec <= 0) && aRes.durationSec && aRes.durationSec > 0) {
        durationSec = aRes.durationSec;
      }
      spectralBins = aRes.bins;
      audioNote = aRes.note;
      audioMethod = aRes.method;
    }

    // Step 2: Center-Cropped Visual Sampling (for black-screen/"第一集" title-card detection & fallback)
    let frames: VideoMediaFeatures['frames'] = [];
    let visualError: string | undefined;
    if (enableVisual) {
      if (signal.aborted) throw new Error('分析已取消');
      const visOffset = enableAudio ? pctOffset + Math.round(pctWeight * 0.55) : pctOffset;
      const visWeight = enableAudio ? pctWeight - Math.round(pctWeight * 0.55) : pctWeight;
      setProgressText(`正在采样视频 ${label} 中心画面指纹（用于黑屏/「第X集」标题卡识别）...`);
      const vRes = await extractBrowserVisualFingerprints(slot.file, {
        stepSec,
        signal,
        onProgress: (p, curSec, totalSec) => {
          setProgressPct(visOffset + Math.round((p / 100) * visWeight));
          setProgressText(
            `视频 ${label} 画面采样 ${p}%（${formatDurationClock(curSec)} / ${formatDurationClock(totalSec)}）`
          );
        },
      });
      if (vRes.durationSec > 0 && durationSec <= 0) durationSec = vRes.durationSec;
      frames = vRes.frames;
      visualError = vRes.error;
    }

    setProgressPct(pctOffset + pctWeight);
    return {
      durationSec,
      stepSec,
      frames,
      spectralBins,
      subtitles: slot.subtitles,
      visualError,
      audioNote,
      audioMethod,
      sourceMethod: 'browser',
    };
  };

  const handleOpenBuiltinSniffer = async (targetUrl?: string) => {
    if (!electronBridge?.isElectron) {
      onNotify('内置网播嗅探窗口仅在打包后的本地桌面客户端中可用，网页预览请使用「网页听音定位」', 'info');
      return;
    }
    const urlToOpen = (targetUrl || videoAUrl.trim() || 'https://v.qq.com').trim();
    try {
      const res = await electronBridge.openWebSniffer({ url: urlToOpen });
      if (res.ok) {
        setSnifferOpen(true);
        if (res.pageUrl) setSnifferPageUrl(res.pageUrl);
        if (res.pageTitle) setSnifferPageTitle(res.pageTitle);
        onNotify('已打开内置网播窗口：请登录 VIP（登录态自动保存）并播放目标剧集，下方将实时捕获音视频流', 'info');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '打开内置网播窗口失败', 'error');
    }
  };

  const handleCloseBuiltinSniffer = async () => {
    if (!electronBridge?.isElectron) return;
    await electronBridge.closeWebSniffer().catch(() => {});
    setSnifferOpen(false);
  };

  const handleClearSniffedStreams = async () => {
    if (!electronBridge?.isElectron) return;
    await electronBridge.clearSniffedStreams().catch(() => {});
    setSniffedStreams([]);
    setSelectedSniffedStream(null);
  };

  const handleSyncSnifferTime = async () => {
    if (!electronBridge?.isElectron) return;
    const st = await electronBridge.getWebPlayerStatus().catch(() => null);
    if (!st || !st.open) {
      onNotify('请先打开内置网播窗口并播放视频', 'info');
      return;
    }
    if (!st.found || st.currentTime <= 0) {
      onNotify('尚未检测到正在播放的正片播放器，请先在内置窗口点击播放', 'info');
      return;
    }
    setSpotOnlineTimeText(formatDurationClock(Math.round(st.currentTime)));
    if (st.duration && st.duration > 60) {
      setSpotOnlineDurationText(formatDurationClock(Math.round(st.duration)));
    }
    onNotify(
      `已同步网播当前时刻 ${formatDurationClock(Math.round(st.currentTime))}${st.duration > 60 ? ` / 总长 ${formatDurationClock(Math.round(st.duration))}` : ''}`,
      'success'
    );
  };

  const handleRunAnalysis = async (overrideStream?: { url: string; stream?: SniffedMediaStream }) => {
    const isUrlRun = Boolean(overrideStream) || videoAMode === 'url';
    const effectiveUrl = (overrideStream?.url || videoAUrl).trim();
    const effectiveStream = overrideStream?.stream ?? (overrideStream ? null : selectedSniffedStream);

    if (!overrideStream && !canStart) return;
    if (overrideStream && (!slotB.file && !slotB.localPath.trim() && slotB.subtitles.length < 3)) {
      onNotify('请先在右侧「视频 B」拖入或选择本地目标视频', 'error');
      return;
    }
    if (
      !isUrlRun &&
      !enableAudio &&
      !enableVisual &&
      slotA.subtitles.length === 0 &&
      slotB.subtitles.length === 0
    ) {
      onNotify('请至少启用「直接声纹比对」「画面指纹」或载入外挂字幕中的一项', 'error');
      return;
    }

    if (overrideStream) {
      setVideoAMode('url');
      setVideoAUrl(effectiveUrl);
      if (overrideStream.stream) setSelectedSniffedStream(overrideStream.stream);
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setAnalyzing(true);
    setUrlFallbackHint(null);
    setProgressPct(2);
    setProgressText(
      isUrlRun
        ? effectiveStream
          ? '正在携带嗅探到的 Cookie/Referer，使用内置 FFmpeg 极速提取网播流 4Hz 声纹...'
          : '正在解析网播链接（内置 B站解析 / 内置 FFmpeg）并提取 4Hz 多频段声纹...'
        : '准备流式解析两版视频音画特征...'
    );
    setReport(null);
    setSelectedEventId(null);

    try {
      const estDurA = slotA.durationSec || 0;
      const estDurB = slotB.durationSec || 0;
      const stepSec =
        precision === 'fine'
          ? 2
          : precision === 'fast'
            ? 5
            : chooseAutoStepSec(estDurA, estDurB);

      let featA: VideoMediaFeatures;
      if (isUrlRun) {
        setProgressPct(10);
        const customHeaders: OnlineUrlExtractHeaders | undefined = effectiveStream
          ? {
              referer: effectiveStream.referer || undefined,
              origin: effectiveStream.origin || undefined,
              cookie: effectiveStream.cookie || undefined,
              userAgent: effectiveStream.userAgent || undefined,
            }
          : urlReferer.trim() || urlCookie.trim()
            ? {
                referer: urlReferer.trim() || undefined,
                cookie: urlCookie.trim() || undefined,
              }
            : undefined;

        const urlRes = await extractOnlineUrlSpectralFingerprints(effectiveUrl, {
          signal: controller.signal,
          headers: customHeaders,
          isSniffedStream: Boolean(effectiveStream),
        });
        if (!urlRes.ok || !urlRes.spectralBins || urlRes.spectralBins.length === 0) {
          if (urlRes.code === 'DRM_OR_WEBPAGE_UNSUPPORTED') {
            setUrlFallbackHint(
              urlRes.error ||
                (isElectronDesktop
                  ? '该流受平台 DRM 加密保护，内置 FFmpeg 无法直接解密。请点击下方「加密流自动 5 点听音对齐」，程序将自动控制内置窗口完成 5 处声纹定位！'
                  : '该网播页面受 DRM 加密保护，服务器无法直接下载流。请直接使用「网页听音定位」，无需下载即可 100% 精准比对！')
            );
          }
          throw new Error(urlRes.error || '无法从该链接提取音频声纹');
        }
        setProgressPct(42);
        featA = {
          durationSec: urlRes.durationSec || 0,
          stepSec,
          frames: [],
          spectralBins: urlRes.spectralBins,
          subtitles: slotA.subtitles,
          audioMethod: urlRes.resolvedVia || 'bundled-ffmpeg',
          sourceMethod: 'ffmpeg',
        };
      } else {
        featA = await extractOneSide('A', slotA, stepSec, controller.signal, 4, 38);
      }
      if (controller.signal.aborted) throw new Error('分析已取消');

      const featB = await extractOneSide('B', slotB, stepSec, controller.signal, 42, 38);
      if (controller.signal.aborted) throw new Error('分析已取消');

      setProgressText('正在执行 4Hz 多频段直接声纹分段动态规划对齐 + 黑屏/标题卡识别...');
      setProgressPct(84);

      const diffReport = computeVideoVersionDiff(featA, featB);

      // Capture real side-by-side frame thumbnails at every detected diff event boundary!
      if (diffReport.diffEvents.length > 0) {
        setProgressText(`已定位 ${diffReport.diffEvents.length} 处差异点，正在截取双端对比画面帧...`);
        setProgressPct(90);

        const timesA = diffReport.diffEvents.map((e) =>
          Math.max(0.5, Math.min(diffReport.durationA - 0.5, (e.aStart + e.aEnd) / 2))
        );
        const timesB = diffReport.diffEvents.map((e) =>
          Math.max(0.5, Math.min(diffReport.durationB - 0.5, (e.bStart + e.bEnd) / 2))
        );

        const useFfmpegA = Boolean(
          slotA.localPath.trim() && capabilities.isLocalhost && capabilities.ffmpegAvailable
        );
        const useFfmpegB = Boolean(
          slotB.localPath.trim() && capabilities.isLocalhost && capabilities.ffmpegAvailable
        );

        const thumbsA = new Map<number, string>();
        const thumbsB = new Map<number, string>();

        if (slotA.file && !useFfmpegA) {
          const mapA = await captureBrowserVideoThumbnails(slotA.file, timesA);
          mapA.forEach((v, k) => thumbsA.set(k, v));
        } else if (useFfmpegA) {
          for (const t of timesA.slice(0, 8)) {
            const url = await fetchLocalFfmpegFrameThumb(slotA.localPath.trim(), t);
            if (url) thumbsA.set(Math.round(t * 10) / 10, url);
          }
        }

        if (slotB.file && !useFfmpegB) {
          const mapB = await captureBrowserVideoThumbnails(slotB.file, timesB);
          mapB.forEach((v, k) => thumbsB.set(k, v));
        } else if (useFfmpegB) {
          for (const t of timesB.slice(0, 8)) {
            const url = await fetchLocalFfmpegFrameThumb(slotB.localPath.trim(), t);
            if (url) thumbsB.set(Math.round(t * 10) / 10, url);
          }
        }

        diffReport.diffEvents = diffReport.diffEvents.map((ev, idx) => {
          const keyA = Math.round(timesA[idx] * 10) / 10;
          const keyB = Math.round(timesB[idx] * 10) / 10;
          return {
            ...ev,
            aThumb: thumbsA.get(keyA),
            bThumb: thumbsB.get(keyB),
          };
        });
      }

      if (enableAiSummary && settings.aiConfig.mode !== 'rules-only') {
        setProgressText('正在调用 AI 生成版本差异运营结论...');
        setProgressPct(95);
        try {
          const sumRes = await summarizeVideoDiffWithAi({
            report: diffReport,
            nameA: slotA.fileName || slotA.localPath || '视频 A',
            nameB: slotB.fileName || slotB.localPath || '视频 B',
            aiConfig: settings.aiConfig,
          });
          diffReport.aiSummary = sumRes.text;
          diffReport.aiSummaryUsage = sumRes.usage;
        } catch (aiErr) {
          diffReport.warnings.push(
            `AI 汇总未完成：${aiErr instanceof Error ? aiErr.message : '请求失败'}`
          );
        }
      }

      setProgressPct(100);
      setReport(diffReport);
      setActiveDeltaLabel(diffReport.recommendedAlignConfig.headOffsetSec || 0);
      if (diffReport.diffEvents.length > 0) {
        setSelectedEventId(diffReport.diffEvents[0].id);
      }

      onNotify(
        `比对完成：${diffReport.verdictTitle}`,
        diffReport.verdict === 'different_version' ? 'info' : 'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '视频比对失败';
      if (msg !== '分析已取消') {
        onNotify(msg, 'error');
      } else {
        onNotify('已取消视频比对分析', 'info');
      }
    } finally {
      setAnalyzing(false);
      setProgressText('');
      abortRef.current = null;
    }
  };

  const handleCancelAnalysis = () => {
    abortRef.current?.abort();
  };

  const seekBothPlayers = useCallback((tA: number, tB: number, deltaHint?: number) => {
    const clampedA = Math.max(0, tA);
    const clampedB = Math.max(0, tB);
    if (videoARef.current) {
      videoARef.current.currentTime = clampedA;
      setTimeA(clampedA);
    }
    if (videoBRef.current) {
      videoBRef.current.currentTime = clampedB;
      setTimeB(clampedB);
    }
    if (typeof deltaHint === 'number' && Number.isFinite(deltaHint)) {
      setActiveDeltaLabel(deltaHint);
    } else {
      setActiveDeltaLabel(Math.round((clampedB - clampedA) * 10) / 10);
    }
  }, []);

  const handleToggleSyncPlay = useCallback(() => {
    const vA = videoARef.current;
    const vB = videoBRef.current;
    if (!vA && !vB) return;
    if (isPlayingSync) {
      vA?.pause();
      vB?.pause();
      setIsPlayingSync(false);
    } else {
      void vA?.play().catch(() => {});
      void vB?.play().catch(() => {});
      setIsPlayingSync(true);
    }
  }, [isPlayingSync]);

  const handleJumpEvent = useCallback(
    (ev: DiffEvent) => {
      setSelectedEventId(ev.id);
      seekBothPlayers(ev.aStart, ev.bStart, Math.round((ev.bStart - ev.aStart) * 10) / 10);
      playerSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    [seekBothPlayers]
  );

  const handleJumpMatchedSegment = useCallback(
    (seg: MatchedSegment) => {
      setSelectedEventId(null);
      seekBothPlayers(seg.aStart, seg.bStart, seg.deltaSec);
      playerSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    [seekBothPlayers]
  );

  const handleNudgeBoth = useCallback((delta: number) => {
    if (videoARef.current) {
      const nextA = Math.max(0, videoARef.current.currentTime + delta);
      videoARef.current.currentTime = nextA;
      setTimeA(nextA);
    }
    if (videoBRef.current) {
      const nextB = Math.max(0, videoBRef.current.currentTime + delta);
      videoBRef.current.currentTime = nextB;
      setTimeB(nextB);
    }
  }, []);

  // Targeted streaming-sliced ASR on a single diff event (works on 5GB MP4s!)
  const handleTranscribeEvent = async (ev: DiffEvent) => {
    if (!report || transcribingEventId) return;
    setTranscribingEventId(ev.id);
    try {
      const res = await transcribeDiffEventClips({
        event: ev,
        fileA: slotA.file,
        fileB: slotB.file,
        localPathA: slotA.localPath,
        localPathB: slotB.localPath,
        ffmpegAvailable: capabilities.isLocalhost && capabilities.ffmpegAvailable,
        aiConfig: settings.aiConfig,
        asrOverride:
          asrPresetId !== 'current-ai' || asrBaseUrl.trim() || asrApiKey.trim()
            ? {
                baseUrl: asrBaseUrl.trim() || undefined,
                apiKey: asrApiKey.trim() || undefined,
                model: asrModel.trim() || undefined,
              }
            : undefined,
      });

      if (!res.aTranscript && !res.bTranscript) {
        setShowAsrConfig(true);
        onNotify(
          res.errors[0] ||
            '语音转文字接口调用未成功：可在上方选择「硅基流动免费 SenseVoiceSmall」并填入免费 API Key，或直接点「AI 看图判别」',
          'error'
        );
        return;
      }

      setReport((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          usedModalities: { ...prev.usedModalities, text: true },
          diffEvents: prev.diffEvents.map((item) =>
            item.id === ev.id
              ? {
                  ...item,
                  aTranscript: res.aTranscript ?? item.aTranscript,
                  bTranscript: res.bTranscript ?? item.bTranscript,
                  modalSupport: item.modalSupport.includes('text')
                    ? item.modalSupport
                    : [...item.modalSupport, 'text'],
                }
              : item
          ),
        };
      });

      if (res.errors.length > 0) {
        onNotify(`已完成部分语音转文字核验（提示：${res.errors[0]}）`, 'info');
      } else {
        onNotify('已完成该差异点双端流式切片语音转文字核验', 'success');
      }
    } finally {
      setTranscribingEventId(null);
    }
  };

  // Multimodal Vision AI inspection (TeleAI Xing-VL / Qwen-VL / Doubao-Vision / OpenAI)
  const handleVisionInspectEvent = async (ev: DiffEvent) => {
    if (!report || visionCheckingEventId) return;
    if (settings.aiConfig.mode === 'rules-only') {
      onNotify('当前 AI 模式为「仅规则」，请先在「设置与优先级」配置大模型接口', 'error');
      return;
    }
    setVisionCheckingEventId(ev.id);
    try {
      const visionRes = await analyzeDiffEventWithVisionAi({
        event: ev,
        aiConfig: settings.aiConfig,
        visionModelOverride: visionModelOverride.trim() || undefined,
      });
      setReport((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          diffEvents: prev.diffEvents.map((item) =>
            item.id === ev.id
              ? { ...item, visionAnalysis: visionRes.text, visionUsage: visionRes.usage }
              : item
          ),
        };
      });
      onNotify(
        `AI 看图判别完成（${visionRes.usage.totalTokens.toLocaleString()} Tokens · ${formatYuanCost(visionRes.usage.estimatedCostYuan)}）`,
        'success'
      );
    } catch (err) {
      setShowAsrConfig(true);
      onNotify(
        err instanceof Error
          ? err.message
          : '视觉判别失败，请在上方填写支持图片输入的多模态模型名（如星辰多模态 / Qwen-VL）',
        'error'
      );
    } finally {
      setVisionCheckingEventId(null);
    }
  };

  const handleGenerateAiSummaryOnDemand = async () => {
    if (!report || generatingAiSummary) return;
    if (settings.aiConfig.mode === 'rules-only') {
      onNotify('当前 AI 模式为「仅规则」，请先在设置中配置大模型接口', 'error');
      return;
    }
    setGeneratingAiSummary(true);
    try {
      const sumRes = await summarizeVideoDiffWithAi({
        report,
        nameA: slotA.fileName || slotA.localPath || '视频 A',
        nameB: slotB.fileName || slotB.localPath || '视频 B',
        aiConfig: settings.aiConfig,
      });
      setReport((prev) =>
        prev ? { ...prev, aiSummary: sumRes.text, aiSummaryUsage: sumRes.usage } : prev
      );
      onNotify(
        `AI 版本差异总结已生成（${sumRes.usage.totalTokens.toLocaleString()} Tokens · ${formatYuanCost(sumRes.usage.estimatedCostYuan)}）`,
        'success'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'AI 总结生成失败', 'error');
    } finally {
      setGeneratingAiSummary(false);
    }
  };

  const handleCopyReportText = async () => {
    if (!report) return;
    const lines = [
      `【DanmuBox 双视频版本差异比对报告】`,
      `主对齐引擎：${report.primaryBackbone === 'audio-spectral' ? '4Hz 8频段直接声纹比对（无需转文字）' : report.primaryBackbone}`,
      `视频 A（基准版）：${slotA.fileName || slotA.localPath || '未命名'} (${formatDurationClock(report.durationA)})`,
      `视频 B（目标版）：${slotB.fileName || slotB.localPath || '未命名'} (${formatDurationClock(report.durationB)})`,
      `总时长差：${formatDeltaSec(report.deltaTotalSec)} | 重合率：A ${Math.round(report.matchCoverageA * 100)}% / B ${Math.round(report.matchCoverageB * 100)}%`,
      `结论：${report.verdictTitle}`,
      report.verdictSummary,
      ``,
      `对齐正片段（${report.matchedSegments.length} 段）：`,
      ...report.matchedSegments.map(
        (s, idx) =>
          `  段#${idx + 1}: A ${formatDurationClock(s.aStart)}~${formatDurationClock(s.aEnd)} ↔ B ${formatDurationClock(s.bStart)}~${formatDurationClock(s.bEnd)} (Δt ${formatDeltaSec(s.deltaSec)})`
      ),
      ``,
      `差异点清单（${report.diffEvents.length} 处）：`,
      ...(report.diffEvents.length === 0
        ? ['  无明显差异点']
        : report.diffEvents.map(
            (e, idx) =>
              `  ${idx + 1}. ${e.title} | A ${formatDurationClock(e.aStart)}~${formatDurationClock(e.aEnd)} vs B ${formatDurationClock(e.bStart)}~${formatDurationClock(e.bEnd)} (Δt ${formatDeltaSec(e.deltaImpactSec)})`
          )),
      ``,
      `推荐校时参数（TimelineAlignConfig）：`,
      JSON.stringify(report.recommendedAlignConfig, null, 2),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      onNotify('已复制差异报告与校时参数 JSON 到剪贴板', 'success');
    } catch {
      onNotify('复制失败，请检查浏览器剪贴板权限', 'error');
    }
  };

  const handleApplyToDanmuFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !report) return;

    try {
      const rawText = await file.text();
      const parsed = parseDanmuText(rawText);
      if (parsed.items.length === 0) {
        onNotify(`文件 ${file.name} 中未解析出有效弹幕`, 'error');
        return;
      }

      const alignCfg: TimelineAlignConfig = {
        ...report.recommendedAlignConfig,
        iptvDurationSec:
          report.durationB > 0
            ? Math.round(report.durationB)
            : report.recommendedAlignConfig.iptvDurationSec,
        segments: report.recommendedAlignConfig.segments.map((s) => ({ ...s })),
      };
      // Preview alignment stats for notification only — pass raw un-aligned items + alignConfig
      // to CleanerView so alignment is applied EXACTLY ONCE (never double-shifted!)
      const previewAligned = applyTimelineAlignment(
        parsed.items,
        alignCfg,
        report.durationA > 0 ? report.durationA : parsed.videoDuration
      );

      const cleanStem = file.name.replace(/\.(json|xml|ass)$/i, '');
      const inferredFormat = parsed.iptvMeta
        ? 'iptv-raw-v1'
        : file.name.toLowerCase().endsWith('.xml')
          ? 'xml'
          : file.name.toLowerCase().endsWith('.ass')
            ? 'ass'
            : 'json';
      const payload: DanmuInspectionPayload = {
        title: parsed.iptvMeta?.title || cleanStem,
        subtitle: parsed.iptvMeta?.episode || `已按视频差异自动校时 (${formatDeltaSec(alignCfg.headOffsetSec)})`,
        sourceLabel: parsed.iptvMeta?.source || '双视频声纹比对校时',
        videoDuration: report.durationA > 0 ? Math.round(report.durationA) : parsed.videoDuration,
        iptvDurationSec: report.durationB > 0 ? Math.round(report.durationB) : undefined,
        alignConfig: alignCfg,
        alignSummary: previewAligned.summary,
        rawText,
        rawFormat: inferredFormat,
        items: parsed.items,
        iptvMeta: parsed.iptvMeta,
        localVideoFile: slotB.file || undefined,
        localVideoFileName: slotB.fileName || undefined,
      };

      onSendToCleaner(payload, true);
      onNotify(
        `已带入 ${file.name} 与差异校时规则（预计 ${parsed.items.length} → ${previewAligned.items.length} 条，目标片长 ${formatDurationClock(report.durationB)}）并自动开始清洗`,
        'success'
      );
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : '弹幕文件解析或校时失败',
        'error'
      );
    }
  };

  // ============================================================
  // Live 10-Second Web-Tab Audio Spot-Match (Works on ANY DRM VIP Webpage!)
  // ============================================================
  const ensureLocalVideoBSpectralTrack = async (): Promise<{
    durationSec: number;
    bins: AudioSpectralBin[];
  }> => {
    const slotKey = slotB.localPath.trim()
      ? `path:${slotB.localPath.trim()}`
      : slotB.file
        ? `file:${slotB.file.name}:${slotB.file.size}:${slotB.file.lastModified}`
        : '';
    if (!slotKey) {
      throw new Error('请先在右侧「视频 B」选择你的本地 IPTV 视频文件');
    }
    if (
      cachedLocalBinsRef.current &&
      cachedLocalBinsRef.current.key === slotKey &&
      cachedLocalBinsRef.current.bins.length > 0
    ) {
      return {
        durationSec: cachedLocalBinsRef.current.durationSec,
        bins: cachedLocalBinsRef.current.bins,
      };
    }

    const useFfmpeg = Boolean(
      slotB.localPath.trim() && capabilities.isLocalhost && capabilities.ffmpegAvailable
    );
    if (useFfmpeg) {
      setSpotStatusText('首次定位：正在用本机 FFmpeg 提取本地视频 B 全片 4Hz 声纹...');
      const res = await extractLocalFfmpegFingerprints({
        filePath: slotB.localPath.trim(),
        durationSec: slotB.durationSec || undefined,
        stepSec: 5,
      });
      if (res.ok && res.spectralBins && res.spectralBins.length > 0) {
        const dur = res.durationSec || slotB.durationSec || 0;
        cachedLocalBinsRef.current = { key: slotKey, durationSec: dur, bins: res.spectralBins };
        return { durationSec: dur, bins: res.spectralBins };
      }
    }

    if (!slotB.file) {
      throw new Error('请先选择本地视频 B 文件');
    }
    setSpotStatusText('首次定位：正在流式提取本地视频 B 的 4Hz 声纹（后续采样可秒级复用）...');
    const aRes = await extractStreamingAudioSpectralBins(slotB.file, {
      onProgress: (p, detail) => {
        setSpotStatusText(`提取本地视频 B 声纹 ${p}%${detail ? ` · ${detail}` : ''}`);
      },
    });
    if (!aRes.bins || aRes.bins.length < 16) {
      throw new Error(
        aRes.note || '未能从本地视频 B 提取声纹，若是杜比 AC-3 / MKV 可开启右上角「本机 FFmpeg 路径」'
      );
    }
    const dur = slotB.durationSec || aRes.durationSec || Math.round(aRes.bins.length * 0.25);
    cachedLocalBinsRef.current = { key: slotKey, durationSec: dur, bins: aRes.bins };
    return { durationSec: dur, bins: aRes.bins };
  };

  const handleCaptureWebTabAnchor = async () => {
    if (spotCapturing || autoMultiRunning) return;
    if (!slotB.file && !slotB.localPath.trim()) {
      onNotify('请先在右侧「视频 B」拖入或选择本地视频文件', 'error');
      return;
    }

    let parsedOnlineTime = parseDurationToSeconds(spotOnlineTimeText);
    let usingBuiltinSniffer = false;

    if (electronBridge?.isElectron && snifferOpen) {
      const st = await electronBridge.getWebPlayerStatus().catch(() => null);
      if (st?.open && st.found && st.currentTime > 0) {
        usingBuiltinSniffer = true;
        parsedOnlineTime = Math.round(st.currentTime * 10) / 10;
        setSpotOnlineTimeText(formatDurationClock(Math.round(st.currentTime)));
        if (st.duration > 60) {
          setSpotOnlineDurationText(formatDurationClock(Math.round(st.duration)));
        }
      }
    }

    if (parsedOnlineTime === null || parsedOnlineTime < 0) {
      onNotify('请先输入网播网页当前播放时间（如 02:00 或 120）', 'error');
      return;
    }

    setSpotCapturing(true);
    setSpotCountdownSec(null);
    try {
      const localTrack = await ensureLocalVideoBSpectralTrack();
      let snippetBins: AudioSpectralBin[] = [];
      let actualDurSec = 0;

      // Path A (Preferred in Electron): Direct digital PCM capture from built-in window's <video>.captureStream()
      // Requires ZERO macOS Screen Recording permissions, works even when speakers are muted!
      let capturedInPage = false;
      if (usingBuiltinSniffer && electronBridge?.isElectron && electronBridge.captureWebVideoAudio) {
        setSpotStatusText('正在直采内置播放器数字音轨（8 秒，免录屏权限、不受静音影响）...');
        const inPage = await electronBridge.captureWebVideoAudio({
          durationSec: 8,
          waitForSoundMaxSec: 8,
        });
        if (inPage?.ok && Array.isArray(inPage.bins) && inPage.bins.length >= 16) {
          snippetBins = inPage.bins;
          actualDurSec = inPage.actualDurSec || Math.round(inPage.bins.length * 0.25 * 10) / 10;
          if (typeof inPage.startVideoTimeSec === 'number' && inPage.startVideoTimeSec > 0) {
            parsedOnlineTime = Math.round(inPage.startVideoTimeSec * 10) / 10;
            setSpotOnlineTimeText(formatDurationClock(Math.round(parsedOnlineTime)));
          }
          capturedInPage = true;
        } else if (inPage?.reason === 'drm_or_silent') {
          setSpotStatusText('检测到平台硬件 DRM 加密音轨，正在切换至系统音频回环内录（10 秒）...');
        }
      }

      // Path B (Fallback for Browser tab OR Hardware Widevine/FairPlay DRM): Display Audio Loopback
      if (!capturedInPage) {
        if (usingBuiltinSniffer && electronBridge?.isElectron) {
          await electronBridge.prepareAutoAudioCapture();
          setSpotStatusText('正在直连内置网播窗口内录 10 秒声音（免弹窗，请保持播放）...');
        } else {
          setSpotStatusText(
            '请在弹窗中选择正在播放网播视频的「浏览器标签页」，并务必勾选左下角「同时分享标签页音频」...'
          );
        }
        try {
          const cap = await captureWebTabAudioSnippet(10, (secLeft) => {
            setSpotCountdownSec(secLeft);
            setSpotStatusText(
              `${usingBuiltinSniffer ? '正在内录内置网播窗口声音' : '正在采集网播标签页声音'}（剩余 ${secLeft} 秒，请保持网页正常播放）...`
            );
          });
          snippetBins = cap.bins;
          actualDurSec = cap.actualDurSec;
        } catch (capErr) {
          const rawMsg = capErr instanceof Error ? capErr.message : '网页听音采集失败';
          if (
            electronBridge?.isElectron &&
            electronBridge.platform === 'darwin' &&
            /静音|音轨|声音/.test(rawMsg)
          ) {
            throw new Error(
              `${rawMsg}（macOS 硬件 DRM 音频回环需在「系统设置 → 隐私与安全性 → 录屏与系统录音」勾选 DanmuBox 后重启）`
            );
          }
          throw capErr;
        }
      }

      setSpotCountdownSec(null);
      setSpotStatusText('正在与本地视频 B 全片 4Hz 声纹进行毫秒级比对定位...');
      const match = matchAudioSnippetAgainstTrack(snippetBins, localTrack.bins);
      if (!match) {
        onNotify(
          '未在本地视频 B 中找到高度吻合的声音片段：请确认两版属于同一集、网播未静音且避开片头广告',
          'error'
        );
        return;
      }

      const deltaSec = Math.round((match.matchedTimeSec - parsedOnlineTime) * 10) / 10;
      const newAnchor: WebTabSpotAnchor = {
        id: `anc-${Date.now().toString(36)}`,
        onlineTimeSec: parsedOnlineTime,
        matchedLocalTimeSec: match.matchedTimeSec,
        deltaSec,
        confidence: match.confidence,
        durationCapturedSec: actualDurSec,
      };

      const nextAnchors = [...spotAnchors, newAnchor].sort(
        (a, b) => a.onlineTimeSec - b.onlineTimeSec
      );
      setSpotAnchors(nextAnchors);

      const durA =
        parseDurationToSeconds(spotOnlineDurationText) ||
        linkedMatch?.netDurationSec ||
        onlineDanmuNetDur ||
        0;
      const synthesized = buildDiffReportFromSpotAnchors({
        anchors: nextAnchors,
        durationA: durA,
        durationB: localTrack.durationSec,
      });
      setReport(synthesized);
      setActiveDeltaLabel(synthesized.recommendedAlignConfig.headOffsetSec || 0);
      if (synthesized.diffEvents.length > 0) {
        setSelectedEventId(synthesized.diffEvents[0].id);
      }

      onNotify(
        `听音定位成功！网页 ${formatDurationClock(parsedOnlineTime)} → 本地 ${formatDurationClock(match.matchedTimeSec)}（Δt ${formatDeltaSec(deltaSec)}，置信度 ${Math.round(match.confidence * 100)}%）`,
        'success'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '网页听音采集失败', 'error');
    } finally {
      setSpotCapturing(false);
      setSpotCountdownSec(null);
      setSpotStatusText('');
    }
  };

  const handleStopAutoMultiPoint = () => {
    autoMultiAbortRef.current = true;
    setSpotStatusText('正在停止自动多点听音对齐...');
  };

  const handleAutoMultiPointCapture = async () => {
    if (!electronBridge?.isElectron) {
      onNotify('自动多点听音对齐需要在打包后的本地桌面客户端中运行', 'info');
      return;
    }
    if (spotCapturing || autoMultiRunning) return;
    if (!slotB.file && !slotB.localPath.trim()) {
      onNotify('请先在右侧「视频 B」拖入或选择本地视频文件', 'error');
      return;
    }

    const st = await electronBridge.getWebPlayerStatus().catch(() => null);
    if (!st || !st.open) {
      onNotify('请先点击「打开内置网播窗口」，登录并播放目标剧集正片（跳过片头广告）', 'info');
      return;
    }
    if (!st.found || !Number.isFinite(st.duration) || st.duration < 90) {
      onNotify('未检测到正在播放的正片播放器（可能仍在广告中），请等待正片开始后再点自动对齐', 'error');
      return;
    }

    setVideoAMode('webtab');
    setUrlFallbackHint(null);
    setAutoMultiRunning(true);
    setSpotCapturing(true);
    autoMultiAbortRef.current = false;

    let audioStream: MediaStream | null = null;
    try {
      const localTrack = await ensureLocalVideoBSpectralTrack();
      const totalDurA = Math.round(st.duration);
      setSpotOnlineDurationText(formatDurationClock(totalDurA));

      // Compute 5 well-spaced sample points avoiding pre-roll ads and end credits
      const ratios = [0.12, 0.30, 0.50, 0.70, 0.88];
      const targets = ratios.map((r) =>
        Math.round(Math.max(75, Math.min(totalDurA - 45, totalDurA * r)))
      );
      const uniqueTargets = Array.from(new Set(targets)).sort((a, b) => a - b);

      // Dual-path capture strategy:
      // 1) Prefer direct in-page `<video>.captureStream()` (zero macOS Screen Recording permissions!)
      // 2) Only fall back to OS loopback `openDisplayAudioStream()` if stream is hardware EME/DRM
      let useLoopbackFallback = !electronBridge.captureWebVideoAudio;
      let loopbackPermHint = false;

      const ensureLoopbackStream = async () => {
        if (audioStream) return audioStream;
        setSpotStatusText('正在连接内置网播窗口系统音频回环通道（硬件 DRM 兼容模式）...');
        await electronBridge.prepareAutoAudioCapture();
        audioStream = await openDisplayAudioStream();
        return audioStream;
      };

      if (useLoopbackFallback) {
        await ensureLoopbackStream();
      }

      const waitForPlayerAdvancing = async (
        pointIdx: number,
        totalPts: number,
        targetSec: number,
        maxWaitMs = 16000
      ): Promise<number | null> => {
        const deadline = Date.now() + maxWaitMs;
        let baselineTime: number | null = null;
        let nudgedPlay = false;

        while (Date.now() < deadline) {
          if (autoMultiAbortRef.current) return null;
          await new Promise((r) => setTimeout(r, 380));
          if (autoMultiAbortRef.current) return null;

          const cur = await electronBridge.getWebPlayerStatus().catch(() => null);
          if (!cur || !cur.open || !cur.found) continue;

          if (cur.paused && !nudgedPlay) {
            nudgedPlay = true;
            await electronBridge.controlWebPlayer({ type: 'play' }).catch(() => {});
            continue;
          }

          const ready = (cur.readyState ?? 0) >= 3;
          const nearTarget = Math.abs(cur.currentTime - targetSec) <= 35;

          if (ready && !cur.paused && nearTarget) {
            if (baselineTime === null) {
              baselineTime = cur.currentTime;
            } else if (cur.currentTime - baselineTime >= 0.35) {
              // Confirmed: player finished buffering and playback clock is genuinely advancing!
              return Math.round(cur.currentTime * 10) / 10;
            }
          }

          const elapsedSec = Math.round((maxWaitMs - (deadline - Date.now())) / 1000);
          setSpotStatusText(
            `[自动 ${pointIdx + 1}/${totalPts}] 等待网播 ${formatDurationClock(targetSec)} 加载缓冲完成（已等 ${elapsedSec}s，缓冲完成才会开始倒计时）...`
          );
        }
        return null;
      };

      const collectedAnchors: WebTabSpotAnchor[] = [];
      let skippedPoints = 0;

      for (let i = 0; i < uniqueTargets.length; i++) {
        if (autoMultiAbortRef.current) break;
        const targetSec = uniqueTargets[i];
        setSpotStatusText(
          `[自动 ${i + 1}/${uniqueTargets.length}] 正在跳转至网播 ${formatDurationClock(targetSec)} 并等待加载完成...`
        );
        await electronBridge.controlWebPlayer({ type: 'seek', timeSec: targetSec });

        const readyOnlineSec = await waitForPlayerAdvancing(i, uniqueTargets.length, targetSec, 16000);
        if (autoMultiAbortRef.current) break;
        if (readyOnlineSec === null) {
          skippedPoints++;
          continue;
        }

        let actualOnlineSec = readyOnlineSec;
        setSpotOnlineTimeText(formatDurationClock(Math.round(actualOnlineSec)));

        try {
          let snippetBins: AudioSpectralBin[] = [];
          let actualDurSec = 0;

          if (!useLoopbackFallback && electronBridge.captureWebVideoAudio) {
            setSpotStatusText(
              `[自动 ${i + 1}/${uniqueTargets.length}] 正在直采播放器数字音轨 ${formatDurationClock(Math.round(actualOnlineSec))}（7 秒，免录屏权限）...`
            );
            const inPage = await electronBridge.captureWebVideoAudio({
              durationSec: 7,
              waitForSoundMaxSec: 9,
            });
            if (autoMultiAbortRef.current) break;

            if (inPage?.ok && Array.isArray(inPage.bins) && inPage.bins.length >= 16) {
              snippetBins = inPage.bins;
              actualDurSec = inPage.actualDurSec || Math.round(inPage.bins.length * 0.25 * 10) / 10;
              if (typeof inPage.startVideoTimeSec === 'number' && inPage.startVideoTimeSec > 0) {
                actualOnlineSec = Math.round(inPage.startVideoTimeSec * 10) / 10;
                setSpotOnlineTimeText(formatDurationClock(Math.round(actualOnlineSec)));
              }
            } else if (
              inPage?.reason === 'drm_or_silent' ||
              inPage?.reason === 'unsupported' ||
              inPage?.reason === 'no_audio_track'
            ) {
              // Permanently switch to OS loopback for this DRM session and immediately retry this point
              useLoopbackFallback = true;
              await ensureLoopbackStream();
            } else {
              throw new Error(inPage?.error || '该点位直采静音或超时');
            }
          }

          if (useLoopbackFallback && snippetBins.length === 0) {
            const streamToUse = await ensureLoopbackStream();
            const cap = await recordAudioSnippetFromStream(
              streamToUse,
              7,
              (secLeft) => {
                setSpotCountdownSec(secLeft);
                setSpotStatusText(
                  `[自动 ${i + 1}/${uniqueTargets.length}] 检测到声音，内录网播 ${formatDurationClock(Math.round(actualOnlineSec))}（剩余 ${secLeft}s）...`
                );
              },
              {
                waitForSoundMaxSec: 10,
                shouldAbort: () => autoMultiAbortRef.current,
                onWaitingForSound: (waitedSec) => {
                  setSpotCountdownSec(null);
                  setSpotStatusText(
                    `[自动 ${i + 1}/${uniqueTargets.length}] 等待网播输出声音（已等 ${waitedSec}s，出声后才开始 7 秒倒计时）...`
                  );
                },
                onSoundStarted: () => {
                  // Re-read exact video clock the instant audio begins
                  void electronBridge
                    .getWebPlayerStatus()
                    .then((stNow) => {
                      if (stNow?.found && Number.isFinite(stNow.currentTime) && stNow.currentTime > 0) {
                        actualOnlineSec = Math.round(stNow.currentTime * 10) / 10;
                        setSpotOnlineTimeText(formatDurationClock(Math.round(actualOnlineSec)));
                      }
                    })
                    .catch(() => {});
                },
              }
            );
            snippetBins = cap.bins;
            actualDurSec = cap.actualDurSec;
          }

          setSpotCountdownSec(null);
          if (autoMultiAbortRef.current) break;

          setSpotStatusText(
            `[自动 ${i + 1}/${uniqueTargets.length}] 正在与本地视频 B 声纹进行毫秒级比对...`
          );
          const match = matchAudioSnippetAgainstTrack(snippetBins, localTrack.bins);
          if (match && match.confidence >= 0.35) {
            const deltaSec = Math.round((match.matchedTimeSec - actualOnlineSec) * 10) / 10;
            collectedAnchors.push({
              id: `auto-${Date.now().toString(36)}-${i}`,
              onlineTimeSec: actualOnlineSec,
              matchedLocalTimeSec: match.matchedTimeSec,
              deltaSec,
              confidence: match.confidence,
              durationCapturedSec: actualDurSec,
            });
            const sorted = [...collectedAnchors].sort((a, b) => a.onlineTimeSec - b.onlineTimeSec);
            setSpotAnchors(sorted);
            const synthesized = buildDiffReportFromSpotAnchors({
              anchors: sorted,
              durationA: totalDurA,
              durationB: localTrack.durationSec,
            });
            setReport(synthesized);
            setActiveDeltaLabel(synthesized.recommendedAlignConfig.headOffsetSec || 0);
            if (synthesized.diffEvents.length > 0) {
              setSelectedEventId(synthesized.diffEvents[0].id);
            }
          } else {
            skippedPoints++;
          }
        } catch (ptErr) {
          if (autoMultiAbortRef.current) break;
          skippedPoints++;
          const ptMsg = ptErr instanceof Error ? ptErr.message : '';
          if (
            useLoopbackFallback &&
            electronBridge.platform === 'darwin' &&
            /静音|超时|音轨/.test(ptMsg)
          ) {
            loopbackPermHint = true;
          }
          setSpotStatusText(
            `[自动 ${i + 1}/${uniqueTargets.length}] 该点位跳过（${ptMsg || '缓冲超时或无声'}），继续下一点位...`
          );
          await new Promise((r) => setTimeout(r, 700));
        }
      }

      if (collectedAnchors.length > 0) {
        onNotify(
          `自动多点听音对齐完成！成功锁定 ${collectedAnchors.length}/${uniqueTargets.length} 组声纹锚点${skippedPoints > 0 ? `（自动跳过 ${skippedPoints} 处静音/缓冲点）` : ''}，已生成弹幕校时规则`,
          'success'
        );
      } else if (loopbackPermHint) {
        onNotify(
          '自动听音未能录到系统声音：该视频为硬件 DRM 加密，macOS 需在「系统设置 → 隐私与安全性 → 录屏与系统录音」勾选 DanmuBox 后重启应用',
          'error'
        );
      } else {
        onNotify(
          '自动听音未找到吻合片段：请确认内置窗口正片未静音、且与右侧本地视频 B 属于同一集',
          'error'
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '自动多点听音对齐失败', 'error');
    } finally {
      const activeAudioStream = audioStream as MediaStream | null;
      if (activeAudioStream) {
        activeAudioStream.getTracks().forEach((t) => t.stop());
      }
      await electronBridge.controlWebPlayer({ type: 'pause' }).catch(() => {});
      setAutoMultiRunning(false);
      setSpotCapturing(false);
      setSpotCountdownSec(null);
      setSpotStatusText('');
      autoMultiAbortRef.current = false;
    }
  };

  const handleRemoveSpotAnchor = (anchorId: string) => {
    const nextAnchors = spotAnchors.filter((a) => a.id !== anchorId);
    setSpotAnchors(nextAnchors);
    if (nextAnchors.length === 0) {
      setReport(null);
      return;
    }
    const durA =
      parseDurationToSeconds(spotOnlineDurationText) ||
      linkedMatch?.netDurationSec ||
      onlineDanmuNetDur ||
      0;
    const durB = cachedLocalBinsRef.current?.durationSec || slotB.durationSec || 0;
    setReport(
      buildDiffReportFromSpotAnchors({
        anchors: nextAnchors,
        durationA: durA,
        durationB: durB,
      })
    );
  };

  // ============================================================
  // Auto Online Danmu Search, Select & 1-Click Align + Clean (Section 5)
  // ============================================================
  const probeSelectedOnlineEpisode = useCallback(
    async (params: {
      animeId: number;
      animeTitle: string;
      sourceLabel: string;
      episode: EpisodeItem;
      keyword: string;
      iptvDurationSec?: number;
    }) => {
      setDanmuMatching(true);
      setDanmuMatchError(null);
      try {
        const probe = await probeEpisodeDanmuAndDiagnose({
          profile,
          settings,
          animeId: params.animeId,
          animeTitle: params.animeTitle,
          episodeId: params.episode.episodeId,
          episodeTitle: params.episode.episodeTitle,
          sourceLabel: params.sourceLabel,
          keyword: params.keyword,
          stem: slotB.fileName || slotA.fileName || params.animeTitle,
          iptvDurationSec: params.iptvDurationSec,
        });
        setOnlineDanmuPayload(probe.payload);
        setOnlineDanmuCount(probe.commentCount);
        setOnlineDanmuNetDur(probe.netDurationSec);
        if (probe.netDurationSec && !spotOnlineDurationText.trim()) {
          setSpotOnlineDurationText(formatDurationClock(probe.netDurationSec));
        }
      } catch (err) {
        setDanmuMatchError(err instanceof Error ? err.message : '拉取该集网播弹幕失败');
      } finally {
        setDanmuMatching(false);
      }
    },
    [profile, settings, slotA.fileName, slotB.fileName, spotOnlineDurationText]
  );

  const pickBestSeedFileName = useCallback((): string => {
    if (slotB.fileName && !isGenericVideoPlaceholderName(slotB.fileName)) {
      return slotB.fileName;
    }
    if (slotA.fileName && !isGenericVideoPlaceholderName(slotA.fileName)) {
      return slotA.fileName;
    }
    return slotB.fileName || slotA.fileName || '';
  }, [slotA.fileName, slotB.fileName]);

  const runAutoOnlineDanmuMatch = useCallback(
    async (overrideKeyword?: string, overrideEpStr?: string) => {
      const preferredSeed = pickBestSeedFileName();
      const seedName =
        overrideKeyword?.trim() ||
        (danmuKeyword.trim() && !isGenericVideoPlaceholderName(danmuKeyword)
          ? danmuKeyword.trim()
          : '') ||
        preferredSeed ||
        danmuKeyword.trim() ||
        '';
      if (!seedName) {
        setDanmuMatchError('请输入剧名关键词以自动搜索网播弹幕');
        return;
      }

      const parsed = parseVideoFilename(seedName);
      // If keyword itself has no episode number (e.g. user typed title only), try extracting episode from local target B
      if (parsed.episodeNumber === undefined && slotB.fileName) {
        const parsedB = parseVideoFilename(slotB.fileName);
        if (parsedB.episodeNumber !== undefined) {
          parsed.episodeNumber = parsedB.episodeNumber;
        }
      }
      const epOverrideNum =
        overrideEpStr !== undefined
          ? Number(overrideEpStr.trim())
          : danmuEpInput.trim()
            ? Number(danmuEpInput.trim())
            : undefined;
      if (epOverrideNum && Number.isFinite(epOverrideNum) && epOverrideNum > 0) {
        parsed.episodeNumber = Math.floor(epOverrideNum);
      }

      setDanmuKeyword(parsed.cleanTitle || seedName);
      if (parsed.episodeNumber !== undefined) {
        setDanmuEpInput(String(parsed.episodeNumber));
      }

      setDanmuMatching(true);
      setDanmuMatchError(null);
      try {
        const res = await resolveSmartVideoMatch({
          profile,
          settings,
          parsed,
          iptvDurationSec: report?.durationB || slotB.durationSec || undefined,
        });

        let selectedAnimeId = res.selectedAnimeId;
        let selectedEpisodes = res.episodes;
        let selectedEpisodeId = res.selectedEpisodeId;

        // If Video A filename/URL explicitly names a platform (e.g. "腾讯视频 (Video).mp4" -> tencent),
        // prefer a high-scoring candidate from that platform so online danmu matches Video A's exact platform!
        const platformHint = detectPlatformSourceHint(
          videoAMode === 'url' ? videoAUrl : slotA.fileName
        );
        if (platformHint && res.animeCandidates.length > 1) {
          const currentChosen = res.animeCandidates.find((c) => c.animeId === selectedAnimeId);
          const topScore = res.animeCandidates[0]?.score ?? 0;
          if (!currentChosen || currentChosen.sourceId !== platformHint) {
            const hinted = res.animeCandidates.find(
              (c) => c.sourceId === platformHint && c.score >= Math.max(40, topScore - 20)
            );
            if (hinted) {
              try {
                const detail = await getBangumiDetail(profile, hinted.animeId);
                const eps = detail.bangumi.episodes || [];
                if (eps.length > 0) {
                  const picked =
                    (parsed.episodeNumber
                      ? pickEpisodeByNumber(eps, parsed.episodeNumber).episode
                      : undefined) || eps[0];
                  if (picked) {
                    selectedAnimeId = hinted.animeId;
                    selectedEpisodes = eps;
                    selectedEpisodeId = picked.episodeId;
                  }
                }
              } catch {
                // keep default candidate if hinted platform lookup fails
              }
            }
          }
        }

        setOnlineCandidates(res.animeCandidates);
        setOnlineSelectedAnimeId(selectedAnimeId);
        setOnlineEpisodes(selectedEpisodes);
        setOnlineSelectedEpisodeId(selectedEpisodeId);

        if (!res.matched || !selectedAnimeId || !selectedEpisodeId) {
          setOnlineDanmuPayload(null);
          setOnlineDanmuCount(null);
          setDanmuMatchError(res.error || '未自动匹配到网播弹幕，可微调剧名关键词后重试');
          return;
        }

        const chosenAnime = res.animeCandidates.find((c) => c.animeId === selectedAnimeId);
        const chosenEp = selectedEpisodes.find((e) => e.episodeId === selectedEpisodeId);
        if (!chosenAnime || !chosenEp) {
          setDanmuMatchError('已搜索到候选剧集，请手动选择对应分集');
          return;
        }

        const probe = await probeEpisodeDanmuAndDiagnose({
          profile,
          settings,
          animeId: chosenAnime.animeId,
          animeTitle: chosenAnime.animeTitle,
          episodeId: chosenEp.episodeId,
          episodeTitle: chosenEp.episodeTitle,
          sourceLabel: chosenAnime.sourceLabel,
          keyword: res.usedKeyword || parsed.cleanTitle,
          stem: slotB.fileName || slotA.fileName || chosenAnime.animeTitle,
          iptvDurationSec: report?.durationB || slotB.durationSec || undefined,
        });

        setOnlineDanmuPayload(probe.payload);
        setOnlineDanmuCount(probe.commentCount);
        setOnlineDanmuNetDur(probe.netDurationSec);
        if (probe.netDurationSec && !spotOnlineDurationText.trim()) {
          setSpotOnlineDurationText(formatDurationClock(probe.netDurationSec));
        }
      } catch (err) {
        setDanmuMatchError(err instanceof Error ? err.message : '自动搜索网播弹幕失败');
      } finally {
        setDanmuMatching(false);
      }
    },
    [
      danmuKeyword,
      danmuEpInput,
      profile,
      settings,
      slotA.fileName,
      slotB.fileName,
      slotB.durationSec,
      report?.durationB,
      spotOnlineDurationText,
      videoAMode,
      videoAUrl,
      pickBestSeedFileName,
    ]
  );

  // Automatically search & match online danmu once a valid diff report is ready!
  useEffect(() => {
    if (!report || report.verdict === 'different_version') return;
    if (autoMatchedReportRef.current === report) return;
    autoMatchedReportRef.current = report;

    if (linkedMatch?.cachedPayload) {
      setOnlineDanmuPayload(linkedMatch.cachedPayload);
      setOnlineDanmuCount(linkedMatch.cachedPayload.items.length);
      setOnlineDanmuNetDur(linkedMatch.netDurationSec ?? linkedMatch.cachedPayload.videoDuration);
      return;
    }

    const bestSeed = pickBestSeedFileName();
    const effectiveKeyword =
      danmuKeyword.trim() && !isGenericVideoPlaceholderName(danmuKeyword)
        ? danmuKeyword.trim()
        : '';
    const seed = effectiveKeyword || bestSeed;
    if (seed) {
      const parsed = parseVideoFilename(seed);
      const parsedB = slotB.fileName ? parseVideoFilename(slotB.fileName) : null;
      const inferredEp =
        danmuEpInput.trim() ||
        (parsed.episodeNumber !== undefined
          ? String(parsed.episodeNumber)
          : parsedB?.episodeNumber !== undefined
            ? String(parsedB.episodeNumber)
            : '');
      void runAutoOnlineDanmuMatch(effectiveKeyword || parsed.cleanTitle, inferredEp);
    }
  }, [
    report,
    linkedMatch,
    danmuKeyword,
    danmuEpInput,
    slotB.fileName,
    pickBestSeedFileName,
    runAutoOnlineDanmuMatch,
  ]);

  const handleSwitchOnlineAnime = async (animeId: number) => {
    setOnlineSelectedAnimeId(animeId);
    const chosen = onlineCandidates.find((c) => c.animeId === animeId);
    if (!chosen) return;
    setDanmuMatching(true);
    setDanmuMatchError(null);
    try {
      const detail = await getBangumiDetail(profile, animeId);
      const eps = detail.bangumi.episodes || [];
      setOnlineEpisodes(eps);
      const targetEpNum = danmuEpInput.trim() ? Number(danmuEpInput.trim()) : undefined;
      const picked =
        (targetEpNum ? pickEpisodeByNumber(eps, targetEpNum).episode : undefined) || eps[0];
      if (!picked) {
        setOnlineSelectedEpisodeId(undefined);
        setOnlineDanmuPayload(null);
        setOnlineDanmuCount(null);
        setDanmuMatching(false);
        return;
      }
      setOnlineSelectedEpisodeId(picked.episodeId);
      await probeSelectedOnlineEpisode({
        animeId: chosen.animeId,
        animeTitle: chosen.animeTitle,
        sourceLabel: chosen.sourceLabel,
        episode: picked,
        keyword: danmuKeyword || chosen.animeTitle,
        iptvDurationSec: report?.durationB || slotB.durationSec || undefined,
      });
    } catch (err) {
      setDanmuMatchError(err instanceof Error ? err.message : '切换平台源失败');
      setDanmuMatching(false);
    }
  };

  const handleSwitchOnlineEpisode = async (episodeId: number) => {
    setOnlineSelectedEpisodeId(episodeId);
    const chosenAnime = onlineCandidates.find((c) => c.animeId === onlineSelectedAnimeId);
    const chosenEp = onlineEpisodes.find((e) => e.episodeId === episodeId);
    if (!chosenAnime || !chosenEp) return;
    await probeSelectedOnlineEpisode({
      animeId: chosenAnime.animeId,
      animeTitle: chosenAnime.animeTitle,
      sourceLabel: chosenAnime.sourceLabel,
      episode: chosenEp,
      keyword: danmuKeyword || chosenAnime.animeTitle,
      iptvDurationSec: report?.durationB || slotB.durationSec || undefined,
    });
  };

  const handleApplyOnlineDanmuAndClean = () => {
    if (!report) return;
    const basePayload = onlineDanmuPayload || linkedMatch?.cachedPayload;
    if (!basePayload || basePayload.items.length === 0) {
      onNotify('尚未匹配到可用的网播弹幕，请先搜索匹配或导入本地弹幕', 'error');
      return;
    }

    const alignCfg: TimelineAlignConfig = {
      ...report.recommendedAlignConfig,
      iptvDurationSec:
        report.durationB > 0
          ? Math.round(report.durationB)
          : report.recommendedAlignConfig.iptvDurationSec,
      segments: report.recommendedAlignConfig.segments.map((s) => ({ ...s })),
    };
    // Preview alignment counts for toast only — pass raw un-aligned basePayload.items + alignConfig
    // to CleanerView so alignment is applied EXACTLY ONCE (prevents double-shifting / wrong duration!)
    const previewAligned = applyTimelineAlignment(
      basePayload.items,
      alignCfg,
      report.durationA > 0 ? report.durationA : basePayload.videoDuration
    );

    const payload: DanmuInspectionPayload = {
      ...basePayload,
      videoDuration:
        basePayload.videoDuration || (report.durationA > 0 ? Math.round(report.durationA) : undefined),
      iptvDurationSec: report.durationB > 0 ? Math.round(report.durationB) : undefined,
      alignConfig: alignCfg,
      alignSummary: previewAligned.summary,
      items: basePayload.items,
      localVideoFile: slotB.file || basePayload.localVideoFile,
      localVideoFileName: slotB.fileName || basePayload.localVideoFileName,
    };

    onSendToCleaner(payload, true);
    onNotify(
      `已带入网播弹幕与版本差异校时规则（预计 ${basePayload.items.length} → ${previewAligned.items.length} 条，目标片长 ${formatDurationClock(report.durationB)}）并自动开始清洗！`,
      'success'
    );
  };

  const handleSendAlignBackToMatch = () => {
    if (!report || !linkedMatch?.matchTaskId || !onApplyAlignToMatch) return;
    onApplyAlignToMatch({
      matchTaskId: linkedMatch.matchTaskId,
      alignConfig: report.recommendedAlignConfig,
      verdictTitle: report.verdictTitle,
    });
  };

  const timelineMaxDur = useMemo(() => {
    if (!report) return 1;
    return Math.max(1, report.durationA, report.durationB);
  }, [report]);

  const verdictBannerStyle = useMemo(() => {
    if (!report) return '';
    switch (report.verdict) {
      case 'identical':
        return 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-500/10 dark:border-emerald-500/30 dark:text-emerald-200';
      case 'head_tail_only':
        return 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-500/10 dark:border-amber-500/30 dark:text-amber-200';
      case 'mid_edited':
        return 'bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-500/10 dark:border-blue-500/30 dark:text-blue-200';
      case 'split_episode':
        return 'bg-violet-50 border-violet-200 text-violet-900 dark:bg-violet-500/10 dark:border-violet-500/30 dark:text-violet-200';
      case 'different_version':
        return 'bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-500/10 dark:border-rose-500/30 dark:text-rose-200';
    }
  }, [report]);

  const activeAsrPreset = useMemo(
    () => ASR_PROVIDER_PRESETS.find((p) => p.id === asrPresetId),
    [asrPresetId]
  );

  const renderUploadCard = (
    side: 'A' | 'B',
    slot: VideoSlotState,
    title: string,
    subtitle: string,
    accent: 'blue' | 'emerald'
  ) => {
    const isDragOver = dragOverSlot === side;
    const borderTone = isDragOver
      ? accent === 'blue'
        ? 'border-blue-500 bg-blue-50/60 dark:bg-blue-500/10'
        : 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-500/10'
      : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900';

    const badgeTone =
      accent === 'blue'
        ? 'bg-blue-600 text-white'
        : 'bg-emerald-600 text-white';

    return (
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverSlot(side);
        }}
        onDragLeave={() => setDragOverSlot(null)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOverSlot(null);
          const dropped = Array.from(e.dataTransfer.files || []);
          const vid = dropped.find(
            (f) =>
              /\.(mp4|mkv|mov|ts|m4v|avi|flv|webm|mpg|mpeg|wmv|m2ts)$/i.test(f.name) ||
              f.type.startsWith('video/')
          );
          const sub = dropped.find((f) => /\.(srt|ass|ssa|vtt)$/i.test(f.name));
          if (vid) void handleSelectVideo(side, vid);
          if (sub) void handleSelectSubtitle(side, sub);
        }}
        className={`rounded-xl border p-4 transition-colors ${borderTone}`}
      >
        <div className="flex items-start justify-between gap-2 mb-3">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`px-2 py-0.5 text-[11px] font-bold rounded ${badgeTone}`}>
              视频 {side}
            </span>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                {title}
              </div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {subtitle}
              </div>
            </div>
          </div>
          {(slot.file || slot.localPath || slot.subtitles.length > 0) && (
            <button
              type="button"
              onClick={() => handleClearSlot(side)}
              className="p-1 text-zinc-400 hover:text-rose-500 rounded transition-colors cursor-pointer"
              title="清空此槽位"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {!slot.file ? (
          <label className="flex flex-col items-center justify-center gap-1.5 border border-dashed border-zinc-300 dark:border-zinc-700 rounded-lg py-5 px-3 text-center hover:border-blue-400 dark:hover:border-blue-500 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 transition-colors cursor-pointer">
            <Upload className="w-5 h-5 text-zinc-400" />
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
              拖入或点击选择视频 {side}（MP4 / MOV / TS / MKV / WebM）
            </span>
            <span className="text-[11px] text-zinc-400">
              支持 500MB~5GB 超大 MP4/TS 流式仅读音轨，不爆内存、不上传外网
            </span>
            <input
              type="file"
              accept="video/*,.ts,.mkv,.mov,.flv,.m4v,.avi,.m2ts"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void handleSelectVideo(side, f);
              }}
            />
          </label>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/60 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Film className="w-4 h-4 shrink-0 text-blue-500" />
                <span className="text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate">
                  {slot.fileName}
                </span>
              </div>
              <label className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline shrink-0 cursor-pointer">
                更换视频
                <input
                  type="file"
                  accept="video/*,.ts,.mkv,.mov,.flv,.m4v,.avi,.m2ts"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleSelectVideo(side, f);
                  }}
                />
              </label>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
              <span>时长：{slot.durationSec ? formatDurationClock(slot.durationSec) : '分析时自动读取'}</span>
              <span>大小：{formatFileSize(slot.fileSizeBytes)}</span>
            </div>
          </div>
        )}

        <div className="mt-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 min-w-0">
            <Subtitles className="w-3.5 h-3.5 shrink-0" />
            {slot.subtitles.length > 0 ? (
              <span className="text-emerald-700 dark:text-emerald-400 truncate">
                已挂载 {slot.subtitleName}（{slot.subtitles.length} 条台词）
              </span>
            ) : (
              <span className="truncate">可选：挂载外挂字幕（.srt / .ass / .vtt）辅助核对</span>
            )}
          </div>
          <label className="px-2 py-1 text-[11px] font-medium rounded border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0 cursor-pointer">
            {slot.subtitles.length > 0 ? '更换字幕' : '载入字幕'}
            <input
              type="file"
              accept=".srt,.ass,.ssa,.vtt"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void handleSelectSubtitle(side, f);
              }}
            />
          </label>
        </div>

        {showAdvancedLocal && (
          <div className="mt-2.5 pt-2.5 border-t border-zinc-100 dark:border-zinc-800">
            <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
              本机完整路径（选填 · {capabilities.ffmpegAvailable ? 'FFmpeg 已就绪，杜比 AC-3 / MKV 也可秒级解码' : '未检测到本机 ffmpeg'}）
            </label>
            <input
              type="text"
              value={slot.localPath}
              onChange={(e) => {
                const val = e.target.value;
                const setter = side === 'A' ? setSlotA : setSlotB;
                setter((prev) => ({ ...prev, localPath: val }));
              }}
              placeholder="例如 /Users/xxx/Videos/EP01.ts 或 D:\Videos\EP01.mp4"
              className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200 focus:outline-none focus:border-blue-500"
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="h-full overflow-y-auto bg-zinc-50/70 dark:bg-zinc-950 px-4 sm:px-6 py-5">
      <div className="max-w-6xl mx-auto space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-zinc-900 dark:text-zinc-100 tracking-tight">
                双视频版本差异比对
              </h1>
              {capabilities.ffmpegBundled ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30">
                  <ShieldCheck className="w-3 h-3" />
                  内置 FFmpeg 已就绪 · 零外部依赖
                </span>
              ) : capabilities.ffmpegAvailable ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-500/15 dark:text-blue-300 dark:border-blue-500/30">
                  <CheckCircle2 className="w-3 h-3" />
                  本机 FFmpeg 已就绪
                </span>
              ) : null}
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              以 <strong>4Hz 8频段直接声纹分段对齐</strong> 为核心（无需语音转文字、支持多 GB 超大 MP4/TS 流式提取、抗「第X集」黑屏及前段剪辑错位），结合内置 B站音频解析 / 内置网播嗅探窗口与自动听音对齐，一键输出精确弹幕校时规则。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSwapSlots}
              disabled={analyzing || (!slotA.file && !slotB.file && !slotA.localPath && !slotB.localPath)}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
              互换 A / B
            </button>
            <button
              type="button"
              onClick={() => setShowAdvancedLocal((v) => !v)}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-lg border inline-flex items-center gap-1.5 cursor-pointer ${
                showAdvancedLocal
                  ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300'
                  : 'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300'
              }`}
            >
              <FolderOpen className="w-3.5 h-3.5" />
              本机 FFmpeg 路径
            </button>
          </div>
        </div>

        {/* Handoff Context Banner from MatchView */}
        {linkedMatch && (
          <div className="rounded-xl border border-blue-200 dark:border-blue-500/40 bg-blue-50/80 dark:bg-blue-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
              <div className="text-xs text-blue-900 dark:text-blue-200 space-y-0.5 min-w-0">
                <div className="font-semibold">
                  已从「智能匹配」自动带入本地视频 B 与网播弹幕：
                  <span className="font-mono ml-1">{linkedMatch.localVideoFileName}</span>
                </div>
                <div className="text-[11px] text-blue-700/90 dark:text-blue-300/90">
                  {linkedMatch.animeTitle ? `关联弹幕源：${linkedMatch.animeTitle}` : ''}
                  {linkedMatch.episodeTitle ? ` · ${linkedMatch.episodeTitle}` : ''}
                  {linkedMatch.cachedPayload ? `（${linkedMatch.cachedPayload.items.length.toLocaleString()} 条弹幕已就绪）` : ''}
                  。如果手里只有网播网页，直接在左侧「视频 A」切到「网页 10 秒听音定位」即可免下载精准对齐！
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setLinkedMatch(null)}
              className="text-[11px] text-blue-700 dark:text-blue-300 hover:underline shrink-0 cursor-pointer"
            >
              解除关联
            </button>
          </div>
        )}

        {/* Dual Upload / Online Source Deck */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Video A Card with 3 Source Modes: Local File | Stream URL | 10s Live Web-Tab Audio */}
          <div className="space-y-2">
            <div className="inline-flex items-center p-1 rounded-lg bg-zinc-200/70 dark:bg-zinc-800/80 text-[11px] font-medium gap-1">
              <button
                type="button"
                onClick={() => {
                  setVideoAMode('file');
                  setUrlFallbackHint(null);
                }}
                className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer ${
                  videoAMode === 'file'
                    ? 'bg-white dark:bg-zinc-900 text-blue-700 dark:text-blue-300 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                }`}
              >
                <Upload className="w-3 h-3" />
                本地视频 A
              </button>
              <button
                type="button"
                onClick={() => setVideoAMode('url')}
                className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer ${
                  videoAMode === 'url'
                    ? 'bg-white dark:bg-zinc-900 text-blue-700 dark:text-blue-300 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                }`}
              >
                <Link2 className="w-3 h-3" />
                网播链接 / 内置嗅探
              </button>
              <button
                type="button"
                onClick={() => {
                  setVideoAMode('webtab');
                  setUrlFallbackHint(null);
                }}
                className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer ${
                  videoAMode === 'webtab'
                    ? 'bg-white dark:bg-zinc-900 text-emerald-700 dark:text-emerald-300 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                }`}
              >
                <Radio className="w-3 h-3" />
                网页听音定位（VIP 通用）
              </button>
            </div>

            {videoAMode === 'file' &&
              renderUploadCard(
                'A',
                slotA,
                '网播版 / 弹幕基准版',
                '弹幕原始时间轴对应的视频版本（如腾讯 / 爱奇艺 / 优酷 / 芒果）',
                'blue'
              )}

            {videoAMode === 'url' && (
              <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 text-[11px] font-bold rounded bg-blue-600 text-white">
                      视频 A
                    </span>
                    <div>
                      <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                        网播链接直解析 / 内置嗅探（免下载直抽 4Hz 声纹）
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        内置 B站纯音轨解析 & 内置 FFmpeg，零外部软件依赖；支持 .m3u8 / .mp4 / .m4s 与桌面端实时抓流
                      </div>
                    </div>
                  </div>
                </div>

                {/* Direct URL + Optional Headers */}
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      value={videoAUrl}
                      onChange={(e) => {
                        setVideoAUrl(e.target.value);
                        setSelectedSniffedStream(null);
                        setUrlFallbackHint(null);
                      }}
                      placeholder="粘贴 B站链接 (BV/ep) 或直链 .m3u8 / .mp4，或用下方内置窗口打开腾讯/爱奇艺/优酷/芒果"
                      className="flex-1 px-3 py-2 text-xs font-mono rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowUrlHeaders((v) => !v)}
                      className={`px-2.5 py-2 text-[11px] font-medium rounded-lg border shrink-0 cursor-pointer ${
                        showUrlHeaders || urlReferer || urlCookie
                          ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300'
                          : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                      }`}
                      title="为防盗链直链附加 Referer / Cookie 请求头"
                    >
                      请求头
                    </button>
                  </div>

                  {showUrlHeaders && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                      <input
                        type="text"
                        value={urlReferer}
                        onChange={(e) => setUrlReferer(e.target.value)}
                        placeholder="Referer（选填，如 https://v.qq.com/）"
                        className="px-2.5 py-1.5 text-[11px] font-mono rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                      />
                      <input
                        type="text"
                        value={urlCookie}
                        onChange={(e) => setUrlCookie(e.target.value)}
                        placeholder="Cookie（选填，用于需鉴权的 B站/m3u8 流）"
                        className="px-2.5 py-1.5 text-[11px] font-mono rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                      />
                    </div>
                  )}
                </div>

                {/* Built-in Persistent-Login Web Sniffer Panel */}
                <div className="rounded-lg border border-blue-200/80 dark:border-blue-500/30 bg-blue-50/40 dark:bg-blue-950/20 p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-900 dark:text-blue-200">
                      <Globe className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>内置网播嗅探窗口（支持保存 VIP 登录态）</span>
                    </div>
                    {isElectronDesktop && (
                      <div className="flex items-center gap-1.5">
                        {snifferOpen ? (
                          <button
                            type="button"
                            onClick={() => void handleCloseBuiltinSniffer()}
                            className="px-2 py-1 text-[11px] font-medium rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                          >
                            关闭窗口
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => void handleOpenBuiltinSniffer()}
                          className="px-2.5 py-1 text-[11px] font-semibold rounded bg-blue-600 hover:bg-blue-700 text-white inline-flex items-center gap-1 cursor-pointer"
                        >
                          <ExternalLink className="w-3 h-3" />
                          {snifferOpen ? '切换/前置窗口' : '打开内置网播窗口'}
                        </button>
                      </div>
                    )}
                  </div>

                  {isElectronDesktop ? (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">快捷进入：</span>
                        {[
                          { name: '腾讯视频', url: 'https://v.qq.com/' },
                          { name: '爱奇艺', url: 'https://www.iqiyi.com/' },
                          { name: '优酷', url: 'https://www.youku.com/' },
                          { name: '芒果TV', url: 'https://www.mgtv.com/' },
                          { name: 'B站', url: 'https://www.bilibili.com/' },
                        ].map((site) => (
                          <button
                            key={site.name}
                            type="button"
                            onClick={() => void handleOpenBuiltinSniffer(site.url)}
                            className="px-2 py-0.5 text-[11px] rounded border border-blue-200 dark:border-blue-500/30 bg-white dark:bg-zinc-900 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/50 cursor-pointer"
                          >
                            {site.name}
                          </button>
                        ))}
                      </div>

                      {snifferOpen && (snifferPageTitle || snifferPageUrl) && (
                        <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-600 dark:text-zinc-300 bg-white/80 dark:bg-zinc-900/80 px-2.5 py-1.5 rounded border border-zinc-200/80 dark:border-zinc-800">
                          <span className="truncate">
                            当前页面：<strong className="font-medium">{snifferPageTitle || snifferPageUrl}</strong>
                          </span>
                          <button
                            type="button"
                            disabled={autoMultiRunning || spotCapturing || (!slotB.file && !slotB.localPath.trim())}
                            onClick={() => void handleAutoMultiPointCapture()}
                            className="px-2 py-1 text-[11px] font-semibold rounded bg-emerald-600 hover:bg-emerald-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white shrink-0 inline-flex items-center gap-1 cursor-pointer"
                            title="即使平台流被 DRM 加密，也可一键自动控制内置播放器跳转 5 个点位完成全片校时"
                          >
                            <Zap className="w-3 h-3" />
                            DRM 流一键 5 点自动对齐
                          </button>
                        </div>
                      )}

                      {sniffedStreams.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-zinc-700 dark:text-zinc-200">
                              实时捕获的媒体流（{sniffedStreams.length} 条，已自动携带 Cookie/Referer）：
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleClearSniffedStreams()}
                              className="text-zinc-400 hover:text-rose-500 inline-flex items-center gap-0.5 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                              清空
                            </button>
                          </div>
                          <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                            {sniffedStreams.slice(0, 8).map((stream) => (
                              <div
                                key={stream.id}
                                className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                                  selectedSniffedStream?.id === stream.id
                                    ? 'border-blue-400 bg-blue-50/90 dark:bg-blue-950/50 dark:border-blue-500'
                                    : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
                                        stream.kind === 'hls' && stream.score >= 100
                                          ? 'bg-emerald-600 text-white'
                                          : stream.kind === 'audio'
                                            ? 'bg-blue-600 text-white'
                                            : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200'
                                      }`}
                                    >
                                      {stream.kind}
                                    </span>
                                    {stream.kind === 'audio' && (
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 shrink-0">
                                        纯音轨·极速
                                      </span>
                                    )}
                                    {stream.drmType === 'drm' && (
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-100 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 shrink-0">
                                        DRM加密
                                      </span>
                                    )}
                                    {stream.cookie && (
                                      <span className="px-1 py-0.5 rounded text-[10px] bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 shrink-0">
                                        带VIP鉴权
                                      </span>
                                    )}
                                    <span
                                      className={`truncate font-mono ${
                                        stream.label.includes('疑似广告') || stream.label.includes('短片')
                                          ? 'text-zinc-400 dark:text-zinc-500'
                                          : 'text-zinc-700 dark:text-zinc-200 font-medium'
                                      }`}
                                    >
                                      {stream.label}
                                    </span>
                                  </div>
                                  <div className="text-[10px] text-zinc-400 truncate font-mono mt-0.5">
                                    {stream.url}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={analyzing || (!slotB.file && !slotB.localPath.trim())}
                                  onClick={() => void handleRunAnalysis({ url: stream.url, stream })}
                                  className="px-2.5 py-1 text-[11px] font-semibold rounded bg-blue-600 hover:bg-blue-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white shrink-0 cursor-pointer"
                                >
                                  用该流比对
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                          点击上方平台打开内置窗口并播放正片，这里会自动列出捕获到的 <code className="font-mono">.m3u8 / .m4s / .mp4</code> 媒体流；点「用该流比对」即可零下载全片声纹对比。若遇到腾讯/爱奇艺 DRM 加密流，直接点「DRM 流一键 5 点自动对齐」即可无感自动听音对齐。
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="text-[11px] text-zinc-600 dark:text-zinc-400 leading-relaxed">
                      上方输入框已内置 <strong>B站纯音轨直解析</strong> 与 <strong>内置 FFmpeg</strong>（无需安装 Python / yt-dlp / FFmpeg）。
                      打包为本地桌面端（Mac / Win）后，此处还会自动解锁<strong>内置持久登录网播窗口</strong>，可实时嗅探腾讯/爱奇艺/优酷/芒果流并一键 5 点自动听音对齐；当前网页预览中可直接切至{' '}
                      <button
                        type="button"
                        onClick={() => setVideoAMode('webtab')}
                        className="text-emerald-600 dark:text-emerald-400 font-semibold hover:underline cursor-pointer"
                      >
                        「网页听音定位」
                      </button>
                      。
                    </div>
                  )}
                </div>

                {urlFallbackHint && (
                  <div className="rounded-lg border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                    <div className="leading-relaxed">{urlFallbackHint}</div>
                    <div className="flex flex-wrap items-center gap-2">
                      {isElectronDesktop && snifferOpen && (
                        <button
                          type="button"
                          disabled={autoMultiRunning || (!slotB.file && !slotB.localPath.trim())}
                          onClick={() => void handleAutoMultiPointCapture()}
                          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-zinc-300 text-white inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Zap className="w-3.5 h-3.5" />
                          立即启动「自动 5 点听音对齐」
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setVideoAMode('webtab');
                          setUrlFallbackHint(null);
                        }}
                        className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-emerald-600 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Radio className="w-3.5 h-3.5" />
                        切换到「网页听音定位」
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {videoAMode === 'webtab' && (
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-500/40 bg-white dark:bg-zinc-900 p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 text-[11px] font-bold rounded bg-emerald-600 text-white">
                      视频 A
                    </span>
                    <div>
                      <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                        网页听音定位（免下载 · 100% 穿透腾讯/爱奇艺/优酷/芒果 VIP DRM）
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        {isElectronDesktop
                          ? '在内置网播窗口播放正片 → 一键「自动 5 点听音对齐」（免弹窗自动跳转采集），或手动单点补采'
                          : '浏览器新开标签页播放网播正片 → 填当前播放时间 → 点采集 10 秒声音，毫秒级锁定本地视频 B 对应时间点'}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Electron Desktop Built-in Auto Multi-Point Toolbar */}
                {isElectronDesktop && (
                  <div className="rounded-lg border border-emerald-200/80 dark:border-emerald-500/30 bg-emerald-50/50 dark:bg-emerald-950/20 p-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleOpenBuiltinSniffer()}
                        className="px-2.5 py-1.5 text-[11px] font-semibold rounded-md border border-blue-200 dark:border-blue-500/40 bg-white dark:bg-zinc-900 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/50 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" />
                        {snifferOpen ? '前置内置网播窗口' : '打开内置网播窗口'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSyncSnifferTime()}
                        disabled={!snifferOpen}
                        className="px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <RefreshCw className="w-3 h-3" />
                        读取播放时刻
                      </button>
                    </div>
                    {autoMultiRunning ? (
                      <button
                        type="button"
                        onClick={handleStopAutoMultiPoint}
                        className="px-3 py-1.5 text-xs font-semibold rounded-md bg-rose-600 hover:bg-rose-700 text-white inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                        停止自动对齐
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={spotCapturing || !snifferOpen || (!slotB.file && !slotB.localPath.trim())}
                        onClick={() => void handleAutoMultiPointCapture()}
                        className="px-3 py-1.5 text-xs font-semibold rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Zap className="w-3.5 h-3.5" />
                        一键自动 5 点听音对齐（免弹窗）
                      </button>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
                      网播当前播放时刻（MM:SS）
                    </label>
                    <input
                      type="text"
                      value={spotOnlineTimeText}
                      onChange={(e) => setSpotOnlineTimeText(e.target.value)}
                      placeholder="例如 02:00"
                      className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
                      网播总时长（选填，用于算片尾差）
                    </label>
                    <input
                      type="text"
                      value={spotOnlineDurationText}
                      onChange={(e) => setSpotOnlineDurationText(e.target.value)}
                      placeholder="例如 45:30"
                      className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={spotCapturing || autoMultiRunning || (!slotB.file && !slotB.localPath.trim())}
                    onClick={() => void handleCaptureWebTabAnchor()}
                    className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {spotCapturing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Radio className="w-3.5 h-3.5" />
                    )}
                    {spotCapturing && spotCountdownSec !== null
                      ? `正在采集网页声音 (${spotCountdownSec}s)...`
                      : spotCapturing
                        ? '正在提取与定位...'
                        : isElectronDesktop && snifferOpen
                          ? '单点补采内置窗口 10 秒声音'
                          : '采集网页标签页 10 秒声音并定位'}
                  </button>
                  <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    提示：片头采 1 点定整体偏移，中/后段再采 1 点即可查中段删减！
                  </span>
                </div>

                {spotStatusText && (
                  <div className="rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 px-3 py-2 text-[11px] text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>{spotStatusText}</span>
                  </div>
                )}

                {spotAnchors.length > 0 && (
                  <div className="space-y-1.5 pt-1 border-t border-zinc-100 dark:border-zinc-800">
                    <div className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                      已锁定听音锚点（{spotAnchors.length} 组，已自动生成下方报告与校时规则）：
                    </div>
                    {spotAnchors.map((anc, idx) => (
                      <div
                        key={anc.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 px-2.5 py-1.5 text-[11px] font-mono"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-zinc-700 dark:text-zinc-300">
                          <span className="font-bold text-emerald-600 dark:text-emerald-400">
                            #{idx + 1}
                          </span>
                          <span>网页 {formatDurationClock(anc.onlineTimeSec)}</span>
                          <span>→</span>
                          <span>本地 {formatDurationClock(anc.matchedLocalTimeSec)}</span>
                          <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-semibold">
                            Δt {formatDeltaSec(anc.deltaSec)}
                          </span>
                          <span className="text-zinc-400">
                            置信度 {Math.round(anc.confidence * 100)}%
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveSpotAnchor(anc.id)}
                          className="p-1 text-zinc-400 hover:text-rose-500 cursor-pointer"
                          title="删除此锚点"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Video B Card (Always Local IPTV Video) */}
          <div className="space-y-2">
            <div className="h-[30px] flex items-center text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>本地目标媒资（IPTV 成片，自动流式读取声纹）</span>
            </div>
            {renderUploadCard(
              'B',
              slotB,
              'IPTV 版 / 本地目标版',
              '待播放弹幕的目标媒资版本（自动精准定位删减、插广告、黑屏标题卡、拆集）',
              'emerald'
            )}
          </div>
        </div>

        {/* Modality & Execution Bar */}
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-500/40 bg-emerald-50/60 dark:bg-emerald-500/10 text-xs font-medium text-emerald-900 dark:text-emerald-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={enableAudio}
                  onChange={(e) => setEnableAudio(e.target.checked)}
                  className="accent-emerald-600"
                />
                <AudioLines className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                直接声纹比对（推荐主引擎 · ±0.25s · 无需转文字）
              </label>
              <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={enableVisual}
                  onChange={(e) => setEnableVisual(e.target.checked)}
                  className="accent-blue-600"
                />
                <ImageIcon className="w-3.5 h-3.5 text-blue-500" />
                画面黑屏/标题卡识别（可取消以极速仅比对声纹）
              </label>
              <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={enableAiSummary}
                  onChange={(e) => setEnableAiSummary(e.target.checked)}
                  disabled={settings.aiConfig.mode === 'rules-only'}
                  className="accent-blue-600"
                />
                <Sparkles className="w-3.5 h-3.5 text-violet-500" />
                AI 总结报告
              </label>

              <button
                type="button"
                onClick={() => setShowAsrConfig((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer ${
                  showAsrConfig
                    ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300'
                    : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                }`}
              >
                <Mic className="w-3.5 h-3.5 text-amber-500" />
                免费 ASR / 视觉模型设置
              </button>
            </div>

            <div className="flex items-center gap-2">
              {enableVisual && (
                <div className="flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <select
                    value={precision}
                    onChange={(e) => setPrecision(e.target.value as 'auto' | 'fine' | 'fast')}
                    disabled={analyzing}
                    className="px-2 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                  >
                    <option value="auto">画面采样：自动步长</option>
                    <option value="fine">画面采样：每 2 秒</option>
                    <option value="fast">画面采样：每 5 秒（更快）</option>
                  </select>
                </div>
              )}

              {analyzing ? (
                <button
                  type="button"
                  onClick={handleCancelAnalysis}
                  className="px-4 py-2 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 text-white inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  取消分析
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleRunAnalysis()}
                  disabled={!canStart}
                  className="px-4 py-2 text-xs font-semibold rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <AudioLines className="w-3.5 h-3.5" />
                  开始声纹 + 画面比对
                </button>
              )}
            </div>
          </div>

          {/* Free ASR Presets & Multimodal Vision AI Config */}
          {showAsrConfig && (
            <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                  免费语音转文字预设（按需对单个差异点切 ~400KB 片段，不限视频总大小）：
                </span>
                {ASR_PROVIDER_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelectAsrPreset(p.id)}
                    className={`px-2 py-1 text-[11px] rounded-md border transition-colors cursor-pointer ${
                      asrPresetId === p.id
                        ? 'border-blue-500 bg-blue-50 text-blue-700 font-semibold dark:bg-blue-500/20 dark:text-blue-300'
                        : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {p.label} · {p.freeTag}
                  </button>
                ))}
              </div>
              {activeAsrPreset && (
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {activeAsrPreset.hint}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
                    ASR Base URL
                  </label>
                  <input
                    type="text"
                    value={asrBaseUrl}
                    onChange={(e) => setAsrBaseUrl(e.target.value)}
                    placeholder="https://api.siliconflow.cn/v1"
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
                    ASR API Key（本机 Whisper 可留空）
                  </label>
                  <input
                    type="password"
                    value={asrApiKey}
                    onChange={(e) => setAsrApiKey(e.target.value)}
                    placeholder="填入硅基流动 / Groq Key"
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
                    ASR 语音识别模型
                  </label>
                  <input
                    type="text"
                    value={asrModel}
                    onChange={(e) => setAsrModel(e.target.value)}
                    placeholder="FunAudioLLM/SenseVoiceSmall"
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-500 dark:text-zinc-400 mb-1">
                    AI 看图判别模型（留空默认用当前 AI 模型，如 TeleAI 星辰视觉/Qwen-VL）
                  </label>
                  <input
                    type="text"
                    value={visionModelOverride}
                    onChange={(e) => setVisionModelOverride(e.target.value)}
                    placeholder={`默认: ${settings.aiConfig.model || '当前 AI 模型'}`}
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Live Progress Bar */}
          {analyzing && (
            <div className="pt-2 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-zinc-600 dark:text-zinc-300">
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                  {progressText || '正在分析...'}
                </span>
                <span className="font-mono font-semibold">{progressPct}%</span>
              </div>
              <div className="w-full h-2 bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all duration-200"
                  style={{ width: `${Math.max(3, progressPct)}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {/* ============================================================ */}
        {/* Results Dashboard */}
        {/* ============================================================ */}
        {report && (
          <div className="space-y-5">
            {/* 1. Verdict Summary Banner */}
            <div className={`rounded-xl border p-4 space-y-3 ${verdictBannerStyle}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {report.verdict === 'different_version' ? (
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                    )}
                    <h2 className="text-sm font-bold">{report.verdictTitle}</h2>
                    <span className="px-2 py-0.5 text-[10px] font-semibold rounded bg-white/75 dark:bg-black/25 border border-current/15">
                      主引擎：
                      {report.primaryBackbone === 'audio-spectral'
                        ? '4Hz 直接声纹分段对齐'
                        : report.primaryBackbone === 'visual'
                          ? '视觉中心裁剪对齐'
                          : '字幕台词对齐'}
                    </span>
                  </div>
                  <p className="text-xs opacity-90 leading-relaxed">
                    {report.verdictSummary}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0 text-xs font-mono">
                  <div className="px-2.5 py-1.5 rounded-lg bg-white/75 dark:bg-black/25 border border-current/15">
                    <div className="text-[10px] opacity-70">视频 A / B 时长</div>
                    <div className="font-semibold">
                      {formatDurationClock(report.durationA)} vs {formatDurationClock(report.durationB)} ({formatDeltaSec(report.deltaTotalSec)})
                    </div>
                  </div>
                  <div className="px-2.5 py-1.5 rounded-lg bg-white/75 dark:bg-black/25 border border-current/15">
                    <div className="text-[10px] opacity-70">内容重合率</div>
                    <div className="font-semibold">
                      A {Math.round(report.matchCoverageA * 100)}% / B {Math.round(report.matchCoverageB * 100)}%
                    </div>
                  </div>
                  <div className="px-2.5 py-1.5 rounded-lg bg-white/75 dark:bg-black/25 border border-current/15">
                    <div className="text-[10px] opacity-70">参与模态</div>
                    <div className="font-semibold flex items-center gap-1.5">
                      <span className={report.usedModalities.audio ? '' : 'opacity-35 line-through'}>
                        声纹
                      </span>
                      ·
                      <span className={report.usedModalities.visual ? '' : 'opacity-35 line-through'}>
                        画面
                      </span>
                      ·
                      <span className={report.usedModalities.text ? '' : 'opacity-35 line-through'}>
                        台词
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {report.aiSummary ? (
                <div className="rounded-lg bg-white/80 dark:bg-zinc-900/80 border border-current/15 p-3 text-xs text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap leading-relaxed">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <div className="font-semibold text-violet-700 dark:text-violet-300 inline-flex items-center gap-1">
                      <Sparkles className="w-3.5 h-3.5" />
                      AI 版本差异运营结论
                    </div>
                    {report.aiSummaryUsage && (
                      <span
                        className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200/80 dark:border-blue-800/70"
                        title={`模型 ${report.aiSummaryUsage.model}｜输入 ${report.aiSummaryUsage.promptTokens.toLocaleString()} / 输出 ${report.aiSummaryUsage.completionTokens.toLocaleString()}`}
                      >
                        {report.aiSummaryUsage.totalTokens.toLocaleString()} Tokens ·{' '}
                        {formatYuanCost(report.aiSummaryUsage.estimatedCostYuan)}
                      </span>
                    )}
                  </div>
                  <div>{report.aiSummary}</div>
                </div>
              ) : (
                settings.aiConfig.mode !== 'rules-only' && (
                  <button
                    type="button"
                    onClick={() => void handleGenerateAiSummaryOnDemand()}
                    disabled={generatingAiSummary}
                    className="px-2.5 py-1 text-xs font-medium rounded-lg bg-white/80 dark:bg-black/25 border border-current/20 hover:bg-white dark:hover:bg-black/40 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {generatingAiSummary ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    用 AI 总结差异与校时建议
                  </button>
                )
              )}

              {report.warnings.length > 0 && (
                <div className="text-[11px] opacity-85 space-y-0.5 pt-1 border-t border-current/15">
                  {report.warnings.map((w, i) => (
                    <div key={i}>• {w}</div>
                  ))}
                </div>
              )}
            </div>

            {/* 2. Interactive Dual Visual Timeline + Matched Segment Table */}
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  双轨时间轴可视化（点击任意一致段或差异区，立即双屏同步核对）
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500 inline-block" />
                    同步正片段 ({report.matchedSegments.length})
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-sm bg-rose-500 inline-block" />
                    删减区
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-sm bg-amber-500 inline-block" />
                    多出/插播/黑屏卡
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-sm bg-violet-500 inline-block" />
                    内容替换
                  </span>
                </div>
              </div>

              {/* Track A */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
                  <span>视频 A（网播基准）· {formatDurationClock(report.durationA)}</span>
                  <span>00:00 → {formatDurationClock(timelineMaxDur)}</span>
                </div>
                <div className="relative h-7 w-full rounded-lg bg-zinc-100 dark:bg-zinc-800 overflow-hidden border border-zinc-200 dark:border-zinc-700">
                  <div
                    className="absolute inset-y-0 left-0 bg-zinc-200/70 dark:bg-zinc-700/60"
                    style={{ width: `${(report.durationA / timelineMaxDur) * 100}%` }}
                  />
                  {report.matchedSegments.map((seg) => {
                    const left = (seg.aStart / timelineMaxDur) * 100;
                    const width = Math.max(0.8, ((seg.aEnd - seg.aStart) / timelineMaxDur) * 100);
                    return (
                      <button
                        key={`barA-${seg.id}`}
                        type="button"
                        onClick={() => handleJumpMatchedSegment(seg)}
                        title={`一致段：A ${formatDurationClock(seg.aStart)}~${formatDurationClock(seg.aEnd)} ↔ B ${formatDurationClock(seg.bStart)}~${formatDurationClock(seg.bEnd)} (Δt ${formatDeltaSec(seg.deltaSec)})`}
                        className="absolute inset-y-0 bg-emerald-500/80 hover:bg-emerald-500 border-r border-white/40 transition-colors cursor-pointer"
                        style={{ left: `${left}%`, width: `${width}%` }}
                      />
                    );
                  })}
                  {report.diffEvents.map((ev) => {
                    const span = Math.max(2, ev.aEnd - ev.aStart);
                    const left = (ev.aStart / timelineMaxDur) * 100;
                    const width = Math.max(1.1, (span / timelineMaxDur) * 100);
                    const style = getDiffBadgeStyle(ev.type);
                    const active = selectedEventId === ev.id;
                    return (
                      <button
                        key={`diffA-${ev.id}`}
                        type="button"
                        onClick={() => handleJumpEvent(ev)}
                        title={`${ev.title} (点击跳至核对)`}
                        className={`absolute inset-y-0 ${style.barClass} ${active ? 'ring-2 ring-zinc-900 dark:ring-white z-10' : ''} transition-all cursor-pointer`}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      />
                    );
                  })}
                </div>
              </div>

              {/* Track B */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
                  <span>视频 B（IPTV 目标）· {formatDurationClock(report.durationB)}</span>
                  <span>总时长差：{formatDeltaSec(report.deltaTotalSec)}</span>
                </div>
                <div className="relative h-7 w-full rounded-lg bg-zinc-100 dark:bg-zinc-800 overflow-hidden border border-zinc-200 dark:border-zinc-700">
                  <div
                    className="absolute inset-y-0 left-0 bg-zinc-200/70 dark:bg-zinc-700/60"
                    style={{ width: `${(report.durationB / timelineMaxDur) * 100}%` }}
                  />
                  {report.matchedSegments.map((seg) => {
                    const left = (seg.bStart / timelineMaxDur) * 100;
                    const width = Math.max(0.8, ((seg.bEnd - seg.bStart) / timelineMaxDur) * 100);
                    return (
                      <button
                        key={`barB-${seg.id}`}
                        type="button"
                        onClick={() => handleJumpMatchedSegment(seg)}
                        title={`一致段：B ${formatDurationClock(seg.bStart)}~${formatDurationClock(seg.bEnd)} ↔ A ${formatDurationClock(seg.aStart)}~${formatDurationClock(seg.aEnd)} (Δt ${formatDeltaSec(seg.deltaSec)})`}
                        className="absolute inset-y-0 bg-emerald-500/80 hover:bg-emerald-500 border-r border-white/40 transition-colors cursor-pointer"
                        style={{ left: `${left}%`, width: `${width}%` }}
                      />
                    );
                  })}
                  {report.diffEvents.map((ev) => {
                    const span = Math.max(2, ev.bEnd - ev.bStart);
                    const left = (ev.bStart / timelineMaxDur) * 100;
                    const width = Math.max(1.1, (span / timelineMaxDur) * 100);
                    const style = getDiffBadgeStyle(ev.type);
                    const active = selectedEventId === ev.id;
                    return (
                      <button
                        key={`diffB-${ev.id}`}
                        type="button"
                        onClick={() => handleJumpEvent(ev)}
                        title={`${ev.title} (点击跳至核对)`}
                        className={`absolute inset-y-0 ${style.barClass} ${active ? 'ring-2 ring-zinc-900 dark:ring-white z-10' : ''} transition-all cursor-pointer`}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      />
                    );
                  })}
                </div>
              </div>

              {/* Matched Segment Offset Strip (verifies zero cascading drift!) */}
              {report.matchedSegments.length > 0 && (
                <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-zinc-500 dark:text-zinc-400 mr-1">
                    已锁定同步段：
                  </span>
                  {report.matchedSegments.map((seg, i) => (
                    <button
                      key={seg.id}
                      type="button"
                      onClick={() => handleJumpMatchedSegment(seg)}
                      className="px-2 py-1 text-[11px] font-mono rounded-md border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-500/20 cursor-pointer"
                    >
                      段{i + 1}: A {formatDurationClock(seg.aStart)}~{formatDurationClock(seg.aEnd)} (Δt {formatDeltaSec(seg.deltaSec)})
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 3. Side-by-Side Synced Dual Video Player */}
            {(slotA.objectUrl || slotB.objectUrl) && (
              <div
                ref={playerSectionRef}
                className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                    双屏同步播放器核对
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                      A {formatDurationClock(timeA)} · B {formatDurationClock(timeB)} · 实时差{' '}
                      <strong className="text-zinc-900 dark:text-zinc-100">
                        {formatDeltaSec(timeB - timeA)}
                      </strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleNudgeBoth(-5)}
                      className="px-2 py-1 text-[11px] font-mono rounded border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      -5s
                    </button>
                    <button
                      type="button"
                      onClick={handleToggleSyncPlay}
                      className="px-3 py-1 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90 inline-flex items-center gap-1 cursor-pointer"
                    >
                      {isPlayingSync ? (
                        <>
                          <Pause className="w-3.5 h-3.5" />
                          同步暂停
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5" />
                          同步播放
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleNudgeBoth(5)}
                      className="px-2 py-1 text-[11px] font-mono rounded border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      +5s
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        seekBothPlayers(
                          timeA,
                          Math.max(0, timeA + activeDeltaLabel),
                          activeDeltaLabel
                        )
                      }
                      title="保持当前偏移量将视频 B 对齐到视频 A"
                      className="px-2 py-1 text-[11px] rounded border border-blue-200 dark:border-blue-500/40 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-500/15 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      按 Δt({formatDeltaSec(activeDeltaLabel)}) 对齐 B
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span className="font-semibold text-blue-600 dark:text-blue-400 truncate">
                        视频 A · {slotA.fileName || '网播基准版'}
                      </span>
                      <span className="font-mono shrink-0">{formatDurationClock(timeA)}</span>
                    </div>
                    <div className="relative aspect-video bg-black rounded-lg overflow-hidden">
                      {slotA.objectUrl && !slotA.videoPlayableError ? (
                        <video
                          ref={videoARef}
                          src={slotA.objectUrl}
                          controls
                          playsInline
                          onTimeUpdate={(e) => setTimeA(e.currentTarget.currentTime)}
                          onError={() => setSlotA((prev) => ({ ...prev, videoPlayableError: true }))}
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-xs text-zinc-400 px-4 text-center">
                          浏览器不支持直接播放此封装格式（如 .ts / HEVC），但声纹比对已完成，请查看下方差异点明细
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400 truncate">
                        视频 B · {slotB.fileName || 'IPTV 目标版'}
                      </span>
                      <span className="font-mono shrink-0">{formatDurationClock(timeB)}</span>
                    </div>
                    <div className="relative aspect-video bg-black rounded-lg overflow-hidden">
                      {slotB.objectUrl && !slotB.videoPlayableError ? (
                        <video
                          ref={videoBRef}
                          src={slotB.objectUrl}
                          controls
                          playsInline
                          muted
                          onTimeUpdate={(e) => setTimeB(e.currentTarget.currentTime)}
                          onError={() => setSlotB((prev) => ({ ...prev, videoPlayableError: true }))}
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-xs text-zinc-400 px-4 text-center">
                          浏览器不支持直接播放此封装格式（如 .ts / HEVC），但声纹比对已完成，请查看下方差异点明细
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 4. Structured Diff Points Cards */}
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  差异点明细清单（共 {report.diffEvents.length} 处）
                </h3>
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  支持「双屏核对」「AI 看图判别」「流式切片语音转文字（不限文件大小）」
                </span>
              </div>

              {report.diffEvents.length === 0 ? (
                <div className="rounded-lg border border-dashed border-zinc-200 dark:border-zinc-800 py-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  {report.verdict === 'different_version'
                    ? '两视频重合率过低，未形成连续可比对的基准段。'
                    : '未检测到超过 2 秒的片头、中段或片尾差异，两版时间轴基本一致。'}
                </div>
              ) : (
                <div className="space-y-3">
                  {report.diffEvents.map((ev, idx) => {
                    const style = getDiffBadgeStyle(ev.type);
                    const isSelected = selectedEventId === ev.id;
                    const isTranscribing = transcribingEventId === ev.id;
                    const isVisionChecking = visionCheckingEventId === ev.id;
                    return (
                      <div
                        key={ev.id}
                        className={`rounded-xl border p-3.5 transition-colors ${
                          isSelected
                            ? 'border-blue-400 dark:border-blue-500 bg-blue-50/30 dark:bg-blue-500/5'
                            : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-950/40'
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="space-y-1 min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[11px] font-mono font-bold text-zinc-400">
                                #{idx + 1}
                              </span>
                              <span className={`px-2 py-0.5 text-[11px] font-semibold rounded ${style.badgeClass}`}>
                                {style.label}
                              </span>
                              {ev.visualTag === 'black_screen' && (
                                <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-zinc-800 text-zinc-100 dark:bg-zinc-700">
                                  纯黑屏过渡
                                </span>
                              )}
                              {ev.visualTag === 'title_card' && (
                                <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-zinc-900 text-amber-300 dark:bg-zinc-700">
                                  黑屏/集数标题卡（如第X集）
                                </span>
                              )}
                              <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                                {ev.title}
                              </span>
                              <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                                置信度 {Math.round(ev.confidence * 100)}%
                              </span>
                            </div>
                            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
                              {ev.detail}
                            </p>
                            <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-zinc-500 dark:text-zinc-400 pt-0.5">
                              <span>
                                视频 A：{formatDurationClock(ev.aStart)} ~ {formatDurationClock(ev.aEnd)}
                              </span>
                              <span>
                                视频 B：{formatDurationClock(ev.bStart)} ~ {formatDurationClock(ev.bEnd)}
                              </span>
                              <span>
                                时间轴影响：<strong className="text-zinc-800 dark:text-zinc-200">{formatDeltaSec(ev.deltaImpactSec)}</strong>
                              </span>
                              <span>
                                核验模态：
                                {ev.modalSupport
                                  .map((m) => (m === 'audio' ? '声纹' : m === 'visual' ? '画面' : '台词/ASR'))
                                  .join(' + ')}
                              </span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleJumpEvent(ev)}
                              className="px-2.5 py-1.5 text-[11px] font-medium rounded-lg border border-blue-200 dark:border-blue-500/40 bg-white dark:bg-zinc-900 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-500/15 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Play className="w-3 h-3" />
                              双屏核对
                            </button>
                            {(ev.aThumb || ev.bThumb) && (
                              <button
                                type="button"
                                onClick={() => void handleVisionInspectEvent(ev)}
                                disabled={Boolean(visionCheckingEventId)}
                                className="px-2.5 py-1.5 text-[11px] font-medium rounded-lg border border-violet-200 dark:border-violet-500/40 bg-white dark:bg-zinc-900 text-violet-700 dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-violet-500/15 disabled:opacity-50 inline-flex items-center gap-1 cursor-pointer"
                              >
                                {isVisionChecking ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Eye className="w-3 h-3" />
                                )}
                                AI 看图判别
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleTranscribeEvent(ev)}
                              disabled={Boolean(transcribingEventId)}
                              className="px-2.5 py-1.5 text-[11px] font-medium rounded-lg border border-amber-200 dark:border-amber-500/40 bg-white dark:bg-zinc-900 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-500/15 disabled:opacity-50 inline-flex items-center gap-1 cursor-pointer"
                            >
                              {isTranscribing ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Mic className="w-3 h-3" />
                              )}
                              切片语音转文字
                            </button>
                          </div>
                        </div>

                        {/* Side-by-side Frame Thumbnails at Diff Point */}
                        {(ev.aThumb || ev.bThumb) && (
                          <div className="mt-3 grid grid-cols-2 gap-3 max-w-xl">
                            <div className="space-y-1">
                              <div className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                                视频 A 差异区抽帧（{formatDurationClock((ev.aStart + ev.aEnd) / 2)}）
                              </div>
                              {ev.aThumb ? (
                                <img
                                  src={ev.aThumb}
                                  alt="视频 A 差异抽帧"
                                  className="w-full aspect-video object-cover rounded-lg border border-zinc-200 dark:border-zinc-700 bg-black"
                                />
                              ) : (
                                <div className="w-full aspect-video rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 flex items-center justify-center text-[11px] text-zinc-400">
                                  无抽帧
                                </div>
                              )}
                            </div>
                            <div className="space-y-1">
                              <div className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                                视频 B 对应处抽帧（{formatDurationClock((ev.bStart + ev.bEnd) / 2)}）
                              </div>
                              {ev.bThumb ? (
                                <img
                                  src={ev.bThumb}
                                  alt="视频 B 对应抽帧"
                                  className="w-full aspect-video object-cover rounded-lg border border-zinc-200 dark:border-zinc-700 bg-black"
                                />
                              ) : (
                                <div className="w-full aspect-video rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 flex items-center justify-center text-[11px] text-zinc-400">
                                  无抽帧
                                </div>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Vision AI Inspection Result */}
                        {ev.visionAnalysis && (
                          <div className="mt-3 rounded-lg bg-violet-50/70 dark:bg-violet-500/10 border border-violet-200 dark:border-violet-500/30 p-2.5 text-xs text-violet-950 dark:text-violet-200 leading-relaxed">
                            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                              <span className="font-semibold inline-flex items-center gap-1">
                                <Eye className="w-3.5 h-3.5" />
                                AI 看图判别
                              </span>
                              {ev.visionUsage && (
                                <span
                                  className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/80 dark:bg-zinc-900/70 text-violet-700 dark:text-violet-300 border border-violet-200/80 dark:border-violet-700/60"
                                  title={`模型 ${ev.visionUsage.model}｜输入 ${ev.visionUsage.promptTokens.toLocaleString()} / 输出 ${ev.visionUsage.completionTokens.toLocaleString()}`}
                                >
                                  {ev.visionUsage.totalTokens.toLocaleString()} Tokens ·{' '}
                                  {formatYuanCost(ev.visionUsage.estimatedCostYuan)}
                                </span>
                              )}
                            </div>
                            <div>{ev.visionAnalysis}</div>
                          </div>
                        )}

                        {/* Transcript / Subtitle Excerpts */}
                        {(ev.aTranscript || ev.bTranscript) && (
                          <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[11px]">
                            <div className="rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-2.5">
                              <div className="font-semibold text-blue-600 dark:text-blue-400 mb-1 inline-flex items-center gap-1">
                                <FileText className="w-3 h-3" />
                                视频 A 台词 / 转写
                              </div>
                              <div className="text-zinc-700 dark:text-zinc-300 leading-relaxed">
                                {ev.aTranscript || '（该区间无台词或未识别到语音）'}
                              </div>
                            </div>
                            <div className="rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-2.5">
                              <div className="font-semibold text-emerald-600 dark:text-emerald-400 mb-1 inline-flex items-center gap-1">
                                <FileText className="w-3 h-3" />
                                视频 B 台词 / 转写
                              </div>
                              <div className="text-zinc-700 dark:text-zinc-300 leading-relaxed">
                                {ev.bTranscript || '（该区间无台词或未识别到语音）'}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 5. Actionable TimelineAlignConfig Output + Auto Online Danmu Match & 1-Click Clean */}
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 inline-flex items-center gap-1.5">
                    <Scissors className="w-3.5 h-3.5 text-blue-600" />
                    自动生成的弹幕校时规则（网播版 A → IPTV 版 B）
                  </h3>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    片头全局偏移{' '}
                    <strong className="font-mono text-zinc-800 dark:text-zinc-200">
                      {formatDeltaSec(report.recommendedAlignConfig.headOffsetSec)}
                    </strong>
                    ，中段删减/插播规则{' '}
                    <strong className="font-mono text-zinc-800 dark:text-zinc-200">
                      {report.recommendedAlignConfig.segments.length} 条
                    </strong>
                    ，片尾按视频 B 时长（{formatDurationClock(report.durationB)}）自动裁切。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {linkedMatch?.matchTaskId && onApplyAlignToMatch && (
                    <button
                      type="button"
                      onClick={handleSendAlignBackToMatch}
                      disabled={report.verdict === 'different_version'}
                      className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      回填校时规则到智能匹配
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCopyReportText()}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <ClipboardCopy className="w-3.5 h-3.5" />
                    复制报告与参数
                  </button>
                </div>
              </div>

              {report.recommendedAlignConfig.segments.length > 0 && (
                <div className="rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-2.5 text-[11px] font-mono text-zinc-600 dark:text-zinc-300 space-y-1">
                  {report.recommendedAlignConfig.segments.map((seg) => (
                    <div key={seg.id} className="flex items-center justify-between gap-2">
                      <span>
                        [{seg.type === 'cut' ? '删减区间' : '插播区间'}] A 轴{' '}
                        {formatDurationClock(seg.startSec)} → {formatDurationClock(seg.endSec)}（
                        {seg.type === 'cut' ? '-' : '+'}
                        {Math.round((seg.endSec - seg.startSec) * 10) / 10}s）
                      </span>
                      <span className="text-zinc-400">{seg.note}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Auto-Matched Online Danmu Box + 1-Click Clean */}
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/40 dark:bg-emerald-950/15 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                    <Globe className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>自动匹配网播弹幕并一键校时清洗</span>
                    {danmuMatching && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-normal text-emerald-700 dark:text-emerald-300">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        正在检索网播弹幕源...
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => danmuInputRef.current?.click()}
                    disabled={report.verdict === 'different_version'}
                    className="px-2.5 py-1 text-[11px] font-medium rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Upload className="w-3 h-3" />
                    或导入本地弹幕文件
                  </button>
                  <input
                    ref={danmuInputRef}
                    type="file"
                    accept=".json,.xml,.ass"
                    className="hidden"
                    onChange={(e) => void handleApplyToDanmuFile(e)}
                  />
                </div>

                {/* Inline Search & Platform/Episode Picker */}
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center">
                  <div className="md:col-span-5 flex items-center gap-1.5">
                    <input
                      type="text"
                      value={danmuKeyword}
                      onChange={(e) => setDanmuKeyword(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void runAutoOnlineDanmuMatch();
                      }}
                      placeholder="剧名关键词（自动提取自文件名）"
                      className="flex-1 min-w-0 h-8 px-2.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
                    />
                    <input
                      type="text"
                      value={danmuEpInput}
                      onChange={(e) => setDanmuEpInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void runAutoOnlineDanmuMatch();
                      }}
                      placeholder="集数"
                      className="w-16 h-8 px-2 text-xs font-mono text-center rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
                    />
                    <button
                      type="button"
                      disabled={danmuMatching}
                      onClick={() => void runAutoOnlineDanmuMatch()}
                      className="h-8 px-2.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      <Search className="w-3.5 h-3.5" />
                      搜索匹配
                    </button>
                  </div>

                  {onlineCandidates.length > 0 && (
                    <div className="md:col-span-4">
                      <select
                        value={onlineSelectedAnimeId ?? ''}
                        onChange={(e) => void handleSwitchOnlineAnime(Number(e.target.value))}
                        className="w-full h-8 px-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
                      >
                        {onlineCandidates.map((c) => (
                          <option key={c.animeId} value={c.animeId}>
                            [{c.sourceLabel}] {c.animeTitle}
                            {c.episodeCount ? ` (${c.episodeCount}集)` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {onlineEpisodes.length > 0 && (
                    <div className="md:col-span-3">
                      <select
                        value={onlineSelectedEpisodeId ?? ''}
                        onChange={(e) => void handleSwitchOnlineEpisode(Number(e.target.value))}
                        className="w-full h-8 px-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
                      >
                        {onlineEpisodes.map((ep, idx) => (
                          <option key={ep.episodeId} value={ep.episodeId}>
                            #{idx + 1} · {ep.episodeTitle}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                {danmuMatchError && (
                  <div className="text-[11px] text-rose-600 dark:text-rose-400">
                    {danmuMatchError}
                  </div>
                )}

                {/* Ready Summary + 1-Click Clean CTA */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="text-xs text-zinc-700 dark:text-zinc-300">
                    {onlineDanmuPayload ? (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                          {onlineDanmuPayload.title}
                        </span>
                        {onlineDanmuPayload.subtitle && (
                          <span className="text-zinc-500 dark:text-zinc-400">
                            {onlineDanmuPayload.subtitle}
                          </span>
                        )}
                        <span className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-900 border border-emerald-200 dark:border-emerald-800 font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                          {(onlineDanmuCount ?? onlineDanmuPayload.items.length).toLocaleString()} 条弹幕
                          {onlineDanmuNetDur ? ` · 源长 ${formatDurationClock(onlineDanmuNetDur)}` : ''}
                        </span>
                      </span>
                    ) : (
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        {danmuMatching
                          ? '正在自动拉取匹配的网播弹幕...'
                          : '点击上方「搜索匹配」即可自动关联网播弹幕并一键清洗'}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={handleApplyOnlineDanmuAndClean}
                    disabled={
                      report.verdict === 'different_version' ||
                      danmuMatching ||
                      !onlineDanmuPayload
                    }
                    className="px-4 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 text-white inline-flex items-center gap-1.5 shadow-xs cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    应用校时规则并一键清洗
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
