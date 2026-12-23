import type {
  AnimeSearchItem,
  AppSettings,
  CleaningHistoryRecord,
  CleaningRunReport,
  DownloadTaskItem,
  ServerProfile,
  SourcePriorityItem,
} from '../types/danmu';

const SETTINGS_KEY = 'danmubox_settings_v1';
const PROFILES_KEY = 'danmubox_profiles_v1';
const ACTIVE_PROFILE_KEY = 'danmubox_active_profile_v1';
const DOWNLOAD_HISTORY_KEY = 'danmubox_download_history_v1';
const CLEANING_HISTORY_KEY = 'danmubox_cleaning_history_v1';
const CLEANING_REPORT_CACHE_KEY = 'danmubox_cleaning_report_cache_v1';
const PERF_DEFAULTS_MIGRATED_KEY = 'danmubox_perf_defaults_migrated_v2';

export const DEFAULT_SOURCE_PRIORITY: SourcePriorityItem[] = [
  {
    id: 'tencent',
    label: '腾讯视频',
    tag: '@tencent',
    aliases: ['tencent', 'qq', '腾讯', 'v.qq.com'],
    enabled: true,
  },
  {
    id: 'iqiyi',
    label: '爱奇艺',
    tag: '@iqiyi',
    aliases: ['iqiyi', 'qiyi', '爱奇艺', 'iqiyi.com'],
    enabled: true,
  },
  {
    id: 'bilibili',
    label: '哔哩哔哩',
    tag: '@bilibili',
    aliases: ['bilibili', 'bili', 'b站', '哔哩哔哩', 'bilibili.com'],
    enabled: true,
  },
  {
    id: 'youku',
    label: '优酷',
    tag: '@youku',
    aliases: ['youku', '优酷', 'youku.com'],
    enabled: true,
  },
  {
    id: 'imgo',
    label: '芒果TV',
    tag: '@imgo',
    aliases: ['imgo', 'mgtv', '芒果', 'mgtv.com'],
    enabled: true,
  },
  {
    id: 'dandan',
    label: '弹弹play',
    tag: '@dandan',
    aliases: ['dandan', 'ddplay', '弹弹'],
    enabled: true,
  },
  {
    id: 'bahamut',
    label: '巴哈姆特',
    tag: '@bahamut',
    aliases: ['bahamut', 'baha', '巴哈'],
    enabled: true,
  },
  {
    id: 'migu',
    label: '咪咕视频',
    tag: '@migu',
    aliases: ['migu', '咪咕'],
    enabled: true,
  },
  {
    id: 'renren',
    label: '人人视频',
    tag: '@renren',
    aliases: ['renren', '人人'],
    enabled: true,
  },
  {
    id: 'hanjutv',
    label: '韩剧TV',
    tag: '@hanjutv',
    aliases: ['hanjutv', 'hanju', '韩剧'],
    enabled: true,
  },
  {
    id: '360',
    label: '360 聚合源',
    tag: '@360',
    aliases: ['360'],
    enabled: true,
  },
  {
    id: 'vod',
    label: 'VOD 影视源',
    tag: '@vod',
    aliases: ['vod'],
    enabled: true,
  },
];

export const AI_PROVIDER_PRESETS: Array<{
  id: AppSettings['aiConfig']['preset'];
  mode: 'local' | 'api';
  label: string;
  baseUrl: string;
  defaultModel: string;
  defaultEmbeddingModel: string;
  inputPricePer1M: number;
  outputPricePer1M: number;
  cachedInputPricePer1M: number;
  hint: string;
}> = [
  {
    id: 'ollama',
    mode: 'local',
    label: '本机 Ollama（免 API Key）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    defaultEmbeddingModel: 'nomic-embed-text',
    inputPricePer1M: 0,
    outputPricePer1M: 0,
    cachedInputPricePer1M: 0,
    hint: '适合 macOS Apple Silicon / Windows GPU 本机零成本离线清洗',
  },
  {
    id: 'lmstudio',
    mode: 'local',
    label: '本机 LM Studio（免 API Key）',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'qwen2.5-7b-instruct',
    defaultEmbeddingModel: 'text-embedding-bge-m3',
    inputPricePer1M: 0,
    outputPricePer1M: 0,
    cachedInputPricePer1M: 0,
    hint: '需在 LM Studio 中开启 Local Server（默认端口 1234）',
  },
  {
    id: 'teleai',
    mode: 'api',
    label: '天翼星辰 TeleAI（中国电信）',
    baseUrl: 'https://api-maas.teleai.com.cn/v1',
    defaultModel: 'xing4.1-preview',
    defaultEmbeddingModel: '',
    inputPricePer1M: 1.0,
    outputPricePer1M: 4.0,
    cachedInputPricePer1M: 0.25,
    hint: '兼容 OpenAI 接口，支持 xing4.1-preview / xing4.0-29b-a4b / xing4.0-29b-intent 等星辰模型',
  },
  {
    id: 'deepseek',
    mode: 'api',
    label: 'DeepSeek API（支持前缀缓存）',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    defaultEmbeddingModel: '',
    inputPricePer1M: 2.0,
    outputPricePer1M: 8.0,
    cachedInputPricePer1M: 0.5,
    hint: '官方原生上下文前缀缓存，固定提示词命中缓存后输入成本降 75%',
  },
  {
    id: 'qwen',
    mode: 'api',
    label: '通义千问 DashScope（阿里云百炼）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    defaultEmbeddingModel: 'text-embedding-v3',
    inputPricePer1M: 0.8,
    outputPricePer1M: 2.0,
    cachedInputPricePer1M: 0.2,
    hint: '兼容 OpenAI 接口，同时提供高性价比中文向量模型 text-embedding-v3',
  },
  {
    id: 'doubao',
    mode: 'api',
    label: '火山引擎方舟（豆包）',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    defaultEmbeddingModel: '',
    inputPricePer1M: 0.8,
    outputPricePer1M: 2.0,
    cachedInputPricePer1M: 0.16,
    hint: '填入方舟推理接入点 ID（ep-...）或官方模型名',
  },
  {
    id: 'openai',
    mode: 'api',
    label: 'OpenAI 兼容 API',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    defaultEmbeddingModel: 'text-embedding-3-small',
    inputPricePer1M: 1.1,
    outputPricePer1M: 4.4,
    cachedInputPricePer1M: 0.55,
    hint: '支持 OpenAI 官方或任意兼容 /v1/chat/completions 的中转网关',
  },
  {
    id: 'custom',
    mode: 'api',
    label: '自定义 OpenAI 兼容网关 / vLLM',
    baseUrl: 'http://127.0.0.1:8000/v1',
    defaultModel: 'Qwen2.5-14B-Instruct',
    defaultEmbeddingModel: '',
    inputPricePer1M: 0,
    outputPricePer1M: 0,
    cachedInputPricePer1M: 0,
    hint: '适配自建 vLLM、SGLang、OneAPI 或企业内部网关',
  },
];

export const DEFAULT_SETTINGS: AppSettings = {
  defaultFormat: 'iptv-raw-v1',
  filenameTemplate: '{anime} - {episode}',
  includeDurationParam: true,
  batchAsZip: true,
  zipSubfolders: true,
  sourcePriority: DEFAULT_SOURCE_PRIORITY,
  sourcePriorityMode: 'rank',
  batchConcurrency: 3,
  batchDownloadParallel: true,
  batchDownloadConcurrency: 3,
  batchCleanParallel: false,
  batchCleanConcurrency: 2,
  theme: 'light',
  assConfig: {
    resolutionX: 1920,
    resolutionY: 1080,
    fontName: 'PingFang SC',
    fontSize: 42,
    opacity: 0.85,
    scrollDuration: 12,
    staticDuration: 5,
    outline: 1.5,
    displayAreaRatio: 0.75,
  },
  iptvConfig: {
    maxComments: 0,
    timeDecimals: 3,
    normalizePlaceholderFields: true,
    includeProvenance: true,
    maxTextLength: 100,
    prependCloseHint: true,
  },
  aiConfig: {
    mode: 'local',
    preset: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    model: 'qwen2.5:7b',
    auditModel: '',
    auditBaseUrl: '',
    auditApiKey: '',
    useEmbedding: false,
    embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
    embeddingApiKey: '',
    embeddingModel: 'nomic-embed-text',
    temperature: 0.75,
    inputPricePer1M: 0,
    outputPricePer1M: 0,
    cachedInputPricePer1M: 0,
    budgetLimitYuan: 3.0,
  },
  cleaningConfig: {
    autoDetectStrategy: true,
    genre: 'auto',
    targetPerMinute: 70,
    batchSize: 16,
    concurrency: 10,
    allowOriginalFallback: false,
    allowMemeVerbatim: true,
    enforceIptv3TrackSpacing: true,
    enableFeedbackRewrite: true,
    enableFinalLlmAudit: true,
    deepAiQualityAudit: true,
    autoDraftEpisodeDossier: true,
    customGenreTags: [],
    customEntitiesText: '',
    stripLikeCounts: true,
    filterPlatformTerms: true,
    filterIptvNonCompliant: true,
    customBlockwordsText: '',
    similarityMaxJaccard: 0.42,
    minTextLength: 3,
    maxTextLength: 26,
    windowSecOverride: 0,
    customStylePrompt: '',
    perEventMaxA: 0,
    perEventMaxB: 0,
    perEventMaxC: 0,
    eventCropPercent: 0,
    tierRatioA: 50,
    tierRatioB: 30,
    tierRatioC: 20,
    tierAMinCount: 0,
  },
};

export const DEFAULT_PROFILES: ServerProfile[] = [
  {
    id: 'local-default',
    name: '内置 Danmu API（本机自动启动）',
    baseUrl: 'http://127.0.0.1:9321',
    token: '87654321',
    adminToken: '87654321',
  },
];

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    // Merge sourcePriority so any newly added sources remain available
    let mergedSources = DEFAULT_SOURCE_PRIORITY;
    if (Array.isArray(parsed.sourcePriority) && parsed.sourcePriority.length > 0) {
      const existingIds = new Set(parsed.sourcePriority.map((s) => s.id));
      mergedSources = [
        ...parsed.sourcePriority,
        ...DEFAULT_SOURCE_PRIORITY.filter((d) => !existingIds.has(d.id)),
      ];
    }
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      sourcePriority: mergedSources,
      assConfig: {
        ...DEFAULT_SETTINGS.assConfig,
        ...(parsed.assConfig || {}),
      },
      iptvConfig: {
        ...DEFAULT_SETTINGS.iptvConfig,
        ...(parsed.iptvConfig || {}),
      },
      aiConfig: {
        ...DEFAULT_SETTINGS.aiConfig,
        ...(parsed.aiConfig || {}),
      },
      cleaningConfig: (() => {
        const merged = {
          ...DEFAULT_SETTINGS.cleaningConfig,
          ...(parsed.cleaningConfig || {}),
        };
        // One-time smooth upgrade for legacy default batchSize=10/concurrency=6 cached in localStorage
        try {
          if (!localStorage.getItem(PERF_DEFAULTS_MIGRATED_KEY)) {
            if (merged.batchSize === 10 && merged.concurrency === 6) {
              merged.batchSize = DEFAULT_SETTINGS.cleaningConfig.batchSize;
              merged.concurrency = DEFAULT_SETTINGS.cleaningConfig.concurrency;
            }
            localStorage.setItem(PERF_DEFAULTS_MIGRATED_KEY, '1');
          }
        } catch {
          // ignore storage flag errors
        }
        return merged;
      })(),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota issues
  }
}

export function loadProfiles(): ServerProfile[] {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    if (!raw) return DEFAULT_PROFILES;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed;
    }
    return DEFAULT_PROFILES;
  } catch {
    return DEFAULT_PROFILES;
  }
}

export function saveProfiles(profiles: ServerProfile[]) {
  try {
    localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
  } catch {
    // ignore
  }
}

export function loadActiveProfileId(profiles: ServerProfile[]): string {
  try {
    const saved = localStorage.getItem(ACTIVE_PROFILE_KEY);
    if (saved && profiles.some((p) => p.id === saved)) {
      return saved;
    }
  } catch {
    // ignore
  }
  return profiles[0]?.id || DEFAULT_PROFILES[0].id;
}

export function saveActiveProfileId(id: string) {
  try {
    localStorage.setItem(ACTIVE_PROFILE_KEY, id);
  } catch {
    // ignore
  }
}

/**
 * Detect which source ID an anime/match item belongs to based on its source, title, or typeDescription
 */
export function detectItemSource(
  item: {
    source?: string;
    animeTitle?: string;
    typeDescription?: string;
    type?: string;
  },
  priorityList: SourcePriorityItem[]
): SourcePriorityItem | null {
  const haystack = `${item.source || ''} ${item.animeTitle || ''} ${item.typeDescription || ''} ${item.type || ''}`.toLowerCase();
  for (const src of priorityList) {
    if (src.aliases.some((alias) => haystack.includes(alias.toLowerCase()))) {
      return src;
    }
  }
  return null;
}

/**
 * Rank search results according to user's configured sourcePriority order.
 * Disabled sources are moved to the bottom (or optionally filtered).
 */
export function sortAnimesBySourcePriority<T extends AnimeSearchItem>(
  animes: T[],
  priorityList: SourcePriorityItem[],
  filterDisabled = false
): T[] {
  const indexMap = new Map<string, number>();
  const enabledMap = new Map<string, boolean>();
  priorityList.forEach((s, idx) => {
    indexMap.set(s.id, idx);
    enabledMap.set(s.id, s.enabled);
  });

  const scored = animes
    .map((anime, originalIndex) => {
      const detected = detectItemSource(anime, priorityList);
      if (!detected) {
        return { anime, originalIndex, rank: 5000, disabled: false };
      }
      const isEnabled = enabledMap.get(detected.id) ?? true;
      const rank = isEnabled
        ? (indexMap.get(detected.id) ?? 999)
        : 10000 + (indexMap.get(detected.id) ?? 999);
      return { anime, originalIndex, rank, disabled: !isEnabled };
    })
    .filter((entry) => (!filterDisabled ? true : !entry.disabled));

  scored.sort((a, b) => a.rank - b.rank || a.originalIndex - b.originalIndex);
  return scored.map((s) => s.anime);
}

/**
 * Build the SOURCE_ORDER environment variable string for huangxd-/danmu_api server sync
 */
export function buildSourceOrderEnvString(
  priorityList: SourcePriorityItem[]
): string {
  return priorityList
    .filter((s) => s.enabled)
    .map((s) => s.id)
    .join(',');
}

// ============================================================
// Processing History Persistence (Download + Cleaning Records)
// ============================================================

export function loadDownloadHistory(): DownloadTaskItem[] {
  try {
    const raw = localStorage.getItem(DOWNLOAD_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Mark any interrupted 'downloading' task from previous session as 'error'
    return parsed.slice(0, 150).map((item: DownloadTaskItem) =>
      item.status === 'downloading'
        ? { ...item, status: 'error', error: item.error || '上次会话中断' }
        : item
    );
  } catch {
    return [];
  }
}

export function saveDownloadHistory(items: DownloadTaskItem[]): void {
  try {
    localStorage.setItem(DOWNLOAD_HISTORY_KEY, JSON.stringify(items.slice(0, 150)));
  } catch {
    // ignore storage quota issues
  }
}

export function loadCleaningHistory(): CleaningHistoryRecord[] {
  try {
    const raw = localStorage.getItem(CLEANING_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed.slice(0, 60) as CleaningHistoryRecord[]) : [];
  } catch {
    return [];
  }
}

export function saveCleaningHistory(records: CleaningHistoryRecord[]): void {
  try {
    localStorage.setItem(CLEANING_HISTORY_KEY, JSON.stringify(records.slice(0, 60)));
  } catch {
    // ignore storage quota issues
  }
}

export function buildCleaningHistoryRecord(
  report: CleaningRunReport
): CleaningHistoryRecord {
  return {
    id: `hist-${report.runId}`,
    runId: report.runId,
    createdAt: report.createdAt || Date.now(),
    title: report.title,
    episode: report.episode,
    elapsedMs: report.elapsedMs,
    episodeDurationSec: report.episodeDurationSec,
    inputCount: report.stage0InputCount,
    outputCount: report.finalComments.length,
    targetPerMinute: report.strategyAnalysis.recommendedDensity,
    actualPerMinute: report.actualPerMinute,
    genre: report.strategyAnalysis.resolvedGenre,
    genreReason: report.strategyAnalysis.genreReason,
    windowSec: report.strategyAnalysis.windowSec,
    momentCount: report.moments.length,
    sourceBreakdown: { ...report.sourceBreakdown },
    usage: { ...report.usage },
    stepStats: { ...report.stepStats },
    gateStats: { ...report.gateStats },
    topEntities: report.entityStats.slice(0, 12),
  };
}

export function loadCachedCleaningReports(): Record<string, CleaningRunReport> {
  try {
    const raw = localStorage.getItem(CLEANING_REPORT_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, CleaningRunReport>)
      : {};
  } catch {
    return {};
  }
}

export function saveCachedCleaningReport(report: CleaningRunReport): void {
  try {
    const existing = loadCachedCleaningReports();
    const entries = Object.entries(existing).filter(([id]) => id !== report.runId);
    // Keep up to 12 most recent full reports in localStorage (gracefully shrinking if quota is exceeded)
    entries.unshift([report.runId, report]);
    for (const limit of [12, 8, 5, 3, 1]) {
      try {
        const trimmed = Object.fromEntries(entries.slice(0, limit));
        localStorage.setItem(CLEANING_REPORT_CACHE_KEY, JSON.stringify(trimmed));
        return;
      } catch {
        // try smaller cap
      }
    }
  } catch {
    // ignore
  }
}

export function removeCachedCleaningReport(runId: string): void {
  try {
    const existing = loadCachedCleaningReports();
    if (runId in existing) {
      delete existing[runId];
      localStorage.setItem(CLEANING_REPORT_CACHE_KEY, JSON.stringify(existing));
    }
  } catch {
    // ignore
  }
}

export function clearCachedCleaningReports(): void {
  try {
    localStorage.removeItem(CLEANING_REPORT_CACHE_KEY);
  } catch {
    // ignore
  }
}
