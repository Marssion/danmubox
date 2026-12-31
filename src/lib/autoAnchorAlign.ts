import type {
  AiModelConfig,
  ParsedDanmuItem,
  TimelineAlignConfig,
  TimelineAlignSegment,
} from '../types/danmu';
import { formatDeltaSec, formatDurationClock } from './timelineAlign';
import {
  estimateAiCallCostYuan,
  recordAiUsageEntry,
} from './aiUsageLedger';

export interface TranscriptLine {
  startSec: number;
  endSec: number;
  text: string;
  windowHint?: 'head' | 'mid' | 'tail';
}

export interface DetectedAnchor {
  id: string;
  window: 'head' | 'mid' | 'tail';
  videoTimeSec: number;
  danmuTimeSec: number;
  deltaSec: number; // videoTimeSec - danmuTimeSec (+ means danmu must shift later)
  dialogueSample: string;
  danmuSample: string;
  confidence: number; // 0..1
  method: 'bigram' | 'ai-semantic' | 'manual';
}

export interface AutoAnchorResult {
  pattern: 'synced' | 'tail_only' | 'head_offset' | 'mid_cut' | 'mid_insert' | 'uncertain';
  anchors: DetectedAnchor[];
  recommendedConfig: TimelineAlignConfig;
  explanation: string;
  usedAiRefinement: boolean;
  transcriptLineCount: number;
  aiUsage?: {
    model: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
    estimatedCostYuan: number;
  };
}

export interface VideoAlignCapabilities {
  isLocalhost: boolean;
  ffmpegAvailable: boolean;
  ffmpegBundled?: boolean;
  asrConfigured: boolean;
}

// ============================================================
// Subtitle Parsers (.srt / .ass / .ssa / .vtt)
// ============================================================

function parseClockToSec(raw: string): number | null {
  const s = raw.trim().replace(',', '.');
  const m = s.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const msStr = (m[4] || '0').padEnd(3, '0').slice(0, 3);
  const ms = Number(msStr) / 1000;
  if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec)) return null;
  return Math.round((h * 3600 + min * 60 + sec + ms) * 100) / 100;
}

function cleanSubtitleText(raw: string): string {
  return (raw || '')
    .replace(/\{[^}]*\}/g, '') // ASS style override tags {\pos...}
    .replace(/\\[NnHh]/g, ' ') // ASS line breaks
    .replace(/<[^>]+>/g, ' ') // HTML/VTT tags
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseSubtitleFile(rawText: string, fileName = ''): TranscriptLine[] {
  const text = (rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lowerName = fileName.toLowerCase();
  const isAss =
    lowerName.endsWith('.ass') ||
    lowerName.endsWith('.ssa') ||
    /\[Events\]/i.test(text);

  const lines: TranscriptLine[] = [];

  if (isAss) {
    for (const rawLine of text.split('\n')) {
      if (!rawLine.startsWith('Dialogue:')) continue;
      // Dialogue: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
      const body = rawLine.slice('Dialogue:'.length).trim();
      const parts = body.split(',');
      if (parts.length < 10) continue;
      const startSec = parseClockToSec(parts[1]);
      const endSec = parseClockToSec(parts[2]);
      const dialogue = cleanSubtitleText(parts.slice(9).join(','));
      if (startSec !== null && dialogue.length >= 2) {
        lines.push({
          startSec,
          endSec: endSec !== null && endSec >= startSec ? endSec : startSec + 2,
          text: dialogue,
        });
      }
    }
  } else {
    // SRT & WebVTT
    const blocks = text.split(/\n{2,}/);
    for (const block of blocks) {
      const bLines = block
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (bLines.length === 0) continue;
      const timeIdx = bLines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const timeParts = bLines[timeIdx].split('-->');
      if (timeParts.length < 2) continue;
      const startSec = parseClockToSec(timeParts[0].trim().split(/\s+/)[0]);
      const endSec = parseClockToSec(timeParts[1].trim().split(/\s+/)[0]);
      const dialogue = cleanSubtitleText(bLines.slice(timeIdx + 1).join(' '));
      if (startSec !== null && dialogue.length >= 2) {
        lines.push({
          startSec,
          endSec: endSec !== null && endSec >= startSec ? endSec : startSec + 2,
          text: dialogue,
        });
      }
    }
  }

  return lines.sort((a, b) => a.startSec - b.startSec);
}

// ============================================================
// Backend Capabilities, Local FFmpeg Extraction & Whisper Proxy
// ============================================================

export async function checkVideoAlignCapabilities(): Promise<VideoAlignCapabilities> {
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return { isLocalhost: false, ffmpegAvailable: false, asrConfigured: false };
  }
  try {
    const res = await fetch('/api/video/align-capabilities', {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { isLocalhost: false, ffmpegAvailable: false, asrConfigured: false };
    return (await res.json()) as VideoAlignCapabilities;
  } catch {
    return { isLocalhost: false, ffmpegAvailable: false, asrConfigured: false };
  }
}

export async function extractLocalSamplesViaServer(params: {
  filePath: string;
  durationSec?: number;
  mode: 'subtitle' | 'audio';
}): Promise<{
  ok: boolean;
  hasSubtitle?: boolean;
  srtText?: string;
  clips?: Array<{
    id: 'head' | 'mid' | 'tail';
    startSec: number;
    durationSec: number;
    audioBase64: string;
    mimeType: string;
  }>;
  error?: string;
}> {
  const res = await fetch('/api/video/extract-local-samples', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(70000),
  });
  const data = await res.json();
  if (!res.ok) {
    return { ok: false, error: data.error || `本地抽样失败 (${res.status})` };
  }
  return data;
}

export async function transcribeAudioChunkViaProxy(params: {
  audioBase64: string;
  fileName?: string;
  mimeType?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  language?: string;
  prompt?: string;
  offsetSec?: number;
  windowHint?: 'head' | 'mid' | 'tail';
  durationSec?: number;
  usageTitle?: string;
}): Promise<{
  text: string;
  lines: TranscriptLine[];
  latencyMs?: number;
}> {
  const res = await fetch('/api/ai-proxy/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: params.baseUrl,
      apiKey: params.apiKey,
      model: params.model,
      audioBase64: params.audioBase64,
      fileName: params.fileName || 'clip.wav',
      mimeType: params.mimeType || 'audio/wav',
      language: params.language || 'zh',
      prompt: params.prompt,
      responseFormat: 'verbose_json',
    }),
    signal: AbortSignal.timeout(95000),
  });

  const data = (await res.json()) as {
    text?: string;
    segments?: Array<{ start: number; end: number; text: string }>;
    error?: string;
    latencyMs?: number;
  };
  if (!res.ok) {
    throw new Error(data.error || `语音识别失败 (HTTP ${res.status})`);
  }

  const baseOffset = params.offsetSec || 0;
  let lines: TranscriptLine[] = [];
  if (Array.isArray(data.segments) && data.segments.length > 0) {
    lines = data.segments
      .map((s) => ({
        startSec: Math.round((baseOffset + (Number(s.start) || 0)) * 100) / 100,
        endSec: Math.round((baseOffset + (Number(s.end) || Number(s.start) || 0)) * 100) / 100,
        text: String(s.text || '').trim(),
        windowHint: params.windowHint,
      }))
      .filter((l) => l.text.length >= 2);
  } else if (data.text && data.text.trim()) {
    // Split plain text into clauses spread evenly across the 30s clip window
    const clauses = data.text
      .split(/[。！？!?\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    const step = clauses.length > 0 ? 30 / clauses.length : 5;
    lines = clauses.map((c, idx) => ({
      startSec: Math.round((baseOffset + idx * step) * 100) / 100,
      endSec: Math.round((baseOffset + (idx + 1) * step) * 100) / 100,
      text: c,
      windowHint: params.windowHint,
    }));
  }

  // Record ASR call into unified AI cost ledger
  const effectiveModel = (params.model || 'whisper-1').trim();
  const baseLower = (params.baseUrl || '').toLowerCase();
  const modelLower = effectiveModel.toLowerCase();
  const inferredDur =
    params.durationSec && params.durationSec > 0
      ? params.durationSec
      : lines.length > 0
        ? Math.max(5, Math.round(lines[lines.length - 1].endSec - baseOffset))
        : 20;
  const isFreeAsr =
    modelLower.includes('sensevoice') ||
    baseLower.includes('127.0.0.1') ||
    baseLower.includes('localhost') ||
    baseLower.includes('groq.com');
  // Paid Whisper API standard rate: ~$0.006/min ≈ ¥0.0432/min
  const estimatedCostYuan = isFreeAsr ? 0 : Number(((inferredDur / 60) * 0.0432).toFixed(6));
  recordAiUsageEntry({
    module: 'video-asr',
    title: params.usageTitle || params.fileName || '音频片段转写',
    model: effectiveModel,
    requests: 1,
    estimatedCostYuan,
    audioDurationSec: inferredDur,
    note: isFreeAsr ? '免费 / 本地 ASR' : '按音频时长估算 (≈¥0.043/分)',
  });

  return {
    text: data.text || '',
    lines,
    latencyMs: data.latencyMs,
  };
}

/**
 * Convert a Blob/File to base64 string (without data: prefix).
 */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const idx = str.indexOf(',');
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(new Error('读取音频数据失败'));
    reader.readAsDataURL(blob);
  });
}

// ============================================================
// Multi-Anchor Deterministic + AI Semantic Alignment Engine
// ============================================================

const STOP_BIGRAMS = new Set([
  '哈哈', '什么', '这个', '那个', '不是', '一个', '没有', '怎么', '可以', '就是',
  '真的', '这么', '那么', '我们', '你们', '他们', '自己', '知道', '觉得', '感觉',
  '现在', '已经', '还是', '因为', '所以', '但是', '如果', '这样', '那样', '不要',
  '不能', '不会', '好笑', '太好', '可爱', '厉害', '好看', '卧槽', '我的', '你的',
  '他的', '她的', '一下', '一起', '一点', '一直', '出来', '起来', '下去', '回来',
]);

function extractMatchTokens(text: string): string[] {
  const cleaned = (text || '')
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
  if (cleaned.length < 2) return [];
  const tokens: string[] = [];
  const seen = new Set<string>();

  // Chinese 2-grams
  const cnRuns = cleaned.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of cnRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bg) && !seen.has(bg)) {
        seen.add(bg);
        tokens.push(bg);
      }
    }
  }

  // Latin/numeric tokens >= 3 chars
  const latRuns = cleaned.match(/[a-z0-9]{3,}/g) || [];
  for (const tok of latRuns) {
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }

  return tokens;
}

function correlateWindowDeterministic(params: {
  window: 'head' | 'mid' | 'tail';
  lines: TranscriptLine[];
  danmuItems: ParsedDanmuItem[];
  maxShiftSec?: number;
}): DetectedAnchor | null {
  const { window: winId, lines, danmuItems, maxShiftSec = 260 } = params;
  if (lines.length === 0 || danmuItems.length === 0) return null;

  const minLineT = Math.min(...lines.map((l) => l.startSec));
  const maxLineT = Math.max(...lines.map((l) => l.endSec));

  // Filter danmu to the search range [minLineT - maxShiftSec, maxLineT + maxShiftSec]
  const localDanmu = danmuItems.filter(
    (d) => d.time >= minLineT - maxShiftSec && d.time <= maxLineT + maxShiftSec
  );
  if (localDanmu.length === 0) return null;

  // Build inverted index from token -> danmu items (cap ultra-frequent tokens)
  const tokenToDanmu = new Map<string, ParsedDanmuItem[]>();
  for (const item of localDanmu) {
    const toks = extractMatchTokens(item.text);
    for (const tok of toks) {
      let arr = tokenToDanmu.get(tok);
      if (!arr) {
        arr = [];
        tokenToDanmu.set(tok, arr);
      }
      if (arr.length < 35) arr.push(item);
    }
  }

  // Vote on 1-second bins of delta = round(videoTime - (danmuTime - reactionLag))
  // Typical viewer reaction lag after dialogue is ~2s (so danmuTime ≈ dialogueTime + 2 - delta)
  const REACTION_LAG_SEC = 2;
  const binScore = new Map<number, number>();
  const binBestPair = new Map<
    number,
    { weight: number; line: TranscriptLine; danmu: ParsedDanmuItem }
  >();

  // Sample up to 140 transcript lines evenly in the window for speed
  const step = Math.max(1, Math.floor(lines.length / 140));
  for (let i = 0; i < lines.length; i += step) {
    const line = lines[i];
    const toks = extractMatchTokens(line.text);
    if (toks.length === 0) continue;

    // Group danmu hits for this line to count multi-token overlap
    const danmuHitWeight = new Map<ParsedDanmuItem, number>();
    for (const tok of toks) {
      const candidates = tokenToDanmu.get(tok);
      if (!candidates || candidates.length > 25) continue;
      // Rarer tokens carry stronger IDF weight
      const idf = 1 / Math.log2(candidates.length + 2);
      for (const d of candidates) {
        const deltaRaw = line.startSec - (d.time - REACTION_LAG_SEC);
        if (Math.abs(deltaRaw) > maxShiftSec) continue;
        danmuHitWeight.set(d, (danmuHitWeight.get(d) || 0) + idf);
      }
    }

    for (const [d, w] of danmuHitWeight.entries()) {
      if (w < 0.55) continue;
      const bin = Math.round(line.startSec - (d.time - REACTION_LAG_SEC));
      // Smooth across +-2s neighborhood
      for (let off = -2; off <= 2; off++) {
        const k = bin + off;
        const kernel = off === 0 ? 1 : Math.abs(off) === 1 ? 0.65 : 0.3;
        binScore.set(k, (binScore.get(k) || 0) + w * kernel);
      }
      const prev = binBestPair.get(bin);
      if (!prev || w > prev.weight) {
        binBestPair.set(bin, { weight: w, line, danmu: d });
      }
    }
  }

  if (binScore.size === 0) return null;

  let bestDelta = 0;
  let bestScore = 0;
  let secondScore = 0;
  for (const [delta, sc] of binScore.entries()) {
    if (sc > bestScore) {
      bestScore = sc;
      bestDelta = delta;
    }
  }
  for (const [delta, sc] of binScore.entries()) {
    if (Math.abs(delta - bestDelta) > 6 && sc > secondScore) {
      secondScore = sc;
    }
  }

  if (bestScore < 1.2) return null;

  // Find representative pair near bestDelta
  let rep: { weight: number; line: TranscriptLine; danmu: ParsedDanmuItem } | undefined;
  for (let off = 0; off <= 3; off++) {
    const c1 = binBestPair.get(bestDelta + off);
    const c2 = binBestPair.get(bestDelta - off);
    if (c1 && (!rep || c1.weight > rep.weight)) rep = c1;
    if (c2 && (!rep || c2.weight > rep.weight)) rep = c2;
  }
  if (!rep) return null;

  const dominance = secondScore > 0 ? bestScore / secondScore : 2.5;
  const confidence = Math.min(
    0.92,
    Math.max(0.35, Number((0.35 + Math.min(0.4, bestScore * 0.08) + Math.min(0.2, (dominance - 1) * 0.15)).toFixed(2)))
  );

  return {
    id: `det_${winId}`,
    window: winId,
    videoTimeSec: Math.round(rep.line.startSec),
    danmuTimeSec: Math.round(rep.danmu.time),
    deltaSec: bestDelta,
    dialogueSample: rep.line.text.slice(0, 42),
    danmuSample: rep.danmu.text.slice(0, 42),
    confidence,
    method: 'bigram',
  };
}

async function refineAnchorsWithAi(params: {
  title: string;
  aiConfig: AiModelConfig;
  windows: Array<{
    window: 'head' | 'mid' | 'tail';
    lines: TranscriptLine[];
    danmuItems: ParsedDanmuItem[];
  }>;
  iptvDurationSec?: number;
  netDurationSec?: number;
}): Promise<{
  anchors: DetectedAnchor[];
  usage?: AutoAnchorResult['aiUsage'];
}> {
  const { title, aiConfig, windows, iptvDurationSec, netDurationSec } = params;
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return { anchors: [] };
  }
  if (!aiConfig.baseUrl?.trim() || !aiConfig.model?.trim()) {
    return { anchors: [] };
  }

  const windowBlocks = windows
    .filter((w) => w.lines.length > 0 && w.danmuItems.length > 0)
    .map((w) => {
      const sampleLines = w.lines
        .filter((_, idx) => idx % Math.max(1, Math.floor(w.lines.length / 18)) === 0)
        .slice(0, 18)
        .map((l) => `${Math.round(l.startSec)}s: ${l.text.slice(0, 36)}`);
      const sampleDanmu = w.danmuItems
        .filter((_, idx) => idx % Math.max(1, Math.floor(w.danmuItems.length / 45)) === 0)
        .slice(0, 45)
        .map((d) => `${Math.round(d.time)}s: ${d.text.slice(0, 32)}`);
      return `【窗口 ${w.window}】\n本地台词(videoTimeSec):\n${sampleLines.join('\n')}\n网播弹幕(danmuTimeSec):\n${sampleDanmu.join('\n')}`;
    });

  if (windowBlocks.length === 0) return { anchors: [] };

  const systemPrompt =
    '你是专业影视时间轴校对专家。给定同一集视频在片头(head)/中段(mid)/片尾(tail)窗口的【本地视频台词时间戳】与【网播弹幕时间戳】，请为每个能确认对应关系的窗口找出最准确的 1 组“台词↔观众吐槽弹幕”锚点。\n' +
    '注意：观众发弹幕通常比台词晚 1~4 秒，因此偏移量 deltaSec = round(videoTimeSec - (danmuTimeSec - 2))。\n' +
    '仅输出严格 JSON：{"anchors":[{"window":"head|mid|tail","videoTimeSec":123,"danmuTimeSec":125,"deltaSec":0,"dialogueSample":"...","danmuSample":"...","confidence":0.85}]}。如果某个窗口无法确认对应关系，请省略该窗口，不要胡编。';

  const userPrompt =
    `作品：${title}\n` +
    `本地片长：${iptvDurationSec ? formatDurationClock(iptvDurationSec) : '未知'}，网播片长：${netDurationSec ? formatDurationClock(netDurationSec) : '未知'}\n\n` +
    windowBlocks.join('\n\n');

  try {
    const res = await fetch('/api/ai-proxy/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: aiConfig.baseUrl,
        apiKey: aiConfig.apiKey,
        model: aiConfig.model,
        temperature: 0.1,
        maxTokens: 1000,
        responseFormat: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) return { anchors: [] };
    const data = (await res.json()) as {
      content?: string;
      usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number };
    };
    const promptTokens = Number(data?.usage?.promptTokens || 0);
    const completionTokens = Number(data?.usage?.completionTokens || 0);
    const cachedTokens = Number(data?.usage?.cachedTokens || 0);
    const totalTokens = promptTokens + completionTokens;
    const estimatedCostYuan = estimateAiCallCostYuan(
      { promptTokens, completionTokens, cachedTokens },
      aiConfig
    );
    const usageSummary: AutoAnchorResult['aiUsage'] = {
      model: aiConfig.model,
      promptTokens,
      completionTokens,
      cachedTokens,
      totalTokens,
      estimatedCostYuan,
    };
    recordAiUsageEntry({
      module: 'auto-anchor',
      title: title || '多点锚定语义精校',
      model: aiConfig.model,
      requests: 1,
      promptTokens,
      completionTokens,
      cachedTokens,
      estimatedCostYuan,
      note: `${windowBlocks.length} 个时间窗口对齐`,
    });

    const raw = (data.content || '').trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { anchors: [], usage: usageSummary };
    const parsed = JSON.parse(jsonMatch[0]) as {
      anchors?: Array<{
        window?: string;
        videoTimeSec?: number;
        danmuTimeSec?: number;
        deltaSec?: number;
        dialogueSample?: string;
        danmuSample?: string;
        confidence?: number;
      }>;
    };
    if (!Array.isArray(parsed.anchors)) return { anchors: [], usage: usageSummary };

    const out: DetectedAnchor[] = [];
    for (const a of parsed.anchors) {
      if (a.window !== 'head' && a.window !== 'mid' && a.window !== 'tail') continue;
      const vt = Number(a.videoTimeSec);
      const dt = Number(a.danmuTimeSec);
      if (!Number.isFinite(vt) || !Number.isFinite(dt) || vt < 0 || dt < 0) continue;
      const delta = Number.isFinite(Number(a.deltaSec))
        ? Math.round(Number(a.deltaSec))
        : Math.round(vt - (dt - 2));
      if (Math.abs(delta) > 360) continue;
      const conf = Number.isFinite(Number(a.confidence))
        ? Math.min(0.98, Math.max(0.4, Number(a.confidence)))
        : 0.78;
      out.push({
        id: `ai_${a.window}`,
        window: a.window,
        videoTimeSec: Math.round(vt),
        danmuTimeSec: Math.round(dt),
        deltaSec: delta,
        dialogueSample: String(a.dialogueSample || '').slice(0, 42),
        danmuSample: String(a.danmuSample || '').slice(0, 42),
        confidence: conf,
        method: 'ai-semantic',
      });
    }
    return { anchors: out, usage: usageSummary };
  } catch {
    return { anchors: [] };
  }
}

/**
 * Synthesize 1~3 anchors (from auto-align OR manual multi-anchor picking) into a concrete TimelineAlignConfig.
 */
export function synthesizeAnchorsToAlignConfig(params: {
  anchors: DetectedAnchor[];
  iptvDurationSec?: number;
  netDurationSec?: number;
  usedAiRefinement?: boolean;
  transcriptLineCount?: number;
}): AutoAnchorResult {
  const {
    anchors,
    iptvDurationSec,
    netDurationSec,
    usedAiRefinement = false,
    transcriptLineCount = 0,
  } = params;

  const sorted = [...anchors].sort((a, b) => a.danmuTimeSec - b.danmuTimeSec);
  const deltaDuration =
    iptvDurationSec && netDurationSec ? Math.round(iptvDurationSec - netDurationSec) : undefined;

  if (sorted.length === 0) {
    return {
      pattern: 'uncertain',
      anchors: [],
      recommendedConfig: {
        enabled: true,
        iptvDurationSec,
        headOffsetSec: 0,
        tailTrimToIptv: true,
        segments: [],
      },
      explanation: '未在字幕/语音与弹幕间找到足够高置信度的重合锚点，建议切换到「画面一键对点」手动点选 1 条弹幕对齐。',
      usedAiRefinement,
      transcriptLineCount,
    };
  }

  const deltas = sorted.map((a) => a.deltaSec);
  const minD = Math.min(...deltas);
  const maxD = Math.max(...deltas);
  const spread = maxD - minD;

  // Case A: All anchors agree (spread <= 8s) -> uniform offset (or tail-only trim if offset ≈ 0)
  if (spread <= 8) {
    const sortedD = [...deltas].sort((a, b) => a - b);
    const medianDelta = sortedD[Math.floor(sortedD.length / 2)];
    const absMed = Math.abs(medianDelta);

    if (absMed <= 4) {
      if (deltaDuration !== undefined && deltaDuration < -5) {
        return {
          pattern: 'tail_only',
          anchors: sorted,
          recommendedConfig: {
            enabled: true,
            iptvDurationSec,
            headOffsetSec: 0,
            tailTrimToIptv: true,
            segments: [],
          },
          explanation: `多点锚定确认正片偏移仅 ${formatDeltaSec(medianDelta)}（≤4s），但总时长短 ${Math.abs(deltaDuration)}s → 判定为「纯片尾预告/花絮差异」，已生成「片头 0 偏移 + 裁切多余片尾」配置。`,
          usedAiRefinement,
          transcriptLineCount,
        };
      }
      return {
        pattern: 'synced',
        anchors: sorted,
        recommendedConfig: {
          enabled: true,
          iptvDurationSec,
          headOffsetSec: 0,
          tailTrimToIptv: true,
          segments: [],
        },
        explanation: `多点锚定确认时间轴基本对齐（偏差 ${formatDeltaSec(medianDelta)}），无需整体平移，仅保留越界裁尾即可。`,
        usedAiRefinement,
        transcriptLineCount,
      };
    }

    return {
      pattern: 'head_offset',
      anchors: sorted,
      recommendedConfig: {
        enabled: true,
        iptvDurationSec,
        headOffsetSec: medianDelta,
        tailTrimToIptv: true,
        segments: [],
      },
      explanation: `全部 ${sorted.length} 个锚点偏移高度一致（中位数 ${formatDeltaSec(medianDelta)}，极差 ${spread}s）→ 判定为「片头广告/片头曲整体偏移」，已生成整集统一 ${medianDelta > 0 ? '延后' : '提前'} ${Math.abs(medianDelta)}s 并裁尾配置。`,
      usedAiRefinement,
      transcriptLineCount,
    };
  }

  // Case B: Offset jumps between anchors -> mid-episode cut or mid-episode insert!
  const headOffsetSec = sorted[0].deltaSec;
  const segments: TimelineAlignSegment[] = [];
  let hasCut = false;
  let hasInsert = false;

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const jump = curr.deltaSec - prev.deltaSec;
    if (Math.abs(jump) <= 8) continue;

    const midPoint = Math.round((prev.danmuTimeSec + curr.danmuTimeSec) / 2);
    if (jump < 0) {
      // Local IPTV cut |jump| seconds between prev and curr
      const cutLen = Math.abs(jump);
      const startSec = Math.max(prev.danmuTimeSec + 5, midPoint - Math.round(cutLen / 2));
      const endSec = Math.min(Math.max(startSec + 5, curr.danmuTimeSec - 5), startSec + cutLen);
      segments.push({
        id: `auto_cut_${i}_${Date.now()}`,
        type: 'cut',
        startSec,
        endSec,
        note: `自动锚定推断中段删减 ${cutLen}s（${formatDurationClock(prev.danmuTimeSec)}→${formatDurationClock(curr.danmuTimeSec)} 间偏移跳变 ${formatDeltaSec(jump)}）`,
      });
      hasCut = true;
    } else {
      // Local IPTV inserted jump seconds (e.g. mid-roll ad) between prev and curr
      segments.push({
        id: `auto_ins_${i}_${Date.now()}`,
        type: 'insert',
        startSec: midPoint,
        endSec: midPoint + jump,
        note: `自动锚定推断中段插播 ${jump}s（${formatDurationClock(prev.danmuTimeSec)}→${formatDurationClock(curr.danmuTimeSec)} 间偏移跳变 ${formatDeltaSec(jump)}）`,
      });
      hasInsert = true;
    }
  }

  return {
    pattern: hasCut ? 'mid_cut' : hasInsert ? 'mid_insert' : 'uncertain',
    anchors: sorted,
    recommendedConfig: {
      enabled: true,
      iptvDurationSec,
      headOffsetSec,
      tailTrimToIptv: true,
      segments,
    },
    explanation: `检测到锚点偏移出现跳变（首锚点 ${formatDeltaSec(headOffsetSec)} → 末锚点 ${formatDeltaSec(sorted[sorted.length - 1].deltaSec)}）→ 判定为「${hasCut ? '中段删减' : '中段插播广告'}」，已自动生成 ${segments.length} 条分段规则（可在下方或分段编辑器中微调精确起止点）。`,
    usedAiRefinement,
    transcriptLineCount,
  };
}

/**
 * Main entry: run 3-window (Head / Mid / Tail) Multi-Anchor Auto-Alignment
 * from parsed subtitle lines OR Whisper ASR transcript segments.
 */
export async function runMultiAnchorAutoAlign(params: {
  title: string;
  transcriptLines: TranscriptLine[];
  danmuItems: ParsedDanmuItem[];
  iptvDurationSec?: number;
  netDurationSec?: number;
  aiConfig?: AiModelConfig;
  useAiRefinement?: boolean;
}): Promise<AutoAnchorResult> {
  const {
    title,
    transcriptLines,
    danmuItems,
    iptvDurationSec,
    netDurationSec,
    aiConfig,
    useAiRefinement = true,
  } = params;

  const totalDur =
    iptvDurationSec ||
    netDurationSec ||
    (transcriptLines.length > 0 ? transcriptLines[transcriptLines.length - 1].endSec : 1800);

  // Partition transcript into Head / Mid / Tail windows
  const hasHints = transcriptLines.some((l) => Boolean(l.windowHint));
  const headLines = hasHints
    ? transcriptLines.filter((l) => l.windowHint === 'head')
    : transcriptLines.filter((l) => l.startSec >= 5 && l.startSec <= Math.min(360, totalDur * 0.28));
  const midLines = hasHints
    ? transcriptLines.filter((l) => l.windowHint === 'mid')
    : transcriptLines.filter((l) => l.startSec >= totalDur * 0.36 && l.startSec <= totalDur * 0.64);
  const tailLines = hasHints
    ? transcriptLines.filter((l) => l.windowHint === 'tail')
    : transcriptLines.filter((l) => l.startSec >= totalDur * 0.7 && l.startSec <= totalDur * 0.97);

  const windowDefs: Array<{ window: 'head' | 'mid' | 'tail'; lines: TranscriptLine[] }> = [
    { window: 'head', lines: headLines },
    { window: 'mid', lines: midLines },
    { window: 'tail', lines: tailLines },
  ];

  // Pass 1: Deterministic bigram cross-correlation per window
  const detMap = new Map<'head' | 'mid' | 'tail', DetectedAnchor>();
  for (const w of windowDefs) {
    const det = correlateWindowDeterministic({
      window: w.window,
      lines: w.lines,
      danmuItems,
    });
    if (det) detMap.set(w.window, det);
  }

  // Pass 2: Optional AI Semantic Anchor Refinement (when LLM is configured)
  let usedAi = false;
  let aiUsage: AutoAnchorResult['aiUsage'] | undefined;
  const aiMap = new Map<'head' | 'mid' | 'tail', DetectedAnchor>();
  if (
    useAiRefinement &&
    aiConfig &&
    aiConfig.mode !== 'rules-only' &&
    aiConfig.baseUrl?.trim() &&
    aiConfig.model?.trim()
  ) {
    const aiWindows = windowDefs
      .filter((w) => w.lines.length > 0)
      .map((w) => {
        const minT = Math.min(...w.lines.map((l) => l.startSec));
        const maxT = Math.max(...w.lines.map((l) => l.endSec));
        const scopedDanmu = danmuItems.filter(
          (d) => d.time >= Math.max(0, minT - 150) && d.time <= maxT + 150
        );
        return { window: w.window, lines: w.lines, danmuItems: scopedDanmu };
      });

    const aiRes = await refineAnchorsWithAi({
      title,
      aiConfig,
      windows: aiWindows,
      iptvDurationSec,
      netDurationSec,
    });
    aiUsage = aiRes.usage;
    if (aiRes.anchors.length > 0) {
      usedAi = true;
      for (const a of aiRes.anchors) aiMap.set(a.window, a);
    }
  }

  // Merge AI + deterministic anchors per window (prefer AI semantic when confidence >= 0.65)
  const merged: DetectedAnchor[] = [];
  for (const winId of ['head', 'mid', 'tail'] as const) {
    const aiA = aiMap.get(winId);
    const detA = detMap.get(winId);
    if (aiA && (!detA || aiA.confidence >= detA.confidence - 0.05)) {
      merged.push(aiA);
    } else if (detA) {
      merged.push(detA);
    }
  }

  const synthesized = synthesizeAnchorsToAlignConfig({
    anchors: merged,
    iptvDurationSec,
    netDurationSec,
    usedAiRefinement: usedAi,
    transcriptLineCount: transcriptLines.length,
  });
  return {
    ...synthesized,
    aiUsage,
  };
}
