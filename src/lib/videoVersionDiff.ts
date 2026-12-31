import type {
  AiModelConfig,
  DanmuInspectionPayload,
  TimelineAlignConfig,
  TimelineAlignSegment,
} from '../types/danmu';
import { formatDeltaSec, formatDurationClock } from './timelineAlign';
import {
  transcribeAudioChunkViaProxy,
  type TranscriptLine,
} from './autoAnchorAlign';
import {
  computeSpectralBinsFromPcm,
  extractStreamingAudioClipWavBase64,
  extractStreamingAudioSpectralBins,
  type AudioSpectralBin,
} from './streamingAudioDemuxer';
import {
  estimateAiCallCostYuan,
  recordAiUsageEntry,
} from './aiUsageLedger';

export type { AudioSpectralBin };

export interface AiStepUsageSummary {
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCostYuan: number;
}

// ============================================================
// Types & Free ASR Presets
// ============================================================

export interface VisualFrameFingerprint {
  t: number; // seconds
  hashHi: number; // uint32 (bits 0..31 of 64-bit dHash)
  hashLo: number; // uint32 (bits 32..63 of 64-bit dHash)
  color: number[]; // 12-dim quadrant RGB (0..1)
  lumaVar: number; // grayscale variance
  meanLuma: number; // 0..1 average brightness
  darkRatio: number; // 0..1 fraction of dark pixels (< 0.12)
  brightRatio: number; // 0..1 fraction of bright pixels (> 0.62)
}

export interface VideoMediaFeatures {
  durationSec: number;
  stepSec: number;
  frames: VisualFrameFingerprint[];
  spectralBins: AudioSpectralBin[];
  subtitles: TranscriptLine[];
  visualError?: string;
  audioNote?: string;
  audioMethod?: string;
  sourceMethod: 'browser' | 'ffmpeg' | 'subtitle-only';
}

export interface MatchedSegment {
  id: string;
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
  /** deltaSec = t_B - t_A (+ means B is later than A; - means B is earlier than A) */
  deltaSec: number;
  avgSimilarity: number;
  frameCount: number;
  audioCorrelation?: number;
  modalities: Array<'visual' | 'audio' | 'text'>;
}

export type DiffEventType =
  | 'head_cut'
  | 'head_insert'
  | 'mid_cut'
  | 'mid_insert'
  | 'replace'
  | 'tail_cut'
  | 'tail_insert';

export type VisualGapTag = 'black_screen' | 'title_card' | 'content';

export interface DiffEvent {
  id: string;
  type: DiffEventType;
  visualTag?: VisualGapTag;
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
  /** Impact on t_B - t_A in seconds (negative = B is shorter/cut; positive = B is longer/inserted) */
  deltaImpactSec: number;
  title: string;
  detail: string;
  confidence: number; // 0..1
  modalSupport: Array<'visual' | 'audio' | 'text'>;
  aThumb?: string;
  bThumb?: string;
  aTranscript?: string;
  bTranscript?: string;
  visionAnalysis?: string;
  visionUsage?: AiStepUsageSummary;
}

export type DiffVerdictType =
  | 'identical'
  | 'head_tail_only'
  | 'mid_edited'
  | 'split_episode'
  | 'different_version';

export interface VideoDiffReport {
  durationA: number;
  durationB: number;
  deltaTotalSec: number; // durationB - durationA
  matchCoverageA: number; // 0..1
  matchCoverageB: number; // 0..1
  primaryBackbone: 'audio-spectral' | 'visual' | 'subtitle';
  verdict: DiffVerdictType;
  verdictTitle: string;
  verdictSummary: string;
  matchedSegments: MatchedSegment[];
  diffEvents: DiffEvent[];
  recommendedAlignConfig: TimelineAlignConfig;
  usedModalities: {
    visual: boolean;
    audio: boolean;
    text: boolean;
  };
  warnings: string[];
  aiSummary?: string;
  aiSummaryUsage?: AiStepUsageSummary;
}

export interface AsrProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  freeTag: string;
  hint: string;
}

export const ASR_PROVIDER_PRESETS: AsrProviderPreset[] = [
  {
    id: 'siliconflow-free',
    label: '硅基流动 SiliconFlow · SenseVoiceSmall',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/SenseVoiceSmall',
    freeTag: '免费中文 ASR',
    hint: '硅基流动提供免费 FunAudioLLM/SenseVoiceSmall 语音转文字，中文影视对白准确率极高，填硅基流动 API Key 即可免费调用',
  },
  {
    id: 'groq-free',
    label: 'Groq · Whisper Large V3 Turbo',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
    freeTag: '免费高速',
    hint: 'Groq 免费层提供极速 whisper-large-v3-turbo（约 1 秒转写 30 秒片段）',
  },
  {
    id: 'local-whisper',
    label: '本机 Faster-Whisper / Whisper.cpp（零费用离线）',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'whisper-1',
    freeTag: '本地完全免费',
    hint: '搭配本机 faster-whisper-server / speaches / whisper.cpp，无需 API Key、零外网传输',
  },
  {
    id: 'current-ai',
    label: '复用当前 AI 设置中的接口',
    baseUrl: '',
    model: 'whisper-1',
    freeTag: '自定义',
    hint: '使用「设置与优先级」里已填的 Base URL 和 API Key（注意：部分纯对话模型平台如 TeleAI 文本端点不支持 /audio/transcriptions，请改选硅基流动免费 SenseVoice 或改用「AI 看图判别」）',
  },
];

// ============================================================
// Visual Fingerprint Utilities (Center-Cropped + Black/Title-Card Classifier)
// ============================================================

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function computeRgba16x9Fingerprint(rgba: Uint8ClampedArray): {
  hashHi: number;
  hashLo: number;
  color: number[];
  lumaVar: number;
  meanLuma: number;
  darkRatio: number;
  brightRatio: number;
} {
  const W = 16;
  const H = 9;
  const gray = new Float32Array(W * H);
  let lumaSum = 0;
  let darkCount = 0;
  let brightCount = 0;
  const quadR = [0, 0, 0, 0];
  const quadG = [0, 0, 0, 0];
  const quadB = [0, 0, 0, 0];
  const quadN = [0, 0, 0, 0];

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      const r = rgba[p] / 255;
      const g = rgba[p + 1] / 255;
      const b = rgba[p + 2] / 255;
      const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
      gray[y * W + x] = yLuma;
      lumaSum += yLuma;
      if (yLuma < 0.12) darkCount += 1;
      if (yLuma > 0.62) brightCount += 1;

      const qIdx = (y < 4 ? 0 : 2) + (x < 8 ? 0 : 1);
      quadR[qIdx] += r;
      quadG[qIdx] += g;
      quadB[qIdx] += b;
      quadN[qIdx] += 1;
    }
  }

  const totalPx = W * H;
  const lumaMean = lumaSum / totalPx;
  let lumaVarSum = 0;
  for (let i = 0; i < totalPx; i++) {
    const d = gray[i] - lumaMean;
    lumaVarSum += d * d;
  }
  const lumaVar = Math.round((lumaVarSum / totalPx) * 100000) / 100000;

  let hashHi = 0;
  let hashLo = 0;
  const sampleX = [0, 2, 4, 6, 8, 10, 12, 14, 15];
  for (let r = 0; r < 8; r++) {
    const sy = r;
    for (let c = 0; c < 8; c++) {
      const left = gray[sy * W + sampleX[c]];
      const right = gray[sy * W + sampleX[c + 1]];
      if (left > right) {
        const bitIdx = r * 8 + c;
        if (bitIdx < 32) {
          hashHi = (hashHi | (1 << bitIdx)) >>> 0;
        } else {
          hashLo = (hashLo | (1 << (bitIdx - 32))) >>> 0;
        }
      }
    }
  }

  const color: number[] = [];
  for (let q = 0; q < 4; q++) {
    const n = quadN[q] || 1;
    color.push(
      Math.round((quadR[q] / n) * 1000) / 1000,
      Math.round((quadG[q] / n) * 1000) / 1000,
      Math.round((quadB[q] / n) * 1000) / 1000
    );
  }

  return {
    hashHi,
    hashLo,
    color,
    lumaVar,
    meanLuma: Math.round(lumaMean * 1000) / 1000,
    darkRatio: Math.round((darkCount / totalPx) * 1000) / 1000,
    brightRatio: Math.round((brightCount / totalPx) * 1000) / 1000,
  };
}

export function isBlackOrTitleCardFrame(f: VisualFrameFingerprint): boolean {
  // Pure black / fade-to-black OR black background with sparse white title text ("第一集")
  if (f.darkRatio >= 0.88 && f.brightRatio < 0.02) return true;
  if (f.darkRatio >= 0.68 && f.meanLuma < 0.16 && f.brightRatio <= 0.25) return true;
  if (f.lumaVar < 0.0022) return true;
  return false;
}

function classifyVisualGap(
  frames: VisualFrameFingerprint[],
  startSec: number,
  endSec: number
): VisualGapTag {
  if (frames.length === 0) return 'content';
  const span = frames.filter((f) => f.t >= startSec - 0.5 && f.t <= endSec + 0.5);
  if (span.length === 0) return 'content';

  let blackCnt = 0;
  let titleCardCnt = 0;
  for (const f of span) {
    if (f.darkRatio >= 0.88 && f.brightRatio < 0.02) {
      blackCnt += 1;
    } else if (f.darkRatio >= 0.62 && f.meanLuma < 0.2 && f.brightRatio >= 0.01 && f.brightRatio <= 0.28) {
      titleCardCnt += 1;
    }
  }
  const n = span.length;
  if (titleCardCnt / n >= 0.35 || (blackCnt + titleCardCnt) / n >= 0.65 && titleCardCnt > 0) {
    return 'title_card';
  }
  if (blackCnt / n >= 0.6) {
    return 'black_screen';
  }
  return 'content';
}

export function frameSimilarity(
  a: VisualFrameFingerprint,
  b: VisualFrameFingerprint
): number {
  if (isBlackOrTitleCardFrame(a) || isBlackOrTitleCardFrame(b)) {
    return 0;
  }
  const hamming =
    popcount32(a.hashHi ^ b.hashHi) + popcount32(a.hashLo ^ b.hashLo);
  const dHashSim = 1 - hamming / 64;

  let colorDiff = 0;
  const len = Math.min(a.color.length, b.color.length);
  for (let i = 0; i < len; i++) {
    colorDiff += Math.abs(a.color[i] - b.color[i]);
  }
  const colorSim = len > 0 ? Math.max(0, 1 - colorDiff / len) : dHashSim;
  return 0.74 * dHashSim + 0.26 * colorSim;
}

// ============================================================
// Browser Extractors (Center-Cropped Visual + Streaming Audio + Thumbnails)
// ============================================================

export function chooseAutoStepSec(durA: number, durB: number): number {
  const maxDur = Math.max(durA || 0, durB || 0);
  if (maxDur <= 180) return 1.5;
  if (maxDur <= 600) return 2;
  if (maxDur <= 1800) return 3;
  if (maxDur <= 3600) return 4;
  return 5;
}

function waitVideoEvent(
  video: HTMLVideoElement,
  eventName: string,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener(eventName, onOk);
      video.removeEventListener('error', onErr);
      resolve(ok);
    };
    const onOk = () => finish(true);
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    video.addEventListener(eventName, onOk, { once: true });
    video.addEventListener('error', onErr, { once: true });
  });
}

export async function extractBrowserVisualFingerprints(
  file: File,
  opts: {
    stepSec: number;
    signal?: AbortSignal;
    onProgress?: (pct: number, currentSec: number, totalSec: number) => void;
  }
): Promise<{
  durationSec: number;
  frames: VisualFrameFingerprint[];
  error?: string;
}> {
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = objectUrl;

  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 9;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  try {
    const loaded = await waitVideoEvent(video, 'loadedmetadata', 12000);
    if (!loaded || !Number.isFinite(video.duration) || video.duration <= 0) {
      return {
        durationSec: 0,
        frames: [],
        error: '浏览器无法解码该视频画面（常见于 .ts / H.265 / 杜比封装，系统将优先使用流式声纹比对，或可填本机路径用 FFmpeg 解析）',
      };
    }

    const durationSec = Math.round(video.duration * 10) / 10;
    if (!ctx || video.videoWidth === 0 || video.videoHeight === 0) {
      return {
        durationSec,
        frames: [],
        error: '浏览器未能解码该视频画轨（已自动以直接声纹比对为主，或可填本机路径用 FFmpeg 解析）',
      };
    }

    // Center-crop 10% border on all sides to ignore corner TV logos, letterbox bars & bottom subtitles
    const sx = Math.round(video.videoWidth * 0.1);
    const sy = Math.round(video.videoHeight * 0.1);
    const sw = Math.max(16, Math.round(video.videoWidth * 0.8));
    const sh = Math.max(9, Math.round(video.videoHeight * 0.8));

    const step = Math.max(1, opts.stepSec);
    const sampleTimes: number[] = [];
    for (let t = 0.5; t < durationSec - 0.3; t += step) {
      sampleTimes.push(Math.round(t * 10) / 10);
    }
    if (sampleTimes.length === 0 && durationSec > 0) {
      sampleTimes.push(Math.max(0, durationSec / 2));
    }

    const frames: VisualFrameFingerprint[] = [];
    let consecutiveFailures = 0;

    for (let i = 0; i < sampleTimes.length; i++) {
      if (opts.signal?.aborted) throw new Error('分析已取消');
      const targetT = sampleTimes[i];
      const seekPromise = waitVideoEvent(video, 'seeked', 2200);
      video.currentTime = targetT;
      const ok = await seekPromise;
      if (!ok) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 5 && frames.length === 0) {
          return {
            durationSec,
            frames: [],
            error: '浏览器逐帧跳转失败，已自动切换直接声纹比对为主',
          };
        }
        continue;
      }
      consecutiveFailures = 0;

      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, 16, 9);
      const imgData = ctx.getImageData(0, 0, 16, 9).data;
      const fp = computeRgba16x9Fingerprint(imgData);
      frames.push({ t: targetT, ...fp });

      if (opts.onProgress && (i % 4 === 0 || i === sampleTimes.length - 1)) {
        opts.onProgress(
          Math.round(((i + 1) / sampleTimes.length) * 100),
          targetT,
          durationSec
        );
      }
    }

    return { durationSec, frames };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

export async function captureBrowserVideoThumbnails(
  file: File,
  timesSec: number[]
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (timesSec.length === 0) return result;

  const uniqueTimes = Array.from(
    new Set(timesSec.map((t) => Math.max(0, Math.round(t * 10) / 10)))
  ).sort((a, b) => a - b);

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = objectUrl;

  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 180;
  const ctx = canvas.getContext('2d');

  try {
    const loaded = await waitVideoEvent(video, 'loadedmetadata', 8000);
    if (!loaded || !ctx || video.videoWidth === 0) return result;
    const dur = Number.isFinite(video.duration) ? video.duration : 0;

    for (const rawT of uniqueTimes) {
      const clampedT = Math.min(Math.max(0, rawT), Math.max(0, dur - 0.1));
      const seekP = waitVideoEvent(video, 'seeked', 2200);
      video.currentTime = clampedT;
      const ok = await seekP;
      if (!ok) continue;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      try {
        result.set(rawT, canvas.toDataURL('image/jpeg', 0.74));
      } catch {
        // ignore
      }
    }
    return result;
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

export { extractStreamingAudioSpectralBins, extractStreamingAudioClipWavBase64 };

// ============================================================
// Local FFmpeg Backend Client Helpers
// ============================================================

export async function extractLocalFfmpegFingerprints(params: {
  filePath: string;
  durationSec?: number;
  stepSec: number;
}): Promise<{
  ok: boolean;
  durationSec?: number;
  stepSec?: number;
  frames?: VisualFrameFingerprint[];
  spectralBins?: AudioSpectralBin[];
  error?: string;
}> {
  const res = await fetch('/api/video/diff-extract-local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'fingerprints',
      filePath: params.filePath,
      durationSec: params.durationSec,
      stepSec: params.stepSec,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    return { ok: false, error: data.error || `本地 FFmpeg 提取失败 (${res.status})` };
  }
  return data;
}

export async function fetchLocalFfmpegFrameThumb(
  filePath: string,
  timeSec: number
): Promise<string | undefined> {
  try {
    const res = await fetch('/api/video/diff-extract-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'frame_jpeg', filePath, timeSec }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json();
    if (res.ok && data.ok && typeof data.dataUrl === 'string') {
      return data.dataUrl;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function fetchLocalFfmpegAudioClip(
  filePath: string,
  startSec: number,
  durationSec = 25
): Promise<{ ok: boolean; audioBase64?: string; error?: string }> {
  try {
    const res = await fetch('/api/video/diff-extract-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'clip_audio', filePath, startSec, durationSec }),
      signal: AbortSignal.timeout(35000),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error || 'FFmpeg 音频切片失败' };
    }
    return { ok: true, audioBase64: data.audioBase64 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'FFmpeg 音频切片异常' };
  }
}

// ============================================================
// CORE ENGINE V2: Direct 4Hz 8-Band Audio Spectral Piecewise Alignment
// Immune to black screens ("第一集"), watermarks, aspect ratio, & phase shift!
// ============================================================

interface NormalizedSpectralTrack {
  count: number;
  /** Flattened [count * 8] z-normalized per-band spectral vectors */
  vec: Float32Array;
  /** Per-bin active flag (false for silence / black screen cards) */
  active: Uint8Array;
  /** Per-bin L2 norm of 8-band vector (precomputed for fast cosine similarity) */
  norm: Float32Array;
}

function buildNormalizedSpectralTrack(bins: AudioSpectralBin[]): NormalizedSpectralTrack {
  const n = bins.length;
  const vec = new Float32Array(n * 8);
  const active = new Uint8Array(n);
  const norm = new Float32Array(n);
  if (n === 0) return { count: 0, vec, active, norm };

  // Compute median RMS to set adaptive silence threshold
  const rmsSorted = bins.map((b) => b.rms).sort((a, b) => a - b);
  const p60 = rmsSorted[Math.floor(n * 0.6)] || 0.02;
  const silenceThresh = Math.max(0.004, p60 * 0.14);

  const mean = new Float64Array(8);
  let activeCount = 0;
  for (let i = 0; i < n; i++) {
    const isAct = bins[i].rms >= silenceThresh;
    active[i] = isAct ? 1 : 0;
    if (isAct) {
      activeCount += 1;
      for (let b = 0; b < 8; b++) mean[b] += bins[i].bands[b] || 0;
    }
  }
  const denom = Math.max(1, activeCount);
  for (let b = 0; b < 8; b++) mean[b] /= denom;

  const variance = new Float64Array(8);
  for (let i = 0; i < n; i++) {
    if (!active[i]) continue;
    for (let b = 0; b < 8; b++) {
      const d = (bins[i].bands[b] || 0) - mean[b];
      variance[b] += d * d;
    }
  }
  const std = new Float64Array(8);
  for (let b = 0; b < 8; b++) {
    std[b] = Math.sqrt(variance[b] / denom) || 1;
  }

  for (let i = 0; i < n; i++) {
    let sq = 0;
    const base = i * 8;
    for (let b = 0; b < 8; b++) {
      const z = ((bins[i].bands[b] || 0) - mean[b]) / std[b];
      vec[base + b] = z;
      sq += z * z;
    }
    norm[i] = Math.sqrt(sq) || 1;
  }

  return { count: n, vec, active, norm };
}

/**
 * Compute mean normalized cosine similarity over a patch of `winBins` starting at (idxA, idxB).
 * Uses `stride` (e.g. 2 for coarse scan, 1 for exact 0.25s refinement).
 */
function spectralPatchSimilarity(
  trA: NormalizedSpectralTrack,
  idxA: number,
  trB: NormalizedSpectralTrack,
  idxB: number,
  winBins: number,
  stride = 1
): number {
  let sumCos = 0;
  let validPairs = 0;
  const vA = trA.vec;
  const vB = trB.vec;
  const nA = trA.norm;
  const nB = trB.norm;
  const actA = trA.active;
  const actB = trB.active;

  for (let k = 0; k < winBins; k += stride) {
    const iA = idxA + k;
    const iB = idxB + k;
    if (!actA[iA] && !actB[iB]) continue;
    if (!actA[iA] || !actB[iB]) {
      // One side is silent while the other has audio => penalize
      sumCos -= 0.15;
      validPairs += 1;
      continue;
    }
    const oA = iA * 8;
    const oB = iB * 8;
    const dot =
      vA[oA] * vB[oB] +
      vA[oA + 1] * vB[oB + 1] +
      vA[oA + 2] * vB[oB + 2] +
      vA[oA + 3] * vB[oB + 3] +
      vA[oA + 4] * vB[oB + 4] +
      vA[oA + 5] * vB[oB + 5] +
      vA[oA + 6] * vB[oB + 6] +
      vA[oA + 7] * vB[oB + 7];
    sumCos += dot / (nA[iA] * nB[iB]);
    validPairs += 1;
  }

  if (validPairs < Math.max(4, Math.floor((winBins / stride) * 0.35))) return -1;
  return sumCos / validPairs;
}

interface SpectralAnchor {
  aBin: number;
  bBin: number;
  deltaBins: number; // bBin - aBin (1 bin = 0.25s)
  sim: number;
}

interface SpectralPlateau {
  aBinStart: number;
  aBinEnd: number;
  bBinStart: number;
  bBinEnd: number;
  deltaBins: number;
  avgSim: number;
  anchorCount: number;
  score: number;
}

/**
 * Ensures `bins[i]` ALWAYS represents timestamp `i * 0.25s`.
 * If any upstream extractor produced gaps or irregular timestamps, projects each bin
 * onto a strict uniform 4Hz grid using its true `bin.t` so index math can never drift.
 */
function ensureUniformSpectralGrid(bins: AudioSpectralBin[]): AudioSpectralBin[] {
  if (bins.length === 0) return bins;
  const BIN_SEC = 0.25;
  let needsRegrid = false;
  let maxT = 0;
  for (let i = 0; i < bins.length; i++) {
    const t = bins[i].t;
    if (t > maxT) maxT = t;
    if (!needsRegrid && Math.abs(t - i * BIN_SEC) > 0.4) {
      needsRegrid = true;
    }
  }
  if (!needsRegrid || maxT <= 0) return bins;

  const totalBins = Math.min(4 * 3600 * 6, Math.max(bins.length, Math.ceil((maxT + BIN_SEC) / BIN_SEC)));
  const grid: AudioSpectralBin[] = Array.from({ length: totalBins }, (_, idx) => ({
    t: Math.round(idx * BIN_SEC * 100) / 100,
    rms: 0,
    flux: 0,
    bands: [0, 0, 0, 0, 0, 0, 0, 0],
  }));
  for (let i = 0; i < bins.length; i++) {
    const idx = Math.round(bins[i].t / BIN_SEC);
    if (idx >= 0 && idx < totalBins) {
      if (bins[i].rms >= grid[idx].rms) {
        grid[idx] = {
          t: Math.round(idx * BIN_SEC * 100) / 100,
          rms: bins[i].rms,
          flux: bins[i].flux,
          bands: bins[i].bands,
        };
      }
    }
  }
  return grid;
}

function alignAudioSpectrogramPiecewise(
  binsA: AudioSpectralBin[],
  binsB: AudioSpectralBin[]
): MatchedSegment[] {
  const normA = ensureUniformSpectralGrid(binsA);
  const normB = ensureUniformSpectralGrid(binsB);
  const trA = buildNormalizedSpectralTrack(normA);
  const trB = buildNormalizedSpectralTrack(normB);
  const N = trA.count;
  const M = trB.count;
  if (N < 24 || M < 24) return [];

  const BIN_SEC = 0.25;
  // Adaptive patch size: 10s (40 bins) for normal episodes, 6s (24 bins) for very short clips
  const winBins = Math.min(40, Math.max(20, Math.floor(Math.min(N, M) * 0.22)));
  const hopBins = Math.min(16, Math.max(8, Math.floor(winBins * 0.35))); // ~3s–4s anchor spacing
  const coarseStrideB = 4; // 1.0s coarse step across Video B

  // 1) Independent Multi-Anchor Discovery (completely immune to early cuts / phase shifts!)
  const allAnchors: SpectralAnchor[] = [];
  const maxStartA = N - winBins;
  const maxStartB = M - winBins;

  for (let iA = 0; iA <= maxStartA; iA += hopBins) {
    // Skip mostly silent patches (e.g. "第一集" black screen or dead air)
    let actCnt = 0;
    for (let k = 0; k < winBins; k++) if (trA.active[iA + k]) actCnt++;
    if (actCnt < winBins * 0.45) continue;

    // Coarse scan across ALL of Video B (1s stride, 2-bin internal stride)
    let top1Sim = -1;
    let top1B = -1;
    let top2Sim = -1;
    let top2B = -1;

    for (let iB = 0; iB <= maxStartB; iB += coarseStrideB) {
      const sim = spectralPatchSimilarity(trA, iA, trB, iB, winBins, 2);
      if (sim > top1Sim) {
        if (top1B >= 0 && Math.abs(iB - top1B) >= 24) {
          top2Sim = top1Sim;
          top2B = top1B;
        }
        top1Sim = sim;
        top1B = iB;
      } else if (sim > top2Sim && Math.abs(iB - top1B) >= 24) {
        top2Sim = sim;
        top2B = iB;
      }
    }

    const candidates = [top1B, top2B].filter((b) => b >= 0);
    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const coarseB = candidates[cIdx];
      const coarseSim = cIdx === 0 ? top1Sim : top2Sim;
      if (coarseSim < 0.32) continue;

      // Exact 0.25s (1-bin) refinement around coarse peak
      let bestSim = -1;
      let bestB = coarseB;
      const lo = Math.max(0, coarseB - 4);
      const hi = Math.min(maxStartB, coarseB + 4);
      for (let iB = lo; iB <= hi; iB++) {
        const s = spectralPatchSimilarity(trA, iA, trB, iB, winBins, 1);
        if (s > bestSim) {
          bestSim = s;
          bestB = iB;
        }
      }

      if (bestSim >= 0.42) {
        allAnchors.push({
          aBin: iA,
          bBin: bestB,
          deltaBins: bestB - iA,
          sim: bestSim,
        });
      }
    }
  }

  if (allAnchors.length < 2) return [];

  // 2) Cluster Anchors into Constant-Offset Monotonic Plateaus (Hough / Delta Histogram Voting)
  // Find dominant candidate deltas (bucketed to 2-bin = 0.5s precision)
  const deltaVotes = new Map<number, number>();
  for (const a of allAnchors) {
    const bucket = Math.round(a.deltaBins / 2) * 2;
    for (let b = bucket - 2; b <= bucket + 2; b += 2) {
      deltaVotes.set(b, (deltaVotes.get(b) || 0) + a.sim);
    }
  }

  // Extract distinct candidate plateaus by walking anchors matching each dominant delta (±4 bins = ±1.0s)
  const sortedDeltas = Array.from(deltaVotes.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 48)
    .map(([d]) => d);

  const candidatePlateaus: SpectralPlateau[] = [];
  const usedDeltaCenters: number[] = [];

  for (const centerDelta of sortedDeltas) {
    if (usedDeltaCenters.some((u) => Math.abs(u - centerDelta) <= 3)) continue;
    usedDeltaCenters.push(centerDelta);

    const matching = allAnchors
      .filter((a) => Math.abs(a.deltaBins - centerDelta) <= 5)
      .sort((a, b) => a.aBin - b.aBin);

    if (matching.length < 2) continue;

    // Split into contiguous monotonic runs (break if gap > 30s = 120 bins)
    let run: SpectralAnchor[] = [matching[0]];
    const flushPlateau = () => {
      if (run.length >= 2) {
        // Compute weighted median delta for sub-second accuracy
        const deltas = run.map((r) => r.deltaBins).sort((x, y) => x - y);
        const medianDelta = deltas[Math.floor(deltas.length / 2)];
        const avgSim = run.reduce((s, r) => s + r.sim, 0) / run.length;
        const aStart = run[0].aBin;
        const aEnd = Math.min(N, run[run.length - 1].aBin + winBins);
        const bStart = Math.max(0, aStart + medianDelta);
        const bEnd = Math.min(M, aEnd + medianDelta);
        const spanBins = Math.max(1, aEnd - aStart);
        candidatePlateaus.push({
          aBinStart: aStart,
          aBinEnd: aEnd,
          bBinStart: bStart,
          bBinEnd: bEnd,
          deltaBins: medianDelta,
          avgSim: Math.round(avgSim * 1000) / 1000,
          anchorCount: run.length,
          score: run.length * avgSim + (spanBins / hopBins) * 0.15,
        });
      }
      run = [];
    };

    for (let i = 1; i < matching.length; i++) {
      const prev = run[run.length - 1];
      const cur = matching[i];
      if (cur.aBin === prev.aBin) {
        if (cur.sim > prev.sim) run[run.length - 1] = cur;
        continue;
      }
      if (cur.aBin - prev.aBin <= Math.max(120, hopBins * 8)) {
        run.push(cur);
      } else {
        flushPlateau();
        run = [cur];
      }
    }
    flushPlateau();
  }

  if (candidatePlateaus.length === 0) return [];

  // Filter out weak noisy 2-anchor micro-plateaus on full-length episodes so quiet scenes don't fragment alignment
  const minBinsForStrictFilter = 480; // >= 2 minutes
  const filteredPlateaus =
    Math.min(N, M) >= minBinsForStrictFilter
      ? candidatePlateaus.filter((p) => p.anchorCount >= 3 || p.avgSim >= 0.62)
      : candidatePlateaus;
  const workingPlateaus = filteredPlateaus.length > 0 ? filteredPlateaus : candidatePlateaus;

  // 3) Optimal Non-Overlapping Monotonic Chain Selection via DP
  // Sort by aBinStart, then bBinStart
  workingPlateaus.sort((a, b) => a.aBinStart - b.aBinStart || a.bBinStart - b.bBinStart);
  const K = workingPlateaus.length;
  const dp = new Float64Array(K);
  const prevIdx = new Int32Array(K).fill(-1);

  for (let i = 0; i < K; i++) {
    dp[i] = workingPlateaus[i].score;
    for (let p = 0; p < i; p++) {
      const prev = workingPlateaus[p];
      const cur = workingPlateaus[i];
      // Allow modest boundary overlap (up to winBins) because patches are 10s wide; we refine exact cut point next!
      const maxOverlap = Math.floor(winBins * 0.9);
      if (
        prev.aBinEnd <= cur.aBinStart + maxOverlap &&
        prev.bBinEnd <= cur.bBinStart + maxOverlap &&
        cur.aBinEnd > prev.aBinEnd + 8 &&
        cur.bBinEnd > prev.bBinEnd + 8
      ) {
        // Require solid multi-anchor evidence before splitting into a new offset plateau
        const deltaJumpBins = Math.abs(cur.deltaBins - prev.deltaBins);
        const switchPenalty = deltaJumpBins <= 8 ? 4.5 : 2.8;
        const cand = dp[p] + cur.score - switchPenalty;
        if (cand > dp[i]) {
          dp[i] = cand;
          prevIdx[i] = p;
        }
      }
    }
  }

  let bestEnd = 0;
  for (let i = 1; i < K; i++) {
    if (dp[i] > dp[bestEnd]) bestEnd = i;
  }

  const chain: SpectralPlateau[] = [];
  for (let c = bestEnd; c !== -1; c = prevIdx[c]) {
    chain.push(workingPlateaus[c]);
  }
  chain.reverse();

  // Remove spurious transient detour plateaus (e.g. short noisy plateau where prev & next share the same delta)
  const cleanedChain: SpectralPlateau[] = [];
  for (let i = 0; i < chain.length; i++) {
    const cur = chain[i];
    const prev = cleanedChain[cleanedChain.length - 1];
    const next = chain[i + 1];
    if (
      prev &&
      next &&
      Math.abs(next.deltaBins - prev.deltaBins) <= 6 &&
      Math.abs(cur.deltaBins - prev.deltaBins) > 6 &&
      cur.aBinEnd - cur.aBinStart <= 96 && // <= 24s
      cur.anchorCount <= 5
    ) {
      continue;
    }
    cleanedChain.push(cur);
  }

  // Merge adjacent segments with nearly identical delta (<= 1.75s = 7 bins)
  const merged: SpectralPlateau[] = [];
  for (const seg of cleanedChain) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(seg.deltaBins - prev.deltaBins) <= 7) {
      const totalAnc = prev.anchorCount + seg.anchorCount;
      prev.deltaBins = Math.round(
        (prev.deltaBins * prev.anchorCount + seg.deltaBins * seg.anchorCount) / totalAnc
      );
      prev.avgSim =
        Math.round(
          ((prev.avgSim * prev.anchorCount + seg.avgSim * seg.anchorCount) / totalAnc) * 1000
        ) / 1000;
      prev.aBinEnd = Math.max(prev.aBinEnd, seg.aBinEnd);
      prev.bBinEnd = Math.min(M, prev.aBinEnd + prev.deltaBins);
      prev.anchorCount = totalAnc;
    } else {
      merged.push({ ...seg });
    }
  }

  // 4) Exact ±0.25s Boundary Refinement (walk bin-by-bin along each segment's exact delta!)
  const localWin = 8; // 2.0s local sliding verification window
  const binSimAt = (aBin: number, deltaBins: number): number => {
    const bBin = aBin + deltaBins;
    if (aBin < 0 || bBin < 0 || aBin + localWin > N || bBin + localWin > M) return -1;
    return spectralPatchSimilarity(trA, aBin, trB, bBin, localWin, 1);
  };

  // Refine head of first segment (walk backwards to find exact second where matching audio starts)
  if (merged.length > 0) {
    const first = merged[0];
    let curA = first.aBinStart;
    while (curA > 0 && curA + first.deltaBins > 0) {
      const s = binSimAt(curA - 1, first.deltaBins);
      if (s >= 0.36) {
        curA -= 1;
      } else {
        break;
      }
    }
    first.aBinStart = curA;
    first.bBinStart = Math.max(0, curA + first.deltaBins);

    // Refine tail of last segment (walk forward to exact second where matching audio ends)
    const last = merged[merged.length - 1];
    let endA = last.aBinEnd;
    while (endA + localWin <= N && endA + last.deltaBins + localWin <= M) {
      const s = binSimAt(endA, last.deltaBins);
      if (s >= 0.36) {
        endA += 1;
      } else {
        break;
      }
    }
    last.aBinEnd = Math.min(N, endA + localWin - 1);
    last.bBinEnd = Math.min(M, last.aBinEnd + last.deltaBins);
  }

  // Refine every interior transition boundary between seg[k] and seg[k+1]
  for (let k = 0; k < merged.length - 1; k++) {
    const left = merged[k];
    const right = merged[k + 1];

    // If overlapping from 10s patch width, find exact split point where right's delta beats left's delta
    if (left.aBinEnd > right.aBinStart) {
      const lo = Math.max(left.aBinStart + 4, right.aBinStart - 8);
      const hi = Math.min(right.aBinEnd - 4, left.aBinEnd + 8);
      let bestSplit = Math.floor((left.aBinEnd + right.aBinStart) / 2);
      let bestGain = -Infinity;
      for (let split = lo; split <= hi; split += 2) {
        const sLeft = binSimAt(Math.max(0, split - localWin), left.deltaBins);
        const sRight = binSimAt(split, right.deltaBins);
        const gain = sLeft + sRight;
        if (gain > bestGain) {
          bestGain = gain;
          bestSplit = split;
        }
      }
      left.aBinEnd = bestSplit;
      left.bBinEnd = Math.max(0, Math.min(M, bestSplit + left.deltaBins));
      right.aBinStart = bestSplit;
      right.bBinStart = Math.max(0, Math.min(M, bestSplit + right.deltaBins));
    } else {
      // Walk left forward while matching, and right backward while matching
      let lEnd = left.aBinEnd;
      while (lEnd + localWin <= right.aBinStart && lEnd + left.deltaBins + localWin <= right.bBinStart) {
        if (binSimAt(lEnd, left.deltaBins) >= 0.38) lEnd += 1;
        else break;
      }
      left.aBinEnd = lEnd;
      left.bBinEnd = Math.max(0, Math.min(M, lEnd + left.deltaBins));

      let rStart = right.aBinStart;
      while (rStart > left.aBinEnd && rStart + right.deltaBins > left.bBinEnd) {
        if (binSimAt(rStart - 1, right.deltaBins) >= 0.38) rStart -= 1;
        else break;
      }
      right.aBinStart = rStart;
      right.bBinStart = Math.max(0, Math.min(M, rStart + right.deltaBins));
    }
  }

  return merged
    .filter((m) => m.aBinEnd > m.aBinStart + 4 && m.bBinEnd > m.bBinStart + 4)
    .map((m, idx) => ({
      id: `seg-audio-${idx + 1}`,
      aStart: Math.round(m.aBinStart * BIN_SEC * 10) / 10,
      aEnd: Math.round(m.aBinEnd * BIN_SEC * 10) / 10,
      bStart: Math.round(m.bBinStart * BIN_SEC * 10) / 10,
      bEnd: Math.round(m.bBinEnd * BIN_SEC * 10) / 10,
      deltaSec: Math.round(m.deltaBins * BIN_SEC * 10) / 10,
      avgSimilarity: m.avgSim,
      frameCount: m.anchorCount,
      audioCorrelation: m.avgSim,
      modalities: ['audio'],
    }));
}

// ============================================================
// Visual Fallback Aligner (Black-Screen Skipping + Offset-Histogram Voting)
// Used when audio isn't available (e.g. silent video or AC-3 without FFmpeg)
// ============================================================

function alignVisualFingerprintsRobust(
  framesA: VisualFrameFingerprint[],
  framesB: VisualFrameFingerprint[],
  stepSec: number
): MatchedSegment[] {
  // Filter out pure black screens & title cards so they NEVER break matches or false-match!
  const activeA = framesA.filter((f) => !isBlackOrTitleCardFrame(f));
  const activeB = framesB.filter((f) => !isBlackOrTitleCardFrame(f));
  if (activeA.length < 3 || activeB.length < 3) return [];

  const SIM_THRESH = 0.72;
  const pairs: Array<{ aT: number; bT: number; delta: number; sim: number }> = [];

  for (let i = 0; i < activeA.length; i++) {
    let bestSim = 0;
    let bestJ = -1;
    let secondSim = 0;
    for (let j = 0; j < activeB.length; j++) {
      const s = frameSimilarity(activeA[i], activeB[j]);
      if (s > bestSim) {
        secondSim = bestSim;
        bestSim = s;
        bestJ = j;
      } else if (s > secondSim) {
        secondSim = s;
      }
    }
    if (bestSim >= SIM_THRESH && bestJ >= 0 && (bestSim >= 0.82 || bestSim - secondSim >= 0.03)) {
      pairs.push({
        aT: activeA[i].t,
        bT: activeB[bestJ].t,
        delta: Math.round((activeB[bestJ].t - activeA[i].t) * 10) / 10,
        sim: bestSim,
      });
    }
  }

  if (pairs.length < 2) return [];

  // Offset histogram voting to discover constant-delta plateaus
  const tolSec = Math.max(3.5, stepSec * 1.4);
  const bucketSize = Math.max(2, Math.round(stepSec));
  const votes = new Map<number, number>();
  for (const p of pairs) {
    const b = Math.round(p.delta / bucketSize) * bucketSize;
    votes.set(b, (votes.get(b) || 0) + p.sim);
  }

  const topDeltas = Array.from(votes.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 24)
    .map(([d]) => d);

  const candidates: MatchedSegment[] = [];
  const usedDeltas: number[] = [];

  for (const dCenter of topDeltas) {
    if (usedDeltas.some((u) => Math.abs(u - dCenter) <= tolSec * 0.7)) continue;
    usedDeltas.push(dCenter);

    const hits = pairs
      .filter((p) => Math.abs(p.delta - dCenter) <= tolSec)
      .sort((a, b) => a.aT - b.aT);
    if (hits.length < 2) continue;

    let run = [hits[0]];
    const flush = () => {
      if (run.length >= 2) {
        const deltas = run.map((r) => r.delta).sort((x, y) => x - y);
        const medDelta = deltas[Math.floor(deltas.length / 2)];
        const avgSim = run.reduce((s, r) => s + r.sim, 0) / run.length;
        candidates.push({
          id: `seg-vis-${candidates.length + 1}`,
          aStart: run[0].aT,
          aEnd: run[run.length - 1].aT + stepSec,
          bStart: Math.max(0, run[0].aT + medDelta),
          bEnd: Math.max(0, run[run.length - 1].aT + stepSec + medDelta),
          deltaSec: Math.round(medDelta * 10) / 10,
          avgSimilarity: Math.round(avgSim * 1000) / 1000,
          frameCount: run.length,
          modalities: ['visual'],
        });
      }
      run = [];
    };

    for (let i = 1; i < hits.length; i++) {
      const prev = run[run.length - 1];
      if (hits[i].aT - prev.aT <= Math.max(35, stepSec * 10)) {
        run.push(hits[i]);
      } else {
        flush();
        run = [hits[i]];
      }
    }
    flush();
  }

  if (candidates.length === 0) return [];

  // Monotonic DP selection
  candidates.sort((a, b) => a.aStart - b.aStart || a.bStart - b.bStart);
  const K = candidates.length;
  const dp = new Float64Array(K);
  const prevIdx = new Int32Array(K).fill(-1);

  for (let i = 0; i < K; i++) {
    const scoreI = candidates[i].frameCount * candidates[i].avgSimilarity;
    dp[i] = scoreI;
    for (let p = 0; p < i; p++) {
      if (
        candidates[p].aEnd <= candidates[i].aStart + stepSec &&
        candidates[p].bEnd <= candidates[i].bStart + stepSec
      ) {
        const cand = dp[p] + scoreI - 0.8;
        if (cand > dp[i]) {
          dp[i] = cand;
          prevIdx[i] = p;
        }
      }
    }
  }

  let bestEnd = 0;
  for (let i = 1; i < K; i++) if (dp[i] > dp[bestEnd]) bestEnd = i;

  const chosen: MatchedSegment[] = [];
  for (let c = bestEnd; c !== -1; c = prevIdx[c]) chosen.push(candidates[c]);
  chosen.reverse();
  return chosen;
}

function checkVisualSupportForSegment(
  seg: MatchedSegment,
  framesA: VisualFrameFingerprint[],
  framesB: VisualFrameFingerprint[],
  stepSec: number
): boolean {
  if (framesA.length === 0 || framesB.length === 0) return false;
  const inA = framesA.filter(
    (f) => f.t >= seg.aStart && f.t <= seg.aEnd && !isBlackOrTitleCardFrame(f)
  );
  if (inA.length === 0) return false;
  let matches = 0;
  const tol = Math.max(2.5, stepSec * 0.9);
  const stepPick = Math.max(1, Math.floor(inA.length / 15));
  for (let i = 0; i < inA.length; i += stepPick) {
    const fA = inA[i];
    const targetB = fA.t + seg.deltaSec;
    const nearB = framesB.filter((fb) => Math.abs(fb.t - targetB) <= tol);
    if (nearB.some((fb) => frameSimilarity(fA, fb) >= 0.7)) {
      matches += 1;
      if (matches >= 2) return true;
    }
  }
  return matches >= 1 && inA.length <= 3;
}

// ============================================================
// Subtitle / Text Bigram Alignment & Excerpt Extraction
// ============================================================

function normalizeTextForDiff(text: string): string {
  return (text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function textBigramSet(text: string): Set<string> {
  const s = normalizeTextForDiff(text);
  const out = new Set<string>();
  if (s.length < 2) {
    if (s.length === 1) out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function bigramSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  return (2 * inter) / (a.size + b.size);
}

function buildSubtitleOnlyMatchedSegments(
  subsA: TranscriptLine[],
  subsB: TranscriptLine[]
): MatchedSegment[] {
  if (subsA.length < 3 || subsB.length < 3) return [];
  const setsA = subsA.map((l) => textBigramSet(l.text));
  const setsB = subsB.map((l) => textBigramSet(l.text));

  const pairs: Array<{ aT: number; bT: number; delta: number; sim: number }> = [];
  for (let i = 0; i < subsA.length; i++) {
    if (setsA[i].size < 2) continue;
    let bestSim = 0;
    let bestJ = -1;
    for (let j = 0; j < subsB.length; j++) {
      if (setsB[j].size < 2) continue;
      const sim = bigramSimilarity(setsA[i], setsB[j]);
      if (sim > bestSim) {
        bestSim = sim;
        bestJ = j;
      }
    }
    if (bestSim >= 0.55 && bestJ >= 0) {
      pairs.push({
        aT: subsA[i].startSec,
        bT: subsB[bestJ].startSec,
        delta: Math.round((subsB[bestJ].startSec - subsA[i].startSec) * 10) / 10,
        sim: bestSim,
      });
    }
  }
  if (pairs.length < 2) return [];

  const runs: MatchedSegment[] = [];
  for (const p of pairs) {
    const prev = runs[runs.length - 1];
    if (
      prev &&
      p.aT >= prev.aEnd - 1 &&
      p.bT >= prev.bEnd - 1 &&
      Math.abs(p.delta - prev.deltaSec) <= 5
    ) {
      prev.aEnd = Math.max(prev.aEnd, p.aT + 2);
      prev.bEnd = Math.max(prev.bEnd, p.bT + 2);
      prev.avgSimilarity =
        Math.round(
          ((prev.avgSimilarity * prev.frameCount + p.sim) / (prev.frameCount + 1)) * 1000
        ) / 1000;
      prev.frameCount += 1;
    } else if (!prev || (p.aT > prev.aEnd && p.bT > prev.bEnd)) {
      runs.push({
        id: `seg-text-${runs.length + 1}`,
        aStart: p.aT,
        aEnd: p.aT + 2,
        bStart: p.bT,
        bEnd: p.bT + 2,
        deltaSec: p.delta,
        avgSimilarity: Math.round(p.sim * 1000) / 1000,
        frameCount: 1,
        modalities: ['text'],
      });
    }
  }

  return runs.filter((r) => r.frameCount >= 2);
}

export function extractTranscriptExcerpt(
  lines: TranscriptLine[],
  startSec: number,
  endSec: number,
  maxChars = 160
): string | undefined {
  if (lines.length === 0) return undefined;
  const pad = 2;
  const hits = lines.filter((l) => l.endSec >= startSec - pad && l.startSec <= endSec + pad);
  if (hits.length === 0) return undefined;
  const joined = hits
    .slice(0, 6)
    .map((h) => `[${formatDurationClock(h.startSec)}] ${h.text}`)
    .join(' / ');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

function checkSubtitleSupportForSegment(
  seg: MatchedSegment,
  subsA: TranscriptLine[],
  subsB: TranscriptLine[]
): boolean {
  if (subsA.length === 0 || subsB.length === 0) return false;
  const inA = subsA.filter((l) => l.startSec >= seg.aStart && l.startSec <= seg.aEnd);
  const inB = subsB.filter((l) => l.startSec >= seg.bStart && l.startSec <= seg.bEnd);
  if (inA.length === 0 || inB.length === 0) return false;
  let matches = 0;
  for (const a of inA.slice(0, 20)) {
    const sA = textBigramSet(a.text);
    if (sA.size < 2) continue;
    const expectedB = a.startSec + seg.deltaSec;
    const nearB = inB.filter((b) => Math.abs(b.startSec - expectedB) <= 6);
    if (nearB.some((b) => bigramSimilarity(sA, textBigramSet(b.text)) >= 0.45)) {
      matches += 1;
      if (matches >= 2) return true;
    }
  }
  return matches >= 1 && inA.length <= 3;
}

// ============================================================
// Tri-Modal Fusion & Diff Report Synthesis (Audio-Spectral First!)
// ============================================================

function describeVisualTag(tag: VisualGapTag): string {
  if (tag === 'black_screen') return '（纯黑屏/过渡黑场）';
  if (tag === 'title_card') return '（疑似黑屏标题卡，如「第X集」）';
  return '';
}

export function computeVideoVersionDiff(
  featA: VideoMediaFeatures,
  featB: VideoMediaFeatures
): VideoDiffReport {
  const warnings: string[] = [];
  if (featA.visualError) warnings.push(`视频 A 画面提示：${featA.visualError}`);
  if (featB.visualError) warnings.push(`视频 B 画面提示：${featB.visualError}`);
  if (featA.audioNote) warnings.push(`视频 A 声纹提示：${featA.audioNote}`);
  if (featB.audioNote) warnings.push(`视频 B 声纹提示：${featB.audioNote}`);

  // Prefer true container video durationSec when available; only fall back to spectral/frame/subtitle spans when missing
  const fallbackDurA = Math.max(
    featA.spectralBins.length > 0 ? featA.spectralBins[featA.spectralBins.length - 1].t + 0.25 : 0,
    featA.frames.length > 0 ? featA.frames[featA.frames.length - 1].t + featA.stepSec : 0,
    featA.subtitles.length > 0 ? featA.subtitles[featA.subtitles.length - 1].endSec : 0
  );
  const fallbackDurB = Math.max(
    featB.spectralBins.length > 0 ? featB.spectralBins[featB.spectralBins.length - 1].t + 0.25 : 0,
    featB.frames.length > 0 ? featB.frames[featB.frames.length - 1].t + featB.stepSec : 0,
    featB.subtitles.length > 0 ? featB.subtitles[featB.subtitles.length - 1].endSec : 0
  );
  const durationA = featA.durationSec && featA.durationSec > 0 ? featA.durationSec : fallbackDurA;
  const durationB = featB.durationSec && featB.durationSec > 0 ? featB.durationSec : fallbackDurB;
  const deltaTotalSec = Math.round((durationB - durationA) * 10) / 10;

  const hasAudio = featA.spectralBins.length >= 24 && featB.spectralBins.length >= 24;
  const hasVisual = featA.frames.length >= 3 && featB.frames.length >= 3;
  const hasBothSubs = featA.subtitles.length >= 3 && featB.subtitles.length >= 3;
  const hasAnySubs = featA.subtitles.length > 0 || featB.subtitles.length > 0;
  const stepSec = Math.max(featA.stepSec || 3, featB.stepSec || 3);

  // 1) PRIMARY BACKBONE: Direct 4Hz 8-Band Audio Spectral Alignment (phase-immune, black-screen immune!)
  let matchedSegments: MatchedSegment[] = [];
  let primaryBackbone: 'audio-spectral' | 'visual' | 'subtitle' = 'audio-spectral';

  if (hasAudio) {
    matchedSegments = alignAudioSpectrogramPiecewise(featA.spectralBins, featB.spectralBins);
    primaryBackbone = 'audio-spectral';
  }
  if (matchedSegments.length === 0 && hasVisual) {
    matchedSegments = alignVisualFingerprintsRobust(featA.frames, featB.frames, stepSec);
    primaryBackbone = 'visual';
  }
  if (matchedSegments.length === 0 && hasBothSubs) {
    matchedSegments = buildSubtitleOnlyMatchedSegments(featA.subtitles, featB.subtitles);
    primaryBackbone = 'subtitle';
  }

  // Clamp segment bounds
  matchedSegments = matchedSegments.map((s, idx) => ({
    ...s,
    id: `seg-${idx + 1}`,
    aStart: Math.max(0, Math.min(durationA, Math.round(s.aStart * 10) / 10)),
    aEnd: Math.max(0, Math.min(durationA, Math.round(s.aEnd * 10) / 10)),
    bStart: Math.max(0, Math.min(durationB, Math.round(s.bStart * 10) / 10)),
    bEnd: Math.max(0, Math.min(durationB, Math.round(s.bEnd * 10) / 10)),
  }));

  // 2) Cross-Verify with Visual Frames & Subtitles
  if (hasVisual) {
    for (const seg of matchedSegments) {
      if (
        !seg.modalities.includes('visual') &&
        checkVisualSupportForSegment(seg, featA.frames, featB.frames, stepSec)
      ) {
        seg.modalities.push('visual');
      }
    }
  }
  if (hasBothSubs) {
    for (const seg of matchedSegments) {
      if (
        !seg.modalities.includes('text') &&
        checkSubtitleSupportForSegment(seg, featA.subtitles, featB.subtitles)
      ) {
        seg.modalities.push('text');
      }
    }
  }

  const matchedDurA = matchedSegments.reduce((sum, s) => sum + Math.max(0, s.aEnd - s.aStart), 0);
  const matchedDurB = matchedSegments.reduce((sum, s) => sum + Math.max(0, s.bEnd - s.bStart), 0);
  const matchCoverageA = durationA > 0 ? Math.min(1, matchedDurA / durationA) : 0;
  const matchCoverageB = durationB > 0 ? Math.min(1, matchedDurB / durationB) : 0;

  const usedModalities = {
    visual: hasVisual,
    audio: hasAudio,
    text: hasAnySubs,
  };

  if (matchedSegments.length === 0 || (matchCoverageA < 0.1 && matchCoverageB < 0.1)) {
    return {
      durationA: Math.round(durationA * 10) / 10,
      durationB: Math.round(durationB * 10) / 10,
      deltaTotalSec,
      matchCoverageA,
      matchCoverageB,
      primaryBackbone,
      verdict: 'different_version',
      verdictTitle: '两视频声纹/画面基本不重合（疑似不同集或完全不同配音/剪辑版本）',
      verdictSummary: `视频 A（${formatDurationClock(durationA)}）与视频 B（${formatDurationClock(durationB)}）的有效重合率仅 ${Math.round(Math.max(matchCoverageA, matchCoverageB) * 100)}%。若两版属于不同配音（如国语 vs 粤语）或完全不同集数，建议抽帧人工核实或切换平台源。`,
      matchedSegments,
      diffEvents: [],
      recommendedAlignConfig: {
        enabled: false,
        iptvDurationSec: Math.round(durationB) || undefined,
        headOffsetSec: 0,
        tailTrimToIptv: true,
        segments: [],
      },
      usedModalities,
      warnings,
    };
  }

  // 3) Synthesize Diff Events (with Black-Screen & "第一集" Title-Card Classification!)
  const diffEvents: DiffEvent[] = [];
  const alignSegments: TimelineAlignSegment[] = [];
  const first = matchedSegments[0];
  const last = matchedSegments[matchedSegments.length - 1];

  const headDelta = Math.round(first.deltaSec * 10) / 10;
  const aHead = first.aStart;
  const bHead = first.bStart;

  if (headDelta <= -2) {
    const cutLen = Math.round(Math.abs(headDelta) * 10) / 10;
    const isSplitSecondHalf = aHead >= durationA * 0.3 && bHead <= 25;
    const vTag = classifyVisualGap(featA.frames, 0, Math.max(cutLen, aHead));
    const vHint = describeVisualTag(vTag);
    diffEvents.push({
      id: 'diff-head-cut',
      type: 'head_cut',
      visualTag: vTag,
      aStart: 0,
      aEnd: Math.max(cutLen, aHead),
      bStart: 0,
      bEnd: bHead,
      deltaImpactSec: -cutLen,
      title: isSplitSecondHalf
        ? `疑似合集拆集（视频 B 为视频 A 后半段，跳过前 ${formatDurationClock(cutLen)}）`
        : `片头删减 ${cutLen}s${vHint}（视频 B 提前进入正片）`,
      detail: `视频 A 从 ${formatDurationClock(aHead)} 开始的声画才与视频 B 的 ${formatDurationClock(bHead)} 对齐，片头偏移 Δt = ${formatDeltaSec(headDelta)}。`,
      confidence: Math.min(0.99, Math.max(0.72, first.avgSimilarity)),
      modalSupport: [...first.modalities],
      aTranscript: extractTranscriptExcerpt(featA.subtitles, 0, Math.min(Math.max(cutLen, aHead), 40)),
      bTranscript: extractTranscriptExcerpt(featB.subtitles, 0, Math.max(15, bHead)),
    });
  } else if (headDelta >= 2) {
    const insLen = Math.round(headDelta * 10) / 10;
    const vTag = classifyVisualGap(featB.frames, 0, Math.max(insLen, bHead));
    const vHint = describeVisualTag(vTag);
    diffEvents.push({
      id: 'diff-head-insert',
      type: 'head_insert',
      visualTag: vTag,
      aStart: 0,
      aEnd: aHead,
      bStart: 0,
      bEnd: Math.max(insLen, bHead),
      deltaImpactSec: insLen,
      title: `片头多出 ${insLen}s${vHint || '（疑似龙标 / 集数标题黑屏 / 片头广告）'}`,
      detail: `视频 B 在前 ${formatDurationClock(bHead)} 插入了视频 A 没有的内容，正片相对视频 A 整体延后 ${formatDeltaSec(headDelta)}。`,
      confidence: Math.min(0.99, Math.max(0.72, first.avgSimilarity)),
      modalSupport: [...first.modalities],
      aTranscript: extractTranscriptExcerpt(featA.subtitles, 0, Math.max(15, aHead)),
      bTranscript: extractTranscriptExcerpt(featB.subtitles, 0, Math.min(Math.max(insLen, bHead), 40)),
    });
  }

  let hasMidEdit = false;
  for (let k = 0; k < matchedSegments.length - 1; k++) {
    const cur = matchedSegments[k];
    const nxt = matchedSegments[k + 1];
    const gapA = Math.max(0, Math.round((nxt.aStart - cur.aEnd) * 10) / 10);
    const gapB = Math.max(0, Math.round((nxt.bStart - cur.bEnd) * 10) / 10);
    const shiftChange = Math.round((nxt.deltaSec - cur.deltaSec) * 10) / 10;
    const support = Array.from(new Set([...cur.modalities, ...nxt.modalities]));

    if (shiftChange <= -2) {
      hasMidEdit = true;
      const cutDur = Math.round(Math.abs(shiftChange) * 10) / 10;
      const cutStartA = cur.aEnd;
      const cutEndA = gapA >= cutDur - 1.5 ? nxt.aStart : Math.min(durationA, cur.aEnd + cutDur);
      const vTag = classifyVisualGap(featA.frames, cutStartA, cutEndA);
      const vHint = describeVisualTag(vTag);
      diffEvents.push({
        id: `diff-mid-cut-${k + 1}`,
        type: 'mid_cut',
        visualTag: vTag,
        aStart: cutStartA,
        aEnd: cutEndA,
        bStart: cur.bEnd,
        bEnd: nxt.bStart,
        deltaImpactSec: -cutDur,
        title: `中段删减 ${cutDur}s${vHint}（A: ${formatDurationClock(cutStartA)} ~ ${formatDurationClock(cutEndA)}）`,
        detail: `视频 A 在 ${formatDurationClock(cutStartA)}–${formatDurationClock(cutEndA)} 的片段在视频 B（约 ${formatDurationClock(cur.bEnd)} 处）被删去，之后整段声画提前 ${cutDur}s（Δt 从 ${formatDeltaSec(cur.deltaSec)} 变为 ${formatDeltaSec(nxt.deltaSec)}）。`,
        confidence: Math.min(0.99, Math.max(0.72, (cur.avgSimilarity + nxt.avgSimilarity) / 2)),
        modalSupport: support,
        aTranscript: extractTranscriptExcerpt(featA.subtitles, cutStartA, cutEndA),
        bTranscript: extractTranscriptExcerpt(featB.subtitles, Math.max(0, cur.bEnd - 3), nxt.bStart + 3),
      });
      alignSegments.push({
        id: `cut-${k + 1}`,
        type: 'cut',
        startSec: Math.round(cutStartA * 10) / 10,
        endSec: Math.round((cutStartA + cutDur) * 10) / 10,
        note: `声纹定位：中段删减 ${cutDur}s${vHint}`,
      });
    } else if (shiftChange >= 2) {
      hasMidEdit = true;
      const insDur = Math.round(shiftChange * 10) / 10;
      const vTag = classifyVisualGap(featB.frames, cur.bEnd, Math.max(nxt.bStart, cur.bEnd + insDur));
      const vHint = describeVisualTag(vTag);
      diffEvents.push({
        id: `diff-mid-insert-${k + 1}`,
        type: 'mid_insert',
        visualTag: vTag,
        aStart: cur.aEnd,
        aEnd: nxt.aStart,
        bStart: cur.bEnd,
        bEnd: Math.max(nxt.bStart, cur.bEnd + insDur),
        deltaImpactSec: insDur,
        title: `中段多出 ${insDur}s${vHint || '（插播广告 / 标题黑屏 / 过场）'}（B: ${formatDurationClock(cur.bEnd)} ~ ${formatDurationClock(Math.max(nxt.bStart, cur.bEnd + insDur))}）`,
        detail: `视频 B 在 ${formatDurationClock(cur.bEnd)} 处插入了约 ${insDur}s 内容（对应视频 A ${formatDurationClock(cur.aEnd)}），之后整段声画延后 ${insDur}s（Δt 从 ${formatDeltaSec(cur.deltaSec)} 变为 ${formatDeltaSec(nxt.deltaSec)}）。`,
        confidence: Math.min(0.99, Math.max(0.72, (cur.avgSimilarity + nxt.avgSimilarity) / 2)),
        modalSupport: support,
        aTranscript: extractTranscriptExcerpt(featA.subtitles, Math.max(0, cur.aEnd - 3), nxt.aStart + 3),
        bTranscript: extractTranscriptExcerpt(featB.subtitles, cur.bEnd, Math.max(nxt.bStart, cur.bEnd + insDur)),
      });
      alignSegments.push({
        id: `ins-${k + 1}`,
        type: 'insert',
        startSec: Math.round(cur.aEnd * 10) / 10,
        endSec: Math.round((cur.aEnd + insDur) * 10) / 10,
        note: `声纹定位：中段多出 ${insDur}s${vHint}`,
      });
    } else if (gapA >= 8 && gapB >= 8) {
      diffEvents.push({
        id: `diff-mid-replace-${k + 1}`,
        type: 'replace',
        visualTag: 'content',
        aStart: cur.aEnd,
        aEnd: nxt.aStart,
        bStart: cur.bEnd,
        bEnd: nxt.bStart,
        deltaImpactSec: Math.round((gapB - gapA) * 10) / 10,
        title: `中段等长内容替换（A: ${formatDurationClock(cur.aEnd)}~${formatDurationClock(nxt.aStart)}）`,
        detail: `该约 ${Math.round(gapA)}s 区间内容不同，但前后时间轴偏移维持在 ${formatDeltaSec(nxt.deltaSec)} 未变。`,
        confidence: Math.min(0.92, Math.max(0.65, (cur.avgSimilarity + nxt.avgSimilarity) / 2)),
        modalSupport: support,
        aTranscript: extractTranscriptExcerpt(featA.subtitles, cur.aEnd, nxt.aStart),
        bTranscript: extractTranscriptExcerpt(featB.subtitles, cur.bEnd, nxt.bStart),
      });
    }
  }

  // Tail difference
  const remA = Math.max(0, Math.round((durationA - last.aEnd) * 10) / 10);
  const remB = Math.max(0, Math.round((durationB - last.bEnd) * 10) / 10);
  const tailDiff = Math.round((remB - remA) * 10) / 10;

  if (tailDiff <= -3) {
    const cutLen = Math.round(Math.abs(tailDiff) * 10) / 10;
    const isSplitFirstHalf = remA >= durationA * 0.3 && remB <= 25;
    const vTag = classifyVisualGap(featA.frames, last.aEnd, durationA);
    const vHint = describeVisualTag(vTag);
    diffEvents.push({
      id: 'diff-tail-cut',
      type: 'tail_cut',
      visualTag: vTag,
      aStart: last.aEnd,
      aEnd: durationA,
      bStart: last.bEnd,
      bEnd: durationB,
      deltaImpactSec: -cutLen,
      title: isSplitFirstHalf
        ? `疑似合集拆集（视频 B 仅含前半段，末尾少了 ${formatDurationClock(cutLen)}）`
        : `片尾删减 ${cutLen}s${vHint}（视频 B 提前结束）`,
      detail: `视频 A 在 ${formatDurationClock(last.aEnd)} 后还有 ${formatDurationClock(remA)}，视频 B 在 ${formatDurationClock(last.bEnd)} 后仅剩 ${formatDurationClock(remB)}，裁尾即可。`,
      confidence: Math.min(0.99, Math.max(0.72, last.avgSimilarity)),
      modalSupport: [...last.modalities],
      aTranscript: extractTranscriptExcerpt(featA.subtitles, last.aEnd, Math.min(durationA, last.aEnd + 40)),
      bTranscript: extractTranscriptExcerpt(featB.subtitles, Math.max(0, last.bEnd - 10), durationB),
    });
  } else if (tailDiff >= 3) {
    const insLen = Math.round(tailDiff * 10) / 10;
    const vTag = classifyVisualGap(featB.frames, last.bEnd, durationB);
    const vHint = describeVisualTag(vTag);
    diffEvents.push({
      id: 'diff-tail-insert',
      type: 'tail_insert',
      visualTag: vTag,
      aStart: last.aEnd,
      aEnd: durationA,
      bStart: last.bEnd,
      bEnd: durationB,
      deltaImpactSec: insLen,
      title: `片尾多出 ${insLen}s${vHint || '（花絮 / 下集预告 / 落版）'}`,
      detail: `视频 B 在 ${formatDurationClock(last.bEnd)} 之后多出 ${formatDurationClock(insLen)}，不影响前面正片弹幕。`,
      confidence: Math.min(0.99, Math.max(0.72, last.avgSimilarity)),
      modalSupport: [...last.modalities],
      aTranscript: extractTranscriptExcerpt(featA.subtitles, Math.max(0, last.aEnd - 10), durationA),
      bTranscript: extractTranscriptExcerpt(featB.subtitles, last.bEnd, Math.min(durationB, last.bEnd + 40)),
    });
  }

  // 4) Verdict
  const isSplitEpisode =
    (first.aStart >= durationA * 0.3 && first.bStart <= 25 && matchCoverageB >= 0.5) ||
    (durationA - last.aEnd >= durationA * 0.3 && durationB - last.bEnd <= 25 && matchCoverageB >= 0.5);

  let verdict: DiffVerdictType = 'identical';
  let verdictTitle = '两版本时间轴基本一致（可直接通用弹幕）';
  let verdictSummary = `有效重合率 A ${Math.round(matchCoverageA * 100)}% / B ${Math.round(matchCoverageB * 100)}%，未发现超过 2 秒的增删或剪辑错位。`;

  if (isSplitEpisode) {
    verdict = 'split_episode';
    const isSecondHalf = first.aStart >= durationA * 0.3;
    verdictTitle = isSecondHalf
      ? `疑似合集拆集：视频 B 是视频 A 的后半段（起点偏移 ${formatDeltaSec(headDelta)}）`
      : `疑似合集拆集：视频 B 仅包含视频 A 的前半段（末尾少 ${formatDurationClock(Math.abs(tailDiff))}）`;
    verdictSummary = `视频 B（${formatDurationClock(durationB)}）与视频 A 的 ${formatDurationClock(first.aStart)}~${formatDurationClock(last.aEnd)} 高度重合（覆盖 B ${Math.round(matchCoverageB * 100)}%），已自动生成可直接使用的弹幕校时规则。`;
  } else if (hasMidEdit) {
    verdict = 'mid_edited';
    verdictTitle = `精准定位 ${alignSegments.length} 处中段删减 / 插播（含黑屏/标题卡识别，已自动分段对齐）`;
    verdictSummary = `基于${primaryBackbone === 'audio-spectral' ? '4Hz 多频段直接声纹比对（不受黑屏与相位错位影响）' : '视觉/台词分段对齐'}，共锁定 ${matchedSegments.length} 段连续同步区间与 ${diffEvents.length} 处差异点，片头基准偏移 ${formatDeltaSec(headDelta)}。`;
  } else if (diffEvents.length > 0) {
    verdict = 'head_tail_only';
    verdictTitle = `仅片头 / 片尾存在差异（中段正片全程严格同步）`;
    verdictSummary = `中段正片高度同步（重合率 A ${Math.round(matchCoverageA * 100)}% / B ${Math.round(matchCoverageB * 100)}%），仅片头偏移 ${formatDeltaSec(headDelta)} 或片尾时长不同，无需中段分段校时。`;
  }

  const recommendedAlignConfig: TimelineAlignConfig = {
    enabled: Math.abs(headDelta) >= 1.5 || alignSegments.length > 0 || Math.abs(deltaTotalSec) >= 3,
    iptvDurationSec: Math.round(durationB) || undefined,
    headOffsetSec: Math.abs(headDelta) >= 1.5 ? Math.round(headDelta * 10) / 10 : 0,
    tailTrimToIptv: true,
    segments: alignSegments,
  };

  return {
    durationA: Math.round(durationA * 10) / 10,
    durationB: Math.round(durationB * 10) / 10,
    deltaTotalSec,
    matchCoverageA: Math.round(matchCoverageA * 1000) / 1000,
    matchCoverageB: Math.round(matchCoverageB * 1000) / 1000,
    primaryBackbone,
    verdict,
    verdictTitle,
    verdictSummary,
    matchedSegments,
    diffEvents,
    recommendedAlignConfig,
    usedModalities,
    warnings,
  };
}

// ============================================================
// Targeted Streaming Audio Clip ASR (Works on 5GB MP4s — No "File Too Large"!)
// ============================================================

export async function transcribeDiffEventClips(params: {
  event: DiffEvent;
  fileA?: File | null;
  fileB?: File | null;
  localPathA?: string;
  localPathB?: string;
  ffmpegAvailable: boolean;
  aiConfig: AiModelConfig;
  asrOverride?: { baseUrl?: string; apiKey?: string; model?: string };
}): Promise<{
  aTranscript?: string;
  bTranscript?: string;
  errors: string[];
}> {
  const errors: string[] = [];
  const { event, fileA, fileB, localPathA, localPathB, ffmpegAvailable, aiConfig, asrOverride } = params;

  const baseUrl = (asrOverride?.baseUrl || aiConfig.baseUrl || '').trim();
  const apiKey = (asrOverride?.apiKey || aiConfig.apiKey || '').trim();
  const model = (asrOverride?.model || 'whisper-1').trim();

  const extractAndTranscribe = async (
    label: string,
    startSec: number,
    endSec: number,
    file?: File | null,
    localPath?: string
  ): Promise<string | undefined> => {
    const winStart = Math.max(0, startSec - 3);
    const winDur = Math.min(30, Math.max(10, endSec - startSec + 6));
    let audioBase64: string | undefined;

    if (localPath && localPath.trim() && ffmpegAvailable) {
      const res = await fetchLocalFfmpegAudioClip(localPath.trim(), winStart, winDur);
      if (res.ok && res.audioBase64) audioBase64 = res.audioBase64;
      else if (res.error) errors.push(`${label} FFmpeg 切片失败：${res.error}`);
    }

    if (!audioBase64 && file) {
      // Uses streaming MP4/TS byte-range slicer (~400KB read even on 5GB MP4!)
      const res = await extractStreamingAudioClipWavBase64(file, winStart, winDur);
      if (res.ok && res.audioBase64) audioBase64 = res.audioBase64;
      else if (res.error) errors.push(`${label} 音轨切片失败：${res.error}`);
    }

    if (!audioBase64) return undefined;

    try {
      const tr = await transcribeAudioChunkViaProxy({
        audioBase64,
        fileName: `${label}.wav`,
        mimeType: 'audio/wav',
        baseUrl: baseUrl || undefined,
        apiKey: apiKey || undefined,
        model,
        language: 'zh',
        offsetSec: winStart,
        durationSec: winDur,
        usageTitle: `${label} 差异点转写：${event.title}`,
      });
      if (tr.lines.length > 0) {
        return tr.lines
          .slice(0, 6)
          .map((l) => `[${formatDurationClock(l.startSec)}] ${l.text}`)
          .join(' / ');
      }
      return tr.text ? `[${formatDurationClock(winStart)}] ${tr.text}` : '（该区间无明显人声对白）';
    } catch (err) {
      errors.push(`${label} 语音识别失败：${err instanceof Error ? err.message : '接口异常'}`);
      return undefined;
    }
  };

  const [aTranscript, bTranscript] = await Promise.all([
    extractAndTranscribe('视频A', event.aStart, event.aEnd, fileA, localPathA),
    extractAndTranscribe('视频B', event.bStart, event.bEnd, fileB, localPathB),
  ]);

  return { aTranscript, bTranscript, errors };
}

// ============================================================
// Multimodal Vision AI Diff Analysis (Works with TeleAI Xing-VL / Qwen-VL / Doubao-Vision / OpenAI)
// ============================================================

export async function analyzeDiffEventWithVisionAi(params: {
  event: DiffEvent;
  aiConfig: AiModelConfig;
  visionModelOverride?: string;
}): Promise<{ text: string; usage: AiStepUsageSummary }> {
  const { event, aiConfig, visionModelOverride } = params;
  if (!event.aThumb && !event.bThumb) {
    throw new Error('该差异点暂无对比抽帧图片，无法调用视觉大模型分析');
  }
  const model = (visionModelOverride || aiConfig.model || '').trim();
  if (!model) {
    throw new Error('请先在设置中配置支持视觉理解的大模型（如星辰多模态 Xing-VL / Qwen-VL / 豆包视觉）');
  }

  const contentParts: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: `请对比下面两张视频截帧，判断两个版本在此处究竟有什么具体差异（例如：一方插入了「第X集」黑屏字幕卡、龙标、平台广告贴片、删减了某段剧情、还是同一画面仅调色/台标不同）。请用简洁的中文在 2~3 句话内直接给出结论：\n- 差异区间：视频 A（基准版）${formatDurationClock(event.aStart)}~${formatDurationClock(event.aEnd)} vs 视频 B（目标版）${formatDurationClock(event.bStart)}~${formatDurationClock(event.bEnd)}（时间轴影响 ${formatDeltaSec(event.deltaImpactSec)}）`,
    },
  ];
  if (event.aThumb) {
    contentParts.push({ type: 'text', text: '图 1（视频 A · 网播基准版）：' });
    contentParts.push({ type: 'image_url', image_url: { url: event.aThumb } });
  }
  if (event.bThumb) {
    contentParts.push({ type: 'text', text: '图 2（视频 B · IPTV 目标版）：' });
    contentParts.push({ type: 'image_url', image_url: { url: event.bThumb } });
  }

  const res = await fetch('/api/ai-proxy/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: aiConfig.baseUrl,
      apiKey: aiConfig.apiKey,
      model,
      temperature: 0.2,
      maxTokens: 320,
      messages: [
        {
          role: 'system',
          content: '你是视频媒资审核与版本比对专家，请根据提供的两张截帧直接指出版本画面差异（如黑屏集数卡、片头龙标、贴片广告、剧情删减等）。',
        },
        { role: 'user', content: contentParts },
      ],
    }),
    signal: AbortSignal.timeout(40000),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(
      data.error ||
        `视觉模型请求失败 (${res.status})，请确认当前模型（${model}）支持图片输入（image_url）`
    );
  }
  const promptTokens = Number(data?.usage?.promptTokens || 0);
  const completionTokens = Number(data?.usage?.completionTokens || 0);
  const cachedTokens = Number(data?.usage?.cachedTokens || 0);
  const totalTokens = promptTokens + completionTokens;
  const estimatedCostYuan = estimateAiCallCostYuan(
    { promptTokens, completionTokens, cachedTokens },
    aiConfig
  );
  recordAiUsageEntry({
    module: 'video-diff-vision',
    title: `差异看图：${event.title}`,
    model,
    requests: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    estimatedCostYuan,
    note: `A ${formatDurationClock(event.aStart)} vs B ${formatDurationClock(event.bStart)}`,
  });
  return {
    text: String(data.content || '').trim(),
    usage: {
      model,
      promptTokens,
      completionTokens,
      cachedTokens,
      totalTokens,
      estimatedCostYuan,
    },
  };
}

// ============================================================
// Optional AI Executive Diff Summary via /api/ai-proxy/chat
// ============================================================

export async function summarizeVideoDiffWithAi(params: {
  report: VideoDiffReport;
  nameA: string;
  nameB: string;
  aiConfig: AiModelConfig;
}): Promise<{ text: string; usage: AiStepUsageSummary }> {
  const { report, nameA, nameB, aiConfig } = params;
  const promptLines = [
    `请根据以下两版视频的自动化声纹+画面比对结果，用简洁直观的中文写一段 120~220 字的版本核验结论与弹幕校时建议：`,
    `- 主对齐引擎：${report.primaryBackbone === 'audio-spectral' ? '4Hz 8频段直接声纹比对（抗黑屏/抗相位错位）' : report.primaryBackbone}`,
    `- 视频 A（网播/弹幕基准版）：${nameA}，时长 ${formatDurationClock(report.durationA)}`,
    `- 视频 B（IPTV/本地目标版）：${nameB}，时长 ${formatDurationClock(report.durationB)}（总时长差 ${formatDeltaSec(report.deltaTotalSec)}）`,
    `- 重合率：A ${Math.round(report.matchCoverageA * 100)}%，B ${Math.round(report.matchCoverageB * 100)}%`,
    `- 系统判定：${report.verdictTitle}`,
    `- 差异点清单（共 ${report.diffEvents.length} 处）：`,
    ...report.diffEvents.map(
      (e, idx) =>
        `  ${idx + 1}. [${e.type}${e.visualTag && e.visualTag !== 'content' ? `/${e.visualTag}` : ''}] ${e.title} | A ${formatDurationClock(e.aStart)}~${formatDurationClock(e.aEnd)} vs B ${formatDurationClock(e.bStart)}~${formatDurationClock(e.bEnd)} (Δt ${formatDeltaSec(e.deltaImpactSec)})`
    ),
    `- 推荐校时参数：片头偏移 ${formatDeltaSec(report.recommendedAlignConfig.headOffsetSec)}，中段规则 ${report.recommendedAlignConfig.segments.length} 条，片尾裁切=${report.recommendedAlignConfig.tailTrimToIptv ? '是' : '否'}。`,
    `请直接输出结论要点，不要输出寒暄或 Markdown 代码块。`,
  ].join('\n');

  const res = await fetch('/api/ai-proxy/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: aiConfig.baseUrl,
      apiKey: aiConfig.apiKey,
      model: aiConfig.model,
      temperature: 0.3,
      maxTokens: 500,
      messages: [
        {
          role: 'system',
          content:
            '你是资深视频媒资与 IPTV 弹幕时间轴运营专家，擅长根据声纹、画面和字幕比对数据给出精准、可落地的差异分析与校时建议。',
        },
        { role: 'user', content: promptLines },
      ],
    }),
    signal: AbortSignal.timeout(35000),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `AI 汇总失败 (${res.status})`);
  }
  const promptTokens = Number(data?.usage?.promptTokens || 0);
  const completionTokens = Number(data?.usage?.completionTokens || 0);
  const cachedTokens = Number(data?.usage?.cachedTokens || 0);
  const totalTokens = promptTokens + completionTokens;
  const estimatedCostYuan = estimateAiCallCostYuan(
    { promptTokens, completionTokens, cachedTokens },
    aiConfig
  );
  recordAiUsageEntry({
    module: 'video-diff-summary',
    title: `${nameA} vs ${nameB}`,
    model: aiConfig.model,
    requests: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    estimatedCostYuan,
    note: `${report.verdictTitle}（${report.diffEvents.length} 处差异）`,
  });
  return {
    text: String(data.content || '').trim(),
    usage: {
      model: aiConfig.model,
      promptTokens,
      completionTokens,
      cachedTokens,
      totalTokens,
      estimatedCostYuan,
    },
  };
}

// ============================================================
// MatchView <-> VideoDiffView Handoff & Online URL / Web-Tab Spot Match
// ============================================================

export interface VideoDiffHandoff {
  nonce: number;
  matchTaskId?: string;
  localVideoFile?: File;
  localVideoFileName: string;
  localVideoDurationSec?: number;
  animeTitle?: string;
  episodeTitle?: string;
  sourceLabel?: string;
  episodeId?: number;
  netDurationSec?: number;
  cachedPayload?: DanmuInspectionPayload;
}

export interface WebTabSpotAnchor {
  id: string;
  /** Online video timestamp (Video A) at the start of the 10s capture */
  onlineTimeSec: number;
  /** Matched timestamp in local IPTV video (Video B) */
  matchedLocalTimeSec: number;
  /** deltaSec = t_B - t_A */
  deltaSec: number;
  /** Spectral cosine similarity (0..1) */
  confidence: number;
  /** Captured clip length in seconds */
  durationCapturedSec: number;
}

export interface OnlineUrlExtractHeaders {
  referer?: string;
  userAgent?: string;
  origin?: string;
  cookie?: string;
}

export interface OnlineUrlExtractResult {
  ok: boolean;
  durationSec?: number;
  spectralBins?: AudioSpectralBin[];
  resolvedVia?:
    | 'ffmpeg'
    | 'bundled-ffmpeg'
    | 'bilibili-builtin'
    | 'sniffed-ffmpeg'
    | 'yt-dlp+ffmpeg';
  title?: string;
  code?: string;
  error?: string;
}

/**
 * Call backend /api/video/diff-extract-url to extract 4Hz 8-band spectral bins
 * directly from an online stream URL (.m3u8 / .mp4 / .m4s / .flv / .ts / .mpd,
 * built-in Bilibili DASH resolver, or Electron-sniffed stream with Referer/Cookie headers).
 */
export async function extractOnlineUrlSpectralFingerprints(
  url: string,
  signalOrOpts?:
    | AbortSignal
    | {
        signal?: AbortSignal;
        headers?: OnlineUrlExtractHeaders;
        isSniffedStream?: boolean;
      }
): Promise<OnlineUrlExtractResult> {
  const isSignal = signalOrOpts instanceof AbortSignal;
  const signal = isSignal ? signalOrOpts : signalOrOpts?.signal;
  const headers = isSignal ? undefined : signalOrOpts?.headers;
  const isSniffedStream = isSignal ? false : Boolean(signalOrOpts?.isSniffedStream);

  try {
    const res = await fetch('/api/video/diff-extract-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: url.trim(),
        headers,
        isSniffedStream,
      }),
      signal: signal || AbortSignal.timeout(180000),
    });
    const data = (await res.json()) as OnlineUrlExtractResult;
    if (!res.ok) {
      return {
        ok: false,
        code: data.code,
        error: data.error || `在线链接音频提取失败 (${res.status})`,
      };
    }
    return data;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('分析已取消');
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : '在线链接请求失败',
    };
  }
}

/**
 * Open a display-media audio-only stream once (zero-popup inside Electron after prepareAutoAudioCapture,
 * or standard browser tab picker on web).
 */
export async function openDisplayAudioStream(): Promise<MediaStream> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== 'function'
  ) {
    throw new Error('当前环境不支持音频捕获，请使用桌面客户端或 Chrome / Edge 浏览器');
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'NotAllowedError') {
      throw new Error('已取消选择网页音频源');
    }
    throw new Error(
      err instanceof Error ? err.message : '无法获取网页音频共享权限'
    );
  }

  const audioTracks = stream.getAudioTracks();
  for (const vt of stream.getVideoTracks()) {
    try {
      vt.stop();
    } catch {
      // ignore
    }
  }

  if (audioTracks.length === 0) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error(
      '未检测到音频轨！请在系统共享窗口中选择播放标签页并勾选「同时分享音频」'
    );
  }

  return new MediaStream(audioTracks);
}

/**
 * Record a short PCM snippet from an already-open MediaStream and compute 4Hz 8-band spectral bins.
 * Does NOT stop the underlying MediaStream so multi-point automated sampling can reuse it cleanly.
 */
export interface RecordAudioSnippetOptions {
  /** Max seconds to wait for non-silent audio before starting the countdown (0 = immediate) */
  waitForSoundMaxSec?: number;
  /** Called periodically while waiting for sound after buffering */
  onWaitingForSound?: (waitedSec: number) => void;
  /** Called once the exact moment real audio starts being recorded */
  onSoundStarted?: () => void;
  /** Optional abort check */
  shouldAbort?: () => boolean;
}

export async function recordAudioSnippetFromStream(
  audioOnlyStream: MediaStream,
  durationSec = 10,
  onCountdown?: (secLeft: number) => void,
  options?: RecordAudioSnippetOptions
): Promise<{ bins: AudioSpectralBin[]; actualDurSec: number }> {
  const audioTracks = audioOnlyStream.getAudioTracks();
  if (audioTracks.length === 0 || audioTracks[0].readyState === 'ended') {
    throw new Error('音频采集流已中断，请重新开始');
  }

  const clampedDur = Math.max(5, Math.min(20, Math.round(durationSec)));
  const waitForSoundMaxSec = Math.max(0, Math.min(20, options?.waitForSoundMaxSec ?? 0));
  const waitStartedMs = Date.now();
  let recordingStarted = waitForSoundMaxSec <= 0;
  let recordStartMs = recordingStarted ? Date.now() : 0;

  let countdownTimer: number | null = null;
  if (recordingStarted && onCountdown) {
    onCountdown(clampedDur);
  }

  const startCountdownTicker = () => {
    if (countdownTimer !== null || !onCountdown) return;
    onCountdown(clampedDur);
    countdownTimer = window.setInterval(() => {
      const elapsed = (Date.now() - recordStartMs) / 1000;
      const left = Math.max(0, Math.ceil(clampedDur - elapsed));
      onCountdown(left);
    }, 250);
  };

  if (recordingStarted) {
    startCountdownTicker();
  }

  let waitTicker: number | null = null;
  if (!recordingStarted && options?.onWaitingForSound) {
    options.onWaitingForSound(0);
    waitTicker = window.setInterval(() => {
      if (recordingStarted) return;
      const waited = Math.floor((Date.now() - waitStartedMs) / 1000);
      options.onWaitingForSound?.(waited);
    }, 400);
  }

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => {});
    }
    const sampleRate = audioCtx.sampleRate || 48000;
    const source = audioCtx.createMediaStreamSource(audioOnlyStream);
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    const pcmChunks: Float32Array[] = [];
    let totalSamples = 0;
    const targetSamples = Math.round(sampleRate * clampedDur);
    let timedOutWaitingSound = false;
    let aborted = false;

    await new Promise<void>((resolve) => {
      let finished = false;
      let recordSafetyTimer: number | null = null;
      let waitSafetyTimer: number | null = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (recordSafetyTimer !== null) window.clearTimeout(recordSafetyTimer);
        if (waitSafetyTimer !== null) window.clearTimeout(waitSafetyTimer);
        resolve();
      };

      const beginRecordingNow = () => {
        if (recordingStarted) return;
        recordingStarted = true;
        recordStartMs = Date.now();
        if (waitTicker !== null) {
          window.clearInterval(waitTicker);
          waitTicker = null;
        }
        if (waitSafetyTimer !== null) {
          window.clearTimeout(waitSafetyTimer);
          waitSafetyTimer = null;
        }
        options?.onSoundStarted?.();
        startCountdownTicker();
        recordSafetyTimer = window.setTimeout(finish, (clampedDur + 2) * 1000);
      };

      if (recordingStarted) {
        recordSafetyTimer = window.setTimeout(finish, (clampedDur + 2) * 1000);
      } else {
        waitSafetyTimer = window.setTimeout(() => {
          if (!recordingStarted) {
            timedOutWaitingSound = true;
            finish();
          }
        }, waitForSoundMaxSec * 1000);
      }

      processor.onaudioprocess = (ev) => {
        if (finished) return;
        if (options?.shouldAbort?.()) {
          aborted = true;
          finish();
          return;
        }
        const input = ev.inputBuffer.getChannelData(0);

        if (!recordingStarted) {
          // Real-time RMS gate: wait until buffered playback actually outputs sound
          let sumSq = 0;
          for (let i = 0; i < input.length; i += 4) {
            sumSq += input[i] * input[i];
          }
          const chunkRms = Math.sqrt(sumSq / Math.max(1, Math.ceil(input.length / 4)));
          if (chunkRms < 0.0022) {
            return;
          }
          beginRecordingNow();
        }

        const copy = new Float32Array(input.length);
        copy.set(input);
        pcmChunks.push(copy);
        totalSamples += copy.length;
        if (totalSamples >= targetSamples) {
          finish();
        }
      };

      audioTracks[0].addEventListener('ended', finish, { once: true });

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
    });

    try {
      source.disconnect();
      processor.disconnect();
      silentGain.disconnect();
      await audioCtx.close();
    } catch {
      // ignore
    }

    if (aborted) {
      throw new Error('已取消声音采集');
    }

    if (timedOutWaitingSound) {
      throw new Error('等待网播恢复声音超时（可能仍在缓冲或该点位为静音）');
    }

    if (totalSamples < sampleRate * 3) {
      throw new Error('采集到的声音过短（不足 3 秒），请确保网播页面正在正常播放且未静音');
    }

    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const chunk of pcmChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    let energySum = 0;
    const stride = Math.max(1, Math.floor(merged.length / 4000));
    let cnt = 0;
    for (let i = 0; i < merged.length; i += stride) {
      energySum += merged[i] * merged[i];
      cnt++;
    }
    const rms = Math.sqrt(energySum / Math.max(1, cnt));
    if (rms < 0.0008) {
      throw new Error('采集到的声音几乎为静音！请确认网播视频正在播放声音、未点击静音');
    }

    const bins = computeSpectralBinsFromPcm(merged, sampleRate, 0);
    const actualDurSec = Math.round((totalSamples / sampleRate) * 10) / 10;
    return { bins, actualDurSec };
  } finally {
    if (countdownTimer !== null) {
      window.clearInterval(countdownTimer);
      countdownTimer = null;
    }
    if (waitTicker !== null) {
      window.clearInterval(waitTicker);
      waitTicker = null;
    }
  }
}

/**
 * Capture ~10 seconds of live browser-tab audio (works on 100% of websites including
 * Tencent / iQIYI / Youku / MangoTV DRM VIP pages without downloading copyrighted media)
 * and convert it into 4Hz 8-band spectral bins for instant matching against local Video B.
 */
export async function captureWebTabAudioSnippet(
  durationSec = 10,
  onCountdown?: (secLeft: number) => void
): Promise<{ bins: AudioSpectralBin[]; actualDurSec: number }> {
  const audioOnlyStream = await openDisplayAudioStream();
  try {
    return await recordAudioSnippetFromStream(audioOnlyStream, durationSec, onCountdown);
  } finally {
    audioOnlyStream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  }
}

/**
 * Scan a 5s–20s live captured web-tab audio snippet against the full 4Hz spectral track
 * of local Video B at 0.25s precision (~25–45ms runtime!).
 *
 * Uses TWO scale- & EQ-invariant features rather than global-vs-local z-scores (which previously
 * broke when a 7s snippet's mean differed from a 45-minute movie's global mean!):
 *  1) Temporal Spectral Delta (dB[t] = bands[t] - bands[t-1]) — cancels out any speaker/EQ/AAC coloration!
 *  2) Per-bin Spectral Shape (bands[t] - mean_across_8_bands(t)) — cancels out overall loudness!
 *  3) Local-window zero-meaned Pearson correlation across all 8 bands during top-candidate refinement!
 */
export function matchAudioSnippetAgainstTrack(
  snippetBins: AudioSpectralBin[],
  localBins: AudioSpectralBin[]
): { matchedTimeSec: number; confidence: number } | null {
  if (snippetBins.length < 16 || localBins.length < snippetBins.length + 4) {
    return null;
  }

  const winBins = snippetBins.length;
  const nB = localBins.length;
  const maxStartB = nB - winBins;
  if (maxStartB < 0) return null;

  // Build 16-D per-bin EQ- & loudness-invariant descriptor:
  //   [0..7]: temporal spectral delta (bands[i] - bands[i-1])
  //   [8..15]: instantaneous spectral shape (bands[i] - mean8(bands[i]))
  const buildLocalDescriptor = (bins: AudioSpectralBin[]) => {
    const n = bins.length;
    const feat = new Float32Array(n * 16);
    const norm = new Float32Array(n);
    const active = new Uint8Array(n);
    const rmsSorted = bins.map((b) => b.rms).sort((a, b) => a - b);
    const p65 = rmsSorted[Math.floor(n * 0.65)] || 0.015;
    const silThresh = Math.max(0.0015, p65 * 0.12);

    for (let i = 0; i < n; i++) {
      const cur = bins[i].bands;
      const prev = i > 0 ? bins[i - 1].bands : cur;
      active[i] = bins[i].rms >= silThresh ? 1 : 0;

      let mean8 = 0;
      for (let b = 0; b < 8; b++) mean8 += cur[b] || 0;
      mean8 /= 8;

      const base = i * 16;
      let sq = 0;
      for (let b = 0; b < 8; b++) {
        // Weight temporal delta slightly higher (1.35x) since it is completely immune to EQ/volume differences
        const d = ((cur[b] || 0) - (prev[b] || 0)) * 1.35;
        const s = (cur[b] || 0) - mean8;
        feat[base + b] = d;
        feat[base + 8 + b] = s;
        sq += d * d + s * s;
      }
      norm[i] = Math.sqrt(sq) || 1;
    }
    return { feat, norm, active };
  };

  const descA = buildLocalDescriptor(snippetBins);
  const descB = buildLocalDescriptor(localBins);

  const scoreDescriptorPatch = (idxB: number, stride: number): number => {
    let sum = 0;
    let pairs = 0;
    const fA = descA.feat;
    const fB = descB.feat;
    const nA = descA.norm;
    const nBArr = descB.norm;
    const actA = descA.active;
    const actB = descB.active;

    for (let k = 1; k < winBins; k += stride) {
      const iB = idxB + k;
      if (!actA[k] && !actB[iB]) continue;
      if (!actA[k] || !actB[iB]) {
        sum -= 0.08;
        pairs += 1;
        continue;
      }
      const oA = k * 16;
      const oB = iB * 16;
      let dot = 0;
      for (let d = 0; d < 16; d++) {
        dot += fA[oA + d] * fB[oB + d];
      }
      sum += dot / (nA[k] * nBArr[iB]);
      pairs += 1;
    }
    if (pairs < Math.max(4, Math.floor(((winBins - 1) / stride) * 0.25))) return -1;
    return sum / pairs;
  };

  // Exact local-window zero-meaned Pearson correlation across all 8 bands + RMS envelope
  // (completely immune to global movie mean/std AND constant EQ tilt!)
  const scoreLocalWindowPearson = (idxB: number): number => {
    let totalCorr = 0;
    let usedBands = 0;

    for (let b = 0; b < 8; b++) {
      let meanA = 0;
      let meanB = 0;
      for (let k = 0; k < winBins; k++) {
        meanA += snippetBins[k].bands[b] || 0;
        meanB += localBins[idxB + k].bands[b] || 0;
      }
      meanA /= winBins;
      meanB /= winBins;

      let num = 0;
      let denA = 0;
      let denB = 0;
      for (let k = 0; k < winBins; k++) {
        const da = (snippetBins[k].bands[b] || 0) - meanA;
        const db = (localBins[idxB + k].bands[b] || 0) - meanB;
        num += da * db;
        denA += da * da;
        denB += db * db;
      }
      if (denA > 1e-6 && denB > 1e-6) {
        totalCorr += num / Math.sqrt(denA * denB);
        usedBands += 1;
      }
    }

    // Also include log-RMS temporal envelope correlation (very robust even under heavy EQ!)
    let meanRmsA = 0;
    let meanRmsB = 0;
    for (let k = 0; k < winBins; k++) {
      meanRmsA += Math.log1p(snippetBins[k].rms * 40);
      meanRmsB += Math.log1p(localBins[idxB + k].rms * 40);
    }
    meanRmsA /= winBins;
    meanRmsB /= winBins;
    let numR = 0;
    let denRA = 0;
    let denRB = 0;
    for (let k = 0; k < winBins; k++) {
      const da = Math.log1p(snippetBins[k].rms * 40) - meanRmsA;
      const db = Math.log1p(localBins[idxB + k].rms * 40) - meanRmsB;
      numR += da * db;
      denRA += da * da;
      denRB += db * db;
    }
    const rmsCorr = denRA > 1e-6 && denRB > 1e-6 ? numR / Math.sqrt(denRA * denRB) : 0;
    const bandCorr = usedBands > 0 ? totalCorr / usedBands : 0;
    return bandCorr * 0.72 + rmsCorr * 0.28;
  };

  // Coarse scan every 0.5s (2 bins) keeping top 8 distinct peaks separated by >= 4s
  const topCandidates: Array<{ idx: number; score: number }> = [];
  for (let iB = 0; iB <= maxStartB; iB += 2) {
    const sim = scoreDescriptorPatch(iB, 2);
    if (sim <= 0.05) continue;
    const existing = topCandidates.find((c) => Math.abs(c.idx - iB) < 16);
    if (existing) {
      if (sim > existing.score) {
        existing.idx = iB;
        existing.score = sim;
      }
    } else if (topCandidates.length < 10) {
      topCandidates.push({ idx: iB, score: sim });
    } else {
      topCandidates.sort((a, b) => b.score - a.score);
      if (sim > topCandidates[topCandidates.length - 1].score) {
        topCandidates[topCandidates.length - 1] = { idx: iB, score: sim };
      }
    }
  }

  if (topCandidates.length === 0) return null;

  // Fine 0.25s refinement around top candidates using combined descriptor + local-window Pearson
  let bestCombined = -1;
  let secondBestCombined = -1;
  let bestB = -1;

  for (const cand of topCandidates) {
    const lo = Math.max(0, cand.idx - 4);
    const hi = Math.min(maxStartB, cand.idx + 4);
    let peakHere = -1;
    let peakIdx = -1;
    for (let iB = lo; iB <= hi; iB++) {
      const descScore = scoreDescriptorPatch(iB, 1);
      const pearsonScore = scoreLocalWindowPearson(iB);
      const combined = descScore * 0.45 + pearsonScore * 0.55;
      if (combined > peakHere) {
        peakHere = combined;
        peakIdx = iB;
      }
    }
    if (peakHere > bestCombined) {
      if (bestB >= 0 && Math.abs(peakIdx - bestB) >= 16) {
        secondBestCombined = bestCombined;
      }
      bestCombined = peakHere;
      bestB = peakIdx;
    } else if (peakHere > secondBestCombined && Math.abs(peakIdx - bestB) >= 16) {
      secondBestCombined = peakHere;
    }
  }

  // Accept if absolute correlation is strong (>= 0.26) OR clearly stands out above second-best peak
  const margin = secondBestCombined > -0.5 ? bestCombined - secondBestCombined : 0.2;
  if (bestB < 0 || (bestCombined < 0.26 && !(bestCombined >= 0.20 && margin >= 0.08))) {
    return null;
  }

  const matchedTimeSec = Math.round((localBins[bestB]?.t ?? bestB * 0.25) * 10) / 10;
  // Normalize confidence cleanly into [0.35..0.99]
  const calibratedConf = Math.min(
    0.99,
    Math.max(0.35, bestCombined * 1.15 + Math.max(0, margin) * 0.5)
  );
  return {
    matchedTimeSec,
    confidence: Math.round(calibratedConf * 1000) / 1000,
  };
}

/**
 * Synthesize a complete VideoDiffReport + TimelineAlignConfig from 1–N live web-tab
 * 10-second audio spot-match anchors!
 */
export function buildDiffReportFromSpotAnchors(params: {
  anchors: WebTabSpotAnchor[];
  durationA: number;
  durationB: number;
}): VideoDiffReport {
  const { durationB } = params;
  const sorted = [...params.anchors].sort((a, b) => a.onlineTimeSec - b.onlineTimeSec);
  const maxAnchorA =
    sorted.length > 0
      ? sorted[sorted.length - 1].onlineTimeSec + sorted[sorted.length - 1].durationCapturedSec
      : 0;
  const durationA = Math.max(params.durationA || 0, maxAnchorA, durationB > 0 ? durationB : 1);
  const deltaTotalSec = Math.round((durationB - durationA) * 10) / 10;

  // Group adjacent anchors with consistent delta (within ±2.5s) into piecewise plateaus
  const plateaus: Array<{
    aStart: number;
    aEnd: number;
    bStart: number;
    bEnd: number;
    deltaSec: number;
    avgConf: number;
    count: number;
  }> = [];

  for (const anc of sorted) {
    const last = plateaus[plateaus.length - 1];
    if (last && Math.abs(anc.deltaSec - last.deltaSec) <= 2.5) {
      const nextCount = last.count + 1;
      last.deltaSec =
        Math.round(((last.deltaSec * last.count + anc.deltaSec) / nextCount) * 10) / 10;
      last.avgConf =
        Math.round(((last.avgConf * last.count + anc.confidence) / nextCount) * 1000) / 1000;
      last.aEnd = Math.max(last.aEnd, anc.onlineTimeSec + anc.durationCapturedSec);
      last.bEnd = Math.max(last.bEnd, anc.matchedLocalTimeSec + anc.durationCapturedSec);
      last.count = nextCount;
    } else {
      plateaus.push({
        aStart: anc.onlineTimeSec,
        aEnd: anc.onlineTimeSec + anc.durationCapturedSec,
        bStart: anc.matchedLocalTimeSec,
        bEnd: anc.matchedLocalTimeSec + anc.durationCapturedSec,
        deltaSec: Math.round(anc.deltaSec * 10) / 10,
        avgConf: anc.confidence,
        count: 1,
      });
    }
  }

  const matchedSegments: MatchedSegment[] = plateaus.map((p, idx) => ({
    id: `spot-seg-${idx + 1}`,
    aStart: Math.round(p.aStart * 10) / 10,
    aEnd: Math.round(p.aEnd * 10) / 10,
    bStart: Math.round(p.bStart * 10) / 10,
    bEnd: Math.round(p.bEnd * 10) / 10,
    deltaSec: p.deltaSec,
    avgSimilarity: p.avgConf,
    frameCount: p.count,
    audioCorrelation: p.avgConf,
    modalities: ['audio'],
  }));

  const diffEvents: DiffEvent[] = [];
  const alignSegments: TimelineAlignSegment[] = [];
  const headOffsetSec = matchedSegments.length > 0 ? matchedSegments[0].deltaSec : 0;

  if (Math.abs(headOffsetSec) >= 2) {
    const isCut = headOffsetSec < 0;
    const absH = Math.round(Math.abs(headOffsetSec) * 10) / 10;
    diffEvents.push({
      id: 'spot-head',
      type: isCut ? 'head_cut' : 'head_insert',
      aStart: 0,
      aEnd: isCut ? absH : 0,
      bStart: 0,
      bEnd: isCut ? 0 : absH,
      deltaImpactSec: headOffsetSec,
      title: isCut
        ? `片头删减约 ${absH}s（网页听音锚点定位）`
        : `片头多出约 ${absH}s（网页听音锚点定位）`,
      detail: `根据网页第 ${formatDurationClock(matchedSegments[0].aStart)} 处 10 秒听音定位，对应本地视频 ${formatDurationClock(matchedSegments[0].bStart)}，片头全局偏移 ${formatDeltaSec(headOffsetSec)}。`,
      confidence: matchedSegments[0].avgSimilarity,
      modalSupport: ['audio'],
    });
  }

  // Detect mid-episode offset jumps between plateaus
  for (let i = 0; i < matchedSegments.length - 1; i++) {
    const cur = matchedSegments[i];
    const next = matchedSegments[i + 1];
    const jump = Math.round((next.deltaSec - cur.deltaSec) * 10) / 10;
    if (Math.abs(jump) < 2.5) continue;

    const midAStart = Math.round(((cur.aEnd + next.aStart) / 2) * 10) / 10;
    const absJump = Math.round(Math.abs(jump) * 10) / 10;
    const isCut = jump < 0;
    const aStart = isCut ? Math.max(cur.aEnd, midAStart - absJump / 2) : midAStart;
    const aEnd = isCut ? Math.min(next.aStart, aStart + absJump) : aStart + absJump;
    const bMid = Math.max(0, Math.round((aStart + cur.deltaSec) * 10) / 10);

    diffEvents.push({
      id: `spot-mid-${i + 1}`,
      type: isCut ? 'mid_cut' : 'mid_insert',
      aStart: Math.round(aStart * 10) / 10,
      aEnd: Math.round(aEnd * 10) / 10,
      bStart: bMid,
      bEnd: isCut ? bMid : Math.round((bMid + absJump) * 10) / 10,
      deltaImpactSec: jump,
      title: isCut
        ? `中段删减约 ${absJump}s（锚点 #${i + 1}→#${i + 2} 区间）`
        : `中段插播约 ${absJump}s（锚点 #${i + 1}→#${i + 2} 区间）`,
      detail: `在网页 ${formatDurationClock(cur.aStart)}（Δt ${formatDeltaSec(cur.deltaSec)}）与 ${formatDurationClock(next.aStart)}（Δt ${formatDeltaSec(next.deltaSec)}）之间，时间轴跳变了 ${formatDeltaSec(jump)}。`,
      confidence: Math.min(cur.avgSimilarity, next.avgSimilarity),
      modalSupport: ['audio'],
    });

    alignSegments.push({
      id: `spot-seg-rule-${i + 1}`,
      type: isCut ? 'cut' : 'insert',
      startSec: Math.round(aStart * 10) / 10,
      endSec: Math.round((aStart + absJump) * 10) / 10,
      note: isCut
        ? `听音锚点定位：中段删减约 ${absJump}s`
        : `听音锚点定位：中段插播约 ${absJump}s`,
    });
  }

  // Check tail difference against netDurationSec (durationA)
  if (matchedSegments.length > 0 && params.durationA > 0 && durationB > 0) {
    const lastSeg = matchedSegments[matchedSegments.length - 1];
    const expectedBEnd = durationA + lastSeg.deltaSec;
    const tailDiff = Math.round((durationB - expectedBEnd) * 10) / 10;
    if (Math.abs(tailDiff) >= 4) {
      const isTailCut = tailDiff < 0;
      const absTail = Math.round(Math.abs(tailDiff) * 10) / 10;
      diffEvents.push({
        id: 'spot-tail',
        type: isTailCut ? 'tail_cut' : 'tail_insert',
        aStart: Math.max(0, Math.round((durationA - (isTailCut ? absTail : 0)) * 10) / 10),
        aEnd: Math.round(durationA * 10) / 10,
        bStart: Math.max(0, Math.round((durationB - (isTailCut ? 0 : absTail)) * 10) / 10),
        bEnd: Math.round(durationB * 10) / 10,
        deltaImpactSec: tailDiff,
        title: isTailCut
          ? `片尾删减/少预告约 ${absTail}s`
          : `片尾多出约 ${absTail}s`,
        detail: `按末段偏移 ${formatDeltaSec(lastSeg.deltaSec)} 推算，片尾还存在 ${formatDeltaSec(tailDiff)} 时长差，已开启按本地视频时长自动裁切多余片尾弹幕。`,
        confidence: lastSeg.avgSimilarity,
        modalSupport: ['audio'],
      });
    }
  }

  let verdict: DiffVerdictType = 'identical';
  let verdictTitle = '基本一致（网页听音核验一致）';
  let verdictSummary = `已通过 ${sorted.length} 组网页 10 秒实时听音锚点核验，两版正片时间轴一致（偏移 ${formatDeltaSec(headOffsetSec)}）。`;

  if (alignSegments.length > 0) {
    verdict = 'mid_edited';
    verdictTitle = `存在中段删减/插播（共检出 ${alignSegments.length} 处跳变）`;
    verdictSummary = `通过 ${sorted.length} 组网页听音锚点定位到片头偏移 ${formatDeltaSec(headOffsetSec)} 以及 ${alignSegments.length} 处中段跳变，已自动生成分段校时规则。`;
  } else if (diffEvents.length > 0) {
    verdict = 'head_tail_only';
    verdictTitle = `仅片头/片尾差异（片头偏移 ${formatDeltaSec(headOffsetSec)}）`;
    verdictSummary = `通过 ${sorted.length} 组网页听音锚点确认正片无中段删减，整集统一平移 ${formatDeltaSec(headOffsetSec)} 并按本地时长裁切片尾即可精准对齐。`;
  }

  const recommendedAlignConfig: TimelineAlignConfig = {
    enabled: Math.abs(headOffsetSec) >= 1 || alignSegments.length > 0 || Math.abs(deltaTotalSec) >= 4,
    iptvDurationSec: durationB > 0 ? Math.round(durationB) : undefined,
    headOffsetSec: Math.round(headOffsetSec * 10) / 10,
    tailTrimToIptv: durationB > 0,
    segments: alignSegments,
  };

  return {
    durationA,
    durationB,
    deltaTotalSec,
    matchCoverageA: 1,
    matchCoverageB: 1,
    primaryBackbone: 'audio-spectral',
    verdict,
    verdictTitle,
    verdictSummary,
    matchedSegments,
    diffEvents,
    recommendedAlignConfig,
    usedModalities: {
      visual: false,
      audio: true,
      text: false,
    },
    warnings:
      sorted.length === 1
        ? [
            '当前仅采集了 1 组网页听音锚点（仅可确定片头偏移）；如需排查中段是否删减或插播广告，建议在剧集后半段再采集 1 组 10 秒听音锚点。',
          ]
        : [],
  };
}

