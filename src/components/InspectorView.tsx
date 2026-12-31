import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  FileUp,
  Film,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Search,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  ParsedDanmuItem,
} from '../types/danmu';
import {
  convertToAss,
  formatSeconds,
  getDanmuModeLabel,
  IPTV_DANMU_RAW_FORMAT,
  parseDanmuText,
  sanitizeFileName,
  serializeToArtplayerJson,
  serializeToBiliXml,
  serializeToDdplayJson,
  serializeToDplayerJson,
  serializeToIptvRawV1,
  triggerBrowserDownload,
  validateIptvRawV1Json,
} from '../lib/danmuFormats';

interface InspectorViewProps {
  payload: DanmuInspectionPayload | null;
  settings: AppSettings;
  defaultLocalVideo?: { file: File; name: string } | null;
  onLocalVideoSelected?: (file: File | null) => void;
  onLoadLocalPayload: (payload: DanmuInspectionPayload) => void;
  onSendToCleaner?: (payload: DanmuInspectionPayload) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type ExportTarget =
  | 'iptv-raw-v1'
  | 'xml'
  | 'json'
  | 'ass'
  | 'dplayer.json'
  | 'artplayer.json';

interface ScheduledDanmu {
  item: ParsedDanmuItem;
  key: string;
  renderMode: 'scroll' | 'top' | 'bottom';
  lane: number;
  startTime: number;
  endTime: number;
  duration: number;
  width: number;
  speed: number; // px / s for scroll
  renderColor: string;
}

const IPTV_TRACK_COUNT = 3;
const FULL_TRACK_COUNT = 8;
// Fixed 1920x1080 TV virtual canvas so track collision & drop counts match actual TV playback regardless of browser preview size
const TV_VIRTUAL_W = 1920;
const TV_TRACK_GAP_PX = 56;
const TV_TOP_MARGIN_PX = 28;
const TV_IPTV_TRACK_HEIGHT_PX = 60;
const TV_IPTV_TRACK_ROW_GAP_PX = 10;

type StbCapMode = 'standard' | 'lowend';
const STB_CAP_PROFILES: Record<
  StbCapMode,
  { label: string; maxTotal: number; maxPerLane: number }
> = {
  standard: { label: '标准机顶盒', maxTotal: 24, maxPerLane: 8 },
  lowend: { label: '低端机顶盒', maxTotal: 12, maxPerLane: 4 },
};

let cachedMeasureCtx: CanvasRenderingContext2D | null = null;
function measureDanmuWidth(text: string, fontPx: number): number {
  if (typeof document !== 'undefined') {
    if (!cachedMeasureCtx) {
      const canvas = document.createElement('canvas');
      cachedMeasureCtx = canvas.getContext('2d');
    }
    if (cachedMeasureCtx) {
      cachedMeasureCtx.font = `500 ${fontPx}px "DM Sans", "PingFang SC", "Microsoft YaHei", sans-serif`;
      return Math.ceil(cachedMeasureCtx.measureText(text).width);
    }
  }
  let w = 0;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 127 ? fontPx : fontPx * 0.58;
  }
  return Math.ceil(w);
}

function pickInitialExportTarget(fmt: AppSettings['defaultFormat']): ExportTarget {
  if (
    fmt === 'iptv-raw-v1' ||
    fmt === 'xml' ||
    fmt === 'json' ||
    fmt === 'ass' ||
    fmt === 'dplayer.json' ||
    fmt === 'artplayer.json'
  ) {
    return fmt;
  }
  return 'iptv-raw-v1';
}

export const InspectorView: React.FC<InspectorViewProps> = ({
  payload,
  settings,
  defaultLocalVideo,
  onLocalVideoSelected,
  onLoadLocalPayload,
  onSendToCleaner,
  onNotify,
}) => {
  const [filterQuery, setFilterQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<'all' | 'scroll' | 'top' | 'bottom'>('all');
  const [exportTarget, setExportTarget] = useState<ExportTarget>(() =>
    pickInitialExportTarget(settings.defaultFormat)
  );
  const [exportFilteredOnly, setExportFilteredOnly] = useState(false);
  const [iptvRenderMode, setIptvRenderMode] = useState<boolean>(
    () => Boolean(payload?.iptvMeta) || payload?.rawFormat === 'iptv-raw-v1'
  );
  const [stbCapMode, setStbCapMode] = useState<StbCapMode>('standard');
  const [dropOnOverflow, setDropOnOverflow] = useState<boolean>(true);
  const [importError, setImportError] = useState<string | null>(null);

  // Stage simulator state
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<1 | 2 | 4>(1);
  const [stageWidth, setStageWidth] = useState(560);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Original background video state (auto-filled from Version Diff / Match or picked locally)
  const [videoFile, setVideoFile] = useState<File | null>(
    () => payload?.localVideoFile || defaultLocalVideo?.file || null
  );
  const [videoObjectUrl, setVideoObjectUrl] = useState<string | null>(null);
  const [videoDurationSec, setVideoDurationSec] = useState<number | null>(null);
  const [videoPlayError, setVideoPlayError] = useState<string | null>(null);
  const [videoMuted, setVideoMuted] = useState<boolean>(false);

  const stageWrapperRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const items = payload?.items || [];

  // Auto-sync background video when payload or shared activeLocalVideo changes
  useEffect(() => {
    const incoming = payload?.localVideoFile || defaultLocalVideo?.file || null;
    if (incoming && incoming !== videoFile) {
      setVideoFile(incoming);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload?.localVideoFile, defaultLocalVideo?.file]);

  // Manage object URL lifecycle for local background video
  useEffect(() => {
    if (!videoFile) {
      setVideoObjectUrl(null);
      setVideoDurationSec(null);
      setVideoPlayError(null);
      return;
    }
    const url = URL.createObjectURL(videoFile);
    setVideoObjectUrl(url);
    setVideoDurationSec(null);
    setVideoPlayError(null);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [videoFile]);

  // Track real pixel width of the 16:9 stage purely for proportional visual scaling (never alters TV collision math)
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setStageWidth(w);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [items.length, isFullscreen]);

  // Keep fullscreen state synchronized with browser ESC / fullscreenchange events
  useEffect(() => {
    const onFsChange = () => {
      if (!document.fullscreenElement) {
        setIsFullscreen(false);
      } else {
        setIsFullscreen(true);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        if (document.fullscreenElement) {
          void document.exitFullscreen();
        } else {
          setIsFullscreen(false);
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isFullscreen]);

  const handleToggleFullscreen = async () => {
    const wrapper = stageWrapperRef.current;
    if (isFullscreen) {
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen();
        } catch {
          setIsFullscreen(false);
        }
      } else {
        setIsFullscreen(false);
      }
      return;
    }
    if (wrapper && wrapper.requestFullscreen) {
      try {
        await wrapper.requestFullscreen();
        setIsFullscreen(true);
        return;
      } catch {
        // Fallback to viewport-wide overlay fullscreen (e.g. inside iframe environments)
      }
    }
    setIsFullscreen(true);
  };

  // Virtual TV font size & dynamic visual scale ratio (stageWidth / 1920)
  const tvFontPx = Math.max(28, Math.min(48, settings.assConfig.fontSize || 38));
  const tvLaneHeightPx = Math.round(tvFontPx * 1.48);
  const visualScale = Math.max(0.2, stageWidth / TV_VIRTUAL_W);
  const renderFontPx = Math.max(10, Number((tvFontPx * visualScale).toFixed(1)));
  const renderLineHeightPx = iptvRenderMode
    ? Math.max(12, Math.round(TV_IPTV_TRACK_HEIGHT_PX * visualScale))
    : Math.max(14, Math.round(renderFontPx * 1.42));

  const maxDuration = useMemo(() => {
    const candidates: number[] = [];
    if (videoDurationSec && videoDurationSec > 0) candidates.push(videoDurationSec);
    if (payload?.videoDuration && payload.videoDuration > 0) candidates.push(payload.videoDuration);
    if (items.length > 0) {
      const lastTime = items.reduce((max, it) => (it.time > max ? it.time : max), 0);
      candidates.push(Math.max(10, Math.ceil(lastTime + 10)));
    }
    return candidates.length > 0 ? Math.max(...candidates) : 0;
  }, [payload, items, videoDurationSec]);

  const firstItemTime = useMemo(() => {
    if (items.length === 0) return 0;
    return items[0].time;
  }, [items]);

  const seekStageTime = (sec: number) => {
    const clamped = Math.max(0, Math.min(maxDuration || sec, sec));
    setCurrentTime(clamped);
    const v = videoRef.current;
    if (v && videoObjectUrl && !videoPlayError) {
      try {
        if (Math.abs(v.currentTime - clamped) > 0.15) {
          v.currentTime = clamped;
        }
      } catch {
        // ignore seek errors while metadata loads
      }
    }
  };

  // Reset stage & auto-seek slightly past first danmaku so tracks are immediately active
  useEffect(() => {
    setIsPlaying(false);
    setImportError(null);
    if (payload && payload.items.length > 0) {
      const startAt = Math.min(
        Math.max(0, payload.items[0].time + 1.5),
        Math.max(
          10,
          payload.videoDuration ||
            payload.items[payload.items.length - 1].time + 10
        )
      );
      setCurrentTime(startAt);
      if (videoRef.current && videoObjectUrl && !videoPlayError) {
        try {
          videoRef.current.pause();
          videoRef.current.currentTime = startAt;
        } catch {
          // ignore
        }
      }
      setIptvRenderMode(
        Boolean(payload.iptvMeta) || payload.rawFormat === 'iptv-raw-v1'
      );
    } else {
      setCurrentTime(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload]);

  // Keep <video> element playbackRate & play/pause synced with stage simulator
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !videoObjectUrl || videoPlayError) return;
    v.playbackRate = playbackRate;
    v.muted = videoMuted;
    if (isPlaying) {
      if (Math.abs(v.currentTime - currentTime) > 0.4) {
        try {
          v.currentTime = currentTime;
        } catch {
          // ignore
        }
      }
      void v.play().catch(() => {
        // Fallback silently to RAF timer if browser blocks unmuted autoplay or codec unsupported
      });
    } else if (!v.paused) {
      v.pause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, playbackRate, videoMuted, videoObjectUrl, videoPlayError]);

  // Smooth 60fps requestAnimationFrame playback timer (locks onto <video>.currentTime when playing video)
  useEffect(() => {
    if (!isPlaying || maxDuration <= 0) return;
    let rafId = 0;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000) * playbackRate;
      lastTs = now;
      const v = videoRef.current;
      if (v && videoObjectUrl && !videoPlayError && !v.paused && v.readyState >= 2) {
        const vt = v.currentTime;
        setCurrentTime(vt);
        if (v.ended || vt >= maxDuration) {
          setIsPlaying(false);
          return;
        }
      } else {
        setCurrentTime((prev) => {
          const next = prev + dt;
          if (next >= maxDuration) {
            setIsPlaying(false);
            return maxDuration;
          }
          return next;
        });
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, maxDuration, playbackRate, videoObjectUrl, videoPlayError]);

  const filteredItems = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (!iptvRenderMode) {
        if (
          modeFilter === 'scroll' &&
          item.mode !== 1 &&
          item.mode !== 2 &&
          item.mode !== 3
        ) {
          return false;
        }
        if (modeFilter === 'top' && item.mode !== 5) return false;
        if (modeFilter === 'bottom' && item.mode !== 4) return false;
      }
      if (
        q &&
        !item.text.toLowerCase().includes(q) &&
        !item.uid.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [items, filterQuery, modeFilter, iptvRenderMode]);

  /**
   * Real-world top-down continuous collision-free track scheduler (matching Bilibili / Tencent / IPTV engines):
   * - IPTV v1 mode: strictly 3 top tracks (lanes 0, 1, 2), all-white scrolling, fixed font size, reading only p[1].
   * - Standard mode: 8 scroll tracks + top/bottom fixed tracks, honoring original mode & color.
   * - Every track packs comments head-to-tail continuously without overlap (tail enters + catch-up safety check).
   */
  const {
    scheduled,
    droppedCount,
    droppedCapCount,
    droppedTrackCount,
    trackCount,
    stbCapProfile,
  } = useMemo(() => {
    const lanes = iptvRenderMode ? IPTV_TRACK_COUNT : FULL_TRACK_COUNT;
    const scrollDur = Math.max(4, settings.assConfig.scrollDuration || 12);
    const staticDur = Math.max(2, settings.assConfig.staticDuration || 5);
    const safeStageW = TV_VIRTUAL_W;
    const capProfile = STB_CAP_PROFILES[stbCapMode];

    const scrollTracks: Array<{
      startTime: number;
      endTime: number;
      width: number;
      speed: number;
    } | null> = new Array(lanes).fill(null);
    const laneActiveEnds: number[][] = Array.from({ length: lanes }, () => []);
    const topTrackEnds: number[] = new Array(lanes).fill(-9999);
    const bottomTrackEnds: number[] = new Array(4).fill(-9999);

    const out: ScheduledDanmu[] = [];
    let droppedTrack = 0;
    let droppedCap = 0;

    for (let i = 0; i < filteredItems.length; i++) {
      const item = filteredItems[i];
      const renderMode: 'scroll' | 'top' | 'bottom' = iptvRenderMode
        ? 'scroll'
        : item.mode === 5
          ? 'top'
          : item.mode === 4
            ? 'bottom'
            : 'scroll';

      const renderColor = iptvRenderMode ? '#FFFFFF' : item.colorHex || '#FFFFFF';

      if (renderMode === 'top') {
        let chosen = -1;
        for (let l = 0; l < topTrackEnds.length; l++) {
          if (topTrackEnds[l] <= item.time) {
            chosen = l;
            break;
          }
        }
        if (chosen === -1) {
          if (dropOnOverflow) {
            droppedTrack++;
            continue;
          }
          chosen = 0;
          for (let l = 1; l < topTrackEnds.length; l++) {
            if (topTrackEnds[l] < topTrackEnds[chosen]) chosen = l;
          }
        }
        topTrackEnds[chosen] = item.time + staticDur;
        out.push({
          item,
          key: `${item.id}-${i}`,
          renderMode: 'top',
          lane: chosen,
          startTime: item.time,
          endTime: item.time + staticDur,
          duration: staticDur,
          width: 0,
          speed: 0,
          renderColor,
        });
        continue;
      }

      if (renderMode === 'bottom') {
        let chosen = -1;
        for (let l = 0; l < bottomTrackEnds.length; l++) {
          if (bottomTrackEnds[l] <= item.time) {
            chosen = l;
            break;
          }
        }
        if (chosen === -1) {
          if (dropOnOverflow) {
            droppedTrack++;
            continue;
          }
          chosen = 0;
          for (let l = 1; l < bottomTrackEnds.length; l++) {
            if (bottomTrackEnds[l] < bottomTrackEnds[chosen]) chosen = l;
          }
        }
        bottomTrackEnds[chosen] = item.time + staticDur;
        out.push({
          item,
          key: `${item.id}-${i}`,
          renderMode: 'bottom',
          lane: chosen,
          startTime: item.time,
          endTime: item.time + staticDur,
          duration: staticDur,
          width: 0,
          speed: 0,
          renderColor,
        });
        continue;
      }

      // IPTV 3-track hard simultaneous on-screen cap (standard: 24 total / 8 per track; low-end: 12 total / 4 per track)
      if (iptvRenderMode) {
        let totalActive = 0;
        for (let l = 0; l < lanes; l++) {
          const activeList = laneActiveEnds[l];
          let writeIdx = 0;
          for (let k = 0; k < activeList.length; k++) {
            if (activeList[k] > item.time) {
              activeList[writeIdx++] = activeList[k];
            }
          }
          activeList.length = writeIdx;
          totalActive += writeIdx;
        }
        if (totalActive >= capProfile.maxTotal) {
          droppedCap++;
          continue;
        }
      }

      // Rolling danmaku: fixed 1920x1080 TV virtual pixel width + velocity (matches real TV drop rate)
      const width = measureDanmuWidth(item.text, tvFontPx);
      const speed = (safeStageW + width) / scrollDur;
      const headToLeftEdgeTime = safeStageW / speed;

      let chosen = -1;
      let hasLaneUnderCap = false;
      for (let l = 0; l < lanes; l++) {
        if (iptvRenderMode && laneActiveEnds[l].length >= capProfile.maxPerLane) {
          continue;
        }
        hasLaneUnderCap = true;
        const prev = scrollTracks[l];
        if (!prev) {
          chosen = l;
          break;
        }
        const elapsed = item.time - prev.startTime;
        // 1. Previous comment's right tail has cleared the right edge by TV_TRACK_GAP_PX
        const prevTailX = safeStageW + prev.width - prev.speed * elapsed;
        const tailCleared = prevTailX <= safeStageW - TV_TRACK_GAP_PX;
        // 2. New comment's left head won't overtake previous comment's right tail before prev leaves screen
        const noCatchUp = item.time + headToLeftEdgeTime >= prev.endTime;

        if (tailCleared && noCatchUp) {
          chosen = l;
          break;
        }
      }

      if (chosen === -1) {
        if (iptvRenderMode && !hasLaneUnderCap) {
          droppedCap++;
          continue;
        }
        if (dropOnOverflow) {
          droppedTrack++;
          continue;
        }
        // Fallback: pick track (under per-lane cap when in IPTV mode) whose previous tail is furthest to the left
        let bestLane = -1;
        let minTailX = Infinity;
        for (let l = 0; l < lanes; l++) {
          if (iptvRenderMode && laneActiveEnds[l].length >= capProfile.maxPerLane) {
            continue;
          }
          const prev = scrollTracks[l];
          if (!prev) {
            bestLane = l;
            break;
          }
          const tailX =
            safeStageW + prev.width - prev.speed * (item.time - prev.startTime);
          if (tailX < minTailX) {
            minTailX = tailX;
            bestLane = l;
          }
        }
        if (bestLane === -1) {
          droppedCap++;
          continue;
        }
        chosen = bestLane;
      }

      scrollTracks[chosen] = {
        startTime: item.time,
        endTime: item.time + scrollDur,
        width,
        speed,
      };
      if (iptvRenderMode) {
        laneActiveEnds[chosen].push(item.time + scrollDur);
      }

      out.push({
        item,
        key: `${item.id}-${i}`,
        renderMode: 'scroll',
        lane: chosen,
        startTime: item.time,
        endTime: item.time + scrollDur,
        duration: scrollDur,
        width,
        speed,
        renderColor,
      });
    }

    return {
      scheduled: out,
      droppedCount: droppedTrack + droppedCap,
      droppedCapCount: droppedCap,
      droppedTrackCount: droppedTrack,
      trackCount: lanes,
      stbCapProfile: capProfile,
    };
  }, [filteredItems, iptvRenderMode, stbCapMode, dropOnOverflow, tvFontPx, settings.assConfig]);

  // Density histogram (60 buckets)
  const densityBuckets = useMemo(() => {
    const bucketCount = 60;
    const buckets = new Array<number>(bucketCount).fill(0);
    if (items.length === 0 || maxDuration <= 0) return { buckets, peak: 1 };
    for (const item of items) {
      const idx = Math.min(
        bucketCount - 1,
        Math.max(0, Math.floor((item.time / maxDuration) * bucketCount))
      );
      buckets[idx]++;
    }
    const peak = Math.max(1, ...buckets);
    return { buckets, peak };
  }, [items, maxDuration]);

  // Active scheduled comments visible at currentTime (O(log N) binary search, scaled from 1920px TV canvas to current stageWidth)
  const activeStageComments = useMemo(() => {
    const scrollDur = Math.max(4, settings.assConfig.scrollDuration || 12);
    const staticDur = Math.max(2, settings.assConfig.staticDuration || 5);
    const maxWindow = Math.max(scrollDur, staticDur);
    const minStartTime = currentTime - maxWindow;

    let lo = 0;
    let hi = scheduled.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (scheduled[mid].startTime < minStartTime) lo = mid + 1;
      else hi = mid;
    }

    const active: Array<ScheduledDanmu & { x: number }> = [];
    for (let i = lo; i < scheduled.length; i++) {
      const entry = scheduled[i];
      if (entry.startTime > currentTime) break;
      if (currentTime <= entry.endTime) {
        const elapsed = currentTime - entry.startTime;
        const virtualX =
          entry.renderMode === 'scroll'
            ? TV_VIRTUAL_W - entry.speed * elapsed
            : 0;
        active.push({ ...entry, x: virtualX * visualScale });
      }
    }
    return active;
  }, [scheduled, currentTime, visualScale, settings.assConfig]);

  const handleTogglePlay = () => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (currentTime >= maxDuration - 0.2) {
      seekStageTime(Math.max(0, firstItemTime));
    } else if (
      !videoObjectUrl &&
      filteredItems.length > 0 &&
      currentTime + 1 < filteredItems[0].time
    ) {
      seekStageTime(Math.max(0, filteredItems[0].time));
    }
    setIsPlaying(true);
  };

  const handleSelectLocalVideo = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    setVideoFile(file);
    onLocalVideoSelected?.(file);
    onNotify(`已载入预览原片：${file.name}`, 'success');
  };

  const handleRemoveLocalVideo = () => {
    setIsPlaying(false);
    setVideoFile(null);
    onLocalVideoSelected?.(null);
  };

  const isVideoFileName = (name: string) =>
    /\.(mp4|mkv|mov|webm|m4v|ts|m2ts|avi|flv)$/i.test(name);

  const handleOpenLocalFile = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    if (isVideoFileName(file.name) || file.type.startsWith('video/')) {
      handleSelectLocalVideo(files);
      return;
    }
    setImportError(null);
    const text = await file.text();
    const parsed = parseDanmuText(text);

    if (parsed.validationError) {
      setImportError(parsed.validationError);
      onNotify(parsed.validationError, 'error');
      return;
    }

    if (parsed.items.length === 0) {
      const msg =
        '未能从该文件中解析出有效弹幕（支持 iptv-danmu-raw/v1、danuni.json、B站 XML 与弹弹play JSON）';
      setImportError(msg);
      onNotify(msg, 'error');
      return;
    }

    const isIptv = Boolean(parsed.iptvMeta);
    onLoadLocalPayload({
      title: parsed.iptvMeta?.title || file.name.replace(/\.[^/.]+$/, ''),
      subtitle: parsed.iptvMeta?.episode || '本地导入文件',
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      keyword: parsed.iptvMeta?.keyword,
      rawText: text,
      rawFormat: isIptv
        ? 'iptv-raw-v1'
        : file.name.toLowerCase().endsWith('.xml')
          ? 'xml'
          : 'json',
      videoDuration: parsed.videoDuration,
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
    });
    onNotify(
      `已加载 ${file.name}（${parsed.items.length} 条弹幕${isIptv ? ` · ${IPTV_DANMU_RAW_FORMAT}` : ''}）`,
      'success'
    );
  };

  const handleExport = () => {
    const list = exportFilteredOnly ? filteredItems : items;
    if (list.length === 0) {
      onNotify('没有可导出的弹幕数据', 'error');
      return;
    }
    const stem = sanitizeFileName(
      payload?.iptvMeta?.stem ||
        (payload?.subtitle
          ? `${payload.title} - ${payload.subtitle}`
          : payload?.title || 'danmu_export')
    );

    let content = '';
    let ext = 'json';
    let mime = 'application/json;charset=utf-8';
    let exportedCount = list.length;

    switch (exportTarget) {
      case 'iptv-raw-v1': {
        const res = serializeToIptvRawV1(
          list,
          {
            code: payload?.iptvMeta?.code,
            title: payload?.iptvMeta?.title || payload?.title || '未命名作品',
            episode: payload?.iptvMeta?.episode || payload?.subtitle || '第1集',
            stem,
            source: payload?.iptvMeta?.source || payload?.sourceLabel,
            episodeId: payload?.iptvMeta?.episode_id ?? payload?.commentId,
            animeId: payload?.iptvMeta?.anime_id ?? payload?.animeId,
            keyword: payload?.iptvMeta?.keyword ?? payload?.keyword,
            videoDuration: payload?.videoDuration,
          },
          { ...settings.iptvConfig, prependCloseHint: false }
        );
        const check = validateIptvRawV1Json(res.json, {
          videoDuration: payload?.videoDuration,
          fileName: `${stem}.json`,
        });
        if (!check.ok) {
          const msg = `IPTV 终版校验未通过，已阻止导出：\n${check.errors.slice(0, 5).join('\n')}`;
          setImportError(msg);
          onNotify(check.errors[0] || 'IPTV 终版校验未通过，已阻止导出', 'error');
          return;
        }
        setImportError(null);
        content = res.json;
        exportedCount = res.saved;
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      }
      case 'xml':
        content = serializeToBiliXml(list);
        ext = 'xml';
        mime = 'application/xml;charset=utf-8';
        break;
      case 'json':
        content = serializeToDdplayJson(list);
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      case 'dplayer.json':
        content = serializeToDplayerJson(list);
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      case 'artplayer.json':
        content = serializeToArtplayerJson(list);
        ext = 'json';
        mime = 'application/json;charset=utf-8';
        break;
      case 'ass':
        content = convertToAss(list, settings.assConfig, stem);
        ext = 'ass';
        mime = 'text/plain;charset=utf-8';
        break;
    }

    const fileName = `${stem}.${ext}`;
    triggerBrowserDownload(content, fileName, mime);
    onNotify(`已导出 ${exportedCount} 条弹幕至 ${fileName}`, 'success');
  };

  // Track vertical geometry inside the 16:9 stage (proportionally scaled from 1920x1080 TV canvas)
  // IPTV 3-track mode uses 60px track height + 10px row gap scaled by stageWidth / 1920
  const laneTopPx = (lane: number) =>
    iptvRenderMode
      ? Math.round(
          (TV_TOP_MARGIN_PX +
            lane * (TV_IPTV_TRACK_HEIGHT_PX + TV_IPTV_TRACK_ROW_GAP_PX)) *
            visualScale
        )
      : Math.round((TV_TOP_MARGIN_PX + lane * tvLaneHeightPx) * visualScale);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Export & File Import Bar */}
      <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            {payload ? payload.title : '弹幕预览与格式转换器'}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5 truncate">
            {payload ? (
              <>
                {payload.subtitle ? `${payload.subtitle} · ` : ''}
                {payload.iptvMeta ? `${payload.iptvMeta.format} · ` : ''}
                总计 {items.length} 条 · 筛选后 {filteredItems.length} 条 · 时长{' '}
                {formatSeconds(maxDuration)}
              </>
            ) : (
              '在搜索/匹配页点击「预览」，或直接拖入本地 iptv-danmu-raw/v1、XML、JSON 弹幕文件进行滚动预览与格式互转'
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".xml,.json,.txt"
            onChange={(e) => {
              void handleOpenLocalFile(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <input
            ref={videoInputRef}
            type="file"
            accept="video/*,.mp4,.mkv,.mov,.webm,.m4v,.ts,.avi"
            onChange={(e) => {
              handleSelectLocalVideo(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => videoInputRef.current?.click()}
            className="h-8 px-3 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/60 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            title={videoFile ? `当前原片：${videoFile.name}（点击更换）` : '选择本地原片视频，在弹幕下方同步播放核验'}
          >
            <Film className="w-3.5 h-3.5" />
            {videoFile ? '更换原片视频' : '选择原片视频'}
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileUp className="w-3.5 h-3.5" />
            打开本地弹幕
          </button>

          {items.length > 0 && (
            <>
              {payload && onSendToCleaner && (
                <button
                  type="button"
                  onClick={() => onSendToCleaner(payload)}
                  className="h-8 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/60 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  送去弹幕清洗
                </button>
              )}

              <select
                value={exportTarget}
                onChange={(e) =>
                  setExportTarget(e.target.value as ExportTarget)
                }
                className="h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              >
                <option value="iptv-raw-v1">
                  导出 IPTV 统一 JSON (iptv-danmu-raw/v1)
                </option>
                <option value="xml">导出 XML（Bilibili标准）</option>
                <option value="ass">导出 ASS 字幕（防重叠排轨）</option>
                <option value="json">导出 JSON（弹弹play）</option>
                <option value="dplayer.json">导出 DPlayer JSON</option>
                <option value="artplayer.json">导出 ArtPlayer JSON</option>
              </select>

              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={exportFilteredOnly}
                  onChange={(e) => setExportFilteredOnly(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                仅导出筛选结果
              </label>

              <button
                type="button"
                onClick={handleExport}
                className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                导出文件
              </button>
            </>
          )}
        </div>
      </div>

      {/* Strict Validation Rejection Banner */}
      {importError && (
        <div className="mx-6 mt-4 px-4 py-3 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg flex items-center gap-2 shrink-0">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{importError}</span>
        </div>
      )}

      {/* Optional IPTV Provenance Audit Bar */}
      {payload?.iptvMeta && (
        <div className="px-6 py-2 border-b border-slate-200/80 dark:border-slate-800/80 bg-slate-50/70 dark:bg-[#0D131F] text-xs text-slate-600 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-1 shrink-0 font-mono tabular-nums">
          <span className="text-slate-900 dark:text-slate-200 font-semibold">
            {payload.iptvMeta.format}
          </span>
          {payload.iptvMeta.source && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-sans">{payload.iptvMeta.source}</span>
            </>
          )}
          {payload.iptvMeta.anime_id !== undefined && (
            <>
              <span aria-hidden="true">·</span>
              <span>anime_id {payload.iptvMeta.anime_id}</span>
            </>
          )}
          {payload.iptvMeta.episode_id !== undefined && (
            <>
              <span aria-hidden="true">·</span>
              <span>episode_id {payload.iptvMeta.episode_id}</span>
            </>
          )}
          {payload.iptvMeta.downloaded !== undefined &&
            payload.iptvMeta.saved !== undefined && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  清洗 {payload.iptvMeta.saved}/{payload.iptvMeta.downloaded}
                  {payload.iptvMeta.sampled ? '（已采样）' : ''}
                </span>
              </>
            )}
          {payload.iptvMeta.fetched_at && (
            <>
              <span aria-hidden="true">·</span>
              <span>抓取 {payload.iptvMeta.fetched_at}</span>
            </>
          )}
        </div>
      )}

      {/* Content */}
      {items.length === 0 ? (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleOpenLocalFile(e.dataTransfer.files);
          }}
          className="flex-1 flex items-center justify-center p-8"
        >
          <div className="max-w-md w-full p-8 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-[#111827] text-center space-y-3">
            <Sparkles className="w-7 h-7 text-slate-400 mx-auto" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              拖入本地弹幕文件（支持 iptv-danmu-raw/v1 / XML / JSON）
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              支持严格校验 iptv-danmu-raw/v1 格式版本、模拟 IPTV 顶部 3 轨道防重叠连续滚动渲染、查看高能弹幕密度分布，并一键导出为 IPTV 统一 JSON、标准 XML 或 ASS 字幕。
            </p>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
            >
              选择本地弹幕文件
            </button>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
          {/* Left Stage + Density Timeline */}
          <div className="lg:col-span-5 p-5 flex flex-col gap-4 bg-slate-50/50 dark:bg-[#0D131F] overflow-y-auto">
            {/* Live 16:9 Stage (supports browser Fullscreen with 1920x1080 TV-accurate collision scaling) */}
            <div
              ref={stageWrapperRef}
              className={
                isFullscreen
                  ? 'fixed inset-0 z-50 bg-[#05080F] p-4 flex flex-col justify-between gap-3'
                  : 'space-y-2.5'
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <label
                    className={`inline-flex items-center gap-1.5 cursor-pointer select-none ${
                      isFullscreen
                        ? 'text-slate-200'
                        : 'text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={iptvRenderMode}
                      onChange={(e) => setIptvRenderMode(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    IPTV 首版模式（顶部 3 轨 · 全白 · 1080p 电视等比）
                  </label>
                  <label
                    className={`inline-flex items-center gap-1.5 cursor-pointer select-none ${
                      isFullscreen
                        ? 'text-slate-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={dropOnOverflow}
                      onChange={(e) => setDropOnOverflow(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    满轨防重叠丢弃
                  </label>
                  {iptvRenderMode && (
                    <div
                      className="inline-flex items-center p-0.5 rounded-md bg-slate-200/80 dark:bg-slate-800 border border-slate-300/70 dark:border-slate-700"
                      title="切换 IPTV 机顶盒同屏硬上限（超限按时间顺序丢弃不堆积）"
                    >
                      {(
                        [
                          ['standard', '标准机顶盒 24/8'],
                          ['lowend', '低端机顶盒 12/4'],
                        ] as const
                      ).map(([modeKey, label]) => (
                        <button
                          key={modeKey}
                          type="button"
                          onClick={() => setStbCapMode(modeKey)}
                          className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                            stbCapMode === modeKey
                              ? modeKey === 'lowend'
                                ? 'bg-amber-600 text-white'
                                : 'bg-blue-600 text-white'
                              : isFullscreen
                                ? 'text-slate-300 hover:text-white'
                                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <span
                  className={`font-mono tabular-nums shrink-0 ${
                    isFullscreen ? 'text-slate-300' : 'text-slate-500'
                  }`}
                >
                  1920×1080{iptvRenderMode ? ' · 60px轨/10px距' : ''} · {trackCount} 轨 · 同屏{' '}
                  {activeStageComments.length}
                  {iptvRenderMode ? `/${stbCapProfile.maxTotal}` : ''}
                  {droppedCount > 0 && (
                    <span className="text-amber-600 dark:text-amber-400 font-semibold">
                      {' '}
                      · 丢弃 {droppedCount}
                      {iptvRenderMode
                        ? `（上限 ${droppedCapCount} / 拥挤 ${droppedTrackCount}）`
                        : ''}
                    </span>
                  )}
                </span>
              </div>

              {/* Loaded Original Video Status Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                {videoFile ? (
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/80 text-emerald-700 dark:text-emerald-300 max-w-[260px]">
                      <Film className="w-3 h-3 shrink-0" />
                      <span className="truncate font-medium" title={videoFile.name}>
                        原片：{videoFile.name}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setVideoMuted((m) => !m)}
                      title={videoMuted ? '取消静音' : '静音原片声音'}
                      className="h-6 px-2 text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer"
                    >
                      {videoMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                      {videoMuted ? '已静音' : '有声'}
                    </button>
                    <button
                      type="button"
                      onClick={() => videoInputRef.current?.click()}
                      className="h-6 px-2 text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded cursor-pointer"
                    >
                      更换
                    </button>
                    <button
                      type="button"
                      onClick={handleRemoveLocalVideo}
                      title="移除原片（恢复黑屏纯弹幕预览）"
                      className="h-6 w-6 inline-flex items-center justify-center text-slate-400 hover:text-red-500 rounded cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => videoInputRef.current?.click()}
                    className="text-[11px] text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-blue-400 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Film className="w-3.5 h-3.5" />
                    未加载原片视频（点击选择本地视频，或直接把视频拖入下方黑框同步预览）
                  </button>
                )}
                {videoPlayError && (
                  <span className="text-[11px] text-amber-600 dark:text-amber-400">
                    {videoPlayError}
                  </span>
                )}
              </div>

              <div
                ref={stageRef}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleOpenLocalFile(e.dataTransfer.files);
                }}
                onClick={handleTogglePlay}
                className={
                  isFullscreen
                    ? 'relative flex-1 w-full max-w-[calc((100vh-110px)*16/9)] mx-auto aspect-video rounded-lg bg-[#0B0F17] border border-slate-800 overflow-hidden select-none cursor-pointer'
                    : 'relative aspect-video w-full rounded-lg bg-[#0B0F17] border border-slate-800 overflow-hidden select-none cursor-pointer'
                }
              >
                {/* Synchronized Original Video Background Layer */}
                {videoObjectUrl && !videoPlayError && (
                  <video
                    ref={videoRef}
                    src={videoObjectUrl}
                    muted={videoMuted}
                    playsInline
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget;
                      if (Number.isFinite(v.duration) && v.duration > 0) {
                        setVideoDurationSec(v.duration);
                      }
                      if (currentTime > 0 && currentTime < (v.duration || Infinity)) {
                        try {
                          v.currentTime = currentTime;
                        } catch {
                          // ignore
                        }
                      }
                    }}
                    onError={() => {
                      setVideoPlayError('浏览器无法解码该视频编码（如 H.265/MKV），已自动回退为纯弹幕时间轴预览');
                    }}
                    className="absolute inset-0 w-full h-full object-contain bg-black pointer-events-none"
                  />
                )}

                {/* Subtle IPTV 3-track safe-zone guide */}
                {iptvRenderMode && (
                  <div
                    className="pointer-events-none absolute inset-x-0 top-0 border-b border-dashed border-slate-700/60"
                    style={{
                      height: `${Math.round(
                        (TV_TOP_MARGIN_PX +
                          IPTV_TRACK_COUNT * TV_IPTV_TRACK_HEIGHT_PX +
                          (IPTV_TRACK_COUNT - 1) * TV_IPTV_TRACK_ROW_GAP_PX +
                          6) *
                          visualScale
                      )}px`,
                    }}
                  >
                    {[0, 1, 2].map((l) => (
                      <div
                        key={l}
                        style={{
                          top: `${laneTopPx(l)}px`,
                          lineHeight: `${renderLineHeightPx}px`,
                        }}
                        className="absolute left-2 text-[10px] font-mono text-slate-600/70"
                      >
                        T{l + 1}
                      </div>
                    ))}
                  </div>
                )}

                {activeStageComments.length === 0 && !videoObjectUrl && (
                  <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-500 px-6 text-center pointer-events-none">
                    当前时间点（{formatSeconds(currentTime)}）无弹幕，拖动进度条或点击右侧任意弹幕跳转
                  </div>
                )}

                {activeStageComments.map((entry) => {
                  const topPx = laneTopPx(entry.lane);
                  if (entry.renderMode === 'top') {
                    return (
                      <span
                        key={entry.key}
                        style={{
                          top: `${topPx}px`,
                          color: entry.renderColor,
                          fontSize: `${renderFontPx}px`,
                          lineHeight: `${renderLineHeightPx}px`,
                        }}
                        className="absolute left-1/2 -translate-x-1/2 font-medium whitespace-nowrap drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] will-change-transform pointer-events-none"
                      >
                        {entry.item.text}
                      </span>
                    );
                  }
                  if (entry.renderMode === 'bottom') {
                    return (
                      <span
                        key={entry.key}
                        style={{
                          bottom: `${Math.round((24 + entry.lane * tvLaneHeightPx) * visualScale)}px`,
                          color: entry.renderColor,
                          fontSize: `${renderFontPx}px`,
                          lineHeight: `${renderLineHeightPx}px`,
                        }}
                        className="absolute left-1/2 -translate-x-1/2 font-medium whitespace-nowrap drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] will-change-transform pointer-events-none"
                      >
                        {entry.item.text}
                      </span>
                    );
                  }
                  return (
                    <span
                      key={entry.key}
                      style={{
                        top: `${topPx}px`,
                        left: 0,
                        transform: `translate3d(${entry.x.toFixed(1)}px, 0, 0)`,
                        color: entry.renderColor,
                        fontSize: `${renderFontPx}px`,
                        lineHeight: `${renderLineHeightPx}px`,
                      }}
                      className="absolute font-medium whitespace-nowrap drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] will-change-transform pointer-events-none"
                    >
                      {entry.item.text}
                    </span>
                  );
                })}

                <div className="absolute bottom-2 left-2.5 text-[10px] font-mono text-slate-300/80 bg-black/45 px-1.5 py-0.5 rounded pointer-events-none">
                  {iptvRenderMode
                    ? `IPTV 顶部 3 轨道（按 1080p ${tvFontPx}px 字号等比排轨）`
                    : `全屏 8 轨道（按 1080p ${tvFontPx}px 字号等比排轨）`}
                </div>
                <div
                  className="absolute bottom-2 right-2.5 flex items-center gap-1.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="text-[11px] font-mono tabular-nums text-slate-300 bg-black/55 px-1.5 py-0.5 rounded">
                    {formatSeconds(currentTime)} / {formatSeconds(maxDuration)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleToggleFullscreen()}
                    title={isFullscreen ? '退出全屏 (ESC)' : '全屏预览电视大屏效果'}
                    className="p-1 text-slate-200 hover:text-white bg-black/55 hover:bg-black/80 rounded cursor-pointer"
                  >
                    {isFullscreen ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              {/* Scrubber Controls */}
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleTogglePlay}
                  className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  {isPlaying ? (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      暂停
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      {videoFile ? '同步播放' : '预览滚动'}
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => seekStageTime(Math.max(0, firstItemTime))}
                  title="回到首条弹幕时间点"
                  className="h-8 px-2 text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
                <input
                  type="range"
                  min={0}
                  max={maxDuration}
                  step={0.1}
                  value={currentTime}
                  onChange={(e) => seekStageTime(Number(e.target.value))}
                  className="flex-1 accent-blue-600"
                />
                <button
                  type="button"
                  onClick={() =>
                    setPlaybackRate((r) => (r === 1 ? 2 : r === 2 ? 4 : 1))
                  }
                  title="切换预览倍速"
                  className="h-8 px-2 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md shrink-0 cursor-pointer"
                >
                  {playbackRate}x
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleFullscreen()}
                  title={isFullscreen ? '退出全屏' : '全屏预览'}
                  className="h-8 px-2.5 text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  {isFullscreen ? (
                    <>
                      <Minimize2 className="w-3.5 h-3.5" />
                      退出全屏
                    </>
                  ) : (
                    <>
                      <Maximize2 className="w-3.5 h-3.5" />
                      全屏
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Density Timeline Sparkline */}
            <div className="p-4 bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-lg space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-800 dark:text-slate-200">
                  高能弹幕密度分布（点击柱体跳转）
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  峰值 {densityBuckets.peak} 条/段
                </span>
              </div>
              <div className="h-24 flex items-end gap-[2px] pt-2">
                {densityBuckets.buckets.map((count, idx) => {
                  const pct = Math.max(4, Math.round((count / densityBuckets.peak) * 100));
                  const bucketSec = (idx / densityBuckets.buckets.length) * maxDuration;
                  const isCurrent =
                    Math.abs(currentTime - bucketSec) <
                    maxDuration / densityBuckets.buckets.length;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => seekStageTime(bucketSec + 0.5)}
                      title={`${formatSeconds(bucketSec)} · ${count} 条弹幕`}
                      style={{ height: `${pct}%` }}
                      className={`flex-1 rounded-t-xs transition-colors cursor-pointer ${
                        isCurrent
                          ? 'bg-blue-600'
                          : 'bg-slate-300 dark:bg-slate-700 hover:bg-blue-400 dark:hover:bg-blue-500'
                      }`}
                    />
                  );
                })}
              </div>
              <div className="flex justify-between text-[11px] font-mono tabular-nums text-slate-400">
                <span>00:00</span>
                <span>{formatSeconds(maxDuration / 2)}</span>
                <span>{formatSeconds(maxDuration)}</span>
              </div>
            </div>
          </div>

          {/* Right Filterable Table */}
          <div className="lg:col-span-7 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="relative flex-1 min-w-[180px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="搜索弹幕内容或发送者 ID…"
                  className="w-full h-8 pl-8 pr-3 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/30"
                />
              </div>

              <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md text-xs">
                {(
                  [
                    ['all', '全部'],
                    ['scroll', '滚动'],
                    ['top', '顶部'],
                    ['bottom', '底部'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setModeFilter(id)}
                    className={`px-2.5 py-1 rounded transition-colors cursor-pointer ${
                      modeFilter === id
                        ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="w-24 px-4 py-2 font-mono">p[1] 时间</th>
                    <th className="w-16 py-2">模式</th>
                    <th className="w-24 py-2 font-mono">颜色</th>
                    <th className="py-2 pr-4">弹幕正文 (m)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {filteredItems.slice(0, 600).map((item, idx) => (
                    <tr
                      key={`${item.id}-${idx}`}
                      onClick={() => seekStageTime(item.time + 0.6)}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                    >
                      <td className="px-4 py-2 font-mono tabular-nums text-blue-600 dark:text-blue-400">
                        {formatSeconds(item.time)}
                      </td>
                      <td className="py-2 text-slate-500 dark:text-slate-400">
                        {iptvRenderMode ? '滚动' : getDanmuModeLabel(item.mode)}
                      </td>
                      <td className="py-2 font-mono text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            style={{
                              backgroundColor: iptvRenderMode
                                ? '#FFFFFF'
                                : item.colorHex,
                            }}
                            className="w-2.5 h-2.5 rounded-xs border border-slate-300 dark:border-slate-600 shrink-0"
                          />
                          {iptvRenderMode ? '#FFFFFF' : item.colorHex}
                        </span>
                      </td>
                      <td className="py-2 pr-4 text-slate-900 dark:text-slate-100 break-all">
                        {item.text}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {filteredItems.length > 600 && (
                <div className="p-3 text-center text-xs text-slate-500 border-t border-slate-100 dark:border-slate-800">
                  仅展示前 600 条记录以保持流畅（导出时将包含全部 {filteredItems.length} 条）
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
