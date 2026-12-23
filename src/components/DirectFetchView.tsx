import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  Layers,
  Link2,
  Loader2,
  Play,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuFormatId,
  DanmuInspectionPayload,
  ParsedDanmuItem,
  SegmentItem,
  ServerProfile,
} from '../types/danmu';
import {
  buildDirectApiUrl,
  fetchCommentById,
  fetchCommentByUrl,
  fetchSegmentComment,
  formatProvenanceSource,
} from '../lib/danmuApi';
import {
  convertToAss,
  DANMU_FORMATS,
  formatSeconds,
  getFormatMeta,
  parseDanmuText,
  sanitizeFileName,
  serializeToBiliXml,
  serializeToDdplayJson,
  serializeToIptvRawV1,
  triggerBrowserDownload,
} from '../lib/danmuFormats';

interface DirectFetchViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  onInspect: (payload: DanmuInspectionPayload) => void;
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
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export const DirectFetchView: React.FC<DirectFetchViewProps> = ({
  profile,
  settings,
  onInspect,
  onAddDownloadLog,
  onUpdateDownloadLog,
  onNotify,
}) => {
  const [endpointMode, setEndpointMode] = useState<
    'comment' | 'extcomment' | 'commentId'
  >('comment');
  const [targetInput, setTargetInput] = useState('');
  const [sourceOverride, setSourceOverride] = useState('');
  const [formatOverride, setFormatOverride] = useState<DanmuFormatId>(
    settings.defaultFormat
  );
  const [includeDuration, setIncludeDuration] = useState(
    settings.includeDurationParam
  );
  const [segmentFlag, setSegmentFlag] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultMeta, setResultMeta] = useState<{
    count?: number;
    videoDuration?: number;
    latencyMs: number;
    rawText?: string;
    content?: string | Blob;
    mimeType?: string;
  } | null>(null);

  const [segments, setSegments] = useState<SegmentItem[]>([]);
  const [mergingSegments, setMergingSegments] = useState(false);
  const [mergeProgress, setMergeProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const previewApiUrl = (() => {
    const meta = getFormatMeta(formatOverride);
    if (endpointMode === 'commentId') {
      return buildDirectApiUrl(
        profile,
        `/api/v2/comment/${targetInput.trim() || ':commentId'}`,
        {
          format: meta.apiFormatParam,
          duration: includeDuration ? 'true' : undefined,
        }
      );
    }
    return buildDirectApiUrl(
      profile,
      endpointMode === 'extcomment' ? '/api/v2/extcomment' : '/api/v2/comment',
      {
        url: targetInput.trim() || 'https://...',
        source: sourceOverride || undefined,
        format: segmentFlag ? 'json' : meta.apiFormatParam,
        duration: includeDuration ? 'true' : undefined,
        segmentflag: segmentFlag ? 'true' : undefined,
      }
    );
  })();

  const handleFetch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const val = targetInput.trim();
    if (!val) return;

    setLoading(true);
    setError(null);
    setResultMeta(null);
    setSegments([]);

    try {
      if (endpointMode === 'commentId') {
        const numericId = Number(val);
        if (!Number.isFinite(numericId) || numericId <= 0) {
          throw new Error('请输入有效的数字 Comment ID');
        }
        const res = await fetchCommentById(profile, numericId, {
          format: formatOverride,
          duration: includeDuration,
          assConfig: settings.assConfig,
          iptvConfig: settings.iptvConfig,
          iptvMeta: {
            title: `Comment #${numericId}`,
            episode: `第${numericId}集`,
            stem: `comment_${numericId}`,
            episodeId: numericId,
            source: formatProvenanceSource(profile),
          },
          title: `Comment_${numericId}`,
        });
        setResultMeta(res);
      } else {
        const res = await fetchCommentByUrl(profile, {
          endpoint: endpointMode,
          url: val,
          source: sourceOverride || undefined,
          format: formatOverride,
          duration: includeDuration,
          segmentflag: segmentFlag,
          assConfig: settings.assConfig,
          iptvConfig: settings.iptvConfig,
          iptvMeta: {
            title: val,
            episode: sourceOverride ? `【${sourceOverride}】直链剧集` : '直链剧集',
            stem: sanitizeFileName(val.slice(-48)),
            source: formatProvenanceSource(profile, sourceOverride || endpointMode),
          },
        });
        if (segmentFlag && res.segments) {
          setSegments(res.segments);
          setResultMeta({
            latencyMs: res.latencyMs,
            rawText: res.rawText,
          });
          onNotify(`获取到 ${res.segments.length} 个弹幕分片`, 'success');
        } else {
          setResultMeta(res);
          onNotify(
            `抓取成功${res.count !== undefined ? `，共 ${res.count} 条弹幕` : ''}`,
            'success'
          );
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '抓取失败');
    } finally {
      setLoading(false);
    }
  };

  const handleDownloadResult = () => {
    if (!resultMeta?.content) return;
    const meta = getFormatMeta(formatOverride);
    const stem =
      endpointMode === 'commentId'
        ? `comment_${targetInput.trim()}`
        : sanitizeFileName(targetInput.trim().slice(-48));
    const fileName = `${stem}.${meta.extension}`;
    const logId = onAddDownloadLog({
      title: targetInput.trim(),
      fileName,
      format: formatOverride,
      status: 'downloading',
    });

    triggerBrowserDownload(
      resultMeta.content,
      fileName,
      resultMeta.mimeType || meta.mimeType
    );
    onUpdateDownloadLog(logId, {
      status: 'done',
      count: resultMeta.count,
      sizeBytes:
        resultMeta.content instanceof Blob
          ? resultMeta.content.size
          : new Blob([resultMeta.content]).size,
    });
    onNotify(`已保存 ${fileName}`, 'success');
  };

  const handleInspectResult = () => {
    if (!resultMeta?.rawText) return;
    const parsed = parseDanmuText(resultMeta.rawText);
    onInspect({
      title:
        endpointMode === 'commentId'
          ? `Comment #${targetInput.trim()}`
          : targetInput.trim(),
      sourceLabel: sourceOverride || endpointMode,
      videoDuration: resultMeta.videoDuration ?? parsed.videoDuration,
      rawText: resultMeta.rawText,
      rawFormat: formatOverride,
      items: parsed.items,
    });
  };

  const handleFetchSingleSegment = async (seg: SegmentItem, idx: number) => {
    try {
      const res = await fetchSegmentComment(profile, seg, 'json');
      const parsed = parseDanmuText(res.text);
      onInspect({
        title: `分片 #${idx + 1}`,
        subtitle:
          seg.segment_start !== undefined && seg.segment_end !== undefined
            ? `${formatSeconds(seg.segment_start)} - ${formatSeconds(seg.segment_end)}`
            : seg.type,
        rawText: res.text,
        rawFormat: 'json',
        items: parsed.items,
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '分片抓取失败', 'error');
    }
  };

  const handleMergeAllSegments = async (action: 'download' | 'inspect') => {
    if (segments.length === 0) return;
    setMergingSegments(true);
    setMergeProgress({ done: 0, total: segments.length });
    const merged: ParsedDanmuItem[] = [];

    for (let i = 0; i < segments.length; i++) {
      try {
        const res = await fetchSegmentComment(profile, segments[i], 'json');
        const parsed = parseDanmuText(res.text);
        merged.push(...parsed.items);
      } catch {
        // continue other segments
      }
      setMergeProgress({ done: i + 1, total: segments.length });
    }

    merged.sort((a, b) => a.time - b.time);
    setMergingSegments(false);
    setMergeProgress(null);

    if (merged.length === 0) {
      onNotify('分片合并结果为空', 'error');
      return;
    }

    if (action === 'inspect') {
      const rawJson = serializeToDdplayJson(merged);
      onInspect({
        title: `合并分片弹幕 (${segments.length}片)`,
        subtitle: targetInput.trim(),
        rawText: rawJson,
        rawFormat: 'json',
        items: merged,
      });
      return;
    }

    const meta = getFormatMeta(formatOverride);
    const stem = `merged_segments_${Date.now()}`;
    let output: string;
    if (formatOverride === 'iptv-raw-v1') {
      output = serializeToIptvRawV1(
        merged,
        {
          title: targetInput.trim(),
          episode: `合并分片弹幕 (${segments.length}片)`,
          stem,
          source: formatProvenanceSource(profile, sourceOverride || endpointMode),
        },
        { ...settings.iptvConfig, prependCloseHint: false }
      ).json;
    } else if (formatOverride === 'ass') {
      output = convertToAss(merged, settings.assConfig, targetInput.trim());
    } else if (formatOverride === 'xml' || formatOverride === 'bili.xml') {
      output = serializeToBiliXml(merged);
    } else {
      output = serializeToDdplayJson(merged);
    }

    const fileName = `${stem}.${meta.extension}`;
    triggerBrowserDownload(output, fileName, meta.mimeType);
    onNotify(`已合并 ${merged.length} 条分片弹幕并保存为 ${fileName}`, 'success');
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              链接直取与分片弹幕获取
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              完整支持 /api/v2/comment、/api/v2/extcomment、/api/v2/comment/:id 以及 segmentflag + /api/v2/segmentcomment 分片接口
            </p>
          </div>

          <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg border border-slate-200/80 dark:border-slate-700/80">
            {(
              [
                ['comment', 'URL 直取 (comment)'],
                ['extcomment', '外部弹幕 (extcomment)'],
                ['commentId', '按 Comment ID'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setEndpointMode(id);
                  if (id === 'commentId') setSegmentFlag(false);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  endpointMode === id
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <form onSubmit={handleFetch} className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[260px]">
              <Link2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                placeholder={
                  endpointMode === 'commentId'
                    ? '输入数字 Comment ID（如 10001）'
                    : '粘贴视频播放页链接（支持腾讯、爱奇艺、优酷、B站、芒果等）'
                }
                className="w-full h-9 pl-9 pr-3 text-sm bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
              />
            </div>

            <button
              type="submit"
              disabled={loading || !targetInput.trim()}
              className="h-9 px-4 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {loading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Play className="w-4 h-4" />
              )}
              {segmentFlag ? '获取分片列表' : '抓取弹幕'}
            </button>
          </div>

          {/* Advanced Parameters Row */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 pt-1">
            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                输出格式（format）
              </label>
              <select
                value={formatOverride}
                onChange={(e) =>
                  setFormatOverride(e.target.value as DanmuFormatId)
                }
                className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              >
                {DANMU_FORMATS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
            </div>

            {endpointMode !== 'commentId' && (
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  指定弹幕源（source，可选）
                </label>
                <select
                  value={sourceOverride}
                  onChange={(e) => setSourceOverride(e.target.value)}
                  className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                >
                  <option value="">自动识别链接来源</option>
                  {settings.sourcePriority.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label} ({s.id})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex items-end pb-1">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeDuration}
                  onChange={(e) => setIncludeDuration(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                请求真实时长（duration=true）
              </label>
            </div>

            {endpointMode !== 'commentId' && (
              <div className="flex items-end pb-1">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={segmentFlag}
                    onChange={(e) => setSegmentFlag(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  启用分片模式（segmentflag=true）
                </label>
              </div>
            )}
          </div>
        </form>

        {/* Live Request URL Preview */}
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 text-xs">
          <code className="font-mono text-slate-600 dark:text-slate-400 truncate">
            GET {previewApiUrl}
          </code>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(previewApiUrl);
              setCopiedUrl(true);
              onNotify('已复制完整请求 URL', 'info');
              setTimeout(() => setCopiedUrl(false), 1800);
            }}
            className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copiedUrl ? (
              <Check className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            复制直链
          </button>
        </div>
      </div>

      {error && (
        <div className="px-4 py-3 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg">
          {error}
        </div>
      )}

      {/* Standard Fetch Result */}
      {resultMeta && !segmentFlag && (
        <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              弹幕数据已就绪
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center gap-2 flex-wrap">
              <span>格式：{getFormatMeta(formatOverride).label}</span>
              {resultMeta.count !== undefined && (
                <>
                  <span>·</span>
                  <span>共 {resultMeta.count} 条弹幕</span>
                </>
              )}
              {resultMeta.videoDuration !== undefined && (
                <>
                  <span>·</span>
                  <span>视频时长 {formatSeconds(resultMeta.videoDuration)}</span>
                </>
              )}
              <span>·</span>
              <span>耗时 {resultMeta.latencyMs} ms</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {resultMeta.rawText && (
              <button
                type="button"
                onClick={handleInspectResult}
                className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Eye className="w-4 h-4" />
                在线预览与转换
              </button>
            )}
            <button
              type="button"
              onClick={handleDownloadResult}
              className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              保存弹幕文件
            </button>
          </div>
        </div>
      )}

      {/* Segment List Result (POST /api/v2/segmentcomment) */}
      {segments.length > 0 && (
        <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-blue-600" />
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                弹幕分片列表（共 {segments.length} 片）
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={mergingSegments}
                onClick={() => void handleMergeAllSegments('inspect')}
                className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5" />
                合并全部并预览
              </button>
              <button
                type="button"
                disabled={mergingSegments}
                onClick={() => void handleMergeAllSegments('download')}
                className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
              >
                {mergingSegments ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    合并中 {mergeProgress?.done}/{mergeProgress?.total}
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5" />
                    合并全部并下载 ({getFormatMeta(formatOverride).extension})
                  </>
                )}
              </button>
            </div>
          </div>

          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
              <tr>
                <th className="w-16 px-4 py-2.5">分片</th>
                <th className="w-32 py-2.5">类型</th>
                <th className="w-44 py-2.5">时间区间</th>
                <th className="py-2.5">原始分片信息</th>
                <th className="w-28 px-4 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {segments.map((seg, idx) => (
                <tr key={idx} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="px-4 py-2.5 font-mono tabular-nums text-slate-500">
                    #{idx + 1}
                  </td>
                  <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                    {seg.type || 'segment'}
                  </td>
                  <td className="py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    {seg.segment_start !== undefined &&
                    seg.segment_end !== undefined
                      ? `${formatSeconds(seg.segment_start)} – ${formatSeconds(seg.segment_end)}`
                      : '—'}
                  </td>
                  <td className="py-2.5 font-mono text-slate-500 truncate max-w-md">
                    {seg.url || JSON.stringify(seg).slice(0, 90)}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => void handleFetchSingleSegment(seg, idx)}
                      className="text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                    >
                      抓取此片
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
