import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Plus,
  RotateCcw,
  Scissors,
  Trash2,
} from 'lucide-react';
import type {
  ParsedDanmuItem,
  TimelineAlignConfig,
  TimelineAlignSegment,
} from '../types/danmu';
import {
  applyTimelineAlignment,
  diagnoseDurationMismatch,
  formatDeltaSec,
  formatDurationClock,
  hasEffectiveAlignment,
  parseDurationToSeconds,
  parseTimepointSeconds,
} from '../lib/timelineAlign';

interface TimelineAlignPanelProps {
  items: ParsedDanmuItem[];
  netDurationSec?: number;
  config: TimelineAlignConfig;
  onChange: (next: TimelineAlignConfig) => void;
  disabled?: boolean;
  defaultExpanded?: boolean;
}

function makeSegmentId(): string {
  return `seg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export const TimelineAlignPanel: React.FC<TimelineAlignPanelProps> = ({
  items,
  netDurationSec,
  config,
  onChange,
  disabled = false,
  defaultExpanded,
}) => {
  const diag = useMemo(
    () =>
      diagnoseDurationMismatch({
        netDurationSec,
        iptvDurationSec: config.iptvDurationSec,
      }),
    [netDurationSec, config.iptvDurationSec]
  );

  const shouldAutoExpand =
    defaultExpanded !== undefined
      ? defaultExpanded
      : diag.status === 'diff' || diag.status === 'version_mismatch';
  const [expanded, setExpanded] = useState<boolean>(shouldAutoExpand);

  // Auto-expand when diagnosis transitions to diff or version_mismatch
  useEffect(() => {
    if (defaultExpanded !== undefined) return;
    if (diag.status === 'diff' || diag.status === 'version_mismatch') {
      setExpanded(true);
    }
  }, [diag.status, defaultExpanded]);

  // Draft input state for IPTV duration, feature-start Δt calculator, and segment timepoints
  const [iptvDraft, setIptvDraft] = useState<string | null>(null);
  const [iptvStartDraft, setIptvStartDraft] = useState<string>('');
  const [netStartDraft, setNetStartDraft] = useState<string>('');
  const [segDrafts, setSegDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    setIptvDraft(null);
  }, [config.iptvDurationSec]);

  const effectiveActive = useMemo(() => hasEffectiveAlignment(config), [config]);

  const preview = useMemo(
    () =>
      applyTimelineAlignment(
        items,
        effectiveActive
          ? config
          : {
              ...config,
              enabled: false,
              headOffsetSec: 0,
              tailTrimToIptv: false,
              segments: [],
            },
        netDurationSec
      ),
    [items, config, effectiveActive, netDurationSec]
  );

  const commitIptvDuration = (raw: string) => {
    setIptvDraft(null);
    const trimmed = raw.trim();
    if (!trimmed) {
      onChange({ ...config, iptvDurationSec: undefined });
      return;
    }
    const parsed = parseDurationToSeconds(trimmed);
    if (parsed !== null) {
      onChange({ ...config, iptvDurationSec: parsed });
    }
  };

  const handleHeadOffsetChange = (raw: string) => {
    if (raw.trim() === '' || raw.trim() === '-') {
      onChange({ ...config, headOffsetSec: 0 });
      return;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    const rounded = Math.round(n);
    onChange({
      ...config,
      enabled: rounded !== 0 ? true : config.enabled,
      headOffsetSec: rounded,
    });
  };

  const handleFillDelta = () => {
    if (diag.deltaSec === undefined) return;
    onChange({
      ...config,
      enabled: true,
      headOffsetSec: diag.deltaSec,
      tailTrimToIptv: true,
    });
  };

  const handleApplyFeatureStartDelta = () => {
    const iptvStart = parseTimepointSeconds(iptvStartDraft);
    const netStart = parseTimepointSeconds(netStartDraft);
    if (iptvStart === null || netStart === null) return;
    const delta = Math.round(iptvStart - netStart);
    onChange({
      ...config,
      enabled: true,
      headOffsetSec: delta,
      tailTrimToIptv: true,
    });
  };

  const handleAddSegment = (type: 'cut' | 'insert') => {
    const seg: TimelineAlignSegment = {
      id: makeSegmentId(),
      type,
      startSec: 0,
      endSec: 0,
      note: type === 'cut' ? '中段删减' : '插入广告/空白',
    };
    onChange({
      ...config,
      enabled: true,
      segments: [...config.segments, seg],
    });
  };

  // Split-episode 1-click presets (e.g. online episode 04:19 split into two 02:15 IPTV episodes)
  const canSplitEpisode =
    typeof netDurationSec === 'number' &&
    typeof config.iptvDurationSec === 'number' &&
    netDurationSec > config.iptvDurationSec + 10;

  const handleKeepFirstHalf = () => {
    if (!config.iptvDurationSec) return;
    setSegDrafts({});
    onChange({
      ...config,
      enabled: true,
      headOffsetSec: 0,
      tailTrimToIptv: true,
      segments: [],
    });
  };

  const handleKeepSecondHalf = () => {
    if (!netDurationSec || !config.iptvDurationSec) return;
    const cutEnd = Math.max(1, Math.round(netDurationSec - config.iptvDurationSec));
    setSegDrafts({});
    onChange({
      ...config,
      enabled: true,
      headOffsetSec: 0,
      tailTrimToIptv: true,
      segments: [
        {
          id: makeSegmentId(),
          type: 'cut',
          startSec: 0,
          endSec: cutEnd,
          note: `合集拆集：删去前半段（00:00→${formatDurationClock(cutEnd)}），保留后半段`,
        },
      ],
    });
  };

  const handleUpdateSegment = (
    id: string,
    patch: Partial<TimelineAlignSegment>
  ) => {
    onChange({
      ...config,
      segments: config.segments.map((seg) =>
        seg.id === id ? { ...seg, ...patch } : seg
      ),
    });
  };

  const handleRemoveSegment = (id: string) => {
    onChange({
      ...config,
      segments: config.segments.filter((seg) => seg.id !== id),
    });
  };

  const commitSegmentTime = (
    segId: string,
    field: 'startSec' | 'endSec',
    raw: string
  ) => {
    const key = `${segId}:${field}`;
    setSegDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    const parsed = parseTimepointSeconds(raw);
    if (parsed !== null) {
      handleUpdateSegment(segId, { [field]: parsed });
    }
  };

  const handleReset = () => {
    setIptvDraft(null);
    setSegDrafts({});
    onChange({
      enabled: false,
      headOffsetSec: 0,
      tailTrimToIptv: true,
      iptvDurationSec: config.iptvDurationSec,
      segments: [],
    });
  };

  const statusBadge = (() => {
    if (diag.status === 'ok') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 whitespace-nowrap">
          <CheckCircle2 className="w-3 h-3" />
          时长一致
        </span>
      );
    }
    if (diag.status === 'diff') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium font-mono bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 whitespace-nowrap">
          <AlertTriangle className="w-3 h-3" />
          需校时 {formatDeltaSec(diag.deltaSec)}
        </span>
      );
    }
    if (diag.status === 'version_mismatch') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium font-mono bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 whitespace-nowrap">
          <AlertTriangle className="w-3 h-3" />
          疑似版本不符 {formatDeltaSec(diag.deltaSec)}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 whitespace-nowrap">
        未设 IPTV 基准
      </span>
    );
  })();

  const iptvDisplayVal =
    iptvDraft !== null
      ? iptvDraft
      : config.iptvDurationSec !== undefined
        ? formatDurationClock(config.iptvDurationSec)
        : '';

  const { summary } = preview;

  return (
    <div
      className={`border-b border-slate-200 dark:border-slate-800 shrink-0 ${
        diag.status === 'version_mismatch'
          ? 'bg-red-50/40 dark:bg-red-950/15'
          : diag.status === 'diff'
            ? 'bg-amber-50/35 dark:bg-amber-950/15'
            : 'bg-slate-50/70 dark:bg-[#0D131F]'
      }`}
    >
      {/* Collapsible Summary Bar */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-slate-100/60 dark:hover:bg-slate-800/30 transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          {expanded ? (
            <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
          )}
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <Clock className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            洗前时间轴对齐
          </span>
          {statusBadge}
          <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            网播 {formatDurationClock(netDurationSec)} · IPTV{' '}
            {formatDurationClock(config.iptvDurationSec)}
          </span>
        </div>

        <div className="flex items-center gap-2 text-[11px] shrink-0">
          {effectiveActive ? (
            <span className="px-2 py-0.5 rounded font-mono tabular-nums bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
              已启用 · {summary.inputCount} → {summary.outputCount} 条
            </span>
          ) : (
            <span className="text-slate-400 dark:text-slate-500">
              点击{expanded ? '收起' : '展开配置'}
            </span>
          )}
        </div>
      </button>

      {/* Expanded Configuration Area */}
      {expanded && (
        <div className="px-5 pb-4 pt-1 space-y-3 border-t border-slate-200/70 dark:border-slate-800/70 text-xs max-h-[45vh] overflow-y-auto">
          {diag.status === 'version_mismatch' && (
            <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 text-red-700 dark:text-red-300 flex items-start gap-2 text-[11px] leading-relaxed">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                {diag.hint} 若确认属于网播合集拆分成上/下两集，可直接点击下方「取前半段」或「取后半段（删前半段）」并微调切分时间点。
              </span>
            </div>
          )}

          {/* Top Controls Row */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-slate-800 dark:text-slate-200 font-medium cursor-pointer">
              <input
                type="checkbox"
                disabled={disabled}
                checked={config.enabled}
                onChange={(e) =>
                  onChange({ ...config, enabled: e.target.checked })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>启用洗前时间轴对齐（裁剪超界弹幕并重排时间戳后再清洗）</span>
            </label>

            <button
              type="button"
              disabled={disabled}
              onClick={handleReset}
              className="h-7 px-2.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              重置对齐
            </button>
          </div>

          {/* 3-Column Parameter Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* IPTV Baseline Duration */}
            <div className="p-2.5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                  IPTV 基准片长
                </span>
                <span className="text-[10px] font-mono text-slate-400">
                  网播 {formatDurationClock(netDurationSec)}
                </span>
              </div>
              <input
                type="text"
                disabled={disabled}
                value={iptvDisplayVal}
                onChange={(e) => setIptvDraft(e.target.value)}
                onBlur={(e) => commitIptvDuration(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                placeholder="如 45:20、1:02:10 或 2720"
                className="w-full h-7 px-2 font-mono text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 disabled:opacity-60"
              />
            </div>

            {/* Head / Global Offset */}
            <div className="p-2.5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                  片头 / 整体偏移（秒）
                </span>
                <button
                  type="button"
                  disabled={disabled || diag.deltaSec === undefined}
                  onClick={handleFillDelta}
                  title="填入 ΔT = IPTV片长 - 网播片长"
                  className="text-[10px] font-medium text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-40 disabled:no-underline cursor-pointer"
                >
                  一键填入 ΔT
                  {diag.deltaSec !== undefined ? ` (${formatDeltaSec(diag.deltaSec)})` : ''}
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  step={1}
                  disabled={disabled}
                  value={config.headOffsetSec}
                  onChange={(e) => handleHeadOffsetChange(e.target.value)}
                  className="w-full h-7 px-2 font-mono text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 disabled:opacity-60"
                />
                <span className="text-[10px] text-slate-400 whitespace-nowrap">
                  +延后 / -提前
                </span>
              </div>
              <div className="pt-1 border-t border-slate-100 dark:border-slate-800/80 flex items-center gap-1 flex-wrap">
                <input
                  type="text"
                  disabled={disabled}
                  value={iptvStartDraft}
                  onChange={(e) => setIptvStartDraft(e.target.value)}
                  placeholder="IPTV正片起点 01:35"
                  className="w-[108px] h-6 px-1.5 font-mono text-[10px] bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                />
                <span className="text-[10px] text-slate-400">-</span>
                <input
                  type="text"
                  disabled={disabled}
                  value={netStartDraft}
                  onChange={(e) => setNetStartDraft(e.target.value)}
                  placeholder="弹幕源起点 01:20"
                  className="w-[102px] h-6 px-1.5 font-mono text-[10px] bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                />
                <button
                  type="button"
                  disabled={
                    disabled ||
                    parseTimepointSeconds(iptvStartDraft) === null ||
                    parseTimepointSeconds(netStartDraft) === null
                  }
                  onClick={handleApplyFeatureStartDelta}
                  className="h-6 px-1.5 text-[10px] font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-950/70 disabled:opacity-40 rounded cursor-pointer whitespace-nowrap"
                >
                  算 Δt
                </button>
              </div>
            </div>

            {/* Tail Trim Toggle */}
            <div className="p-2.5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 flex flex-col justify-between gap-1.5">
              <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                片尾超界处理
              </span>
              <label className="inline-flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={config.tailTrimToIptv}
                  onChange={(e) =>
                    onChange({ ...config, tailTrimToIptv: e.target.checked })
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>
                  自动裁掉超出 IPTV 片长的尾部弹幕
                  {config.iptvDurationSec !== undefined
                    ? `（>${formatDurationClock(config.iptvDurationSec)}）`
                    : '（需填片长）'}
                </span>
              </label>
            </div>
          </div>

          {/* Multi-Segment Cuts / Inserts Editor */}
          <div className="p-2.5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200">
                <Scissors className="w-3.5 h-3.5 text-slate-500" />
                <span>中段删减 / 插入区间（按原网播时间轴填写，支持 MM:SS 或秒）</span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {canSplitEpisode && (
                  <>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleKeepFirstHalf}
                      title="片头 0 偏移，保留 00:00 至 IPTV 片长，裁掉后半段"
                      className="h-6 px-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                    >
                      取前半段（裁后半段）
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleKeepSecondHalf}
                      title="删去前半段（00:00→差值时间），将后半段前移对齐到 00:00 起点"
                      className="h-6 px-2 text-[11px] font-medium text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-800 hover:bg-violet-100 dark:hover:bg-violet-950/70 rounded inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                    >
                      <Scissors className="w-3 h-3" />
                      取后半段（删前半段）
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handleAddSegment('cut')}
                  className="h-6 px-2 text-[11px] font-medium text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-950/70 rounded inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  删减区间
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handleAddSegment('insert')}
                  className="h-6 px-2 text-[11px] font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  插入空白/广告
                </button>
              </div>
            </div>

            {config.segments.length === 0 ? (
              <div className="text-[11px] text-slate-400 dark:text-slate-500 py-0.5">
                暂无中段区间。如 IPTV 中途删剪了某段画面可添加「删减区间」，如插播了贴片广告可添加「插入空白/广告」。
              </div>
            ) : (
              <div className="space-y-1.5">
                {config.segments.map((seg) => {
                  const startKey = `${seg.id}:startSec`;
                  const endKey = `${seg.id}:endSec`;
                  const startVal =
                    startKey in segDrafts
                      ? segDrafts[startKey]
                      : formatDurationClock(seg.startSec);
                  const endVal =
                    endKey in segDrafts
                      ? segDrafts[endKey]
                      : formatDurationClock(seg.endSec);
                  const span = seg.endSec - seg.startSec;

                  return (
                    <div
                      key={seg.id}
                      className="flex flex-wrap items-center gap-2 p-1.5 rounded bg-slate-50 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800"
                    >
                      <select
                        disabled={disabled}
                        value={seg.type}
                        onChange={(e) =>
                          handleUpdateSegment(seg.id, {
                            type: e.target.value as 'cut' | 'insert',
                          })
                        }
                        className="h-6 px-1.5 text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200"
                      >
                        <option value="cut">删减区间（丢弃并前移）</option>
                        <option value="insert">插入空白（后段顺延）</option>
                      </select>

                      <input
                        type="text"
                        disabled={disabled}
                        value={startVal}
                        onChange={(e) =>
                          setSegDrafts((prev) => ({
                            ...prev,
                            [startKey]: e.target.value,
                          }))
                        }
                        onBlur={(e) =>
                          commitSegmentTime(seg.id, 'startSec', e.target.value)
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                        }}
                        placeholder="起始 12:30"
                        className="w-20 h-6 px-1.5 font-mono text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                      />
                      <span className="text-slate-400">→</span>
                      <input
                        type="text"
                        disabled={disabled}
                        value={endVal}
                        onChange={(e) =>
                          setSegDrafts((prev) => ({
                            ...prev,
                            [endKey]: e.target.value,
                          }))
                        }
                        onBlur={(e) =>
                          commitSegmentTime(seg.id, 'endSec', e.target.value)
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                        }}
                        placeholder="结束 13:15"
                        className="w-20 h-6 px-1.5 font-mono text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                      />

                      <span
                        className={`text-[10px] font-mono tabular-nums whitespace-nowrap ${
                          span > 0
                            ? seg.type === 'cut'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-blue-600 dark:text-blue-400'
                            : 'text-slate-400'
                        }`}
                      >
                        {span > 0
                          ? seg.type === 'cut'
                            ? `-${Math.round(span)}s`
                            : `+${Math.round(span)}s`
                          : '待填有效区间'}
                      </span>

                      <input
                        type="text"
                        disabled={disabled}
                        value={seg.note || ''}
                        onChange={(e) =>
                          handleUpdateSegment(seg.id, { note: e.target.value })
                        }
                        placeholder="备注（可选）"
                        className="flex-1 min-w-[110px] h-6 px-2 text-[11px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-700 dark:text-slate-300"
                      />

                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => handleRemoveSegment(seg.id)}
                        title="删除该区间"
                        className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-40 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Live Preview Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-100/80 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-800 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
            <div>
              原始 <strong className="text-slate-900 dark:text-slate-100">{summary.inputCount}</strong> 条 → 保留{' '}
              <strong
                className={
                  summary.outputCount === 0
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-blue-700 dark:text-blue-300'
                }
              >
                {summary.outputCount}
              </strong>{' '}
              条（裁片头 {summary.droppedHead} / 删减区 {summary.droppedCut} / 裁片尾{' '}
              {summary.droppedTail} · 末条时间 {formatDurationClock(summary.maxAlignedTime)}）
            </div>
            <div className="text-[10px] text-slate-400">
              {effectiveActive ? '清洗时将按此新时间轴裁剪并重排' : '当前未启用，按原始时间轴清洗'}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
