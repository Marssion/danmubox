import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clapperboard,
  Copy,
  FileText,
  Layers,
  Loader2,
  Mic,
  Pause,
  Pin,
  Play,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import type {
  AiModelConfig,
  ParsedDanmuItem,
  TimelineAlignConfig,
} from '../types/danmu';
import {
  applyTimelineAlignment,
  formatDeltaSec,
  formatDurationClock,
} from '../lib/timelineAlign';
import {
  blobToBase64,
  checkVideoAlignCapabilities,
  extractLocalSamplesViaServer,
  parseSubtitleFile,
  runMultiAnchorAutoAlign,
  synthesizeAnchorsToAlignConfig,
  transcribeAudioChunkViaProxy,
} from '../lib/autoAnchorAlign';
import type {
  AutoAnchorResult,
  DetectedAnchor,
  TranscriptLine,
  VideoAlignCapabilities,
} from '../lib/autoAnchorAlign';
import { formatYuanCost } from '../lib/aiUsageLedger';

interface VideoSyncModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  fileName: string;
  file?: File;
  pairedSubtitleFile?: File;
  iptvDurationSec?: number;
  netDurationSec?: number;
  danmuItems: ParsedDanmuItem[];
  initialAlignConfig: TimelineAlignConfig;
  aiConfig: AiModelConfig;
  siblingCount: number;
  initialTab?: 'visual' | 'auto';
  onApply: (config: TimelineAlignConfig) => void;
  onApplyToSeries?: (config: TimelineAlignConfig) => void;
}

export const VideoSyncModal: React.FC<VideoSyncModalProps> = ({
  open,
  onClose,
  title,
  fileName,
  file,
  pairedSubtitleFile,
  iptvDurationSec,
  netDurationSec,
  danmuItems,
  initialAlignConfig,
  aiConfig,
  siblingCount,
  initialTab = 'visual',
  onApply,
  onApplyToSeries,
}) => {
  const [activeTab, setActiveTab] = useState<'visual' | 'auto'>(initialTab);
  const [draftConfig, setDraftConfig] = useState<TimelineAlignConfig>(() => ({
    ...initialAlignConfig,
    enabled: true,
    iptvDurationSec: initialAlignConfig.iptvDurationSec ?? iptvDurationSec,
  }));

  // Video player state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoPlayError, setVideoPlayError] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDur, setVideoDur] = useState<number>(iptvDurationSec || netDurationSec || 0);

  // Danmu picker state
  const [searchQuery, setSearchQuery] = useState('');
  const [manualAnchors, setManualAnchors] = useState<DetectedAnchor[]>([]);

  // Auto-anchor state (Tab 2)
  const [capabilities, setCapabilities] = useState<VideoAlignCapabilities>({
    isLocalhost: false,
    ffmpegAvailable: false,
    asrConfigured: false,
  });
  const [subtitleName, setSubtitleName] = useState<string>('');
  const [transcriptLines, setTranscriptLines] = useState<TranscriptLine[]>([]);
  const [useAiRefinement, setUseAiRefinement] = useState<boolean>(
    aiConfig.mode !== 'rules-only' && Boolean(aiConfig.baseUrl?.trim())
  );
  const [autoRunning, setAutoRunning] = useState(false);
  const [autoStatus, setAutoStatus] = useState<string>('');
  const [autoError, setAutoError] = useState<string | null>(null);
  const [autoResult, setAutoResult] = useState<AutoAnchorResult | null>(null);

  // Local path & ASR settings (for ffmpeg / Whisper)
  const electronFilePath = (file as (File & { path?: string }) | undefined)?.path || '';
  const [localFilePath, setLocalFilePath] = useState<string>(electronFilePath);
  const [asrBaseUrl, setAsrBaseUrl] = useState<string>(aiConfig.baseUrl || '');
  const [asrApiKey, setAsrApiKey] = useState<string>(aiConfig.apiKey || '');
  const [asrModel, setAsrModel] = useState<string>('whisper-1');

  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    setDraftConfig({
      ...initialAlignConfig,
      enabled: true,
      iptvDurationSec: initialAlignConfig.iptvDurationSec ?? iptvDurationSec,
    });
    setManualAnchors([]);
    setAutoResult(null);
    setAutoError(null);
    setAutoStatus('');
    setLocalFilePath((file as (File & { path?: string }) | undefined)?.path || '');
    void checkVideoAlignCapabilities().then(setCapabilities);
  }, [open, initialTab, initialAlignConfig, iptvDurationSec, file]);

  // Create/revoke object URL for local video file
  useEffect(() => {
    if (!open || !file) {
      setVideoUrl(null);
      setVideoPlayError(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setVideoUrl(url);
    setVideoPlayError(null);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [open, file]);

  // Auto-load paired subtitle file if dropped alongside the video in MatchView
  useEffect(() => {
    if (!open || !pairedSubtitleFile) return;
    let cancelled = false;
    pairedSubtitleFile.text().then((txt) => {
      if (cancelled) return;
      const lines = parseSubtitleFile(txt, pairedSubtitleFile.name);
      setSubtitleName(pairedSubtitleFile.name);
      setTranscriptLines(lines);
    }).catch(() => {
      // ignore
    });
    return () => {
      cancelled = true;
    };
  }, [open, pairedSubtitleFile]);

  // Live aligned danmu preview under current draftConfig
  const alignedPreview = useMemo(() => {
    return applyTimelineAlignment(danmuItems, draftConfig, netDurationSec);
  }, [danmuItems, draftConfig, netDurationSec]);

  // Danmu active on screen at currentTime (within [currentTime - 5, currentTime + 0.5])
  const overlayComments = useMemo(() => {
    const out: ParsedDanmuItem[] = [];
    for (const item of alignedPreview.items) {
      if (item.time >= currentTime - 5 && item.time <= currentTime + 0.5) {
        out.push(item);
        if (out.length >= 6) break;
      }
      if (item.time > currentTime + 0.5) break;
    }
    return out;
  }, [alignedPreview.items, currentTime]);

  // Filter raw danmu list on right side (search mode OR window around videoTime - headOffset)
  const visibleRawDanmu = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      return danmuItems
        .filter((it) => it.text.toLowerCase().includes(q))
        .slice(0, 120);
    }
    const targetRawTime = Math.max(0, currentTime - (draftConfig.headOffsetSec || 0));
    const windowLow = Math.max(0, targetRawTime - 50);
    const windowHigh = targetRawTime + 50;
    const nearby = danmuItems.filter((it) => it.time >= windowLow && it.time <= windowHigh);
    if (nearby.length > 0) return nearby.slice(0, 120);
    // Fallback to nearest 80 comments
    return danmuItems.slice(0, 80);
  }, [danmuItems, searchQuery, currentTime, draftConfig.headOffsetSec]);

  // Multi-anchor synthesis preview (when user picks >= 2 manual anchors)
  const manualSynthesis = useMemo(() => {
    if (manualAnchors.length < 2) return null;
    return synthesizeAnchorsToAlignConfig({
      anchors: manualAnchors,
      iptvDurationSec: draftConfig.iptvDurationSec ?? iptvDurationSec,
      netDurationSec,
    });
  }, [manualAnchors, draftConfig.iptvDurationSec, iptvDurationSec, netDurationSec]);

  if (!open) return null;

  const effectiveDur = videoDur || iptvDurationSec || netDurationSec || 1800;

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, Math.min(effectiveDur, Math.round(sec * 10) / 10));
    setCurrentTime(clamped);
    if (videoRef.current && !videoPlayError) {
      try {
        videoRef.current.currentTime = clamped;
      } catch {
        // ignore
      }
    }
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || videoPlayError) return;
    if (v.paused) {
      void v.play().catch(() => {
        setVideoPlayError('浏览器无法直接解码该视频编码（如 MPEG-TS / H.265），可使用下方时间轴滑块或右侧「自动多点对齐」');
      });
    } else {
      v.pause();
    }
  };

  const handleAlignCommentToNow = (item: ParsedDanmuItem) => {
    // Viewer writes danmu ~1-2s after cue, or exact visual match; exact click uses round(currentTime - item.time)
    const nextDelta = Math.round(currentTime - item.time);
    setDraftConfig((prev) => ({
      ...prev,
      enabled: true,
      headOffsetSec: nextDelta,
      iptvDurationSec: prev.iptvDurationSec ?? iptvDurationSec,
    }));
  };

  const handleAddManualAnchor = (item: ParsedDanmuItem) => {
    const ratio = effectiveDur > 0 ? currentTime / effectiveDur : 0.5;
    const win: 'head' | 'mid' | 'tail' = ratio < 0.3 ? 'head' : ratio > 0.7 ? 'tail' : 'mid';
    const delta = Math.round(currentTime - item.time);
    const anchor: DetectedAnchor = {
      id: `man_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      window: win,
      videoTimeSec: Math.round(currentTime),
      danmuTimeSec: Math.round(item.time),
      deltaSec: delta,
      dialogueSample: `画面 ${formatDurationClock(currentTime)}`,
      danmuSample: item.text.slice(0, 36),
      confidence: 1,
      method: 'manual',
    };
    setManualAnchors((prev) => [...prev.filter((a) => Math.abs(a.danmuTimeSec - anchor.danmuTimeSec) > 15), anchor]);
  };

  const handleSubtitleFileChosen = async (f: File) => {
    setAutoError(null);
    try {
      const txt = await f.text();
      const lines = parseSubtitleFile(txt, f.name);
      if (lines.length === 0) {
        setAutoError('未能从该字幕文件中解析出有效时间轴与台词，请确认为标准 .srt / .ass / .vtt 文件');
        return;
      }
      setSubtitleName(f.name);
      setTranscriptLines(lines);
      setAutoStatus(`已载入字幕「${f.name}」，共 ${lines.length} 条台词，可直接点击运行 3 点锚定`);
    } catch (err) {
      setAutoError(err instanceof Error ? err.message : '读取字幕文件失败');
    }
  };

  const handleRunSubtitleAutoAlign = async (linesOverride?: TranscriptLine[]) => {
    const lines = linesOverride || transcriptLines;
    if (lines.length === 0) {
      setAutoError('请先导入 .srt / .ass / .vtt 字幕文件，或通过下方语音识别提取台词');
      return;
    }
    setAutoRunning(true);
    setAutoError(null);
    setAutoStatus(useAiRefinement ? '正在执行 3 窗口文本交叉相关 + AI 语义锚定精校...' : '正在执行 3 窗口（片头/中段/片尾）文本交叉相关...');
    try {
      const res = await runMultiAnchorAutoAlign({
        title,
        transcriptLines: lines,
        danmuItems,
        iptvDurationSec: draftConfig.iptvDurationSec ?? iptvDurationSec,
        netDurationSec,
        aiConfig,
        useAiRefinement,
      });
      setAutoResult(res);
      setAutoStatus(`已完成 3 窗口自动锚定（识别到 ${res.anchors.length} 个有效锚点）`);
    } catch (err) {
      setAutoError(err instanceof Error ? err.message : '自动对齐失败');
    } finally {
      setAutoRunning(false);
    }
  };

  const handleExtractEmbeddedSubtitle = async () => {
    if (!localFilePath.trim()) {
      setAutoError('请先填写本机视频的绝对路径（桌面版导入时会自动填充）');
      return;
    }
    setAutoRunning(true);
    setAutoError(null);
    setAutoStatus('正在调用本机 ffmpeg 提取视频内封软字幕轨...');
    try {
      const res = await extractLocalSamplesViaServer({
        filePath: localFilePath.trim(),
        durationSec: effectiveDur,
        mode: 'subtitle',
      });
      if (!res.ok || !res.srtText) {
        setAutoError(res.error || '未检测到内封软字幕轨，请改用外挂字幕或下方 3 段语音抽样识别');
        setAutoRunning(false);
        return;
      }
      const lines = parseSubtitleFile(res.srtText, 'embedded.srt');
      setSubtitleName('内封软字幕轨 (ffmpeg)');
      setTranscriptLines(lines);
      await handleRunSubtitleAutoAlign(lines);
    } catch (err) {
      setAutoError(err instanceof Error ? err.message : '提取内封字幕失败');
      setAutoRunning(false);
    }
  };

  const handleRunFfmpegWhisperAutoAlign = async () => {
    if (!localFilePath.trim()) {
      setAutoError('请先填写本机视频绝对路径（桌面版导入文件会自动带入）');
      return;
    }
    if (!asrBaseUrl.trim()) {
      setAutoError('请先填写语音识别（ASR）API Base URL（兼容 OpenAI / SiliconFlow SenseVoice / Groq Whisper）');
      return;
    }
    setAutoRunning(true);
    setAutoError(null);
    setAutoStatus('1/3 正在使用本机 ffmpeg 抽取片头 / 中段 / 片尾 3 段 16kHz 音频...');
    try {
      const extRes = await extractLocalSamplesViaServer({
        filePath: localFilePath.trim(),
        durationSec: effectiveDur,
        mode: 'audio',
      });
      if (!extRes.ok || !extRes.clips || extRes.clips.length === 0) {
        throw new Error(extRes.error || 'ffmpeg 抽样音频失败');
      }

      const allLines: TranscriptLine[] = [];
      for (let i = 0; i < extRes.clips.length; i++) {
        const clip = extRes.clips[i];
        const label = clip.id === 'head' ? '片头' : clip.id === 'mid' ? '中段' : '片尾';
        setAutoStatus(`2/3 正在识别${label}音频片段（${i + 1}/${extRes.clips.length}，起始 ${formatDurationClock(clip.startSec)}）...`);
        const tr = await transcribeAudioChunkViaProxy({
          audioBase64: clip.audioBase64,
          fileName: `${clip.id}.wav`,
          mimeType: clip.mimeType,
          baseUrl: asrBaseUrl.trim(),
          apiKey: asrApiKey.trim(),
          model: asrModel.trim() || 'whisper-1',
          language: 'zh',
          prompt: `影视剧《${title}》中文对白`,
          offsetSec: clip.startSec,
          windowHint: clip.id,
        });
        allLines.push(...tr.lines);
      }

      if (allLines.length === 0) {
        throw new Error('语音识别未返回有效对白文本，请检查音频轨或 ASR 模型配置');
      }

      setSubtitleName(`语音识别 3 窗口抽样 (${allLines.length} 句)`);
      setTranscriptLines(allLines);
      setAutoStatus('3/3 正在将 3 段识别对白与弹幕时间轴进行多点锚定比对...');
      await handleRunSubtitleAutoAlign(allLines);
    } catch (err) {
      setAutoError(err instanceof Error ? err.message : '语音识别自动对齐失败');
      setAutoRunning(false);
    }
  };

  const handleUploadAudioFileForAsr = async (f: File) => {
    if (!asrBaseUrl.trim()) {
      setAutoError('请先填写语音识别（ASR）API Base URL');
      return;
    }
    if (f.size > 24 * 1024 * 1024) {
      setAutoError('单个音频文件请控制在 24MB 以内（如 MP3/M4A 整集音频或片段）');
      return;
    }
    setAutoRunning(true);
    setAutoError(null);
    setAutoStatus(`正在上传音频「${f.name}」进行语音识别...`);
    try {
      const b64 = await blobToBase64(f);
      const tr = await transcribeAudioChunkViaProxy({
        audioBase64: b64,
        fileName: f.name,
        mimeType: f.type || 'audio/mpeg',
        baseUrl: asrBaseUrl.trim(),
        apiKey: asrApiKey.trim(),
        model: asrModel.trim() || 'whisper-1',
        language: 'zh',
        prompt: `影视剧《${title}》中文对白`,
        offsetSec: 0,
      });
      if (tr.lines.length === 0) {
        throw new Error('语音识别未返回有效带时间戳的对白');
      }
      setSubtitleName(`音频 ASR：${f.name}`);
      setTranscriptLines(tr.lines);
      await handleRunSubtitleAutoAlign(tr.lines);
    } catch (err) {
      setAutoError(err instanceof Error ? err.message : '音频识别失败');
      setAutoRunning(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
      <div className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/80 px-5 py-3.5 dark:border-slate-800 dark:bg-slate-900/90">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Clapperboard className="h-4.5 w-4.5 shrink-0 text-blue-600 dark:text-blue-400" />
              <h3 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                时间轴精准校对 · {title}
              </h3>
              {iptvDurationSec && netDurationSec && (
                <span className="rounded bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                  本地 {formatDurationClock(iptvDurationSec)} vs 源 {formatDurationClock(netDurationSec)}（ΔT{' '}
                  {formatDeltaSec(iptvDurationSec - netDurationSec)}）
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
              {fileName} · 共 {danmuItems.length.toLocaleString()} 条弹幕
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setActiveTab('visual')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === 'visual'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                <Play className="h-3.5 w-3.5" />
                画面一键对点
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('auto')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === 'auto'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                自动多点对齐（字幕 / 语音）
              </button>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              aria-label="关闭"
            >
              <X className="h-4.5 w-4.5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {activeTab === 'visual' ? (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Left: Local Video Player + Live Danmu Overlay */}
              <div className="space-y-3 lg:col-span-7">
                <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-slate-200 bg-slate-950 dark:border-slate-700">
                  {videoUrl && !videoPlayError ? (
                    <video
                      ref={videoRef}
                      src={videoUrl}
                      className="h-full w-full object-contain"
                      playsInline
                      onLoadedMetadata={(e) => {
                        const d = e.currentTarget.duration;
                        if (Number.isFinite(d) && d > 0) setVideoDur(Math.round(d));
                      }}
                      onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                      onPlay={() => setIsPlaying(true)}
                      onPause={() => setIsPlaying(false)}
                      onError={() =>
                        setVideoPlayError(
                          '浏览器暂不支持直接播放该编码格式（如 MPEG-TS 或 H.265/杜比），您仍可使用下方时间轴或切换到「自动多点对齐（字幕/语音）」完成精准校时。'
                        )
                      }
                    />
                  ) : (
                    <div className="flex h-full flex-col items-center justify-center p-6 text-center text-slate-300">
                      <Clapperboard className="mb-2 h-8 w-8 text-slate-500" />
                      <div className="text-xs font-medium text-slate-200">
                        {videoPlayError || '未关联本地可播放视频文件（文本粘贴任务）'}
                      </div>
                      <div className="mt-1.5 text-[11px] text-slate-400">
                        可在下方拖动模拟播放时间点，或在右侧找到对应弹幕点击「对齐此刻」
                      </div>
                    </div>
                  )}

                  {/* Live Aligned Danmu Overlay Preview */}
                  {overlayComments.length > 0 && (
                    <div className="pointer-events-none absolute inset-x-0 top-2.5 flex flex-col gap-1 px-3">
                      {overlayComments.map((c, idx) => (
                        <div
                          key={`${c.time}_${idx}`}
                          className="w-fit max-w-[92%] truncate rounded bg-slate-950/65 px-2 py-0.5 text-xs font-medium text-white shadow-xs backdrop-blur-xs"
                        >
                          <span className="mr-1.5 font-mono text-[10px] text-sky-300">
                            {formatDurationClock(c.time)}
                          </span>
                          {c.text}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Bottom clock badge */}
                  <div className="pointer-events-none absolute bottom-2 right-2 rounded bg-black/70 px-2 py-0.5 font-mono text-xs text-white">
                    {formatDurationClock(currentTime)} / {formatDurationClock(effectiveDur)}
                  </div>
                </div>

                {/* Scrubber & Quick Jump Controls */}
                <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-800/40">
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={togglePlay}
                      disabled={!videoUrl || Boolean(videoPlayError)}
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
                    >
                      {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(1, effectiveDur)}
                      step={0.5}
                      value={Math.min(currentTime, Math.max(1, effectiveDur))}
                      onChange={(e) => seekTo(Number(e.target.value))}
                      className="h-1.5 flex-1 cursor-pointer accent-blue-600"
                    />
                    <span className="w-16 text-right font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                      {formatDurationClock(currentTime)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1">
                      {[
                        { label: '00:00 开头', t: 0 },
                        { label: '01:30 片头后', t: Math.min(90, effectiveDur * 0.2) },
                        { label: '中段 50%', t: Math.round(effectiveDur * 0.5) },
                        { label: '尾前 90s', t: Math.max(0, effectiveDur - 90) },
                      ].map((q) => (
                        <button
                          key={q.label}
                          type="button"
                          onClick={() => seekTo(q.t)}
                          className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          {q.label}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-1">
                      {[-5, -1, 1, 5].map((step) => (
                        <button
                          key={step}
                          type="button"
                          onClick={() => seekTo(currentTime + step)}
                          className="rounded border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        >
                          {step > 0 ? `+${step}s` : `${step}s`}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Live Calibration Bar */}
                <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900/50 dark:bg-blue-950/20">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-blue-900 dark:text-blue-200">
                        当前片头偏移 Δt：
                      </span>
                      <span className="rounded bg-white px-2 py-0.5 font-mono text-sm font-bold text-blue-700 shadow-2xs dark:bg-slate-900 dark:text-blue-300">
                        {formatDeltaSec(draftConfig.headOffsetSec)}
                      </span>
                      <div className="flex items-center gap-1">
                        {[-5, -1, 1, 5].map((d) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() =>
                              setDraftConfig((p) => ({
                                ...p,
                                enabled: true,
                                headOffsetSec: Math.round((p.headOffsetSec || 0) + d),
                              }))
                            }
                            className="rounded border border-blue-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-slate-900 dark:text-blue-300"
                          >
                            {d > 0 ? `+${d}` : d}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() =>
                            setDraftConfig((p) => ({
                              ...p,
                              headOffsetSec: 0,
                              segments: [],
                            }))
                          }
                          className="inline-flex items-center gap-0.5 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        >
                          <RotateCcw className="h-3 w-3" />
                          归零
                        </button>
                      </div>
                    </div>

                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draftConfig.tailTrimToIptv}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, tailTrimToIptv: e.target.checked }))
                        }
                        className="rounded border-slate-300 text-blue-600"
                      />
                      裁掉超过本地片长的片尾弹幕
                    </label>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-600 dark:text-slate-400">
                    <span>
                      校时后保留{' '}
                      <strong className="text-slate-900 dark:text-slate-100">
                        {alignedPreview.summary.outputCount.toLocaleString()}
                      </strong>{' '}
                      条
                    </span>
                    {alignedPreview.summary.droppedHead > 0 && (
                      <span>丢弃片头越界 {alignedPreview.summary.droppedHead} 条</span>
                    )}
                    {alignedPreview.summary.droppedCut > 0 && (
                      <span>删减段剔除 {alignedPreview.summary.droppedCut} 条</span>
                    )}
                    {alignedPreview.summary.droppedTail > 0 && (
                      <span>裁切多余片尾 {alignedPreview.summary.droppedTail} 条</span>
                    )}
                    {draftConfig.segments.length > 0 && (
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 font-medium text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                        已含 {draftConfig.segments.length} 条中段删减/插播规则
                      </span>
                    )}
                  </div>
                </div>

                {/* Manual Multi-Anchor List (when >= 1 anchor pinned) */}
                {manualAnchors.length > 0 && (
                  <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 dark:border-indigo-900/50 dark:bg-indigo-950/20">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-900 dark:text-indigo-200">
                        <Layers className="h-3.5 w-3.5" />
                        多点锚定记录（已记录 {manualAnchors.length} 个点，记满 2~3 点可自动推算中段删减/插播）
                      </div>
                      <button
                        type="button"
                        onClick={() => setManualAnchors([])}
                        className="text-[11px] text-slate-500 hover:text-rose-600"
                      >
                        清空
                      </button>
                    </div>
                    <div className="mt-2 space-y-1">
                      {manualAnchors.map((a) => (
                        <div
                          key={a.id}
                          className="flex items-center justify-between gap-2 rounded bg-white px-2.5 py-1 text-[11px] dark:bg-slate-900"
                        >
                          <div className="min-w-0 truncate text-slate-700 dark:text-slate-300">
                            <span className="mr-1.5 font-mono font-semibold text-indigo-600 dark:text-indigo-400">
                              画面 {formatDurationClock(a.videoTimeSec)} ↔ 弹幕 {formatDurationClock(a.danmuTimeSec)}
                            </span>
                            <span className="mr-1.5 rounded bg-slate-100 px-1 font-mono font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                              Δt {formatDeltaSec(a.deltaSec)}
                            </span>
                            <span className="text-slate-500">{a.danmuSample}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setManualAnchors((prev) => prev.filter((x) => x.id !== a.id))
                            }
                            className="shrink-0 text-slate-400 hover:text-rose-600"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                    {manualSynthesis && (
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-white p-2 text-[11px] dark:border-indigo-800 dark:bg-slate-900">
                        <span className="text-slate-700 dark:text-slate-300">
                          {manualSynthesis.explanation}
                        </span>
                        <button
                          type="button"
                          onClick={() => setDraftConfig(manualSynthesis.recommendedConfig)}
                          className="shrink-0 rounded-md bg-indigo-600 px-2.5 py-1 font-medium text-white hover:bg-indigo-700"
                        >
                          采纳推算规则
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Right: Searchable / Time-Windowed Danmu Picker */}
              <div className="flex max-h-[540px] flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:col-span-5">
                <div className="border-b border-slate-200 p-3 dark:border-slate-800">
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    选一条画面正在吐槽的弹幕 → 一键对齐此刻
                  </div>
                  <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                    暂停在正片第一句或明显名场面，点击右侧对应弹幕的「对齐此刻」，立即算准 Δt
                  </div>
                  <div className="relative mt-2">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索关键词（如角色名、台词、片头、预告）..."
                      className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>
                </div>

                <div className="flex-1 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800/80">
                  {visibleRawDanmu.length === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-400">
                      当前时间窗口暂无弹幕，请拖动视频进度或输入关键词搜索
                    </div>
                  ) : (
                    visibleRawDanmu.map((item, idx) => {
                      const impliedDelta = Math.round(currentTime - item.time);
                      return (
                        <div
                          key={`${item.time}_${idx}`}
                          className="flex items-start justify-between gap-2 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800/50"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-mono text-[11px]">
                              <span className="font-semibold text-blue-600 dark:text-blue-400">
                                源 {formatDurationClock(item.time)}
                              </span>
                              <span className="text-slate-400">→</span>
                              <span className="text-slate-500 dark:text-slate-400">
                                若对齐此刻 Δt={formatDeltaSec(impliedDelta)}
                              </span>
                            </div>
                            <div className="mt-0.5 break-words text-xs text-slate-800 dark:text-slate-200">
                              {item.text}
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-col gap-1">
                            <button
                              type="button"
                              onClick={() => handleAlignCommentToNow(item)}
                              className="rounded bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700"
                            >
                              对齐此刻
                            </button>
                            <button
                              type="button"
                              onClick={() => handleAddManualAnchor(item)}
                              title="记录此点作为多点锚定之一（片头/中段/片尾各记一点可自动检测中段删减）"
                              className="inline-flex items-center justify-center gap-0.5 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-600 hover:bg-indigo-50 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                            >
                              <Pin className="h-2.5 w-2.5" />
                              记锚点
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          ) : (
            /* Tab 2: Multi-Anchor Auto-Alignment (Subtitle / Local FFmpeg + Whisper ASR) */
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Method A: Subtitle File Auto-Anchor */}
                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-800/40">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                      <FileText className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      方式 A：本地字幕文件 3 点自动锚定（推荐，最快最准）
                    </div>
                    <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                      .srt / .ass / .vtt
                    </span>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    将同集本地字幕文件拖入或选择后，系统自动在片头 / 中段 / 片尾 3 个窗口比对「台词 ↔ 弹幕」，一次判定是纯片尾裁切、片头整体偏移还是中段删减/插播。
                  </p>

                  <input
                    ref={subtitleInputRef}
                    type="file"
                    accept=".srt,.ass,.ssa,.vtt"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleSubtitleFileChosen(f);
                      e.target.value = '';
                    }}
                  />

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => subtitleInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {subtitleName ? `重新选择字幕（已载入：${subtitleName}）` : '选择本地字幕文件'}
                    </button>

                    <button
                      type="button"
                      disabled={autoRunning || transcriptLines.length === 0}
                      onClick={() => void handleRunSubtitleAutoAlign()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-45"
                    >
                      {autoRunning ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Wand2 className="h-3.5 w-3.5" />
                      )}
                      开始 3 点自动锚定
                    </button>
                  </div>

                  <label className="mt-3 flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={useAiRefinement}
                      onChange={(e) => setUseAiRefinement(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600"
                    />
                    结合已配置的 AI 模型做语义锚定精校（推荐开启，能识别观众吐槽与台词的语义对应）
                  </label>
                </div>

                {/* Method B: Local FFmpeg / Whisper ASR Auto-Anchor */}
                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-800/40">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                      <Mic className="h-4 w-4 text-violet-600 dark:text-violet-400" />
                      方式 B：无外挂字幕时 → 语音识别（Whisper / SenseVoice ASR）
                    </div>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        capabilities.ffmpegAvailable
                          ? 'bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300'
                          : 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {capabilities.ffmpegAvailable ? '本机 ffmpeg 就绪' : '音频上传模式'}
                    </span>
                  </div>

                  <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <input
                      type="text"
                      value={asrBaseUrl}
                      onChange={(e) => setAsrBaseUrl(e.target.value)}
                      placeholder="ASR Base URL（如 https://api.siliconflow.cn/v1）"
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-800 outline-none focus:border-violet-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 sm:col-span-2"
                    />
                    <input
                      type="text"
                      value={asrModel}
                      onChange={(e) => setAsrModel(e.target.value)}
                      placeholder="模型如 whisper-1 / SenseVoiceSmall"
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-800 outline-none focus:border-violet-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                    />
                  </div>
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      type="password"
                      value={asrApiKey}
                      onChange={(e) => setAsrApiKey(e.target.value)}
                      placeholder="ASR API Key（留空则复用设置或服务端密钥）"
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-800 outline-none focus:border-violet-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                    />
                    {capabilities.ffmpegAvailable && (
                      <input
                        type="text"
                        value={localFilePath}
                        onChange={(e) => setLocalFilePath(e.target.value)}
                        placeholder="本机视频绝对路径（如 /Users/.../01.mp4）"
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-800 outline-none focus:border-violet-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                      />
                    )}
                  </div>

                  <input
                    ref={audioInputRef}
                    type="file"
                    accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUploadAudioFileForAsr(f);
                      e.target.value = '';
                    }}
                  />

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {capabilities.ffmpegAvailable && (
                      <>
                        <button
                          type="button"
                          disabled={autoRunning || !localFilePath.trim()}
                          onClick={() => void handleExtractEmbeddedSubtitle()}
                          className="inline-flex items-center gap-1 rounded-lg border border-violet-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-violet-700 hover:bg-violet-50 disabled:opacity-45 dark:border-violet-800 dark:bg-slate-900 dark:text-violet-300"
                        >
                          提取内封字幕对齐
                        </button>
                        <button
                          type="button"
                          disabled={autoRunning || !localFilePath.trim()}
                          onClick={() => void handleRunFfmpegWhisperAutoAlign()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-violet-700 disabled:opacity-45"
                        >
                          {autoRunning ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Mic className="h-3.5 w-3.5" />
                          )}
                          3 段音频抽样 + ASR 自动对齐
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={autoRunning}
                      onClick={() => audioInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      上传音频文件识别（≤24MB）
                    </button>
                  </div>
                </div>
              </div>

              {/* Status / Error banner */}
              {autoStatus && !autoError && (
                <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800 dark:border-blue-900/50 dark:bg-blue-950/30 dark:text-blue-200">
                  {autoRunning ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{autoStatus}</span>
                </div>
              )}
              {autoError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300">
                  {autoError}
                </div>
              )}

              {/* Auto-Anchor Result Cards */}
              {autoResult && (
                <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 dark:border-emerald-900/50 dark:bg-emerald-950/20">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="h-4.5 w-4.5 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
                        自动分析结论：{autoResult.pattern === 'tail_only'
                          ? '纯片尾裁切（片头 0 偏移）'
                          : autoResult.pattern === 'head_offset'
                            ? `片头整体偏移 ${formatDeltaSec(autoResult.recommendedConfig.headOffsetSec)}`
                            : autoResult.pattern === 'mid_cut'
                              ? '检测到中段删减'
                              : autoResult.pattern === 'mid_insert'
                                ? '检测到中段插播广告'
                                : autoResult.pattern === 'synced'
                                  ? '时间轴已对齐'
                                  : '低置信度（建议切回画面对点复核）'}
                      </span>
                      {autoResult.usedAiRefinement && (
                        <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-950/60 dark:text-violet-300">
                          AI 语义精校
                        </span>
                      )}
                      {autoResult.aiUsage && (
                        <span
                          className="rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[10px] text-blue-700 border border-blue-200/80 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800/70"
                          title={`模型 ${autoResult.aiUsage.model}｜输入 ${autoResult.aiUsage.promptTokens.toLocaleString()} / 输出 ${autoResult.aiUsage.completionTokens.toLocaleString()}`}
                        >
                          {autoResult.aiUsage.totalTokens.toLocaleString()} Tokens ·{' '}
                          {formatYuanCost(autoResult.aiUsage.estimatedCostYuan)}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setDraftConfig(autoResult.recommendedConfig);
                        setActiveTab('visual');
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      采纳配置并切回画面核验
                    </button>
                  </div>

                  <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                    {autoResult.explanation}
                  </p>

                  {autoResult.anchors.length > 0 && (
                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                      {autoResult.anchors.map((a) => (
                        <div
                          key={a.id}
                          className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900"
                        >
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              {a.window === 'head'
                                ? '片头窗口 (Head)'
                                : a.window === 'mid'
                                  ? '中段窗口 (Mid)'
                                  : '片尾窗口 (Tail)'}
                            </span>
                            <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono font-bold text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                              Δt {formatDeltaSec(a.deltaSec)}
                            </span>
                          </div>
                          <div className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            本地 {formatDurationClock(a.videoTimeSec)} ↔ 弹幕 {formatDurationClock(a.danmuTimeSec)} · 置信度{' '}
                            {Math.round(a.confidence * 100)}%
                          </div>
                          <div className="mt-1.5 space-y-1 text-[11px]">
                            <div className="truncate text-slate-700 dark:text-slate-300">
                              <span className="text-slate-400">台词：</span>
                              {a.dialogueSample}
                            </div>
                            <div className="truncate text-blue-700 dark:text-blue-300">
                              <span className="text-slate-400">弹幕：</span>
                              {a.danmuSample}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/80 px-5 py-3 dark:border-slate-800 dark:bg-slate-900/90">
          <div className="text-xs text-slate-600 dark:text-slate-400">
            待保存配置：片头偏移{' '}
            <strong className="font-mono text-slate-900 dark:text-slate-100">
              {formatDeltaSec(draftConfig.headOffsetSec)}
            </strong>
            ，中段规则{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {draftConfig.segments.length}
            </strong>{' '}
            条，裁切越界片尾：
            <strong className="text-slate-900 dark:text-slate-100">
              {draftConfig.tailTrimToIptv ? '开启' : '关闭'}
            </strong>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                onApply({ ...draftConfig, enabled: true });
                onClose();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              应用到本集
            </button>
            {siblingCount > 0 && onApplyToSeries && (
              <button
                type="button"
                onClick={() => {
                  onApplyToSeries({ ...draftConfig, enabled: true });
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-700"
              >
                <Copy className="h-3.5 w-3.5" />
                应用并套用到同剧其余 {siblingCount} 集
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
