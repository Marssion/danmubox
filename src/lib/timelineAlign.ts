import * as XLSX from 'xlsx';
import type {
  DurationMatchStatus,
  ParsedDanmuItem,
  TimelineAlignConfig,
  TimelineAlignSummary,
} from '../types/danmu';

/**
 * Parse a time expression into non-negative seconds (allowing 0).
 * Supports:
 * - HH:MM:SS / MM:SS (including fullwidth colons and decimals)
 * - Chinese units: "1小时12分30秒", "45分20秒", "45分", "90秒"
 * - English units: "1h12m30s", "45m20s", "45m", "45min", "2700s"
 * - Pure numeric seconds ("2720", 2720)
 * - Excel decimal day fractions (0 < n < 1 -> n * 86400)
 */
export function parseTimepointSeconds(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    if (raw === 0) return 0;
    if (raw > 0 && raw < 1) {
      return Math.round(raw * 86400);
    }
    return Math.round(raw * 1000) / 1000;
  }

  const str = String(raw).trim();
  if (!str) return null;

  // Normalize fullwidth punctuation & whitespace
  const norm = str.replace(/：/g, ':').replace(/\s+/g, '');

  // HH:MM:SS(.ms) or MM:SS(.ms)
  const colonMatch = norm.match(/^(\d{1,3}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?$/);
  if (colonMatch) {
    if (colonMatch[3] !== undefined) {
      const h = Number(colonMatch[1]);
      const m = Number(colonMatch[2]);
      const s = Number(colonMatch[3]);
      if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
        return Math.round((h * 3600 + m * 60 + s) * 1000) / 1000;
      }
    } else {
      const m = Number(colonMatch[1]);
      const s = Number(colonMatch[2]);
      if (Number.isFinite(m) && Number.isFinite(s)) {
        return Math.round((m * 60 + s) * 1000) / 1000;
      }
    }
    return null;
  }

  // Chinese / English unit expressions, e.g. "1小时12分30秒", "45分20秒", "45m", "45min", "120s"
  const unitMatch = norm.match(
    /^(?:(\d+(?:\.\d+)?)\s*(?:小时|时|h|hr|hrs))?(?:(\d+(?:\.\d+)?)\s*(?:分钟|分|m|min|mins))?(?:(\d+(?:\.\d+)?)\s*(?:秒钟|秒|s|sec|secs))?$/i
  );
  if (
    unitMatch &&
    (unitMatch[1] !== undefined || unitMatch[2] !== undefined || unitMatch[3] !== undefined)
  ) {
    const h = unitMatch[1] ? Number(unitMatch[1]) : 0;
    const m = unitMatch[2] ? Number(unitMatch[2]) : 0;
    const s = unitMatch[3] ? Number(unitMatch[3]) : 0;
    const total = h * 3600 + m * 60 + s;
    if (Number.isFinite(total) && total >= 0) {
      return Math.round(total * 1000) / 1000;
    }
    return null;
  }

  // Pure numeric string (supports Excel decimal day fractions when 0 < n < 1)
  if (/^\d+(?:\.\d+)?$/.test(norm)) {
    const num = Number(norm);
    if (!Number.isFinite(num) || num < 0) return null;
    if (num === 0) return 0;
    if (num > 0 && num < 1) {
      return Math.round(num * 86400);
    }
    return Math.round(num * 1000) / 1000;
  }

  return null;
}

/**
 * Parse a media runtime/duration string or Excel value into positive seconds (> 0).
 * Returns null if empty, invalid, or <= 0.
 */
export function parseDurationToSeconds(raw: unknown): number | null {
  const sec = parseTimepointSeconds(raw);
  if (sec === null || sec <= 0) return null;
  return Math.round(sec);
}

/**
 * Format seconds as MM:SS or H:MM:SS for display in tables and reports.
 */
export function formatDurationClock(sec?: number | null): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Format a duration delta in seconds as "+12s" / "-45s" / "0s".
 */
export function formatDeltaSec(deltaSec?: number | null): string {
  if (typeof deltaSec !== 'number' || !Number.isFinite(deltaSec)) return '0s';
  const rounded = Math.round(deltaSec);
  if (rounded === 0) return '0s';
  return rounded > 0 ? `+${rounded}s` : `${rounded}s`;
}

export interface DurationDiagnosis {
  status: DurationMatchStatus;
  deltaSec?: number;
  absDeltaSec?: number;
  diffRatio?: number;
  label: string;
  hint: string;
}

/**
 * Compare IPTV baseline runtime vs net-broadcast runtime:
 * ΔT = iptvDurationSec - netDurationSec
 * - Missing either side -> 'unknown'
 * - |ΔT| <= toleranceSec (default 5s) -> 'ok'
 * - |ΔT| > severeDiffSec (default 300s) OR relative diff >= 18% (when |ΔT| > 15s) -> 'version_mismatch'
 *   (catches short videos like 02:15 vs 03:48 where -93s is a 41% mismatch!)
 * - Otherwise -> 'diff'
 */
export function diagnoseDurationMismatch(params: {
  netDurationSec?: number | null;
  iptvDurationSec?: number | null;
  toleranceSec?: number;
  severeDiffSec?: number;
  severeRatio?: number;
}): DurationDiagnosis {
  const {
    netDurationSec,
    iptvDurationSec,
    toleranceSec = 5,
    severeDiffSec = 300,
    severeRatio = 0.18,
  } = params;

  const hasNet =
    typeof netDurationSec === 'number' && Number.isFinite(netDurationSec) && netDurationSec > 0;
  const hasIptv =
    typeof iptvDurationSec === 'number' && Number.isFinite(iptvDurationSec) && iptvDurationSec > 0;

  if (!hasNet || !hasIptv) {
    return {
      status: 'unknown',
      label: hasIptv ? '待比对' : '未设基准',
      hint: hasIptv
        ? '尚未获取网播片长，下载后将自动比对'
        : '未填写 IPTV 基准片长，可手动补录后进行时长比对',
    };
  }

  const deltaSec = Math.round(iptvDurationSec - netDurationSec);
  const absDeltaSec = Math.abs(deltaSec);
  const maxDur = Math.max(iptvDurationSec, netDurationSec);
  const diffRatio = maxDur > 0 ? absDeltaSec / maxDur : 0;
  const pct = Math.round(diffRatio * 100);

  if (absDeltaSec <= toleranceSec) {
    return {
      status: 'ok',
      deltaSec,
      absDeltaSec,
      diffRatio,
      label: '基本一致（差≤5秒）',
      hint: `时间轴对得上（ΔT=${formatDeltaSec(deltaSec)}，≤ ${toleranceSec}s），可直接进入清洗`,
    };
  }

  const isSevereByRatio = absDeltaSec > 15 && diffRatio >= severeRatio;
  if (absDeltaSec > severeDiffSec || isSevereByRatio) {
    return {
      status: 'version_mismatch',
      deltaSec,
      absDeltaSec,
      diffRatio,
      label: `集数/版本不符 ${formatDeltaSec(deltaSec)}${isSevereByRatio ? ` (差${pct}%)` : ''}`,
      hint: isSevereByRatio
        ? `时长相差 ${absDeltaSec}s（占片长 ${pct}%，远超短片/常规误差阈值）：极可能配错了季数、集数或版本，建议先换其他平台源或查证季数；仍不行则退回媒资运营核实`
        : `时长相差 ${absDeltaSec}s（超过 ${severeDiffSec}s）：集数或版本对不上，建议先换其他平台源；仍不行则退回媒资运营核实`,
    };
  }

  return {
    status: 'diff',
    deltaSec,
    absDeltaSec,
    diffRatio,
    label: `需校时 ${formatDeltaSec(deltaSec)}`,
    hint:
      deltaSec > 0
        ? `本地视频比弹幕源长 ${absDeltaSec}s：可能是片头/尾广告龙标或中段插播，建议校时对齐后清洗`
        : `本地视频比弹幕源短 ${absDeltaSec}s：可能是删减了片头/尾或中段画面，建议校时对齐后清洗`,
  };
}

export interface OffsetPatternAnalysis {
  pattern: 'tail_only' | 'head_offset' | 'uncertain';
  confidence: number; // 0..1
  title: string;
  reason: string;
  recommendedHeadOffsetSec: number;
  recommendedTailTrim: boolean;
  tailKeywordHits: number;
  headKeywordHits: number;
  tailDensityRatio: number;
  evidenceSamples: string[];
}

const TAIL_OUTRO_KEYWORD_RE =
  /片尾|片尾曲|下集|预告|明天见|完结|撒花|结束|拜拜|再见|片花|彩蛋|花絮|制作人员|演员表|ed\b|ending|下期/i;
const HEAD_INTRO_KEYWORD_RE =
  /片头|跳过片头|片头曲|龙标|前情|回顾|广告|正片开始|空降|op\b|opening|会员|片头好长/i;

/**
 * Analyze danmu keyword & density distribution to infer whether a negative ΔT
 * (IPTV shorter than online version, e.g. -57s) is most likely just a trimmed outro/preview
 * (so headOffsetSec=0 + tailTrimToIptv=true is safe!) vs an opening/head offset difference.
 */
export function analyzeOffsetPattern(params: {
  items: ParsedDanmuItem[];
  iptvDurationSec?: number;
  netDurationSec?: number;
}): OffsetPatternAnalysis | null {
  const { items, iptvDurationSec, netDurationSec } = params;
  if (
    !items ||
    items.length < 15 ||
    !iptvDurationSec ||
    !netDurationSec ||
    iptvDurationSec <= 0 ||
    netDurationSec <= 0
  ) {
    return null;
  }

  const deltaSec = Math.round(iptvDurationSec - netDurationSec);
  const absDelta = Math.abs(deltaSec);
  if (absDelta <= 5) return null;

  // Main body density baseline: [15%, 80%] of netDurationSec
  const bodyStart = netDurationSec * 0.15;
  const bodyEnd = netDurationSec * 0.8;
  const bodySpan = Math.max(30, bodyEnd - bodyStart);
  let bodyCount = 0;

  // Tail excess region (when IPTV is shorter): [iptvDurationSec - 20, netDurationSec]
  const tailWindowStart = Math.max(0, Math.min(iptvDurationSec, netDurationSec) - 20);
  const tailWindowEnd = netDurationSec;
  const tailSpan = Math.max(15, tailWindowEnd - tailWindowStart);
  let tailCount = 0;
  let tailKeywordHits = 0;
  const tailSamples: string[] = [];

  // Head region: [0, min(180, absDelta + 45)]
  const headWindowEnd = Math.min(180, absDelta + 45);
  let headCount = 0;
  let headKeywordHits = 0;
  const headSamples: string[] = [];

  for (const item of items) {
    const t = item.time;
    const text = item.text || '';
    if (t >= bodyStart && t <= bodyEnd) {
      bodyCount += 1;
    }
    if (t >= tailWindowStart && t <= tailWindowEnd) {
      tailCount += 1;
      if (TAIL_OUTRO_KEYWORD_RE.test(text)) {
        tailKeywordHits += 1;
        if (tailSamples.length < 3) {
          tailSamples.push(`[${formatDurationClock(t)}] ${text.slice(0, 26)}`);
        }
      }
    }
    if (t >= 0 && t <= headWindowEnd) {
      headCount += 1;
      if (HEAD_INTRO_KEYWORD_RE.test(text)) {
        headKeywordHits += 1;
        if (headSamples.length < 3) {
          headSamples.push(`[${formatDurationClock(t)}] ${text.slice(0, 26)}`);
        }
      }
    }
  }

  const bodyRate = bodyCount / bodySpan;
  const tailRate = tailCount / tailSpan;
  const tailDensityRatio = bodyRate > 0 ? tailRate / bodyRate : 1;

  // Case 1: IPTV is shorter than online source (ΔT < -5s), e.g., -57s on 45-min drama
  if (deltaSec < -5) {
    const tailSignals =
      (tailKeywordHits >= 2 ? 0.45 : tailKeywordHits === 1 ? 0.2 : 0) +
      (tailDensityRatio <= 0.45 ? 0.35 : tailDensityRatio <= 0.7 ? 0.2 : 0) +
      (absDelta >= 15 && absDelta <= 180 ? 0.15 : 0) -
      (headKeywordHits >= 4 && headCount > 20 ? 0.25 : 0);

    if (tailSignals >= 0.45) {
      const conf = Math.min(0.95, Math.max(0.55, Number(tailSignals.toFixed(2))));
      const reasonParts: string[] = [];
      if (tailKeywordHits > 0) {
        reasonParts.push(`末尾多余 ${absDelta}s 区间命中 ${tailKeywordHits} 条片尾/预告弹幕`);
      }
      if (tailDensityRatio <= 0.7) {
        reasonParts.push(`末尾弹幕密度仅为正片的 ${Math.round(tailDensityRatio * 100)}%`);
      }
      return {
        pattern: 'tail_only',
        confidence: conf,
        title: '疑似仅片尾预告/花絮差异',
        reason: `${reasonParts.join('，')}。大概率正片起点一致、仅网播版末尾多出片尾/预告，建议「片头 0 偏移 + 直接裁掉多余片尾」。`,
        recommendedHeadOffsetSec: 0,
        recommendedTailTrim: true,
        tailKeywordHits,
        headKeywordHits,
        tailDensityRatio,
        evidenceSamples: tailSamples,
      };
    }

    if (headKeywordHits >= 3) {
      return {
        pattern: 'head_offset',
        confidence: 0.68,
        title: '疑似片头广告/片头曲时长差异',
        reason: `前 ${Math.round(headWindowEnd)}s 命中 ${headKeywordHits} 条片头/跳过/广告相关弹幕，建议用「画面一键对点」确认正片第一句偏移量。`,
        recommendedHeadOffsetSec: deltaSec,
        recommendedTailTrim: true,
        tailKeywordHits,
        headKeywordHits,
        tailDensityRatio,
        evidenceSamples: headSamples,
      };
    }
  }

  // Case 2: IPTV is longer than online source (ΔT > 5s)
  if (deltaSec > 5 && headKeywordHits >= 2) {
    return {
      pattern: 'head_offset',
      confidence: 0.65,
      title: '疑似本地视频片头多出龙标/贴片广告',
      reason: `本地视频多出 ${absDelta}s，且前段存在片头讨论弹幕，建议用「画面一键对点」测定正片起点后整集延后。`,
      recommendedHeadOffsetSec: deltaSec,
      recommendedTailTrim: true,
      tailKeywordHits,
      headKeywordHits,
      tailDensityRatio,
      evidenceSamples: headSamples,
    };
  }

  return {
    pattern: 'uncertain',
    confidence: 0.4,
    title: '建议通过画面对点或字幕自动锚定确认差异位置',
    reason: `本地与弹幕源相差 ${formatDeltaSec(deltaSec)}，单靠片头/片尾特征无法完全确定差异在片头、中段还是片尾，建议使用「画面对点 / 自动对齐」。`,
    recommendedHeadOffsetSec: 0,
    recommendedTailTrim: true,
    tailKeywordHits,
    headKeywordHits,
    tailDensityRatio,
    evidenceSamples: tailSamples.length > 0 ? tailSamples : headSamples,
  };
}

export function createDefaultAlignConfig(iptvDurationSec?: number): TimelineAlignConfig {
  const validIptv =
    typeof iptvDurationSec === 'number' && Number.isFinite(iptvDurationSec) && iptvDurationSec > 0
      ? Math.round(iptvDurationSec)
      : undefined;
  return {
    enabled: false,
    iptvDurationSec: validIptv,
    headOffsetSec: 0,
    tailTrimToIptv: true,
    segments: [],
  };
}

export function hasEffectiveAlignment(config?: TimelineAlignConfig | null): boolean {
  if (!config || !config.enabled) return false;
  if (Math.abs(config.headOffsetSec || 0) > 0.0001) return true;
  if (
    config.tailTrimToIptv &&
    typeof config.iptvDurationSec === 'number' &&
    Number.isFinite(config.iptvDurationSec) &&
    config.iptvDurationSec > 0
  ) {
    return true;
  }
  if (
    Array.isArray(config.segments) &&
    config.segments.some(
      (seg) =>
        Number.isFinite(seg.startSec) &&
        Number.isFinite(seg.endSec) &&
        seg.endSec > seg.startSec
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Pure pre-cleaning timeline alignment engine (does NOT mutate input items):
 * - Applies global headOffsetSec (+ shifts later, - shifts earlier)
 * - Applies ordered mid-episode segments in original net-broadcast timeline:
 *   - 'cut': drops comments in [startSec, endSec], shifts comments after endSec earlier by (endSec - startSec)
 *   - 'insert': shifts comments >= startSec later by (endSec - startSec)
 * - Drops out-of-bounds head comments (< 0)
 * - If tailTrimToIptv && iptvDurationSec > 0, drops comments > iptvDurationSec
 * - Returns ascending-sorted aligned items + alignment summary
 */
export function applyTimelineAlignment(
  items: ParsedDanmuItem[],
  config: TimelineAlignConfig,
  netDurationSec?: number
): { items: ParsedDanmuItem[]; summary: TimelineAlignSummary } {
  const headOffsetSec = Number.isFinite(config.headOffsetSec) ? config.headOffsetSec : 0;
  const iptvDurationSec =
    typeof config.iptvDurationSec === 'number' &&
    Number.isFinite(config.iptvDurationSec) &&
    config.iptvDurationSec > 0
      ? config.iptvDurationSec
      : undefined;
  const validNetDur =
    typeof netDurationSec === 'number' && Number.isFinite(netDurationSec) && netDurationSec > 0
      ? netDurationSec
      : items.length > 0
        ? Math.max(...items.map((it) => it.time))
        : undefined;

  const validSegments = (config.segments || [])
    .filter(
      (s) =>
        (s.type === 'cut' || s.type === 'insert') &&
        Number.isFinite(s.startSec) &&
        Number.isFinite(s.endSec) &&
        s.startSec >= 0 &&
        s.endSec > s.startSec
    )
    .slice()
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const aligned: ParsedDanmuItem[] = [];
  let droppedHead = 0;
  let droppedCut = 0;
  let droppedTail = 0;

  for (const item of items) {
    const t0 = item.time;
    let segShift = 0;
    let removedByCut = false;

    for (const seg of validSegments) {
      const span = seg.endSec - seg.startSec;
      if (seg.type === 'cut') {
        if (t0 >= seg.startSec && t0 <= seg.endSec) {
          removedByCut = true;
          break;
        }
        if (t0 > seg.endSec) {
          segShift -= span;
        }
      } else {
        // insert: comments at or after startSec shift later by inserted span
        if (t0 >= seg.startSec) {
          segShift += span;
        }
      }
    }

    if (removedByCut) {
      droppedCut += 1;
      continue;
    }

    const newTime = Math.round((t0 + headOffsetSec + segShift) * 1000) / 1000;
    if (newTime < 0) {
      droppedHead += 1;
      continue;
    }
    if (config.tailTrimToIptv && iptvDurationSec !== undefined && newTime > iptvDurationSec) {
      droppedTail += 1;
      continue;
    }

    aligned.push({
      ...item,
      time: newTime,
    });
  }

  aligned.sort((a, b) => a.time - b.time);

  const maxAlignedTime = aligned.length > 0 ? aligned[aligned.length - 1].time : 0;
  const totalSegDelta = validSegments.reduce(
    (acc, seg) => acc + (seg.type === 'insert' ? seg.endSec - seg.startSec : -(seg.endSec - seg.startSec)),
    0
  );
  const projectedNetDuration =
    validNetDur !== undefined ? Math.max(0, validNetDur + headOffsetSec + totalSegDelta) : 0;

  const effectiveDurationSec =
    config.tailTrimToIptv && iptvDurationSec !== undefined
      ? iptvDurationSec
      : iptvDurationSec !== undefined
        ? Math.max(iptvDurationSec, maxAlignedTime)
        : Math.max(projectedNetDuration, maxAlignedTime);

  return {
    items: aligned,
    summary: {
      inputCount: items.length,
      outputCount: aligned.length,
      droppedHead,
      droppedCut,
      droppedTail,
      headOffsetSec,
      segmentCount: validSegments.length,
      maxAlignedTime,
      effectiveDurationSec: Math.round(effectiveDurationSec * 100) / 100,
      iptvDurationSec,
      netDurationSec: validNetDur,
    },
  };
}

export interface AnomalyFeedbackRow {
  mediaCode: string;
  title: string;
  episode: string;
  iptvDurationSec?: number;
  netDurationSec?: number;
  deltaSec?: number;
  statusLabel: string;
  currentSource: string;
  description: string;
  suggestion: string;
}

/**
 * Export anomalies (episode count mismatch, match failure, download failure, duration diff / version mismatch)
 * to《异常剧目反馈表.xlsx》for media operations review.
 */
export function serializeAnomalyFeedbackToXlsx(rows: AnomalyFeedbackRow[]): Blob {
  const header = [
    '媒资code',
    '片名',
    '集数',
    'IPTV基准片长',
    '网播片长',
    '时长差(秒)',
    '异常状态',
    '当前来源',
    '异常说明',
    '建议处理方式',
  ];

  const dataRows = rows.map((r) => [
    r.mediaCode || '—',
    r.title || '—',
    r.episode || '—',
    formatDurationClock(r.iptvDurationSec),
    formatDurationClock(r.netDurationSec),
    typeof r.deltaSec === 'number' && Number.isFinite(r.deltaSec)
      ? Math.round(r.deltaSec)
      : '—',
    r.statusLabel || '异常',
    r.currentSource || '—',
    r.description || '—',
    r.suggestion || '—',
  ]);

  const ws = XLSX.utils.aoa_to_sheet([header, ...dataRows]);
  ws['!cols'] = [
    { wch: 22 },
    { wch: 24 },
    { wch: 16 },
    { wch: 14 },
    { wch: 14 },
    { wch: 12 },
    { wch: 16 },
    { wch: 16 },
    { wch: 36 },
    { wch: 30 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '异常剧目反馈表');
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  return new Blob([out], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}
