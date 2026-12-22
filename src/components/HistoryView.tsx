import React, { useMemo, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Eye,
  FileText,
  FolderArchive,
  History,
  Loader2,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  CleaningHistoryRecord,
  CleaningRunReport,
  DownloadTaskItem,
} from '../types/danmu';
import {
  sanitizeFileName,
  triggerBrowserDownload,
} from '../lib/danmuFormats';
import { GENRE_PROFILES } from '../lib/danmuCleaner';
import { generateCleaningAuditHtml } from '../lib/cleaningReport';

import type { HistoryPersistenceMode } from '../lib/historyStore';

function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface HistoryViewProps {
  cleaningHistory: CleaningHistoryRecord[];
  downloadHistory: DownloadTaskItem[];
  hasCachedReport: (runId: string) => boolean;
  loadCachedReport: (runId: string) => Promise<CleaningRunReport | null>;
  persistenceMode?: HistoryPersistenceMode;
  onOpenCleaningReport: (report: CleaningRunReport) => void;
  onInspectCleanedReport: (report: CleaningRunReport) => void;
  onDeleteCleaningRecord: (runId: string) => void;
  onDeleteDownloadRecord: (id: string) => void;
  onClearCleaningHistory: () => void;
  onClearDownloadHistory: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type HistoryFilterTab = 'all' | 'cleaning' | 'download';

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export const HistoryView: React.FC<HistoryViewProps> = ({
  cleaningHistory,
  downloadHistory,
  hasCachedReport,
  loadCachedReport,
  persistenceMode = 'disk',
  onOpenCleaningReport,
  onInspectCleanedReport,
  onDeleteCleaningRecord,
  onDeleteDownloadRecord,
  onClearCleaningHistory,
  onClearDownloadHistory,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<HistoryFilterTab>('all');
  const [query, setQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [selectedRunIds, setSelectedRunIds] = useState<Record<string, boolean>>({});
  const [batchExporting, setBatchExporting] = useState(false);
  const [loadingActionKey, setLoadingActionKey] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState<'none' | 'cleaning' | 'download'>('none');

  const totals = useMemo(() => {
    let totalTokens = 0;
    let totalPrompt = 0;
    let totalCompletion = 0;
    let totalCost = 0;
    for (const r of cleaningHistory) {
      const t =
        r.usage.totalTokens ??
        r.usage.promptTokens + r.usage.completionTokens + r.usage.embeddingTokens;
      totalTokens += t;
      totalPrompt += r.usage.promptTokens || 0;
      totalCompletion += r.usage.completionTokens || 0;
      totalCost += r.usage.estimatedCostYuan || 0;
    }
    const doneDownloads = downloadHistory.filter((d) => d.status === 'done').length;
    return {
      totalTokens,
      totalPrompt,
      totalCompletion,
      totalCost,
      doneDownloads,
    };
  }, [cleaningHistory, downloadHistory]);

  const filteredCleaning = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return cleaningHistory;
    return cleaningHistory.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.episode.toLowerCase().includes(q) ||
        (r.usage.modelName || '').toLowerCase().includes(q) ||
        r.topEntities.some((e) => e.name.toLowerCase().includes(q))
    );
  }, [cleaningHistory, query]);

  const exportableCleaning = useMemo(
    () => filteredCleaning.filter((r) => hasCachedReport(r.runId)),
    [filteredCleaning, hasCachedReport]
  );

  const selectedExportable = useMemo(
    () => exportableCleaning.filter((r) => selectedRunIds[r.runId]),
    [exportableCleaning, selectedRunIds]
  );

  const filteredDownloads = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return downloadHistory;
    return downloadHistory.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.fileName.toLowerCase().includes(q) ||
        d.format.toLowerCase().includes(q)
    );
  }, [downloadHistory, query]);

  const withLoadedReport = async (
    runId: string,
    action: 'open' | 'json' | 'html' | 'inspect',
    handler: (full: CleaningRunReport) => void
  ) => {
    const key = `${runId}:${action}`;
    setLoadingActionKey(key);
    try {
      const full = await loadCachedReport(runId);
      if (!full) {
        onNotify('未找到该条记录对应的完整报告文件（仅保留摘要统计）', 'info');
        return;
      }
      handler(full);
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : '读取完整清洗报告失败',
        'error'
      );
    } finally {
      setLoadingActionKey((prev) => (prev === key ? null : prev));
    }
  };

  const handleOpenReport = (rec: CleaningHistoryRecord) => {
    void withLoadedReport(rec.runId, 'open', (full) => {
      onOpenCleaningReport(full);
    });
  };

  const handleInspectReport = (rec: CleaningHistoryRecord) => {
    void withLoadedReport(rec.runId, 'inspect', (full) => {
      onInspectCleanedReport(full);
    });
  };

  const handleDownloadHtmlReport = (rec: CleaningHistoryRecord) => {
    void withLoadedReport(rec.runId, 'html', (full) => {
      const stem = sanitizeFileName(`${full.title}_${full.episode}_弹幕清洗审核报告`);
      const html = generateCleaningAuditHtml(full);
      triggerBrowserDownload(html, `${stem}.html`, 'text/html;charset=utf-8');
      onNotify(`已下载历史审核报告：${stem}.html`, 'success');
    });
  };

  const handleDownloadCleanedJson = (rec: CleaningHistoryRecord) => {
    void withLoadedReport(rec.runId, 'json', (full) => {
      const stem = sanitizeFileName(`${full.title}_${full.episode}_cleaned`);
      triggerBrowserDownload(full.outputIptvJson, `${stem}.json`, 'application/json;charset=utf-8');
      onNotify(`已导出历史清洗成片：${stem}.json`, 'success');
    });
  };

  const handleBatchExportSelected = async () => {
    if (selectedExportable.length === 0) {
      onNotify('请先勾选至少一条包含完整报告的清洗记录', 'info');
      return;
    }
    setBatchExporting(true);
    try {
      const zip = new JSZip();
      let exportedCount = 0;
      for (const rec of selectedExportable) {
        const full = await loadCachedReport(rec.runId);
        if (!full) continue;
        const folder =
          selectedExportable.length > 1
            ? zip.folder(sanitizeFileName(full.title || '未命名作品')) || zip
            : zip;
        const jsonStem = sanitizeFileName(`${full.title}_${full.episode}_cleaned`);
        const htmlStem = sanitizeFileName(`${full.title}_${full.episode}_弹幕清洗审核报告`);
        folder.file(`${jsonStem}.json`, full.outputIptvJson);
        folder.file(`${htmlStem}.html`, generateCleaningAuditHtml(full));
        exportedCount++;
      }
      if (exportedCount === 0) {
        onNotify('未读取到可导出的完整清洗报告', 'info');
        return;
      }
      const blob = await zip.generateAsync({ type: 'blob' });
      const dateStamp = new Date().toISOString().slice(0, 10);
      const zipName = `DanmuBox_历史清洗批量导出_${dateStamp}_${exportedCount}集.zip`;
      triggerBrowserDownload(blob, zipName, 'application/zip');
      onNotify(
        `已批量打包导出 ${exportedCount} 集清洗成片 (IPTV JSON) 与 HTML 审核报告`,
        'success'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '批量导出 ZIP 失败', 'error');
    } finally {
      setBatchExporting(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const showCleaning = subTab === 'all' || subTab === 'cleaning';
  const showDownload = subTab === 'all' || subTab === 'download';

  return (
    <div className="flex flex-col h-full min-h-0 bg-white dark:bg-[#111827]">
      {/* Header & Aggregate Metrics */}
      <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              处理记录（下载记录与弹幕清洗历史）
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {persistenceMode === 'disk'
                ? '已自动持久化保存到本机磁盘（最多保留 300 条完整清洗报告与成片、500 条下载记录），刷新、重启或打包桌面程序后均永久保留'
                : '已自动持久化保存到本地浏览器数据库（IndexedDB，最多保留 300 条清洗记录与完整成片、500 条下载记录），刷新页面不丢失'}
            </p>
          </div>

          {/* Search & Sub-tab Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-56">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索剧名、集名、文件名、模型…"
                className="w-full h-8 pl-8 pr-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md text-xs">
              {(
                [
                  ['all', `全部 (${cleaningHistory.length + downloadHistory.length})`],
                  ['cleaning', `清洗记录 (${cleaningHistory.length})`],
                  ['download', `下载记录 (${downloadHistory.length})`],
                ] as Array<[HistoryFilterTab, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setSubTab(id);
                    setConfirmClear('none');
                  }}
                  className={`px-2.5 py-1 rounded transition-colors cursor-pointer ${
                    subTab === id
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
            <div className="text-[11px] text-slate-500">累计清洗任务</div>
            <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {cleaningHistory.length} 次
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              本机持久化保存最近 300 条（含完整成片）
            </div>
          </div>

          <div className="p-3 rounded-lg border border-blue-200/80 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">累计消耗 Token</div>
            <div className="mt-1 text-base font-bold font-mono tabular-nums text-blue-700 dark:text-blue-300">
              {totals.totalTokens.toLocaleString()}
            </div>
            <div className="text-[11px] text-slate-500 font-mono mt-0.5">
              输入 {totals.totalPrompt.toLocaleString()} · 输出 {totals.totalCompletion.toLocaleString()}
            </div>
          </div>

          <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
            <div className="text-[11px] text-slate-500">累计估算模型费用</div>
            <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              ¥{totals.totalCost.toFixed(4)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              按每次任务模型单价累计
            </div>
          </div>

          <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
            <div className="text-[11px] text-slate-500">累计下载记录</div>
            <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {downloadHistory.length} 次
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              已完成 {totals.doneDownloads} 次（最多保留 500 条）
            </div>
          </div>
        </div>
      </div>

      {/* Scrollable Content */}
      <div className="flex-1 overflow-y-auto px-6 py-5 space-y-8">
        {/* Section 1: Cleaning Records */}
        {showCleaning && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    弹幕清洗记录 ({filteredCleaning.length})
                  </h3>
                </div>
                {exportableCleaning.length > 0 && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={
                        exportableCleaning.length > 0 &&
                        selectedExportable.length === exportableCleaning.length
                      }
                      onChange={(e) => {
                        const checked = e.target.checked;
                        const next: Record<string, boolean> = {};
                        if (checked) {
                          for (const r of exportableCleaning) next[r.runId] = true;
                        }
                        setSelectedRunIds(next);
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <span>全选可导出项 ({exportableCleaning.length})</span>
                  </label>
                )}
              </div>

              <div className="flex items-center gap-2.5 flex-wrap text-xs">
                {selectedExportable.length > 0 && (
                  <button
                    type="button"
                    disabled={batchExporting}
                    onClick={() => void handleBatchExportSelected()}
                    className="h-7 px-3 font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 rounded inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {batchExporting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <FolderArchive className="w-3.5 h-3.5" />
                    )}
                    批量导出选中清洗内容 ZIP ({selectedExportable.length} 集)
                  </button>
                )}

                {cleaningHistory.length > 0 && (
                  <div className="flex items-center gap-2 text-xs">
                    {confirmClear === 'cleaning' ? (
                      <>
                        <span className="text-red-600 dark:text-red-400">确认清空全部清洗记录？</span>
                        <button
                          type="button"
                          onClick={() => {
                            onClearCleaningHistory();
                            setSelectedRunIds({});
                            setConfirmClear('none');
                          }}
                          className="px-2 py-1 text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                        >
                          确认清空
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmClear('none')}
                          className="px-2 py-1 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded cursor-pointer"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmClear('cleaning')}
                        className="text-slate-500 hover:text-red-600 dark:hover:text-red-400 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        清空清洗记录
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {filteredCleaning.length === 0 ? (
              <div className="py-10 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-400">
                <History className="w-6 h-6 mx-auto mb-2 opacity-60" />
                {query ? '未找到匹配的清洗记录' : '暂无弹幕清洗记录，完成一次弹幕清洗后将自动归档至此'}
              </div>
            ) : (
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800/80 overflow-hidden">
                {filteredCleaning.map((rec) => {
                  const hasReport = hasCachedReport(rec.runId);
                  const isExpanded = Boolean(expandedIds[rec.id]);
                  const isBusy = loadingActionKey?.startsWith(`${rec.runId}:`) ?? false;
                  const totalTok =
                    rec.usage.totalTokens ??
                    rec.usage.promptTokens +
                      rec.usage.completionTokens +
                      rec.usage.embeddingTokens;
                  const preCleanTotal =
                    rec.stepStats.s01PreCleanedSymbols ?? rec.stepStats.s02LikeStripped;
                  const genreLabel = GENRE_PROFILES[rec.genre]?.label || rec.genre;

                  return (
                    <div
                      key={rec.id}
                      className="p-4 bg-white dark:bg-[#111827] hover:bg-slate-50/50 dark:hover:bg-slate-900/30 transition-colors space-y-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex items-start gap-2.5">
                          <input
                            type="checkbox"
                            disabled={!hasReport}
                            checked={Boolean(hasReport && selectedRunIds[rec.runId])}
                            onChange={(e) =>
                              setSelectedRunIds((prev) => ({
                                ...prev,
                                [rec.runId]: e.target.checked,
                              }))
                            }
                            title={
                              hasReport
                                ? '勾选加入批量导出 ZIP'
                                : '该记录仅保留历史摘要，无完整报告文件'
                            }
                            className="mt-1 rounded border-slate-300 text-blue-600 focus:ring-blue-600 disabled:opacity-30"
                          />
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">
                                {rec.title} · {rec.episode}
                              </span>
                              <span className="font-mono text-[11px] text-slate-500">
                                {genreLabel} · {rec.windowSec}s 滑窗
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 font-mono tabular-nums">
                              <span className="inline-flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                {formatDateTime(rec.createdAt)}
                              </span>
                              <span>模型：{rec.usage.modelName || '未记录'}</span>
                              <span>耗时：{(rec.elapsedMs / 1000).toFixed(1)}s</span>
                              <span>
                                条数：{rec.inputCount} →{' '}
                                <strong className="text-blue-600 dark:text-blue-400">
                                  {rec.outputCount}
                                </strong>{' '}
                                ({rec.actualPerMinute} 条/分，目标 {rec.targetPerMinute})
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* Actions */}
                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                          {hasReport && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleOpenReport(rec)}
                                className="h-7 px-2.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                {loadingActionKey === `${rec.runId}:open` ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <FileText className="w-3 h-3" />
                                )}
                                查看报告
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleDownloadCleanedJson(rec)}
                                className="h-7 px-2.5 text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                {loadingActionKey === `${rec.runId}:json` ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Download className="w-3 h-3" />
                                )}
                                IPTV JSON
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleDownloadHtmlReport(rec)}
                                className="h-7 px-2.5 text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                {loadingActionKey === `${rec.runId}:html` ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Download className="w-3 h-3" />
                                )}
                                HTML 报告
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleInspectReport(rec)}
                                className="h-7 px-2.5 text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                {loadingActionKey === `${rec.runId}:inspect` ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Eye className="w-3 h-3" />
                                )}
                                预览成片
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleExpand(rec.id)}
                            className="h-7 px-2 text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 border border-slate-200 dark:border-slate-700 rounded inline-flex items-center gap-1 cursor-pointer"
                          >
                            详情
                            {isExpanded ? (
                              <ChevronUp className="w-3 h-3" />
                            ) : (
                              <ChevronDown className="w-3 h-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteCleaningRecord(rec.runId)}
                            title="删除该条清洗记录"
                            className="h-7 w-7 inline-flex items-center justify-center text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Key Metrics Row: Token + Pre-Clean + Compliance + Top Entities */}
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 pt-1 text-[11px]">
                        <div className="px-2.5 py-2 rounded bg-blue-50/50 dark:bg-blue-950/20 border border-blue-100 dark:border-blue-900/40 font-mono tabular-nums">
                          <span className="text-slate-500">Token 消耗：</span>
                          <strong className="text-blue-700 dark:text-blue-300">
                            {totalTok.toLocaleString()}
                          </strong>
                          <span className="text-slate-500 ml-2">
                            (入 {rec.usage.promptTokens.toLocaleString()} / 出{' '}
                            {rec.usage.completionTokens.toLocaleString()} / 缓存{' '}
                            {rec.usage.cacheHitRate}% · ¥{rec.usage.estimatedCostYuan.toFixed(4)})
                          </span>
                        </div>

                        <div className="px-2.5 py-2 rounded bg-slate-50 dark:bg-slate-900/50 border border-slate-100 dark:border-slate-800 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          第一步预清理 {preCleanTotal}（赞 {rec.stepStats.s01LikeStripped ?? rec.stepStats.s02LikeStripped} / 复读{' '}
                          {rec.stepStats.s01RepeatStripped ?? 0} / 表情码{' '}
                          {rec.stepStats.s01StickerStripped ?? 0}）· 平台词{' '}
                          {rec.stepStats.s02PlatformRemoved} · 不合规{' '}
                          {rec.stepStats.s02IptvNonCompliantRemoved}
                        </div>

                        <div className="px-2.5 py-2 rounded bg-slate-50 dark:bg-slate-900/50 border border-slate-100 dark:border-slate-800 text-slate-600 dark:text-slate-300 truncate">
                          <span className="text-slate-400">专有名词：</span>
                          {rec.topEntities.length > 0
                            ? rec.topEntities
                                .slice(0, 6)
                                .map((e) => `${e.name}(${e.count})`)
                                .join('、')
                            : '无'}
                        </div>
                      </div>

                      {/* Expandable 14-Step & Gate Audit Summary */}
                      {isExpanded && (
                        <div className="pt-2.5 mt-1 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] font-mono text-slate-600 dark:text-slate-400">
                          <div className="space-y-1">
                            <div className="font-sans font-semibold text-slate-800 dark:text-slate-200">
                              14 道工序漏斗摘要
                            </div>
                            <div>
                              01 归一化 {rec.stepStats.s01Normalized} → 02 过滤剔除{' '}
                              {rec.stepStats.s02NoiseFiltered} → 03 精确去重{' '}
                              {rec.stepStats.s03AfterExactDedup} → 04 近似去重{' '}
                              {rec.stepStats.s04AfterNearDedup}
                            </div>
                            <div>
                              05 实体锁 {rec.stepStats.s05LockedEntityCount} → 09 观影事件{' '}
                              {rec.stepStats.s09MergedEvents} → 11 AI 生成候选{' '}
                              {rec.stepStats.s11AiRawGenerated} → 14 上屏{' '}
                              {rec.stepStats.s14FinalOnScreen}
                            </div>
                            <div>
                              成片构成：AI 原创 {rec.sourceBreakdown.ai} · 模板池{' '}
                              {rec.sourceBreakdown.template} · 原句保底{' '}
                              {rec.sourceBreakdown.original}
                            </div>
                          </div>
                          <div className="space-y-1">
                            <div className="font-sans font-semibold text-slate-800 dark:text-slate-200">
                              机器检查与请求统计
                            </div>
                            <div>
                              机审通过 {rec.gateStats.passed} · 退回{' '}
                              {rec.stepStats.s12MachineRejected}（相似{' '}
                              {rec.gateStats.gate1Similarity} / 跑偏 {rec.gateStats.gate2Drift} /
                              改剧情 {rec.gateStats.gate3Assertion} / 书面语{' '}
                              {rec.gateStats.gate4AiTone} / 实体合规{' '}
                              {rec.gateStats.gate5EntityOrLen}）
                            </div>
                            <div>
                              LLM 请求 {rec.usage.llmRequests} 次 · 向量请求{' '}
                              {rec.usage.embeddingRequests} 次（向量 Token{' '}
                              {rec.usage.embeddingTokens.toLocaleString()}）
                            </div>
                            {!hasReport && (
                              <div className="font-sans text-amber-600 dark:text-amber-400">
                                提示：该历史记录仅保留摘要统计，未找到对应的完整报告文件。
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 2: Download Records */}
        {showDownload && (
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Download className="w-4 h-4 text-slate-700 dark:text-slate-300" />
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  弹幕下载记录 ({filteredDownloads.length})
                </h3>
              </div>

              {downloadHistory.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  {confirmClear === 'download' ? (
                    <>
                      <span className="text-red-600 dark:text-red-400">确认清空全部下载记录？</span>
                      <button
                        type="button"
                        onClick={() => {
                          onClearDownloadHistory();
                          setConfirmClear('none');
                        }}
                        className="px-2 py-1 text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                      >
                        确认清空
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClear('none')}
                        className="px-2 py-1 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded cursor-pointer"
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmClear('download')}
                      className="text-slate-500 hover:text-red-600 dark:hover:text-red-400 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      清空下载记录
                    </button>
                  )}
                </div>
              )}
            </div>

            {filteredDownloads.length === 0 ? (
              <div className="py-10 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-400">
                <Download className="w-6 h-6 mx-auto mb-2 opacity-60" />
                {query ? '未找到匹配的下载记录' : '暂无下载记录，在「搜索与下载」或「批量名单」导出弹幕后会记录在此'}
              </div>
            ) : (
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-900/60 text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="w-36 px-3.5 py-2 font-mono">时间</th>
                      <th className="py-2 pr-3">作品 / 文件名</th>
                      <th className="w-28 py-2 font-mono">格式</th>
                      <th className="w-32 py-2 font-mono">条数 / 大小</th>
                      <th className="w-24 py-2">状态</th>
                      <th className="w-12 py-2 pr-3 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {filteredDownloads.map((task) => (
                      <tr
                        key={task.id}
                        className="hover:bg-slate-50/70 dark:hover:bg-slate-900/30"
                      >
                        <td className="px-3.5 py-2.5 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {formatDateTime(task.createdAt)}
                        </td>
                        <td className="py-2.5 pr-3 min-w-0">
                          <div className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-md">
                            {task.title}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 truncate max-w-md">
                            {task.fileName}
                          </div>
                          {task.error && (
                            <div className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">
                              {task.error}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {task.format}
                        </td>
                        <td className="py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {task.count !== undefined ? `${task.count} 条` : '—'}
                          {task.sizeBytes !== undefined ? ` · ${formatFileSize(task.sizeBytes)}` : ''}
                        </td>
                        <td className="py-2.5 whitespace-nowrap">
                          {task.status === 'done' && (
                            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              已完成
                            </span>
                          )}
                          {task.status === 'downloading' && (
                            <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 font-medium">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              下载中
                            </span>
                          )}
                          {task.status === 'pending' && (
                            <span className="text-slate-500">等待中</span>
                          )}
                          {task.status === 'error' && (
                            <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-medium">
                              <AlertCircle className="w-3.5 h-3.5" />
                              失败
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 text-right">
                          <button
                            type="button"
                            onClick={() => onDeleteDownloadRecord(task.id)}
                            title="删除该条下载记录"
                            className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
};
