import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  FileUp,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
} from 'lucide-react';
import type {
  AppSettings,
  CleaningConfig,
  CleaningGenreSelection,
  CleaningRunReport,
  DanmuInspectionPayload,
} from '../types/danmu';
import {
  formatSeconds,
  IPTV_DANMU_RAW_FORMAT,
  parseDanmuText,
  sanitizeFileName,
  triggerBrowserDownload,
} from '../lib/danmuFormats';
import {
  clearCleaningCheckpoint,
  exportEventMappingCsv,
  GENRE_PROFILES,
  hasCleaningCheckpoint,
  runDanmakuCleaningPipeline,
} from '../lib/danmuCleaner';
import type { CleaningProgressUpdate } from '../lib/danmuCleaner';
import {
  auditCategoryLabel,
  clusteringMethodText,
  generateCleaningAuditHtml,
} from '../lib/cleaningReport';

interface CleanerViewProps {
  sourcePayload: DanmuInspectionPayload | null;
  initialReport?: CleaningRunReport | null;
  autoStartNonce?: number;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onLoadSourcePayload: (payload: DanmuInspectionPayload) => void;
  onReportCompleted?: (report: CleaningRunReport) => void;
  onInspectCleaned: (payload: DanmuInspectionPayload) => void;
  onOpenSettings: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

const PIPELINE_STAGES: Array<{ id: 0 | 1 | 2 | 3 | 4 | 5; name: string }> = [
  { id: 0, name: '段 0 · 第一步预清理（点赞/复读/表情码）' },
  { id: 1, name: '段 1 · 合规过滤（平台词/IPTV）与去重' },
  { id: 2, name: '段 2 · AI 研判策略与防切残实体白名单' },
  { id: 3, name: '段 3 · 纯规则 A/B/C 分流' },
  { id: 4, name: '段 4 · AI 原创改写与五道机审闸' },
  { id: 5, name: '段 5 · IPTV 3 轨时间轴回注' },
];

type ResultTab = 'report' | 'events' | 'audit' | 'comments';

export const CleanerView: React.FC<CleanerViewProps> = ({
  sourcePayload,
  initialReport = null,
  autoStartNonce = 0,
  settings,
  onUpdateSettings,
  onLoadSourcePayload,
  onReportCompleted,
  onInspectCleaned,
  onOpenSettings,
  onNotify,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastAutoStartRef = useRef<number>(0);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<CleaningProgressUpdate | null>(null);
  const [report, setReport] = useState<CleaningRunReport | null>(initialReport);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showTuning, setShowTuning] = useState(false);

  // Result view state
  const [resultTab, setResultTab] = useState<ResultTab>('report');
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'ai' | 'template' | 'original'>('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'A' | 'B' | 'C'>('all');
  const [auditFilter, setAuditFilter] = useState<
    'all' | 'preclean' | 'platform_term' | 'iptv_noncompliant' | 'stage4_gate'
  >('all');

  const { aiConfig, cleaningConfig } = settings;

  const patchCleaning = (patch: Partial<CleaningConfig>) => {
    onUpdateSettings({
      cleaningConfig: {
        ...cleaningConfig,
        ...patch,
      },
    });
  };

  const checkpointExists = useMemo(() => {
    if (!sourcePayload || sourcePayload.items.length === 0) return false;
    return hasCleaningCheckpoint(
      sourcePayload.iptvMeta?.title || sourcePayload.title,
      sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集',
      sourcePayload.items,
      cleaningConfig.genre,
      aiConfig.mode === 'rules-only' ? 'rules-only' : aiConfig.model
    );
  }, [sourcePayload, cleaningConfig.genre, aiConfig.mode, aiConfig.model, running]);

  useEffect(() => {
    setErrorMsg(null);
    if (initialReport) {
      setReport(initialReport);
      setResultTab('report');
    }
  }, [initialReport]);

  useEffect(() => {
    setErrorMsg(null);
    // Clear previous run report when a brand-new episode is imported so user tunes params fresh
    if (sourcePayload && (!initialReport || initialReport.title !== (sourcePayload.iptvMeta?.title || sourcePayload.title))) {
      setReport(null);
    }
  }, [sourcePayload, initialReport]);

  const handleOpenLocalFile = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    setErrorMsg(null);
    const text = await file.text();
    const parsed = parseDanmuText(text);
    if (parsed.validationError) {
      setErrorMsg(parsed.validationError);
      onNotify(parsed.validationError, 'error');
      return;
    }
    if (parsed.items.length === 0) {
      const msg = '未能从文件中解析出有效弹幕（支持 iptv-danmu-raw/v1、XML、JSON）';
      setErrorMsg(msg);
      onNotify(msg, 'error');
      return;
    }
    const isIptv = Boolean(parsed.iptvMeta);
    onLoadSourcePayload({
      title: parsed.iptvMeta?.title || file.name.replace(/\.[^/.]+$/, ''),
      subtitle: parsed.iptvMeta?.episode || '第1集',
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      keyword: parsed.iptvMeta?.keyword,
      videoDuration: parsed.videoDuration,
      rawText: text,
      rawFormat: isIptv ? 'iptv-raw-v1' : file.name.endsWith('.xml') ? 'xml' : 'json',
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
    });
    setReport(null);
    onNotify(`已导入待清洗弹幕 ${file.name}（${parsed.items.length} 条），请确认参数后开始`, 'success');
  };

  const handleLoadSampleFile = async () => {
    setErrorMsg(null);
    try {
      const res = await fetch('/assets/aistudio/_____2026________1__clean_2422c5fb.json');
      if (!res.ok) throw new Error('示例弹幕文件不可用');
      const text = await res.text();
      const parsed = parseDanmuText(text);
      if (parsed.validationError || parsed.items.length === 0) {
        throw new Error(parsed.validationError || '示例文件解析为空');
      }
      onLoadSourcePayload({
        title: parsed.iptvMeta?.title || '兰香如故(2026)',
        subtitle: parsed.iptvMeta?.episode || '兰香如故 第1集',
        sourceLabel: parsed.iptvMeta?.source,
        animeId: parsed.iptvMeta?.anime_id,
        commentId: parsed.iptvMeta?.episode_id,
        keyword: parsed.iptvMeta?.keyword,
        videoDuration: parsed.videoDuration,
        rawText: text,
        rawFormat: 'iptv-raw-v1',
        items: parsed.items,
        iptvMeta: parsed.iptvMeta,
      });
      setReport(null);
      onNotify(`已加载示例弹幕（${parsed.items.length} 条），请确认参数后开始清洗`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载示例失败';
      setErrorMsg(msg);
      onNotify(msg, 'error');
    }
  };

  const handleRunCleaning = async (resume: boolean) => {
    if (!sourcePayload || sourcePayload.items.length === 0) {
      onNotify('请先在「搜索与下载」点击下载并清洗，或导入本地弹幕文件', 'error');
      return;
    }

    const title = sourcePayload.iptvMeta?.title || sourcePayload.title || '未命名作品';
    const episode = sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集';

    if (!resume) {
      clearCleaningCheckpoint(
        title,
        episode,
        sourcePayload.items,
        cleaningConfig.genre,
        aiConfig.mode === 'rules-only' ? 'rules-only' : aiConfig.model
      );
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setErrorMsg(null);
    setProgress({
      stage: 0,
      stageLabel: '段 0 · 初始化',
      percent: 2,
      detail: '准备启动 14 道工序合规清洗与 AI 改写引擎…',
    });

    try {
      const result = await runDanmakuCleaningPipeline({
        title,
        episode,
        source: sourcePayload.iptvMeta?.source || sourcePayload.sourceLabel,
        animeId: sourcePayload.iptvMeta?.anime_id ?? sourcePayload.animeId,
        episodeId: sourcePayload.iptvMeta?.episode_id ?? sourcePayload.commentId,
        keyword: sourcePayload.iptvMeta?.keyword ?? sourcePayload.keyword,
        videoDuration: sourcePayload.videoDuration,
        items: sourcePayload.items,
        aiConfig,
        cleaningConfig,
        iptvConfig: settings.iptvConfig,
        resumeFromCheckpoint: resume,
        signal: controller.signal,
        onProgress: (u) => setProgress(u),
      });
      setReport(result);
      setResultTab('report');
      onReportCompleted?.(result);
      onNotify(
        `清洗完成：${result.stage0InputCount} → ${result.outputItems.length} 条（${result.actualPerMinute} 条/分，消耗 ${result.usage.totalTokens.toLocaleString()} Tokens），已写入处理记录`,
        'success'
      );
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        onNotify('已中止清洗，已完成批次已保存在本地断点中', 'info');
      } else {
        const msg = err instanceof Error ? err.message : '弹幕清洗执行失败';
        setErrorMsg(msg);
        onNotify(msg, 'error');
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  // Optional auto-start only if explicitly triggered (SearchView passes false so user can tune params first)
  useEffect(() => {
    if (
      autoStartNonce > 0 &&
      autoStartNonce !== lastAutoStartRef.current &&
      sourcePayload &&
      sourcePayload.items.length > 0 &&
      !running
    ) {
      lastAutoStartRef.current = autoStartNonce;
      setReport(null);
      void handleRunCleaning(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartNonce, sourcePayload]);

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const handleExportHtmlReport = () => {
    if (!report) return;
    const stem = sanitizeFileName(`${report.title}_${report.episode}_弹幕清洗审核报告`);
    const html = generateCleaningAuditHtml(report);
    triggerBrowserDownload(html, `${stem}.html`, 'text/html;charset=utf-8');
    onNotify(`已下载可视化审核报告：${stem}.html（浏览器打开可查看及打印 PDF）`, 'success');
  };

  const handleExportIptvJson = () => {
    if (!report) return;
    const stem = sanitizeFileName(`${report.title}_${report.episode}_cleaned`);
    triggerBrowserDownload(
      report.outputIptvJson,
      `${stem}.json`,
      'application/json;charset=utf-8'
    );
    onNotify(`已导出 ${IPTV_DANMU_RAW_FORMAT} 成片：${stem}.json`, 'success');
  };

  const handleExportMappingCsv = () => {
    if (!report) return;
    const stem = sanitizeFileName(`${report.title}_${report.episode}_弹幕与审核明细`);
    const csv = exportEventMappingCsv(report);
    triggerBrowserDownload(csv, `${stem}.csv`, 'text/csv;charset=utf-8');
    onNotify(`已导出弹幕列表 CSV：${stem}.csv`, 'success');
  };

  const handleSendToInspector = () => {
    if (!report) return;
    const parsed = parseDanmuText(report.outputIptvJson);
    onInspectCleaned({
      title: report.title,
      subtitle: `${report.episode}（已清洗成片）`,
      sourceLabel: parsed.iptvMeta?.source,
      animeId: parsed.iptvMeta?.anime_id,
      commentId: parsed.iptvMeta?.episode_id,
      videoDuration: sourcePayload?.videoDuration || report.episodeDurationSec,
      rawText: report.outputIptvJson,
      rawFormat: 'iptv-raw-v1',
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
    });
    onNotify('已送入「预览与转换」（IPTV 顶部 3 轨道模式）', 'info');
  };

  const filteredComments = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.finalComments.filter((c) => {
      if (sourceFilter !== 'all' && c.source !== sourceFilter) return false;
      if (
        q &&
        !c.text.toLowerCase().includes(q) &&
        !c.eventSummary.toLowerCase().includes(q) &&
        !c.momentId.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [report, searchQuery, sourceFilter]);

  const filteredMoments = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.moments.filter((m) => {
      if (tierFilter !== 'all' && m.tier !== tierFilter) return false;
      if (
        q &&
        !m.representativeText.toLowerCase().includes(q) &&
        !(m.eventCard?.event || '').toLowerCase().includes(q) &&
        !m.lockedEntities.some((e) => e.toLowerCase().includes(q))
      ) {
        return false;
      }
      return true;
    });
  }, [report, searchQuery, tierFilter]);

  const filteredAuditLogs = useMemo(() => {
    if (!report) return [];
    const q = searchQuery.trim().toLowerCase();
    return report.complianceAuditLogs.filter((log) => {
      if (auditFilter === 'stage4_gate' && log.stage !== 'stage4_gate') return false;
      if (auditFilter === 'preclean' && log.stage !== 'stage1_like_strip') return false;
      if (
        auditFilter !== 'all' &&
        auditFilter !== 'stage4_gate' &&
        auditFilter !== 'preclean' &&
        log.category !== auditFilter
      ) {
        return false;
      }
      if (
        q &&
        !log.originalText.toLowerCase().includes(q) &&
        !(log.cleanedText || '').toLowerCase().includes(q) &&
        !log.reason.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [report, searchQuery, auditFilter]);

  const engineLabel =
    aiConfig.mode === 'rules-only'
      ? '纯规则 + 原创模板池（零成本离线）'
      : aiConfig.mode === 'local'
        ? `本机模型 · ${aiConfig.model || '未填模型'}`
        : `云端 API · ${aiConfig.model || '未填模型'}`;

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Action Bar */}
      <div className="px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            {sourcePayload
              ? `${sourcePayload.iptvMeta?.title || sourcePayload.title} · ${sourcePayload.iptvMeta?.episode || sourcePayload.subtitle || '第1集'}`
              : '全自动弹幕清洗与 IPTV 合规改写引擎'}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums truncate">
            {sourcePayload ? (
              <>
                待清洗 {sourcePayload.items.length} 条 · 目标密度 {cleaningConfig.targetPerMinute} 条/分 · 引擎：{engineLabel}
                {' · '}
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  切换模型 / API
                </button>
              </>
            ) : (
              '在「搜索与下载」点击下载并清洗即可导入此处，调整密度与规则后开始清洗并生成审核报告'
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.xml,.txt"
            onChange={(e) => {
              void handleOpenLocalFile(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={running}
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <FileUp className="w-3.5 h-3.5" />
            导入本地弹幕
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5" />
            模型配置
          </button>

          {running ? (
            <button
              type="button"
              onClick={handleStop}
              className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5" />
              中止并保存断点
            </button>
          ) : (
            <>
              {checkpointExists && (
                <button
                  type="button"
                  onClick={() => void handleRunCleaning(true)}
                  className="h-8 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  续跑断点
                </button>
              )}
              <button
                type="button"
                disabled={!sourcePayload || sourcePayload.items.length === 0}
                onClick={() => void handleRunCleaning(false)}
                className="h-8 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                {report ? '按新参数重新清洗' : '开始智能清洗'}
              </button>
            </>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="mx-6 mt-3 px-4 py-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg flex items-center gap-2 shrink-0">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
        {/* Left Control Rail: Always-Visible Density + Compliance Filters + Tunable Logic Details */}
        <aside className="lg:col-span-4 xl:col-span-3 p-4 bg-slate-50/50 dark:bg-[#0D131F] overflow-y-auto space-y-4">
          {/* 1. Target Density (Always Editable, Default 70/min) */}
          <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <label className="font-semibold text-slate-900 dark:text-slate-100">
                目标弹幕密度（条/分钟）
              </label>
              <span className="text-[11px] font-mono text-blue-600 dark:text-blue-400">
                优先按指定生效
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={5}
                max={200}
                disabled={running}
                value={cleaningConfig.targetPerMinute}
                onChange={(e) =>
                  patchCleaning({
                    targetPerMinute: Math.max(
                      5,
                      Math.min(200, Number(e.target.value) || 70)
                    ),
                  })
                }
                className="w-20 h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
              <div className="flex items-center gap-1 flex-1">
                {[30, 50, 70, 100].map((val) => {
                  const active = cleaningConfig.targetPerMinute === val;
                  return (
                    <button
                      key={val}
                      type="button"
                      disabled={running}
                      onClick={() => patchCleaning({ targetPerMinute: val })}
                      className={`flex-1 h-8 text-[11px] font-mono tabular-nums rounded-md border transition-colors cursor-pointer disabled:opacity-50 ${
                        active
                          ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {val}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
              默认 70 条/分钟，不由 AI 自动修改；清洗结果严格按此处设定控制密度。
            </p>
          </div>

          {/* 2. IPTV & Platform Compliance Cleaning Switches */}
          <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              合规清洗规则（实时生效）
            </div>
            <div className="space-y-2 text-slate-700 dark:text-slate-300">
              <div className="flex items-start gap-2 text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>
                  第一步强制剥离：点赞数（♡/👍/赞）、复读计数（x4/×22）、平台方括号表情码（[打call了]等）
                </span>
              </div>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={running}
                  checked={cleaningConfig.filterPlatformTerms !== false}
                  onChange={(e) => patchCleaning({ filterPlatformTerms: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>剔除平台特征词（一键三连/关注/追番/VIP/打卡等）</span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={running}
                  checked={cleaningConfig.filterIptvNonCompliant !== false}
                  onChange={(e) => patchCleaning({ filterIptvNonCompliant: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>剔除大屏 IPTV 不合规词（低俗/引战/广告/倍速/进度条等）</span>
              </label>
            </div>
            <div>
              <label className="block text-[11px] text-slate-500 mb-1">
                自定义屏蔽词（逗号或空格分隔）
              </label>
              <input
                type="text"
                disabled={running}
                value={cleaningConfig.customBlockwordsText || ''}
                onChange={(e) => patchCleaning({ customBlockwordsText: e.target.value })}
                placeholder="例如：剧透, 原著党, 跳过, 弹幕护体"
                className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          {/* 3. AI Auto-Strategy + Intuitive Cleaning Logic Detail Tuning */}
          <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={running}
                checked={cleaningConfig.autoDetectStrategy}
                onChange={(e) =>
                  patchCleaning({
                    autoDetectStrategy: e.target.checked,
                    genre: e.target.checked ? 'auto' : cleaningConfig.genre,
                  })
                }
                className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  AI 自动研判题材与专有名词白名单
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                  无向量模型时自动调用当前 LLM 做语义窗口聚类。
                </p>
              </div>
            </label>

            <div className="border-t border-slate-100 dark:border-slate-800 pt-2">
              <button
                type="button"
                onClick={() => setShowTuning((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline py-0.5 cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  清洗与机审细节微调
                </span>
                {showTuning ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>

              {showTuning && (
                <div className="mt-3 space-y-3 text-xs">
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      题材档位覆盖
                    </label>
                    <div className="grid grid-cols-4 gap-1">
                      {(
                        [
                          ['auto', 'AI自动'],
                          ['anime', '动画'],
                          ['costume', '古装'],
                          ['modern', '现代'],
                        ] as Array<[CleaningGenreSelection, string]>
                      ).map(([g, label]) => {
                        const active = cleaningConfig.genre === g;
                        return (
                          <button
                            key={g}
                            type="button"
                            disabled={running}
                            onClick={() =>
                              patchCleaning({
                                genre: g,
                                autoDetectStrategy: g === 'auto',
                              })
                            }
                            className={`py-1 text-[11px] rounded border text-center cursor-pointer ${
                              active
                                ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                                : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                      <span>检查1 相似度上限（越低越强制原创）</span>
                      <span className="font-mono text-slate-800 dark:text-slate-200">
                        {(cleaningConfig.similarityMaxJaccard || 0.42).toFixed(2)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.25}
                      max={0.7}
                      step={0.03}
                      disabled={running}
                      value={cleaningConfig.similarityMaxJaccard || 0.42}
                      onChange={(e) =>
                        patchCleaning({ similarityMaxJaccard: Number(e.target.value) })
                      }
                      className="w-full accent-blue-600"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        单条最大字数
                      </label>
                      <input
                        type="number"
                        min={12}
                        max={60}
                        disabled={running}
                        value={cleaningConfig.maxTextLength || 26}
                        onChange={(e) =>
                          patchCleaning({
                            maxTextLength: Math.max(
                              12,
                              Math.min(60, Number(e.target.value) || 26)
                            ),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 mb-1">
                        滑窗秒数（0=自动）
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={45}
                        disabled={running}
                        value={cleaningConfig.windowSecOverride || 0}
                        onChange={(e) =>
                          patchCleaning({
                            windowSecOverride: Math.max(
                              0,
                              Math.min(45, Number(e.target.value) || 0)
                            ),
                          })
                        }
                        className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      补充 AI 改写风格指令（可选）
                    </label>
                    <input
                      type="text"
                      disabled={running}
                      value={cleaningConfig.customStylePrompt || ''}
                      onChange={(e) => patchCleaning({ customStylePrompt: e.target.value })}
                      placeholder="例如：多一点轻松可爱吐槽，口语更简短"
                      className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      额外补充专有名词白名单（自动与 AI 合并）
                    </label>
                    <input
                      type="text"
                      disabled={running}
                      value={cleaningConfig.customEntitiesText}
                      onChange={(e) => patchCleaning({ customEntitiesText: e.target.value })}
                      placeholder="例如：罗小黑, 无限, 哪吒, 会馆"
                      className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      LLM 打包粒度（组/批）
                    </label>
                    <input
                      type="number"
                      min={2}
                      max={14}
                      disabled={running}
                      value={cleaningConfig.batchSize}
                      onChange={(e) =>
                        patchCleaning({
                          batchSize: Math.max(2, Math.min(14, Number(e.target.value) || 8)),
                        })
                      }
                      className="w-full h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>

                  <div className="space-y-1.5 text-slate-700 dark:text-slate-300 pt-1">
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.enableFeedbackRewrite}
                        onChange={(e) =>
                          patchCleaning({ enableFeedbackRewrite: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>事件存活不足目标数时携带避坑清单 AI 反馈重写</span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.enforceIptv3TrackSpacing}
                        onChange={(e) =>
                          patchCleaning({ enforceIptv3TrackSpacing: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span>按 IPTV 顶部 3 轨道入屏间距自动错峰回注</span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={running}
                        checked={cleaningConfig.allowOriginalFallback}
                        onChange={(e) =>
                          patchCleaning({ allowOriginalFallback: e.target.checked })
                        }
                        className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      <span className="text-slate-500 dark:text-slate-400">
                        允许原句保底（默认关闭，开启 AI 时全量由 AI 原创重写）
                      </span>
                    </label>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 4. Pipeline Progress Stepper */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                流水线执行状态
              </span>
              <span className="font-mono tabular-nums text-slate-500">
                {progress ? `${progress.percent}%` : report ? '100%' : '待命'}
              </span>
            </div>
            <div className="h-1.5 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-600 transition-all duration-300"
                style={{
                  width: `${progress ? progress.percent : report ? 100 : 0}%`,
                }}
              />
            </div>
            {progress && (
              <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                {progress.detail}
              </p>
            )}
            <ol className="space-y-1 text-xs">
              {PIPELINE_STAGES.map((st) => {
                const currentStage = progress?.stage ?? (report ? 5 : -1);
                const isDone =
                  Boolean(report && !running) || (running && currentStage > st.id);
                const isCurrent = running && currentStage === st.id;
                return (
                  <li
                    key={st.id}
                    className={`flex items-center gap-2 py-0.5 ${
                      isCurrent
                        ? 'text-blue-700 dark:text-blue-300 font-medium'
                        : isDone
                          ? 'text-slate-800 dark:text-slate-200'
                          : 'text-slate-400 dark:text-slate-500'
                    }`}
                  >
                    {isCurrent ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : isDone ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : (
                      <span className="w-3.5 h-3.5 inline-flex items-center justify-center font-mono text-[10px]">
                        {st.id}
                      </span>
                    )}
                    <span className="truncate">{st.name}</span>
                  </li>
                );
              })}
            </ol>
          </div>

          {/* 5. Token Consumption Summary Card (Always visible after run) */}
          {report && (
            <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  本次 Token 消耗统计
                </span>
                <span className="font-mono text-[11px] text-blue-600 dark:text-blue-400">
                  ¥{report.usage.estimatedCostYuan.toFixed(4)}
                </span>
              </div>
              <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                {(
                  report.usage.totalTokens ??
                  report.usage.promptTokens +
                    report.usage.completionTokens +
                    report.usage.embeddingTokens
                ).toLocaleString()}{' '}
                <span className="text-[11px] font-normal text-slate-500">Tokens</span>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400 pt-1 border-t border-slate-100 dark:border-slate-800">
                <div>输入：{report.usage.promptTokens.toLocaleString()}</div>
                <div>输出：{report.usage.completionTokens.toLocaleString()}</div>
                <div>缓存：{report.usage.cachedTokens.toLocaleString()} ({report.usage.cacheHitRate}%)</div>
                <div>请求：{report.usage.llmRequests} 次</div>
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                模型：{report.usage.modelName || aiConfig.model}
              </div>
            </div>
          )}
        </aside>

        {/* Right Workspace: Empty/Ready or Visual Audit Report + Tables */}
        <div className="lg:col-span-8 xl:col-span-9 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
          {!report ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void handleOpenLocalFile(e.dataTransfer.files);
              }}
              className="flex-1 flex items-center justify-center p-8"
            >
              <div className="max-w-lg w-full p-8 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-slate-50/40 dark:bg-slate-900/30 text-center space-y-4">
                {running ? (
                  <Loader2 className="w-7 h-7 text-blue-600 dark:text-blue-400 mx-auto animate-spin" />
                ) : (
                  <Sparkles className="w-7 h-7 text-blue-600 dark:text-blue-400 mx-auto" />
                )}
                <div className="space-y-1.5">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {running
                      ? progress?.stageLabel || '正在执行 14 道工序智能清洗…'
                      : sourcePayload
                        ? `已导入 ${sourcePayload.items.length} 条待清洗弹幕 — 请确认左侧参数后开始`
                        : '从「搜索与下载」点击下载并清洗，或拖入本地弹幕'}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    {running
                      ? progress?.detail || 'AI 正在分析题材、专有名词白名单并执行合规清洗与改写…'
                      : sourcePayload
                        ? `当前目标密度 ${cleaningConfig.targetPerMinute} 条/分，已开启点赞剥离、平台特征词过滤与 IPTV 大屏合规检查。调整完左侧参数后点击下方按钮开始。`
                        : `当前引擎「${engineLabel}」。清洗完成后将在本页展示 14 道工序可视化审核报告，并支持一键下载 HTML 报告、CSV 明细与 IPTV JSON。`}
                  </p>
                </div>

                {!running && (
                  <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                    {sourcePayload ? (
                      <button
                        type="button"
                        onClick={() => void handleRunCleaning(false)}
                        className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5" />
                        确认参数并开始清洗
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <FileUp className="w-3.5 h-3.5" />
                          选择本地弹幕文件
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleLoadSampleFile()}
                          className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                        >
                          加载《兰香如故》示例（1922 条）
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* Result Navigation & Download Toolbar */}
              <div className="px-5 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2.5 shrink-0 bg-slate-50/40 dark:bg-[#0D131F]">
                <div className="inline-flex items-center p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-md text-xs flex-wrap">
                  {(
                    [
                      ['report', '审核报告'],
                      ['events', `观影事件 (${report.moments.length})`],
                      ['audit', `审核明细 (${report.complianceAuditLogs.length})`],
                      ['comments', `弹幕列表 (${report.finalComments.length})`],
                    ] as Array<[ResultTab, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setResultTab(id)}
                      className={`px-2.5 py-1 rounded transition-colors cursor-pointer ${
                        resultTab === id
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Export & Next-Step Actions */}
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  <button
                    type="button"
                    onClick={handleExportHtmlReport}
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-orange-600 dark:text-orange-400" />
                    下载审核报告 (HTML)
                  </button>
                  <button
                    type="button"
                    onClick={handleExportMappingCsv}
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    弹幕列表 CSV
                  </button>
                  <button
                    type="button"
                    onClick={handleExportIptvJson}
                    className="h-8 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    IPTV JSON
                  </button>
                  <button
                    type="button"
                    onClick={handleSendToInspector}
                    className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    下一步：预览与转换
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Search / Filter Bar for Table Tabs */}
              {resultTab !== 'report' && (
                <div className="px-5 py-2 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-2.5 shrink-0">
                  <div className="relative w-56">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索文案、事件、实体或原因…"
                      className="w-full h-8 pl-8 pr-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {resultTab === 'comments' && (
                    <select
                      value={sourceFilter}
                      onChange={(e) =>
                        setSourceFilter(
                          e.target.value as 'all' | 'ai' | 'template' | 'original'
                        )
                      }
                      className="h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value="all">全部来源 ({report.finalComments.length})</option>
                      <option value="ai">仅 AI 原创 ({report.sourceBreakdown.ai})</option>
                      <option value="template">仅模板池 ({report.sourceBreakdown.template})</option>
                      <option value="original">仅原句保底 ({report.sourceBreakdown.original})</option>
                    </select>
                  )}

                  {resultTab === 'events' && (
                    <select
                      value={tierFilter}
                      onChange={(e) =>
                        setTierFilter(e.target.value as 'all' | 'A' | 'B' | 'C')
                      }
                      className="h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value="all">全部分级 ({report.moments.length})</option>
                      <option value="A">A 级 ({report.tierACount})</option>
                      <option value="B">B 级 ({report.tierBCount})</option>
                      <option value="C">C 级 ({report.tierCCount})</option>
                    </select>
                  )}

                  {resultTab === 'audit' && (
                    <select
                      value={auditFilter}
                      onChange={(e) =>
                        setAuditFilter(
                          e.target.value as
                            | 'all'
                            | 'preclean'
                            | 'platform_term'
                            | 'iptv_noncompliant'
                            | 'stage4_gate'
                        )
                      }
                      className="h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    >
                      <option value="all">全部审核明细 ({report.complianceAuditLogs.length})</option>
                      <option value="preclean">
                        第一步符号预清理 ({report.stepStats.s01PreCleanedSymbols ?? report.stepStats.s02LikeStripped})
                      </option>
                      <option value="platform_term">
                        平台特征词剔除 ({report.stepStats.s02PlatformRemoved})
                      </option>
                      <option value="iptv_noncompliant">
                        IPTV 大屏不合规 ({report.stepStats.s02IptvNonCompliantRemoved})
                      </option>
                      <option value="stage4_gate">
                        机审退回 ({report.stepStats.s12MachineRejected})
                      </option>
                    </select>
                  )}
                </div>
              )}

              {/* Tab Content Body */}
              <div className="flex-1 overflow-y-auto">
                {resultTab === 'report' && (
                  <div className="p-5 space-y-6">
                    {/* A. 14-Step Processing Overview (Modeled after Reference Screenshot 1) */}
                    <section className="space-y-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-orange-500 inline-block" />
                          处理流程：从原始弹幕到上屏的 14 道工序
                        </h3>
                        <span className="text-[11px] font-mono text-slate-500">
                          题材：{GENRE_PROFILES[report.strategyAnalysis.resolvedGenre].label} · 滑窗 {report.strategyAnalysis.windowSec}s · {clusteringMethodText(report.usage.clusteringMethod)} · 耗时 {(report.elapsedMs / 1000).toFixed(1)}s
                        </span>
                      </div>

                      <div className="space-y-2 text-xs">
                        {/* Row 1: 清洗去重 (01-04) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-slate-900 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第一步 清洗去重</div>
                            <div className="text-[11px] text-slate-300">4 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-2 lg:grid-cols-4 gap-2">
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">01</span>归一化与预清理
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                {report.stepStats.s01Normalized} 条 · 预清理{' '}
                                {report.stepStats.s01PreCleanedSymbols ?? report.stepStats.s02LikeStripped}
                              </div>
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">02</span>规则过滤
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                剔除 {report.stepStats.s02NoiseFiltered}（平台 {report.stepStats.s02PlatformRemoved} / 不合规 {report.stepStats.s02IptvNonCompliantRemoved}）
                              </div>
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">03</span>精确去重
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                {report.stepStats.s01Normalized - report.stepStats.s02NoiseFiltered} → {report.stepStats.s03AfterExactDedup} 组
                              </div>
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 bg-white dark:bg-slate-900/50">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">04</span>近似去重
                              </div>
                              <div className="text-[11px] text-slate-500 font-mono mt-1">
                                {report.stepStats.s03AfterExactDedup} → {report.stepStats.s04AfterNearDedup} 组
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Row 2: 归类整理 (05-09) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-blue-600 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第二步 归类整理</div>
                            <div className="text-[11px] text-blue-100">5 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-2 lg:grid-cols-5 gap-2">
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">05</span>专有名词
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                锁定 {report.stepStats.s05LockedEntityCount} 个实体
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">06</span>语义编码
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {report.stepStats.s06EncodedCount} 单元
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">07</span>语义聚类
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                归成 {report.stepStats.s07SemanticGroups} 组
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">08</span>按时间聚类
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                → {report.stepStats.s08TimeMoments} 个瞬间
                              </div>
                            </div>
                            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/60 dark:bg-blue-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-blue-600 mr-1 font-mono">09</span>合并重复
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                → {report.stepStats.s09MergedEvents} 个事件
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Row 3: AI 写作 (10-11) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-orange-600 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第三步 AI 写作</div>
                            <div className="text-[11px] text-orange-100">2 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <div className="rounded-lg border border-orange-200 dark:border-orange-900/60 bg-orange-50/60 dark:bg-orange-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-orange-600 mr-1 font-mono">10</span>意图结构化
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                覆盖 {report.stepStats.s10IntentEvents} 事件（A级 {report.tierACount} · B级 {report.tierBCount} · C级 {report.tierCCount}）
                              </div>
                            </div>
                            <div className="rounded-lg border border-orange-200 dark:border-orange-900/60 bg-orange-50/60 dark:bg-orange-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-orange-600 mr-1 font-mono">11</span>AI 原创生成
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {report.stepStats.s09MergedEvents} 事件 → {report.stepStats.s11AiRawGenerated} 条候选 · {(report.usage.totalTokens ?? report.usage.promptTokens + report.usage.completionTokens + report.usage.embeddingTokens).toLocaleString()} Tokens
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Row 4: 检查把关 (12-14) */}
                        <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                          <div className="md:col-span-2 rounded-lg bg-emerald-600 text-white px-3 py-2.5 flex flex-col justify-center">
                            <div className="font-semibold">第四步 检查把关</div>
                            <div className="text-[11px] text-emerald-100">3 阶段</div>
                          </div>
                          <div className="md:col-span-10 grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-emerald-600 mr-1 font-mono">12</span>机器检查
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                通过 {report.stepStats.s12MachinePassed} · 退回 {report.stepStats.s12MachineRejected}
                              </div>
                            </div>
                            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-emerald-600 mr-1 font-mono">13</span>数量补足
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                为 {report.stepStats.s13ReplenishedGroups} 组补足 {report.stepStats.s13ReplenishedCount} 条
                              </div>
                            </div>
                            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                <span className="text-emerald-600 mr-1 font-mono">14</span>排入时间轴
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono mt-1">
                                {report.stepStats.s14FinalOnScreen} 条上屏（{report.actualPerMinute} 条/分）
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* B. Before / After & Compliance Summary */}
                    <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">处理前后条数对比</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          {report.stage0InputCount} →{' '}
                          <span className="text-blue-600 dark:text-blue-400">
                            {report.finalComments.length}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          指定 {report.strategyAnalysis.recommendedDensity} 条/分 · 实出 {report.actualPerMinute} 条/分
                        </div>
                      </div>

                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">第一步预清理（赞/复读/表情码）</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          {report.stepStats.s01PreCleanedSymbols ?? report.stepStats.s02LikeStripped} 条
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          赞 {report.stepStats.s01LikeStripped ?? report.stepStats.s02LikeStripped} · 复读 {report.stepStats.s01RepeatStripped ?? 0} · 表情码 {report.stepStats.s01StickerStripped ?? 0}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">平台特征词与大屏 IPTV 合规拦截</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          平台 {report.stepStats.s02PlatformRemoved} · 不合规 {report.stepStats.s02IptvNonCompliantRemoved}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          其他噪声 {report.stepStats.s02SpamRemoved} 条
                        </div>
                      </div>

                      <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                        <div className="text-[11px] text-slate-500">成片来源构成</div>
                        <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                          AI {report.sourceBreakdown.ai} · 模板 {report.sourceBreakdown.template}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          原句保底 {report.sourceBreakdown.original} · LLM {report.usage.llmRequests} 次
                        </div>
                      </div>
                    </section>

                    {/* B2. Token Consumption & Model Cost Statistics */}
                    <section className="space-y-2.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-blue-600 inline-block" />
                          Token 消耗与模型成本统计
                        </h3>
                        <span className="text-[11px] font-mono text-slate-500">
                          模型：{report.usage.modelName || engineLabel} · LLM 调用 {report.usage.llmRequests} 次
                          {report.usage.embeddingRequests > 0
                            ? ` · 向量调用 ${report.usage.embeddingRequests} 次`
                            : ''}
                          {report.usage.budgetTriggered ? ' · 已触发预算上限' : ''}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                        <div className="p-3.5 rounded-lg border border-blue-200/80 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">总 Token 消耗</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-blue-700 dark:text-blue-300">
                            {(
                              report.usage.totalTokens ??
                              report.usage.promptTokens +
                                report.usage.completionTokens +
                                report.usage.embeddingTokens
                            ).toLocaleString()}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            均值{' '}
                            {report.finalComments.length > 0
                              ? Math.round(
                                  (report.usage.totalTokens ??
                                    report.usage.promptTokens +
                                      report.usage.completionTokens +
                                      report.usage.embeddingTokens) /
                                    report.finalComments.length
                                )
                              : 0}{' '}
                            Tokens/条
                          </div>
                        </div>
                        <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50">
                          <div className="text-[11px] text-slate-500">输入 Token (Prompt)</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                            {report.usage.promptTokens.toLocaleString()}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            缓存命中 {report.usage.cachedTokens.toLocaleString()} ({report.usage.cacheHitRate}%)
                          </div>
                        </div>
                        <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50">
                          <div className="text-[11px] text-slate-500">输出 Token (Completion)</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                            {report.usage.completionTokens.toLocaleString()}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            向量 Token：{report.usage.embeddingTokens.toLocaleString()}
                          </div>
                        </div>
                        <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50">
                          <div className="text-[11px] text-slate-500">估算单集费用</div>
                          <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                            ¥{report.usage.estimatedCostYuan.toFixed(4)}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {report.usage.degradedToRules ? '含零成本规则/模板池段' : '按模型单价实时核算'}
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* C. 5 Machine Check Gate Cards (Modeled after Reference Screenshot 2) */}
                    <section className="space-y-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-blue-600 inline-block" />
                          机器检查把关明细（检查 1 ~ 检查 5）
                        </h3>
                        <button
                          type="button"
                          onClick={() => {
                            setAuditFilter('stage4_gate');
                            setResultTab('audit');
                          }}
                          className="text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          查看全部拦截回溯明细 →
                        </button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3 text-xs">
                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-blue-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-blue-600">检查 1</div>
                          <div className="font-bold text-slate-900 dark:text-white">和原句不能太像</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            新文案若只是换了几个词，直接判定不合格退回。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate1Similarity} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-blue-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-blue-600">检查 2</div>
                          <div className="font-bold text-slate-900 dark:text-white">意思不能太偏</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            情绪极性或语义偏离原意太远不合格，需贴合观众反应。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate2Drift} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-orange-500 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-orange-600">检查 3</div>
                          <div className="font-bold text-slate-900 dark:text-white">不能改变剧情含义</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            观众在猜测不能写成确定事实；提问不能写成肯定答案。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate3Assertion} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-blue-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-blue-600">检查 4</div>
                          <div className="font-bold text-slate-900 dark:text-white">不能有书面语</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            拦截「这一幕」「令人」「扣人心弦」书面腔与内部字段泄漏。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate4AiTone} 条
                          </div>
                        </div>

                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 border-t-4 border-t-emerald-600 p-3.5 bg-white dark:bg-slate-900/50 space-y-1.5">
                          <div className="text-[11px] font-bold text-emerald-600">检查 5</div>
                          <div className="font-bold text-slate-900 dark:text-white">实体与大屏合规</div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                            拦截跨窗角色幻觉、超长文本、平台词及大屏不合规内容。
                          </p>
                          <div className="pt-1 font-mono font-semibold text-slate-800 dark:text-slate-200">
                            本次退回：{report.gateStats.gate5EntityOrLen} 条
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* D. High-Frequency Proper Nouns */}
                    <section className="space-y-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-orange-500 inline-block" />
                          高频专有名词（共锁定 {report.entityStats.length} 个）
                        </h3>
                        <span className="text-[11px] text-slate-500">
                          {report.strategyAnalysis.genreReason}
                        </span>
                      </div>
                      {report.entityStats.length > 0 ? (
                        <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead className="bg-slate-50 dark:bg-slate-900/60 text-slate-500">
                              <tr>
                                <th className="w-14 px-3 py-2 font-mono">排名</th>
                                <th className="py-2 pr-3">专有名词 / 角色 / 道具</th>
                                <th className="w-28 py-2 font-mono">原文提及频次</th>
                                <th className="w-32 py-2 pr-3">锁定来源</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                              {report.entityStats.slice(0, 20).map((ent, idx) => (
                                <tr key={ent.name}>
                                  <td className="px-3 py-1.5 font-mono text-slate-400">
                                    {String(idx + 1).padStart(2, '0')}
                                  </td>
                                  <td className="py-1.5 pr-3 font-medium text-slate-900 dark:text-slate-100">
                                    {ent.name}
                                  </td>
                                  <td className="py-1.5 font-mono text-slate-700 dark:text-slate-300">
                                    {ent.count} 次
                                  </td>
                                  <td className="py-1.5 pr-3 text-slate-500">
                                    {ent.source === 'custom' ? (
                                      <span className="text-amber-700 dark:text-amber-400 font-medium">
                                        手动白名单
                                      </span>
                                    ) : ent.source === 'show' ? (
                                      <span className="text-indigo-600 dark:text-indigo-400 font-medium">
                                        剧集专名库
                                      </span>
                                    ) : ent.source === 'ai' ? (
                                      <span className="text-blue-600 dark:text-blue-400 font-medium">
                                        弹幕 AI 甄别
                                      </span>
                                    ) : (
                                      <span>规则高频提取</span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          {report.strategyAnalysis.rejectedCandidates &&
                            report.strategyAnalysis.rejectedCandidates.length > 0 && (
                              <div className="px-3 py-2 bg-slate-50/70 dark:bg-slate-900/40 border-t border-slate-100 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
                                已自动拦截的高频非专名短语：
                                <span className="font-mono text-slate-600 dark:text-slate-300">
                                  {report.strategyAnalysis.rejectedCandidates.slice(0, 14).join('、')}
                                </span>
                              </div>
                            )}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-500">本集未检测到高频专有名词。</p>
                      )}
                    </section>

                    {/* E. Before/After Sampling Preview */}
                    <section className="space-y-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <span className="w-1 h-4 rounded bg-emerald-600 inline-block" />
                          处理前后对照抽样（观影事件与原创弹幕）
                        </h3>
                        <button
                          type="button"
                          onClick={() => setResultTab('events')}
                          className="text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          查看全部 {report.moments.length} 个事件 →
                        </button>
                      </div>
                      <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead className="bg-slate-50 dark:bg-slate-900/60 text-slate-500">
                            <tr>
                              <th className="w-32 px-3 py-2">时间 / 事件</th>
                              <th className="w-5/12 py-2 pr-3">处理前 · 原始弹幕样本</th>
                              <th className="py-2 pr-3">处理后 · 原创上屏弹幕</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                            {report.moments
                              .filter((m) => m.generated.length > 0)
                              .slice(0, 10)
                              .map((m) => (
                                <tr key={m.id}>
                                  <td className="px-3 py-2.5 align-top">
                                    <div className="font-mono text-blue-600 dark:text-blue-400">
                                      {formatSeconds(m.minTime)}–{formatSeconds(m.maxTime)}
                                    </div>
                                    <div className="font-medium text-slate-800 dark:text-slate-200 mt-0.5">
                                      {m.eventCard?.event || m.representativeText}
                                    </div>
                                    <div className="text-[11px] text-slate-400 font-mono">
                                      {m.tier}级 · 热度{m.rawCount} · {m.eventCard?.emotion}
                                    </div>
                                  </td>
                                  <td className="py-2.5 pr-3 align-top text-slate-500 dark:text-slate-400 space-y-1">
                                    {m.sampleTexts.slice(0, 3).map((t, i) => (
                                      <div key={i}>• {t}</div>
                                    ))}
                                  </td>
                                  <td className="py-2.5 pr-3 align-top text-slate-900 dark:text-slate-100 space-y-1">
                                    {m.generated.slice(0, 4).map((g) => (
                                      <div key={g.id}>
                                        <span className="font-mono text-[10px] text-blue-600 dark:text-blue-400 mr-1.5">
                                          [{g.source === 'ai' ? 'AI' : g.source === 'template' ? '模板' : '原句'}]
                                        </span>
                                        {g.text}
                                      </div>
                                    ))}
                                  </td>
                                </tr>
                              ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  </div>
                )}

                {resultTab === 'events' && (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {filteredMoments.slice(0, 250).map((m) => (
                      <div key={m.id} className="px-5 py-3.5 space-y-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-mono tabular-nums">
                            <span className="font-semibold text-slate-900 dark:text-slate-100">
                              {m.id}
                            </span>
                            <span
                              className={
                                m.tier === 'A'
                                  ? 'text-blue-600 dark:text-blue-400 font-semibold'
                                  : 'text-slate-500'
                              }
                            >
                              {m.tier} 级
                            </span>
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-600 dark:text-slate-400">
                              {formatSeconds(m.minTime)}–{formatSeconds(m.maxTime)}
                            </span>
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-600 dark:text-slate-400">
                              热度 {m.rawCount}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-500">{m.tierReason}</span>
                        </div>

                        {m.eventCard && (
                          <div className="text-slate-800 dark:text-slate-200">
                            <span className="font-medium">事件卡：</span>
                            {m.eventCard.event}{' '}
                            <span className="text-slate-400 font-mono">
                              · {m.eventCard.emotion}(强度{m.eventCard.emotion_strength}) ·{' '}
                              {m.eventCard.target} · {m.eventCard.assertion}
                            </span>
                          </div>
                        )}

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-0.5">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
                            <div className="font-medium text-slate-600 dark:text-slate-300">
                              原始代表弹幕：
                            </div>
                            {m.sampleTexts.slice(0, 4).map((t, i) => (
                              <div key={i}>
                                {i + 1}. {t}
                              </div>
                            ))}
                          </div>
                          <div className="text-[11px] text-slate-700 dark:text-slate-300 space-y-0.5">
                            <div className="font-medium text-slate-800 dark:text-slate-200">
                              原创上屏弹幕（{m.generated.length} 条）：
                            </div>
                            {m.generated.length === 0 ? (
                              <div className="text-slate-400">（该低频瞬间已裁剪）</div>
                            ) : (
                              m.generated.map((g, i) => (
                                <div key={g.id}>
                                  {i + 1}. {g.text}{' '}
                                  <span className="text-slate-400 font-mono">
                                    [{g.source === 'ai' ? 'AI' : g.source === 'template' ? '模板' : '原句'}]
                                  </span>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {resultTab === 'audit' && (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="w-20 px-4 py-2 font-mono">时间</th>
                        <th className="w-36 py-2">审核分类</th>
                        <th className="py-2 pr-3">原文 / 候选文案</th>
                        <th className="w-64 py-2 pr-4">处置原因</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {filteredAuditLogs.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-slate-400">
                            当前筛选条件下无审核拦截记录
                          </td>
                        </tr>
                      ) : (
                        filteredAuditLogs.map((log) => (
                          <tr
                            key={log.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
                          >
                            <td className="px-4 py-2 font-mono tabular-nums text-slate-500 align-top">
                              {formatSeconds(log.time)}
                            </td>
                            <td className="py-2 align-top whitespace-nowrap">
                              <span
                                className={
                                  log.stage === 'stage1_like_strip'
                                    ? 'text-blue-600 dark:text-blue-400 font-medium'
                                    : log.stage === 'stage1_filter'
                                      ? 'text-red-600 dark:text-red-400 font-medium'
                                      : 'text-orange-600 dark:text-orange-400 font-medium'
                                }
                              >
                                {auditCategoryLabel(log.category)}
                              </span>
                            </td>
                            <td className="py-2 pr-3 align-top">
                              <div className="text-slate-900 dark:text-slate-100">
                                {log.originalText}
                              </div>
                              {log.cleanedText && (
                                <div className="text-[11px] text-emerald-600 dark:text-emerald-400 mt-0.5">
                                  → 剥离后：{log.cleanedText}
                                </div>
                              )}
                            </td>
                            <td className="py-2 pr-4 text-slate-500 dark:text-slate-400 align-top">
                              {log.reason}
                              {log.momentId && (
                                <span className="font-mono text-slate-400 ml-1">
                                  ({log.momentId})
                                </span>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                )}

                {resultTab === 'comments' && (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="w-20 px-4 py-2 font-mono">p[1]</th>
                        <th className="py-2 pr-3">清洗成片文案 (m)</th>
                        <th className="w-20 py-2">来源</th>
                        <th className="w-56 py-2 pr-4 hidden md:table-cell">
                          观影事件 · 情绪 · 断言
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                      {filteredComments.slice(0, 800).map((rec) => (
                        <tr
                          key={rec.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
                        >
                          <td className="px-4 py-2 font-mono tabular-nums text-blue-600 dark:text-blue-400 align-top">
                            {formatSeconds(rec.time)}
                          </td>
                          <td className="py-2 pr-3 text-slate-900 dark:text-slate-100 align-top">
                            {rec.text}
                          </td>
                          <td className="py-2 align-top whitespace-nowrap">
                            <span
                              className={
                                rec.source === 'ai'
                                  ? 'text-blue-600 dark:text-blue-400 font-medium'
                                  : rec.source === 'template'
                                    ? 'text-slate-600 dark:text-slate-400'
                                    : 'text-amber-600 dark:text-amber-400'
                              }
                            >
                              {rec.source === 'ai'
                                ? 'AI 原创'
                                : rec.source === 'template'
                                  ? '模板池'
                                  : '原句保底'}
                            </span>
                          </td>
                          <td className="py-2 pr-4 text-slate-500 dark:text-slate-400 hidden md:table-cell align-top">
                            <div className="truncate max-w-[230px]">{rec.eventSummary}</div>
                            <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                              {rec.emotion} · {rec.assertion} · {rec.momentId}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
