import React, { useState } from 'react';
import {
  Check,
  FileUp,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  CleaningGenreSelection,
  EpisodePromptPlaybook,
  VerifiedMediaContext,
} from '../types/danmu';
import { formatSeconds } from '../lib/danmuFormats';
import {
  GENRE_TAG_GROUPS,
  inferBucketFromGenreTags,
  normalizeGenreTag,
  PRESET_GENRE_TAGS,
} from '../lib/danmuCleaner';
import { formatYuanCost } from '../lib/aiUsageLedger';

interface MediaDossierWorkbenchProps {
  rawTitle: string;
  rawEpisode: string;
  itemCount: number;
  durationSec: number;
  targetPerMinute: number;
  dossier: VerifiedMediaContext;
  danmakuCandidates: Array<{ term: string; count: number }>;
  customGenreTags: string[];
  autoDraftEnabled: boolean;
  loadingMedia: boolean;
  draftingAi: boolean;
  canUseLlm: boolean;
  running: boolean;
  hasExistingReport: boolean;
  onChangeDossier: (updater: (prev: VerifiedMediaContext) => VerifiedMediaContext) => void;
  onAddCustomGenreTags: (tags: string[]) => void;
  onToggleAutoDraft: (enabled: boolean) => void;
  onRelookup: (customTitle: string) => void;
  onDraftWithAi: () => void;
  onResetDossier: () => void;
  onStartCleaning: () => void;
  onOpenLocalFile: () => void;
}

const GENRE_OPTIONS: Array<{ id: CleaningGenreSelection; label: string }> = [
  { id: 'auto', label: '自动判定' },
  { id: 'anime', label: '动画 / 番剧' },
  { id: 'costume', label: '古装 / 玄幻 / 仙侠' },
  { id: 'modern', label: '现代 / 都市 / 悬疑' },
];

const splitListInput = (raw: string): string[] =>
  Array.from(
    new Set(
      raw
        .split(/[,，、;；/\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );

export const MediaDossierWorkbench: React.FC<MediaDossierWorkbenchProps> = ({
  rawTitle,
  rawEpisode,
  itemCount,
  durationSec,
  targetPerMinute,
  dossier,
  danmakuCandidates,
  customGenreTags,
  autoDraftEnabled,
  loadingMedia,
  draftingAi,
  canUseLlm,
  running,
  hasExistingReport,
  onChangeDossier,
  onAddCustomGenreTags,
  onToggleAutoDraft,
  onRelookup,
  onDraftWithAi,
  onResetDossier,
  onStartCleaning,
  onOpenLocalFile,
}) => {
  const [searchInput, setSearchInput] = useState(
    dossier.profile.queryTitle || dossier.profile.matchedTitle || rawTitle
  );
  const [newKeyword, setNewKeyword] = useState('');
  const [newGenreInput, setNewGenreInput] = useState('');
  const [showAllGenrePool, setShowAllGenrePool] = useState(false);
  const [newTypoInput, setNewTypoInput] = useState('');
  const [newExemptionInput, setNewExemptionInput] = useState('');
  const [newNoiseTermInput, setNewNoiseTermInput] = useState('');
  const [newAliasGroupInput, setNewAliasGroupInput] = useState('');

  const playbook: EpisodePromptPlaybook = dossier.promptPlaybook || {
    toneGuidance: '',
    typoPairs: [],
    plotSafeExemptions: [],
    memeAndCrossoverNotes: '',
    episodeNoiseTerms: [],
    aliasGroups: [],
  };
  const playbookNoiseTerms = playbook.episodeNoiseTerms || [];
  const playbookAliasGroups = playbook.aliasGroups || [];

  const hasPlaybookContent = Boolean(
    playbook.toneGuidance.trim() ||
      playbook.memeAndCrossoverNotes.trim() ||
      playbook.typoPairs.length > 0 ||
      playbook.plotSafeExemptions.length > 0 ||
      playbookNoiseTerms.length > 0 ||
      playbookAliasGroups.length > 0
  );

  const updatePlaybook = (updater: (prev: EpisodePromptPlaybook) => EpisodePromptPlaybook) => {
    onChangeDossier((prev) => {
      const current: EpisodePromptPlaybook = prev.promptPlaybook || {
        toneGuidance: '',
        typoPairs: [],
        plotSafeExemptions: [],
        memeAndCrossoverNotes: '',
        episodeNoiseTerms: [],
        aliasGroups: [],
      };
      const next = updater(current);
      const nextNoise = next.episodeNoiseTerms || [];
      const nextAliases = next.aliasGroups || [];
      const isEmpty =
        !next.toneGuidance.trim() &&
        !next.memeAndCrossoverNotes.trim() &&
        next.typoPairs.length === 0 &&
        next.plotSafeExemptions.length === 0 &&
        nextNoise.length === 0 &&
        nextAliases.length === 0;
      return {
        ...prev,
        userModified: true,
        promptPlaybook: isEmpty ? undefined : next,
      };
    });
  };

  const handleAddTypoPairs = (raw: string) => {
    const entries = raw
      .split(/[,，、;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsed: Array<{ wrong: string; right: string }> = [];
    for (const entry of entries) {
      const m = entry.match(/^(.+?)\s*(?:->|=>|→|=|:|：)\s*(.+)$/);
      if (!m) continue;
      const wrong = m[1].trim();
      const right = m[2].trim();
      if (wrong.length >= 2 && right.length >= 2 && wrong !== right) {
        parsed.push({ wrong, right });
      }
    }
    if (parsed.length === 0) return;
    updatePlaybook((prev) => {
      const existing = new Set(prev.typoPairs.map((p) => p.wrong));
      const merged = [...prev.typoPairs];
      for (const p of parsed) {
        if (!existing.has(p.wrong)) {
          existing.add(p.wrong);
          merged.push(p);
        }
      }
      return { ...prev, typoPairs: merged.slice(0, 12) };
    });
    setNewTypoInput('');
  };

  const handleRemoveTypoPair = (wrong: string) => {
    updatePlaybook((prev) => ({
      ...prev,
      typoPairs: prev.typoPairs.filter((p) => p.wrong !== wrong),
    }));
  };

  const handleAddExemptions = (raw: string) => {
    const tokens = splitListInput(raw).filter((t) => t.length >= 2 && t.length <= 14);
    if (tokens.length === 0) return;
    updatePlaybook((prev) => ({
      ...prev,
      plotSafeExemptions: Array.from(new Set([...prev.plotSafeExemptions, ...tokens])).slice(0, 12),
    }));
    setNewExemptionInput('');
  };

  const handleRemoveExemption = (term: string) => {
    updatePlaybook((prev) => ({
      ...prev,
      plotSafeExemptions: prev.plotSafeExemptions.filter((t) => t !== term),
    }));
  };

  const handleAddNoiseTerms = (raw: string) => {
    const tokens = splitListInput(raw).filter((t) => Array.from(t).length >= 2 && Array.from(t).length <= 16);
    if (tokens.length === 0) return;
    updatePlaybook((prev) => ({
      ...prev,
      episodeNoiseTerms: Array.from(new Set([...(prev.episodeNoiseTerms || []), ...tokens])).slice(0, 12),
    }));
    setNewNoiseTermInput('');
  };

  const handleRemoveNoiseTerm = (term: string) => {
    updatePlaybook((prev) => {
      const next = (prev.episodeNoiseTerms || []).filter((t) => t !== term);
      return {
        ...prev,
        episodeNoiseTerms: next.length > 0 ? next : undefined,
      };
    });
  };

  const handleAddAliasGroup = (raw: string) => {
    const members = Array.from(
      new Set(
        raw
          .split(/[=＝/／,，、]+/)
          .map((s) => s.trim())
          .filter((s) => Array.from(s).length >= 2 && Array.from(s).length <= 14)
      )
    ).slice(0, 6);
    if (members.length < 2) return;
    updatePlaybook((prev) => ({
      ...prev,
      aliasGroups: [...(prev.aliasGroups || []), members].slice(0, 12),
    }));
    setNewAliasGroupInput('');
  };

  const handleRemoveAliasGroup = (idx: number) => {
    updatePlaybook((prev) => {
      const next = (prev.aliasGroups || []).filter((_, i) => i !== idx);
      return {
        ...prev,
        aliasGroups: next.length > 0 ? next : undefined,
      };
    });
  };

  // Keep search input synced when a brand-new media query arrives from import
  React.useEffect(() => {
    setSearchInput(dossier.profile.queryTitle || dossier.profile.matchedTitle || rawTitle);
  }, [rawTitle, dossier.profile.queryTitle]);

  const handleToggleGenreTag = (tag: string) => {
    const clean = normalizeGenreTag(tag);
    if (!clean) return;
    onChangeDossier((prev) => {
      const exists = prev.profile.genres.includes(clean);
      const nextGenres = exists
        ? prev.profile.genres.filter((g) => g !== clean)
        : Array.from(new Set([...prev.profile.genres, clean])).slice(0, 8);
      return {
        ...prev,
        userModified: true,
        profile: { ...prev.profile, genres: nextGenres },
      };
    });
  };

  const handleAddCustomGenre = (raw: string) => {
    const parsed = splitListInput(raw)
      .map((t) => normalizeGenreTag(t))
      .filter(Boolean);
    if (parsed.length === 0) return;
    const presetSet = new Set(PRESET_GENRE_TAGS);
    const brandNew = parsed.filter((t) => !presetSet.has(t));
    if (brandNew.length > 0) {
      onAddCustomGenreTags(brandNew);
    }
    onChangeDossier((prev) => {
      const nextGenres = Array.from(new Set([...prev.profile.genres, ...parsed])).slice(0, 8);
      return {
        ...prev,
        userModified: true,
        genreOverride:
          prev.genreOverride === 'auto' ? prev.genreOverride : inferBucketFromGenreTags(nextGenres),
        profile: { ...prev.profile, genres: nextGenres },
      };
    });
    setNewGenreInput('');
  };

  const handleAddKeywords = (raw: string) => {
    const tokens = raw
      .split(/[,，、;；\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 16);
    if (tokens.length === 0) return;
    onChangeDossier((prev) => ({
      ...prev,
      userModified: true,
      keywords: Array.from(new Set([...prev.keywords, ...tokens])).slice(0, 40),
    }));
    setNewKeyword('');
  };

  const handleRemoveKeyword = (kw: string) => {
    onChangeDossier((prev) => ({
      ...prev,
      userModified: true,
      keywords: prev.keywords.filter((k) => k !== kw),
    }));
  };

  const remainingCandidates = danmakuCandidates.filter(
    (c) => !dossier.keywords.includes(c.term)
  );

  const sourcesText =
    dossier.profile.sources.length > 0
      ? dossier.profile.sources.join(' · ')
      : '未命中公开词条（可手动补填或改名重检）';

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white dark:bg-[#111827]">
      {/* Scrollable Dossier Verification Canvas */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
        {/* Top Header & Live Lookup Toolbar */}
        <section className="px-6 py-4 space-y-3 bg-slate-50/40 dark:bg-[#0D131F]/60">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Globe className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                <span>影视设定、当集简介与关键词核实工作台</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                <span>原始弹幕 {itemCount.toLocaleString()} 条</span>
                <span aria-hidden="true">·</span>
                <span>时长 {durationSec > 0 ? formatSeconds(durationSec) : '自动估算'}</span>
                <span aria-hidden="true">·</span>
                <span>目标 {targetPerMinute} 条/分</span>
                <span aria-hidden="true">·</span>
                <span>
                  {loadingMedia
                    ? '正在联网检索豆瓣 / 百科 / Bangumi…'
                    : `资料来源：${sourcesText}`}
                </span>
                {draftingAi ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-blue-600 dark:text-blue-400 font-medium inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      AI 正在自动提炼当集简介与关键词…
                    </span>
                  </>
                ) : dossier.aiDrafted ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                      AI 已自动提炼当集档案
                    </span>
                    {dossier.aiDraftUsage && (
                      <span
                        className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200/80 dark:border-blue-800/70"
                        title={`模型 ${dossier.aiDraftUsage.model}｜输入 ${dossier.aiDraftUsage.promptTokens.toLocaleString()} / 输出 ${dossier.aiDraftUsage.completionTokens.toLocaleString()}`}
                      >
                        建档消耗 {dossier.aiDraftUsage.totalTokens.toLocaleString()} Tokens ·{' '}
                        {formatYuanCost(dossier.aiDraftUsage.estimatedCostYuan)}
                      </span>
                    )}
                  </>
                ) : null}
                {dossier.userModified && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-blue-600 dark:text-blue-400 font-medium">
                      已人工核实修改
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap shrink-0">
              <label
                className="h-8 px-2.5 text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md inline-flex items-center gap-1.5 cursor-pointer select-none"
                title="导入弹幕并完成联网检索后，自动调用大模型提炼当集简介、细分类型与专名关键词"
              >
                <input
                  type="checkbox"
                  disabled={running}
                  checked={autoDraftEnabled}
                  onChange={(e) => onToggleAutoDraft(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>导入自动提炼</span>
              </label>

              <button
                type="button"
                disabled={running || loadingMedia || draftingAi || !canUseLlm}
                onClick={onDraftWithAi}
                title={
                  canUseLlm
                    ? '调用当前大模型，结合全剧简介与本集弹幕时间轴提炼当集简介、设定、细分类型与关键词'
                    : '请先在模型配置中启用本地模型或云端 API'
                }
                className="h-8 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800/80 hover:bg-blue-100 dark:hover:bg-blue-950/80 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {draftingAi ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                {draftingAi
                  ? 'AI 提炼中…'
                  : dossier.aiDrafted
                    ? '重新 AI 提炼'
                    : 'AI 提炼当集简介与关键词'}
              </button>

              {dossier.userModified && (
                <button
                  type="button"
                  disabled={running || loadingMedia}
                  onClick={onResetDossier}
                  className="h-8 px-2.5 text-xs font-medium text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  还原初值
                </button>
              )}
            </div>
          </div>

          {/* Manual Re-search Bar (in case filename didn't match exact official show title) */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (searchInput.trim() && !loadingMedia) {
                onRelookup(searchInput.trim());
              }
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <label className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
              联网检索片名
            </label>
            <input
              type="text"
              disabled={running || loadingMedia}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="若自动匹配的剧名不准，输入准确作品名重新检索…"
              className="flex-1 min-w-[200px] max-w-md h-8 px-2.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
            <button
              type="submit"
              disabled={running || loadingMedia || !searchInput.trim()}
              className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              {loadingMedia ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              重新联网检索
            </button>
            <span className="text-[11px] text-slate-400 dark:text-slate-500 truncate">
              当前导入：{rawEpisode || '第1集'}
            </span>
          </form>
        </section>

        {/* Section 1: Show Profile & World Setting */}
        <section className="px-6 py-5 space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              01. 作品档案与背景设定
            </h3>
            <span className="text-[11px] text-slate-400 dark:text-slate-500">
              以下全部字段均可直接修改，清洗时将作为第一手权威事实注入大模型
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 text-xs">
            <div className="md:col-span-4">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                作品正式名称
              </label>
              <input
                type="text"
                disabled={running}
                value={dossier.profile.matchedTitle}
                onChange={(e) => {
                  const v = e.target.value;
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    profile: { ...prev.profile, matchedTitle: v },
                  }));
                }}
                placeholder="例如：多喜一家人"
                className="w-full h-8 px-2.5 bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="md:col-span-2">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                首播年份
              </label>
              <input
                type="text"
                disabled={running}
                value={dossier.profile.year || ''}
                onChange={(e) => {
                  const v = e.target.value;
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    profile: { ...prev.profile, year: v },
                  }));
                }}
                placeholder="2026"
                className="w-full h-8 px-2.5 font-mono tabular-nums bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="md:col-span-3">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                国家 / 地区
              </label>
              <input
                type="text"
                disabled={running}
                value={dossier.profile.countries.join(' / ')}
                onChange={(e) => {
                  const countries = splitListInput(e.target.value);
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    profile: { ...prev.profile, countries },
                  }));
                }}
                placeholder="例如：中国大陆 / 韩国"
                className="w-full h-8 px-2.5 bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="md:col-span-3">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                当前题材速览
              </label>
              <div className="h-8 px-2.5 bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-800 dark:text-slate-200 flex items-center truncate">
                {dossier.profile.genres.length > 0
                  ? dossier.profile.genres.join(' / ')
                  : '待选择或由 AI 自动判定'}
              </div>
            </div>

            {/* Expanded Genre Keyword Pool & Custom / AI-Added Genre Tags */}
            <div className="md:col-span-12 p-3 rounded-lg bg-slate-50/70 dark:bg-slate-900/50 border border-slate-200/80 dark:border-slate-800 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">
                  精准细分类型关键词池（支持点选、手动新增或由 AI 自动发现新增精准类型词）
                </div>
                <button
                  type="button"
                  onClick={() => setShowAllGenrePool((v) => !v)}
                  className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  {showAllGenrePool ? '收起全部预设类型词池' : '展开全部 50+ 类型词池'}
                </button>
              </div>

              {/* Active Selected Genre Chips */}
              <div className="flex flex-wrap items-center gap-1.5">
                {dossier.profile.genres.length === 0 ? (
                  <span className="text-[11px] text-slate-400">
                    尚未选定细分类型词，可点击下方词池点选或直接输入新增
                  </span>
                ) : (
                  dossier.profile.genres.map((g) => {
                    const isAiAdded = (dossier.aiAddedGenreTags || []).includes(g);
                    return (
                      <button
                        key={g}
                        type="button"
                        disabled={running}
                        onClick={() => handleToggleGenreTag(g)}
                        title={`点击移除类型「${g}」`}
                        className="h-6 px-2 text-[11px] font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 hover:bg-red-50 hover:text-red-700 hover:border-red-300 dark:hover:bg-red-950/60 dark:hover:text-red-300 rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <span>{g}</span>
                        {isAiAdded && (
                          <span className="text-[9px] px-1 rounded bg-blue-600/15 dark:bg-blue-400/20 text-blue-700 dark:text-blue-200">
                            AI新词
                          </span>
                        )}
                        <X className="w-2.5 h-2.5 opacity-60" />
                      </button>
                    );
                  })
                )}
              </div>

              {/* Direct Input for New Custom Genre Tag */}
              <div className="flex items-center gap-2 max-w-md">
                <input
                  type="text"
                  disabled={running}
                  value={newGenreInput}
                  onChange={(e) => setNewGenreInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddCustomGenre(newGenreInput);
                    }
                  }}
                  placeholder="直接输入更精准的新类型词（如：无限流、欧式奇幻宫廷、赛博朋克）"
                  className="flex-1 h-7 px-2.5 text-[11px] bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button
                  type="button"
                  disabled={running || !newGenreInput.trim()}
                  onClick={() => handleAddCustomGenre(newGenreInput)}
                  className="h-7 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3 h-3" />
                  新增类型词
                </button>
              </div>

              {/* Quick / Full Grouped Genre Tag Pool */}
              {showAllGenrePool ? (
                <div className="space-y-2 pt-1">
                  {GENRE_TAG_GROUPS.map((grp) => (
                    <div key={grp.group} className="space-y-1">
                      <div className="text-[10px] font-medium text-slate-400">{grp.group}</div>
                      <div className="flex flex-wrap gap-1">
                        {grp.tags.map((tag) => {
                          const selected = dossier.profile.genres.includes(tag);
                          return (
                            <button
                              key={tag}
                              type="button"
                              disabled={running}
                              onClick={() => handleToggleGenreTag(tag)}
                              className={`h-6 px-2 text-[11px] rounded border transition-colors cursor-pointer disabled:opacity-50 ${
                                selected
                                  ? 'border-blue-600 bg-blue-600 text-white font-medium'
                                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 hover:border-blue-400 hover:text-blue-600'
                              }`}
                            >
                              {tag}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {customGenreTags.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[10px] font-medium text-blue-600 dark:text-blue-400">
                        已扩展自定义 / AI 新发现类型词（{customGenreTags.length}）
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {customGenreTags.map((tag) => {
                          const selected = dossier.profile.genres.includes(tag);
                          return (
                            <button
                              key={tag}
                              type="button"
                              disabled={running}
                              onClick={() => handleToggleGenreTag(tag)}
                              className={`h-6 px-2 text-[11px] rounded border transition-colors cursor-pointer disabled:opacity-50 ${
                                selected
                                  ? 'border-blue-600 bg-blue-600 text-white font-medium'
                                  : 'border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300 hover:border-blue-500'
                              }`}
                            >
                              {tag}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {[
                    ...customGenreTags.slice(0, 8),
                    ...PRESET_GENRE_TAGS.slice(0, 18),
                  ]
                    .filter((t, i, arr) => arr.indexOf(t) === i)
                    .map((tag) => {
                      const selected = dossier.profile.genres.includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          disabled={running}
                          onClick={() => handleToggleGenreTag(tag)}
                          className={`h-6 px-2 text-[11px] rounded border transition-colors cursor-pointer disabled:opacity-50 ${
                            selected
                              ? 'border-blue-600 bg-blue-600 text-white font-medium'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 hover:border-blue-400 hover:text-blue-600'
                          }`}
                        >
                          {tag}
                        </button>
                      );
                    })}
                </div>
              )}
            </div>

            {/* Genre Category Selector */}
            <div className="md:col-span-6">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                清洗策略题材归类
              </label>
              <div className="inline-flex w-full p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
                {GENRE_OPTIONS.map((opt) => {
                  const active = dossier.genreOverride === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={running}
                      onClick={() =>
                        onChangeDossier((prev) => ({
                          ...prev,
                          userModified: true,
                          genreOverride: opt.id,
                        }))
                      }
                      className={`flex-1 h-7 px-2 text-[11px] font-medium rounded transition-colors whitespace-nowrap truncate cursor-pointer disabled:opacity-50 ${
                        active
                          ? 'bg-white dark:bg-slate-800 text-blue-700 dark:text-blue-300 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Cast / Main Actors */}
            <div className="md:col-span-6">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                主演 / 声优名单（顿号或逗号分隔）
              </label>
              <input
                type="text"
                disabled={running}
                value={dossier.actors.join('、')}
                onChange={(e) => {
                  const actors = splitListInput(e.target.value);
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    actors,
                    profile: { ...prev.profile, actors },
                  }));
                }}
                placeholder="例如：蒋欣、李光洁、杨采钰、任重"
                className="w-full h-8 px-2.5 bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            {/* World Setting & Style Constraints */}
            <div className="md:col-span-12">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                时代与世界观设定边界（防止 AI 错判画风或乱加古装/现代标签）
              </label>
              <input
                type="text"
                disabled={running}
                value={dossier.settingNotes}
                onChange={(e) => {
                  const v = e.target.value;
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    settingNotes: v,
                  }));
                }}
                placeholder="例如：2008年胶东半岛现代现实家庭剧，非古装；或：韩国西式奇幻宫廷剧，非中式古装"
                className="w-full h-8 px-2.5 bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            {/* Full Show Synopsis */}
            <div className="md:col-span-12">
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  全剧剧情简介
                </label>
                <span className="text-[11px] font-mono tabular-nums text-slate-400">
                  {dossier.synopsis.length} 字
                </span>
              </div>
              <textarea
                rows={4}
                disabled={running}
                value={dossier.synopsis}
                onChange={(e) => {
                  const v = e.target.value;
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    synopsis: v,
                  }));
                }}
                placeholder="联网检索后将自动填充全剧完整简介，你也可以直接编辑、粘贴或补充核心人物关系…"
                className="w-full px-3 py-2 text-xs leading-relaxed bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500 resize-y"
              />
            </div>
          </div>
        </section>

        {/* Section 2: Current Episode Synopsis */}
        <section className="px-6 py-5 space-y-3.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              02. 当集简介与本集看点
            </h3>
            <span className="text-[11px] text-slate-400 dark:text-slate-500">
              帮助模型精准对应本集剧情节点与角色出场，不串集、不剧透
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 text-xs">
            <div className="md:col-span-5">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                单集标题 / 看点摘要
              </label>
              <input
                type="text"
                disabled={running}
                value={dossier.episodeTitle}
                onChange={(e) => {
                  const v = e.target.value;
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    episodeTitle: v,
                  }));
                }}
                placeholder="例如：第1集 天降1428万拆迁款！叔嫂斗心眼"
                className="w-full h-8 px-2.5 bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div className="md:col-span-12">
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  当集剧情简介（可粘贴分集剧情，或点击上方「AI 提炼当集简介」从本集弹幕与全剧简介自动生成）
                </label>
                <span className="text-[11px] font-mono tabular-nums text-slate-400">
                  {dossier.episodeSynopsis.length} 字
                </span>
              </div>
              <textarea
                rows={3}
                disabled={running}
                value={dossier.episodeSynopsis}
                onChange={(e) => {
                  const v = e.target.value;
                  onChangeDossier((prev) => ({
                    ...prev,
                    userModified: true,
                    episodeSynopsis: v,
                  }));
                }}
                placeholder="例如：本集开场赛家老宅迎来1428万拆迁款消息，父亲赛多喜强势掌权，五对儿女各有盘算，叔嫂之间围绕分家与拆迁款展开明暗博弈…"
                className="w-full px-3 py-2 text-xs leading-relaxed bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500 resize-y"
              />
            </div>
          </div>
        </section>

        {/* Section 3: Verified Keywords & Proper Noun Whitelist */}
        <section className="px-6 py-5 space-y-3.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              03. 核实关键词与专有名词白名单（{dossier.keywords.length} 个）
            </h3>
            <span className="text-[11px] text-slate-400 dark:text-slate-500">
              保留的角色名、演员名、道具与热梗词将直接受白名单保护；点击 × 可剔除误提取词
            </span>
          </div>

          {/* Active Editable Keywords */}
          <div className="flex flex-wrap items-center gap-1.5 min-h-[34px]">
            {dossier.keywords.length === 0 ? (
              <span className="text-xs text-slate-400">
                暂无核实关键词，可在下方输入添加或从高频弹幕候选词点选加入。
              </span>
            ) : (
              dossier.keywords.map((kw) => (
                <button
                  key={kw}
                  type="button"
                  disabled={running}
                  onClick={() => handleRemoveKeyword(kw)}
                  title={`点击移除「${kw}」`}
                  className="h-7 px-2.5 text-xs font-medium text-slate-800 dark:text-slate-200 bg-slate-100 dark:bg-slate-800/90 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/60 dark:hover:text-red-300 border border-slate-200 dark:border-slate-700 hover:border-red-300 dark:hover:border-red-800 rounded-md inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <span>{kw}</span>
                  <X className="w-3 h-3 opacity-60" />
                </button>
              ))
            )}
          </div>

          {/* Add New Keyword Input */}
          <div className="flex items-center gap-2 max-w-lg">
            <input
              type="text"
              disabled={running}
              value={newKeyword}
              onChange={(e) => setNewKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddKeywords(newKeyword);
                }
              }}
              placeholder="新增角色名、演员名、道具或专有梗词（支持逗号批量添加，按回车确认）"
              className="flex-1 h-8 px-2.5 text-xs bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
            <button
              type="button"
              disabled={running || !newKeyword.trim()}
              onClick={() => handleAddKeywords(newKeyword)}
              className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              添加
            </button>
          </div>

          {/* Quick-Add Suggestions from Raw Danmaku High-Frequency Terms */}
          {remainingCandidates.length > 0 && (
            <div className="pt-2 space-y-1.5">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                本集原始弹幕高频候选词（点击一键加入白名单）：
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {remainingCandidates.slice(0, 14).map((cand) => (
                  <button
                    key={cand.term}
                    type="button"
                    disabled={running}
                    onClick={() => handleAddKeywords(cand.term)}
                    className="h-6 px-2 text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-blue-50 hover:text-blue-700 dark:hover:bg-blue-950/50 dark:hover:text-blue-300 border border-dashed border-slate-300 dark:border-slate-700 hover:border-blue-400 rounded inline-flex items-center gap-1 tabular-nums transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <Plus className="w-2.5 h-2.5 opacity-70" />
                    <span>{cand.term}</span>
                    <span className="text-[10px] text-slate-400">{cand.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Section 4: Per-Episode Dynamic Cleaning Playbook */}
        <section className="space-y-3 pt-4 border-t border-slate-100 dark:border-slate-800/80">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              04. 本集定向清洗策略简报
            </h3>
            <span className="text-[11px] text-slate-400 dark:text-slate-500">
              随「AI 提炼」同请求生成（不增耗时），注入创作与终审上下文；硬性广电红线永远不可豁免
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                本剧语境与改写提醒（给创作 / 终审模型的专项提示）
              </label>
              <textarea
                rows={2}
                disabled={running}
                value={playbook.toneGuidance}
                onChange={(e) =>
                  updatePlaybook((prev) => ({ ...prev, toneGuidance: e.target.value }))
                }
                placeholder="例如：刑侦剧需保留破案推理口语，避免过度鸡汤或热血中二腔…"
                className="w-full px-3 py-2 text-xs leading-relaxed bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500 resize-y"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                本剧专有热梗 / 谐音 / 跨剧联动说明（防止终审误杀）
              </label>
              <textarea
                rows={2}
                disabled={running}
                value={playbook.memeAndCrossoverNotes}
                onChange={(e) =>
                  updatePlaybook((prev) => ({ ...prev, memeAndCrossoverNotes: e.target.value }))
                }
                placeholder="例如：剧内乐队/角色昵称、同宇宙前作联动角色、常见空耳梗等…"
                className="w-full px-3 py-2 text-xs leading-relaxed bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500 resize-y"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-1">
            {/* Typo Pairs */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                本剧高频错别字自动纠偏（{playbook.typoPairs.length} 组）
              </div>
              <div className="flex flex-wrap items-center gap-1.5 min-h-[28px]">
                {playbook.typoPairs.length === 0 ? (
                  <span className="text-[11px] text-slate-400">暂无专名错字映射</span>
                ) : (
                  playbook.typoPairs.map((pair) => (
                    <button
                      key={pair.wrong}
                      type="button"
                      disabled={running}
                      onClick={() => handleRemoveTypoPair(pair.wrong)}
                      title={`点击移除「${pair.wrong} → ${pair.right}」`}
                      className="h-6 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800/90 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/60 dark:hover:text-red-300 border border-slate-200 dark:border-slate-700 rounded inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <span>
                        {pair.wrong} → {pair.right}
                      </span>
                      <X className="w-2.5 h-2.5 opacity-60" />
                    </button>
                  ))
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  disabled={running}
                  value={newTypoInput}
                  onChange={(e) => setNewTypoInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddTypoPairs(newTypoInput);
                    }
                  }}
                  placeholder="格式：错字=正字（如 错名=正名，回车添加）"
                  className="flex-1 h-7 px-2 text-[11px] bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button
                  type="button"
                  disabled={running || !newTypoInput.trim()}
                  onClick={() => handleAddTypoPairs(newTypoInput)}
                  className="h-7 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3 h-3" />
                  添加
                </button>
              </div>
            </div>

            {/* Plot-Safe Exemptions */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                剧情安全边界词豁免（{playbook.plotSafeExemptions.length} 个，如商战/年代剧正常台词）
              </div>
              <div className="flex flex-wrap items-center gap-1.5 min-h-[28px]">
                {playbook.plotSafeExemptions.length === 0 ? (
                  <span className="text-[11px] text-slate-400">暂无边界豁免词</span>
                ) : (
                  playbook.plotSafeExemptions.map((term) => (
                    <button
                      key={term}
                      type="button"
                      disabled={running}
                      onClick={() => handleRemoveExemption(term)}
                      title={`点击移除「${term}」`}
                      className="h-6 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800/90 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/60 dark:hover:text-red-300 border border-slate-200 dark:border-slate-700 rounded inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <span>{term}</span>
                      <X className="w-2.5 h-2.5 opacity-60" />
                    </button>
                  ))
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  disabled={running}
                  value={newExemptionInput}
                  onChange={(e) => setNewExemptionInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddExemptions(newExemptionInput);
                    }
                  }}
                  placeholder="输入剧情本身提到的正常边界词（如 1998年、股市，回车添加）"
                  className="flex-1 h-7 px-2 text-[11px] bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button
                  type="button"
                  disabled={running || !newExemptionInput.trim()}
                  onClick={() => handleAddExemptions(newExemptionInput)}
                  className="h-7 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3 h-3" />
                  添加
                </button>
              </div>
            </div>

            {/* Per-Episode Auto-Discovered Non-Plot Noise Terms */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                本集自适应非剧情杂讯词（{playbookNoiseTerms.length} 个，仅对本集生效）
              </div>
              <div className="flex flex-wrap items-center gap-1.5 min-h-[28px]">
                {playbookNoiseTerms.length === 0 ? (
                  <span className="text-[11px] text-slate-400">AI 分析本集高频重复弹幕时会自动诊断赞助/活动/推番杂讯</span>
                ) : (
                  playbookNoiseTerms.map((term) => (
                    <button
                      key={term}
                      type="button"
                      disabled={running}
                      onClick={() => handleRemoveNoiseTerm(term)}
                      title={`点击移除「${term}」`}
                      className="h-6 px-2 text-[11px] font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/60 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/60 dark:hover:text-red-300 border border-amber-200 dark:border-amber-800/70 rounded inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <span>{term}</span>
                      <X className="w-2.5 h-2.5 opacity-60" />
                    </button>
                  ))
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  disabled={running}
                  value={newNoiseTermInput}
                  onChange={(e) => setNewNoiseTermInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddNoiseTerms(newNoiseTermInput);
                    }
                  }}
                  placeholder="输入本集特有的赞助/活动/无关刷屏词（回车添加）"
                  className="flex-1 h-7 px-2 text-[11px] bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button
                  type="button"
                  disabled={running || !newNoiseTermInput.trim()}
                  onClick={() => handleAddNoiseTerms(newNoiseTermInput)}
                  className="h-7 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3 h-3" />
                  添加
                </button>
              </div>
            </div>

            {/* Per-Show Character / Entity Alias Groups */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                角色 / 译名等价别名组（{playbookAliasGroups.length} 组，避免同角异名误判）
              </div>
              <div className="flex flex-wrap items-center gap-1.5 min-h-[28px]">
                {playbookAliasGroups.length === 0 ? (
                  <span className="text-[11px] text-slate-400">暂无等价别名组</span>
                ) : (
                  playbookAliasGroups.map((grp, idx) => (
                    <button
                      key={`${grp.join('=')}-${idx}`}
                      type="button"
                      disabled={running}
                      onClick={() => handleRemoveAliasGroup(idx)}
                      title={`点击移除别名组「${grp.join(' = ')}」`}
                      className="h-6 px-2 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800/90 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/60 dark:hover:text-red-300 border border-slate-200 dark:border-slate-700 rounded inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <span>{grp.join(' = ')}</span>
                      <X className="w-2.5 h-2.5 opacity-60" />
                    </button>
                  ))
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  disabled={running}
                  value={newAliasGroupInput}
                  onChange={(e) => setNewAliasGroupInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddAliasGroup(newAliasGroupInput);
                    }
                  }}
                  placeholder="格式：规范名=简称=别名（如 赵无极=赵老师=老赵，回车添加）"
                  className="flex-1 h-7 px-2 text-[11px] bg-slate-50/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100 focus:bg-white dark:focus:bg-slate-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button
                  type="button"
                  disabled={running || !newAliasGroupInput.trim()}
                  onClick={() => handleAddAliasGroup(newAliasGroupInput)}
                  className="h-7 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3 h-3" />
                  添加
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Bottom Sticky Confirmation Bar */}
      <div className="px-6 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0D131F] shrink-0 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 min-w-0">
          <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span className="truncate">
            核实完成即可开始清洗：已配置 {dossier.keywords.length} 个关键词
            {dossier.synopsis.trim() ? ' · 含全剧简介' : ' · 暂无全剧简介'}
            {dossier.episodeSynopsis.trim() ? ' · 含当集简介' : ' · 未填当集简介'}
            {hasPlaybookContent ? ' · 含定向策略简报' : ''}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={running}
            onClick={onOpenLocalFile}
            className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <FileUp className="w-3.5 h-3.5" />
            换一个弹幕文件
          </button>
          <button
            type="button"
            disabled={running || itemCount === 0}
            onClick={onStartCleaning}
            className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            {running ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            {hasExistingReport ? '按核实后的档案重新清洗' : '确认核实并开始智能清洗'}
          </button>
        </div>
      </div>
    </div>
  );
};
