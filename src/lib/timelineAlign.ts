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
  label: string;
  hint: string;
}

/**
 * Compare IPTV baseline runtime vs net-broadcast runtime:
 * ΔT = iptvDurationSec - netDurationSec
 * - Missing either side -> 'unknown'
 * - |ΔT| <= toleranceSec (default 5s) -> 'ok'
 * - toleranceSec < |ΔT| <= severeDiffSec (default 300s) -> 'diff'
 * - |ΔT| > severeDiffSec -> 'version_mismatch'
 */
export function diagnoseDurationMismatch(params: {
  netDurationSec?: number | null;
  iptvDurationSec?: number | null;
  toleranceSec?: number;
  severeDiffSec?: number;
}): DurationDiagnosis {
  const {
    netDurationSec,
    iptvDurationSec,
    toleranceSec = 5,
    severeDiffSec = 300,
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

  if (absDeltaSec <= toleranceSec) {
    return {
      status: 'ok',
      deltaSec,
      absDeltaSec,
      label: '时长一致',
      hint: `IPTV 与网播片长差 ${formatDeltaSec(deltaSec)}（≤ ${toleranceSec}s 容差），可直接清洗`,
    };
  }

  if (absDeltaSec <= severeDiffSec) {
    return {
      status: 'diff',
      deltaSec,
      absDeltaSec,
      label: `需校时 ${formatDeltaSec(deltaSec)}`,
      hint:
        deltaSec > 0
          ? `IPTV 比网播长 ${absDeltaSec}s，可能含更长片头/贴片或中段插入，建议校时对齐`
          : `IPTV 比网播短 ${absDeltaSec}s，可能删减了片头/片尾或中段画面，建议校时对齐`,
    };
  }

  return {
    status: 'version_mismatch',
    deltaSec,
    absDeltaSec,
    label: `版本不符 ${formatDeltaSec(deltaSec)}`,
    hint: `时长相差 ${absDeltaSec}s（超过 ${severeDiffSec}s），疑似剧场版/未删减版/重剪版或错集，建议核查版本或反馈媒资运营`,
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
