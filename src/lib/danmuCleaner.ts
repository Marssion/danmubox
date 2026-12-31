import type {
  AiModelConfig,
  AiStrategyAnalysis,
  CleanedCommentRecord,
  Cleaning14StepStats,
  CleaningConfig,
  CleaningEntityStat,
  CleaningGateStats,
  CleaningGenre,
  CleaningGenreSelection,
  CleaningRunReport,
  CleaningUsageStats,
  ComplianceAuditEntry,
  EpisodePromptPlaybook,
  EventAssertion,
  EventCard,
  EventEmotion,
  EventTarget,
  IptvExportConfig,
  MediaLookupProfile,
  ParsedDanmuItem,
  ReactionMoment,
  VerifiedMediaContext,
} from '../types/danmu';
import {
  formatSeconds,
  serializeToIptvRawV1,
} from './danmuFormats';
import {
  isOfflineHtmlRuntime,
  markNoBackendRuntime,
} from './runtimeMode';
import {
  estimateAiCallCostYuan,
  recordAiUsageEntry,
} from './aiUsageLedger';

// ============================================================
// AI Proxy Client Helpers (/api/ai-proxy/* + Offline HTML Direct Fetch)
// ============================================================

export interface AiProxyStatus {
  hasServerLlmKey: boolean;
  hasServerEmbeddingKey: boolean;
  serverBaseUrl: string;
  serverModel: string;
  serverEmbeddingBaseUrl: string;
  serverEmbeddingModel: string;
}

const OFFLINE_AI_PROXY_STATUS: AiProxyStatus = {
  hasServerLlmKey: false,
  hasServerEmbeddingKey: false,
  serverBaseUrl: '',
  serverModel: '',
  serverEmbeddingBaseUrl: '',
  serverEmbeddingModel: '',
};

function buildDirectAiEndpoint(baseUrl: string, suffix: string): string {
  const clean = (baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(chat\/completions|models|embeddings)$/i, '');
  if (!clean) {
    throw new Error('请先在设置中填写 AI 接口 Base URL');
  }
  return `${clean}${suffix}`;
}

function buildDirectAiHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const key = (apiKey || '').trim();
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function extractDirectChatContent(choice: unknown): string {
  if (!choice || typeof choice !== 'object') return '';
  const msg = (choice as { message?: { content?: unknown; reasoning_content?: unknown } })
    .message;
  if (!msg) return '';
  if (typeof msg.content === 'string') {
    return msg.content || (typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '');
  }
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
}

export async function getAiProxyStatus(): Promise<AiProxyStatus> {
  if (isOfflineHtmlRuntime()) {
    return { ...OFFLINE_AI_PROXY_STATUS };
  }
  try {
    const res = await fetch('/api/ai-proxy/status');
    if (res.status === 404 || res.status === 405) {
      markNoBackendRuntime();
      return { ...OFFLINE_AI_PROXY_STATUS };
    }
    if (!res.ok) {
      throw new Error(`无法获取 AI 代理状态 (HTTP ${res.status})`);
    }
    return (await res.json()) as AiProxyStatus;
  } catch (err) {
    if (isOfflineHtmlRuntime()) return { ...OFFLINE_AI_PROXY_STATUS };
    throw err;
  }
}

/**
 * Live multi-source media metadata lookup (Douban + Wikipedia ZH + Baidu Baike + Bangumi)
 * Returns verified synopsis, real genres, country/region, year, cast & directors BEFORE LLM runs.
 */
export async function lookupMediaMetadata(
  title: string,
  episode?: string,
  signal?: AbortSignal,
  forceRefresh = false
): Promise<MediaLookupProfile | null> {
  if (isOfflineHtmlRuntime()) return null;
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return null;
  try {
    const res = await fetch('/api/media-lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: cleanTitle,
        episode: episode || '',
        forceRefresh,
      }),
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { profile?: MediaLookupProfile };
    return data.profile || null;
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    return null;
  }
}

/**
 * Immediately extract initial verified keywords & raw danmaku high-frequency candidate keywords
 * when a raw danmaku file is imported so the user can inspect, edit, and verify them in the workbench.
 */
export function extractImportPreviewKeywords(
  items: ParsedDanmuItem[],
  title: string,
  episode: string,
  mediaProfile?: MediaLookupProfile | null
): {
  keywords: string[];
  danmakuCandidates: Array<{ term: string; count: number }>;
  suggestedGenre: CleaningGenre;
} {
  const cleanedTexts = items
    .map((it) => stripLikeCountAndNoise(it.text))
    .filter((t) => t.length >= 2);

  const danmakuCandidates = extractHighFreqNgramCandidates(cleanedTexts, 24);
  const ruleEntities = extractLockedEntities(cleanedTexts, '', title);

  const merged: string[] = [];
  const seen = new Set<string>();
  const push = (w: string) => {
    const s = String(w || '').trim();
    if (s.length < 2 || s.length > 14 || seen.has(s)) return;
    if (ENTITY_STOPWORDS.has(s) || ENTITY_EXTRA_STOP_RE.test(s)) return;
    seen.add(s);
    merged.push(s);
  };

  for (const w of mediaProfile?.keywords || []) push(w);
  for (const a of mediaProfile?.actors || []) {
    const cleanActor = String(a || '').trim();
    if (cleanActor.length >= 2 && cleanedTexts.some((t) => t.includes(cleanActor))) {
      push(cleanActor);
    }
  }
  for (const e of ruleEntities.slice(0, 14)) push(e);

  const sampleTexts: string[] = [];
  if (cleanedTexts.length > 0) {
    const n = Math.min(36, cleanedTexts.length);
    const step = cleanedTexts.length / n;
    for (let i = 0; i < n; i++) {
      sampleTexts.push(cleanedTexts[Math.floor(i * step)]);
    }
  }
  const suggestedGenre = inferRuleGenre(title, episode, sampleTexts, mediaProfile).genre;

  return {
    keywords: merged.slice(0, 28),
    danmakuCandidates: danmakuCandidates.filter((c) => !seen.has(c.term)).slice(0, 16),
    suggestedGenre,
  };
}

/**
 * Resolves the effective AI config for high-precision tasks (episode dossier drafting, entity glossary, and final LLM audit).
 * Falls back transparently to the main aiConfig when no independent auditModel is specified.
 */
export function resolveAuditAiConfig(aiConfig: AiModelConfig): AiModelConfig {
  const auditModel = (aiConfig.auditModel || '').trim();
  const auditBaseUrl = (aiConfig.auditBaseUrl || '').trim();
  const auditApiKey = (aiConfig.auditApiKey || '').trim();
  if (!auditModel && !auditBaseUrl && !auditApiKey) return aiConfig;
  return {
    ...aiConfig,
    model: auditModel || aiConfig.model,
    baseUrl: auditBaseUrl || aiConfig.baseUrl,
    apiKey: auditApiKey || aiConfig.apiKey,
  };
}

// Hard broadcast red lines that can NEVER be exempted by any per-episode plotSafeExemptions list
const HARD_REDLINE_NEVER_EXEMPT_RE =
  /(台独|港独|藏独|疆独|民进党|国民党|蔡英文|赖清德|柯文哲|武统|反华|辱华|境外势力|六四|8964|天安门事件|中共|共产党|中央政府|国务院|领导人|广电|审核员|翻墙|\bvpn\b|油管|youtube|推特|twitter|脸书|facebook|火箭军|战略支援部队|色情|黄片|约炮|嫖娼|裸聊|卖淫|强奸|轮奸|乱伦|自杀|跳楼|割腕|上吊|吊死|吊人|悬梁|抹脖子|喝农药|割脉|吸毒|大麻|冰毒|海洛因|溜冰|开盒|人肉搜索|传销|邪教|法轮|网赌|赌球|博彩|刷单|兼职日结|加v|加微|vx|v信|微信|扫码|拼多多|淘宝|闲鱼|外挂|代练|傻逼|傻壁|煞笔|沙比|铸币|猪鼻|肺雾|泡泡茶壶|泡泡壶|操你|草泥马|妈的|他妈|特么|尼玛|密码的|虾头|卧槽|握草|我操|我草|滚蛋|贱人|婊子|nmsl|cnm|tmd|\bsb\b|[💩🖕🤮])/iu;

const UNSAFE_TYPO_VERB_PREFIX_RE =
  /^(?:无视|忽视|吐槽|喜欢|讨厌|支持|反对|心疼|表白|吹爆|致敬|启动|登场|回归|再见|欢迎|感谢|恭喜|保护|欺负|针对|嘲讽|评价|看好|怀疑|觉得|感觉|以为|变成|成为|超越|打败)/;

function isSafeTypoPair(wrong: string, right: string): boolean {
  const w = wrong.trim();
  const r = right.trim();
  if (w.length < 2 || w.length > 10 || r.length < 2 || r.length > 10) return false;
  if (w === r) return false;
  if (HARD_REDLINE_NEVER_EXEMPT_RE.test(r)) return false;
  // Never allow substring containment (e.g. "甜甜圈女" -> "灯神" or "小祥" <-> "祥子" collisions)
  if (w.includes(r) || r.includes(w)) return false;
  // Reject verb/action phrases (e.g. "无视灯" -> "灯神")
  if (UNSAFE_TYPO_VERB_PREFIX_RE.test(w)) return false;
  const bothCjk = /^[\u4e00-\u9fa5]+$/.test(w) && /^[\u4e00-\u9fa5]+$/.test(r);
  if (bothCjk) {
    // True Chinese homophone/shape typos of proper nouns must preserve character length (blocks nicknames like "客服小祥"->"祥子", "甜甜圈女"->"灯神")
    if (w.length !== r.length) return false;
    // Block fan nickname/numeral prefixes (e.g. "二硕"->"钟硕", "小祥"->"祥子") when right does not share that prefix
    if (/^[一二三四五六七八九十大小老阿]/.test(w) && w[0] !== r[0]) return false;
  }
  return true;
}

const GENERIC_SAFE_REACTION_TERM_RE =
  /^(?:好看|好听|可爱|哈哈|哈哈哈|笑死|笑死了|心疼|加油|厉害|帅气|漂亮|感动|好帅|好美|太帅|太美|太可爱|太好了|来了|开始|结束|真的|居然|有点|怎么|为什么|不是|可以|不错|喜欢|期待|震撼|泪目|破防|无语|离谱|逆天|绝了|神仙|主角|女主|男主|反派|老师|师父|大人|公子|小姐|姑娘|少爷|夫人|剧情|演技|画风|配音|音乐|bgm|特效|台词|镜头|片段|名场面|高能|泪崩|好甜|好虐|好惨|好强|太强|好燃|太燃|好笑|好酷|经典|童年|回忆|情怀|致敬|辛苦|感谢|支持|祝福|平安|快乐|开心|幸福)$/i;

/**
 * Extracts the top recurring raw danmaku phrases of THIS specific episode (sorted by weighted count).
 * Fed into existing Stage 1.5 / Stage 2 LLM calls (zero extra API requests) so the model can
 * self-diagnose show-specific sponsor/activity/off-topic spam AND character alias groups on ANY new show.
 */
function extractTopRecurringPhrases(
  entries: Array<{ text: string; weight?: number }>,
  limit = 25
): string[] {
  const buckets = new Map<string, { display: string; count: number }>();
  for (const entry of entries) {
    const clean = stripLikeCountAndNoise(entry.text).replace(/\s+/g, ' ').trim();
    const charLen = Array.from(clean).length;
    if (charLen < 3 || charLen > 32) continue;
    const norm = clean
      .toLowerCase()
      .replace(/[\s，,。\.！!？?、；;：:…—\-~～·"'“”‘’()（）【】\[\]]+/g, '');
    if (Array.from(norm).length < 2) continue;
    const weight = Math.max(1, Number(entry.weight) || 1);
    const prev = buckets.get(norm);
    if (prev) {
      prev.count += weight;
      if (clean.length < prev.display.length) prev.display = clean;
    } else {
      buckets.set(norm, { display: clean, count: weight });
    }
  }
  return Array.from(buckets.values())
    .filter((b) => b.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((b) => `${b.display} (×${b.count})`);
}

/**
 * Normalizes and safety-sanitizes an LLM-generated or user-edited per-episode cleaning playbook.
 * Guarantees hard broadcast red lines can NEVER sneak into plotSafeExemptions,
 * and generic everyday reaction words can NEVER sneak into episodeNoiseTerms.
 */
export function normalizeEpisodePlaybook(raw: unknown): EpisodePromptPlaybook | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const toneGuidance = String(obj.toneGuidance ?? obj.tone_guidance ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
  const memeAndCrossoverNotes = String(
    obj.memeAndCrossoverNotes ?? obj.meme_and_crossover_notes ?? ''
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

  const rawTypoPairs = Array.isArray(obj.typoPairs ?? obj.typo_pairs)
    ? ((obj.typoPairs ?? obj.typo_pairs) as unknown[])
    : [];
  const seenWrong = new Set<string>();
  const typoPairs: Array<{ wrong: string; right: string }> = [];
  for (const item of rawTypoPairs) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const wrong = String(rec.wrong ?? rec.from ?? '').trim();
    const right = String(rec.right ?? rec.to ?? '').trim();
    if (isSafeTypoPair(wrong, right) && !seenWrong.has(wrong)) {
      seenWrong.add(wrong);
      typoPairs.push({ wrong, right });
      if (typoPairs.length >= 12) break;
    }
  }

  const rawExemptions = Array.isArray(obj.plotSafeExemptions ?? obj.plot_safe_exemptions)
    ? ((obj.plotSafeExemptions ?? obj.plot_safe_exemptions) as unknown[])
    : [];
  const plotSafeExemptions = Array.from(
    new Set(
      rawExemptions
        .map((e) => String(e || '').trim())
        .filter(
          (e) =>
            e.length >= 2 &&
            e.length <= 10 &&
            !HARD_REDLINE_NEVER_EXEMPT_RE.test(e)
        )
    )
  ).slice(0, 12);

  const rawNoiseTerms = Array.isArray(obj.episodeNoiseTerms ?? obj.episode_noise_terms)
    ? ((obj.episodeNoiseTerms ?? obj.episode_noise_terms) as unknown[])
    : [];
  const episodeNoiseTerms = Array.from(
    new Set(
      rawNoiseTerms
        .map((e) => String(e || '').trim())
        .filter((e) => {
          const cLen = Array.from(e).length;
          return (
            cLen >= 2 &&
            cLen <= 16 &&
            !GENERIC_SAFE_REACTION_TERM_RE.test(e) &&
            !plotSafeExemptions.includes(e)
          );
        })
    )
  ).slice(0, 12);

  const rawAliasGroups = Array.isArray(obj.aliasGroups ?? obj.alias_groups)
    ? ((obj.aliasGroups ?? obj.alias_groups) as unknown[])
    : [];
  const aliasGroups: string[][] = [];
  const seenGroupKeys = new Set<string>();
  for (const grp of rawAliasGroups) {
    if (!Array.isArray(grp)) continue;
    const members = Array.from(
      new Set(
        grp
          .map((m) => String(m || '').trim())
          .filter((m) => {
            const cLen = Array.from(m).length;
            return cLen >= 2 && cLen <= 14 && !ENTITY_STOPWORDS.has(m);
          })
      )
    ).slice(0, 6);
    if (members.length >= 2) {
      const key = [...members].sort().join('|').toLowerCase();
      if (!seenGroupKeys.has(key)) {
        seenGroupKeys.add(key);
        aliasGroups.push(members);
        if (aliasGroups.length >= 12) break;
      }
    }
  }

  if (
    !toneGuidance &&
    typoPairs.length === 0 &&
    plotSafeExemptions.length === 0 &&
    !memeAndCrossoverNotes &&
    episodeNoiseTerms.length === 0 &&
    aliasGroups.length === 0
  ) {
    return undefined;
  }

  return {
    toneGuidance,
    typoPairs,
    plotSafeExemptions,
    memeAndCrossoverNotes,
    ...(episodeNoiseTerms.length > 0 ? { episodeNoiseTerms } : {}),
    ...(aliasGroups.length > 0 ? { aliasGroups } : {}),
  };
}

function matchesWithPlotSafeExemptions(
  text: string,
  ruleRe: RegExp,
  exemptions?: string[]
): boolean {
  if (!ruleRe.test(text)) return false;
  if (!exemptions || exemptions.length === 0) return true;
  if (HARD_REDLINE_NEVER_EXEMPT_RE.test(text)) return true;
  let stripped = text;
  let touched = false;
  for (const term of exemptions) {
    if (!term || term.length < 2 || HARD_REDLINE_NEVER_EXEMPT_RE.test(term)) continue;
    const re = new RegExp(escapeRegExp(term), 'gi');
    if (re.test(stripped)) {
      touched = true;
      re.lastIndex = 0;
      stripped = stripped.replace(re, ' ');
    }
  }
  if (!touched) return true;
  return ruleRe.test(stripped);
}

export function formatPlaybookForCreation(playbook?: EpisodePromptPlaybook): string {
  if (!playbook) return '';
  const parts: string[] = [];
  if (playbook.toneGuidance) {
    parts.push(`本片弹幕口吻与雷区：${playbook.toneGuidance}`);
  }
  if (playbook.memeAndCrossoverNotes) {
    parts.push(`本片热梗/谐音梗与联动提醒：${playbook.memeAndCrossoverNotes}`);
  }
  if (playbook.typoPairs.length > 0) {
    parts.push(
      `本片易错专名纠偏：${playbook.typoPairs
        .slice(0, 8)
        .map((p) => `${p.wrong}→${p.right}`)
        .join('、')}`
    );
  }
  if (playbook.aliasGroups && playbook.aliasGroups.length > 0) {
    parts.push(
      `角色/译名等价称呼（请保持指代统一不张冠李戴）：${playbook.aliasGroups
        .slice(0, 8)
        .map((g) => g.join('='))
        .join('；')}`
    );
  }
  if (playbook.episodeNoiseTerms && playbook.episodeNoiseTerms.length > 0) {
    parts.push(
      `本集检出的非剧情杂讯/赞助/活动/无关刷屏词（遇到直接返回 comments:[]）：${playbook.episodeNoiseTerms
        .slice(0, 10)
        .join('、')}`
    );
  }
  return parts.length > 0 ? `\n本集定向清洗策略简报：${parts.join(' | ')}` : '';
}

export function formatPlaybookForAudit(playbook?: EpisodePromptPlaybook): string {
  if (!playbook) return '';
  const lines: string[] = [];
  if (playbook.toneGuidance) {
    lines.push(`本片终审口吻指引：${playbook.toneGuidance}`);
  }
  if (playbook.plotSafeExemptions.length > 0) {
    lines.push(
      `本片正常剧情词（非违规，勿误删）：${playbook.plotSafeExemptions.join('、')}`
    );
  }
  if (playbook.memeAndCrossoverNotes) {
    lines.push(`本片热梗/谐音梗与联动保留说明：${playbook.memeAndCrossoverNotes}`);
  }
  if (playbook.typoPairs.length > 0) {
    lines.push(
      `本片已知常见错别字参考：${playbook.typoPairs
        .slice(0, 8)
        .map((p) => `${p.wrong}→${p.right}`)
        .join('、')}`
    );
  }
  if (playbook.aliasGroups && playbook.aliasGroups.length > 0) {
    lines.push(
      `本片角色/译名等价别名组（同一组指代同一角色/概念，勿误判串台或强行回退规范译名）：${playbook.aliasGroups
        .slice(0, 8)
        .map((g) => g.join('='))
        .join('；')}`
    );
  }
  if (playbook.episodeNoiseTerms && playbook.episodeNoiseTerms.length > 0) {
    lines.push(
      `本集自动识别的非剧情杂讯/赞助/活动/无关刷屏词（成片若漏网请直接 remove）：${playbook.episodeNoiseTerms
        .slice(0, 10)
        .join('、')}`
    );
  }
  return lines.join('\n');
}

/**
 * Optional one-click AI assistant in the workbench to synthesize episode-specific synopsis,
 * refined setting notes, verified character/term keywords, AND a tailored per-episode cleaning playbook
 * in the SAME single LLM call (zero extra requests).
 */
export async function draftEpisodeDossierWithAi(params: {
  title: string;
  episode: string;
  items: ParsedDanmuItem[];
  mediaProfile?: MediaLookupProfile | null;
  currentSynopsis?: string;
  existingGenrePool?: string[];
  aiConfig: AiModelConfig;
  signal?: AbortSignal;
}): Promise<{
  settingNotes: string;
  episodeTitle: string;
  episodeSynopsis: string;
  keywords: string[];
  recommendedGenre: CleaningGenre;
  preciseGenres: string[];
  newGenreTags: string[];
  promptPlaybook?: EpisodePromptPlaybook;
  usage: {
    model: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
    estimatedCostYuan: number;
  };
}> {
  const {
    title,
    episode,
    items,
    mediaProfile,
    currentSynopsis,
    existingGenrePool,
    aiConfig,
    signal,
  } = params;
  const cleanedTexts = items
    .map((it) => ({ time: it.time, text: stripLikeCountAndNoise(it.text) }))
    .filter((x) => x.text.length >= 2);

  // Sample 45 timeline-ordered danmaku snapshots across the episode
  const timelineSamples: string[] = [];
  if (cleanedTexts.length > 0) {
    const sampleN = Math.min(45, cleanedTexts.length);
    const step = cleanedTexts.length / sampleN;
    for (let i = 0; i < sampleN; i++) {
      const item = cleanedTexts[Math.floor(i * step)];
      timelineSamples.push(`[${formatSeconds(item.time)}] ${item.text}`);
    }
  }
  const highFreq = extractHighFreqNgramCandidates(
    cleanedTexts.map((x) => x.text),
    24
  );
  const topRecurringPhrases = extractTopRecurringPhrases(cleanedTexts, 25);

  const knownPool = mergeGenreTagPool(existingGenrePool || []);
  const knownPoolSet = new Set(knownPool);

  const systemPrompt = `你是资深影视动漫资料编辑与弹幕清洗策略架构师。请结合作品联网档案（全剧简介、国家/地区、题材、演职员表）与本集按时间轴抽样的真实观众弹幕、全集最高频重复原句（top_recurring_phrases），一次性整理「当集核实档案」与「本集定向清洗策略简报」，供后续清洗与终审阶段自适应匹配本片特点。
要求：
1. setting_notes（20~65字）：明确作品真实年代、国家/地区、题材风格与核心设定边界（例如西式奇幻剧注明“非中式古装”，存在前作/续作/同世界观联动时一并注明）。
2. episode_title（6~24字）：提炼本集简洁准确的单集标题或主题（如原集名已有看点可精炼保留）。
3. episode_synopsis（60~150字）：结合全剧简介与本集时间轴弹幕讨论的剧情推进，客观概括本集发生的主要剧情、出场关键角色与核心冲突/看点（严禁瞎编弹幕和简介中毫无依据的剧透）。
4. keywords（10~28个字符串）：**完整列出本作品核心主角、重要配角、同世界观联动角色及其公认简称/昵称/英文名**，以及主要演员/声优名、核心组织/门派/地名/专属术语；**严禁收录普通名词及高频动作/状态热词**（如“乐队”“舞台”“剧情”“画风”“镜头”“粉丝”“发力”“破防”“炸场”“启动”“名场面”“修罗场”等一律不要放进 keywords）。
5. precise_genres（2~5个精准中文类型词）：优先从已知类型词池 [${knownPool.slice(0, 48).join('、')}] 中挑选最贴切的细分类型词；**若作品具备更精准、词池尚未收录的细分类型，请直接输出新类型词**，系统会自动加入词池。
6. recommended_genre：从 ["anime", "costume", "modern"] 中选 1 个作为时间窗口节奏档位（动画/番剧→anime，古装/仙侠/玄幻/武侠/宫廷/历史→costume，现代/都市/家庭/悬疑/科幻/年代/综艺→modern）。
7. prompt_playbook（本集自适应诊断策略简报，直接服务下游改写、机审与终审）：
   - tone_guidance（25~70字）：针对本片题材与观众生态的弹幕口吻与雷区提示（例如悬疑剧防剧透、历史/年代剧保持贴合语感、动漫/喜剧短脆玩梗）。
   - typo_pairs（0~8项 [{"wrong":"...","right":"..."}]）：**仅限严格等长的专有名词同音/形近错字对**（如“宇浩→雨浩”“东儿→冬儿”“菲伦→费伦”）或明确英文拼写错误；**严禁放入角色外号/粉丝昵称及动宾短语**，且严禁填会误伤日常词的片段，没有就返回 []。
   - plot_safe_exemptions（0~8个短词）：本片剧情本身会正常出现、不可被通用规则误杀的边界词（例如军旅/航海片里的“海军/老兵”、年代/穿越片里的具体年份、警匪片里的“反诈/炸药”、电竞体育片里的“战队/夺冠”等；严禁放入脏话或违禁词，无则返回 []）。
   - meme_and_crossover_notes（0~80字）：本片高频谐音梗/黑话（提醒下游不要按字面硬翻）或同世界观前作/联动角色提醒，无则空字符串。
   - episode_noise_terms（0~10个短词）：**结合 top_recurring_phrases 与样本主动诊断本集特有的场外非剧情杂讯词**——例如本片赞助商/品牌广告词、视频平台本集专属互动活动/冲热度口号、本集高频出现的无关作品推番安利片名、饭圈超话/拉踩口号等（每词 2~16 字，仅针对本集生效；**严禁放入本剧角色名、正常剧情词或通用好评词**，若无明显场外刷屏则返回 []）。
   - alias_groups（0~10组二维字符串数组，如 [["赵无极","赵老师","老赵"],["欣梅尔","辛美尔"]]）：本片同一角色或专名的规范名、常见简称、尊称、粉丝昵称或不同音译名分组，帮助下游正确识别同一指代，无则返回 []。
仅输出一个合法 JSON 对象：
{"setting_notes":"...","episode_title":"...","episode_synopsis":"...","keywords":["..."],"precise_genres":["..."],"recommended_genre":"...","prompt_playbook":{"tone_guidance":"...","typo_pairs":[],"plot_safe_exemptions":[],"meme_and_crossover_notes":"","episode_noise_terms":[],"alias_groups":[]}}`;

  const userPayload = JSON.stringify({
    title,
    episode,
    media_profile: mediaProfile
      ? {
          matched_title: mediaProfile.matchedTitle,
          year: mediaProfile.year,
          countries: mediaProfile.countries,
          genres: mediaProfile.genres,
          actors: mediaProfile.actors,
          synopsis: currentSynopsis || mediaProfile.synopsis,
          extra_background: mediaProfile.wikiExtract,
          fetched_episode_synopsis: mediaProfile.episodeSynopsis,
        }
      : { synopsis: currentSynopsis || '' },
    high_freq_terms: highFreq,
    top_recurring_phrases: topRecurringPhrases,
    timeline_danmaku_samples: timelineSamples,
  });

  const dossierAiConfig = resolveAuditAiConfig(aiConfig);
  const res = await callAiChat(
    dossierAiConfig,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload },
    ],
    { temperature: 0.2, maxTokens: 1900, signal }
  );

  const parsed = extractJsonObject<{
    setting_notes?: string;
    episode_title?: string;
    episode_synopsis?: string;
    keywords?: unknown[];
    precise_genres?: unknown[];
    recommended_genre?: string;
    prompt_playbook?: unknown;
  }>(res.content);

  if (!parsed) {
    throw new Error('模型未能返回结构化的当集档案 JSON，请重试');
  }

  const preciseGenres = Array.isArray(parsed.precise_genres)
    ? Array.from(
        new Set(
          parsed.precise_genres
            .map((g) => normalizeGenreTag(String(g || '')))
            .filter(Boolean)
        )
      ).slice(0, 6)
    : [];

  const newGenreTags = preciseGenres.filter((g) => !knownPoolSet.has(g));

  const recommendedGenre: CleaningGenre =
    parsed.recommended_genre === 'anime' ||
    parsed.recommended_genre === 'costume' ||
    parsed.recommended_genre === 'modern'
      ? parsed.recommended_genre
      : preciseGenres.length > 0
        ? inferBucketFromGenreTags(preciseGenres)
        : inferRuleGenre(
            title,
            episode,
            cleanedTexts.slice(0, 40).map((x) => x.text),
            mediaProfile
          ).genre;

  const keywords = Array.isArray(parsed.keywords)
    ? Array.from(
        new Set(
          parsed.keywords
            .map((k) => String(k || '').trim())
            .filter(
              (k) =>
                k.length >= 2 &&
                k.length <= 14 &&
                !ENTITY_STOPWORDS.has(k) &&
                !ENTITY_EXTRA_STOP_RE.test(k)
            )
        )
      ).slice(0, 26)
    : [];

  const promptPlaybook = normalizeEpisodePlaybook(parsed.prompt_playbook);
  const promptTokens = Number(res.usage?.promptTokens || 0);
  const completionTokens = Number(res.usage?.completionTokens || 0);
  const cachedTokens = Number(res.usage?.cachedTokens || 0);
  const totalTokens = promptTokens + completionTokens;
  const estimatedCostYuan = estimateAiCallCostYuan(
    { promptTokens, completionTokens, cachedTokens },
    dossierAiConfig
  );

  recordAiUsageEntry({
    module: 'dossier',
    title: `${title} ${episode}`.trim(),
    model: dossierAiConfig.model,
    requests: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    estimatedCostYuan,
    note: `提炼关键词 ${keywords.length} 个`,
  });

  return {
    settingNotes: String(parsed.setting_notes || '').trim(),
    episodeTitle: String(parsed.episode_title || '').trim(),
    episodeSynopsis: String(parsed.episode_synopsis || '').trim(),
    keywords,
    recommendedGenre,
    preciseGenres,
    newGenreTags,
    promptPlaybook,
    usage: {
      model: dossierAiConfig.model,
      promptTokens,
      completionTokens,
      cachedTokens,
      totalTokens,
      estimatedCostYuan,
    },
  };
}

export async function fetchAiModels(
  baseUrl: string,
  apiKey?: string
): Promise<{ models: string[]; latencyMs: number }> {
  const runDirect = async () => {
    const url = buildDirectAiEndpoint(baseUrl, '/models');
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: apiKey?.trim()
          ? { Authorization: `Bearer ${apiKey.trim()}` }
          : undefined,
      });
    } catch {
      throw new Error(
        `离线 HTML 浏览器直连 ${url} 失败：请检查网络或确认该 AI 服务商允许浏览器 CORS 跨域（如禁用跨域请改用 Mac/Win 桌面客户端）。`
      );
    }
    const latencyMs = Date.now() - started;
    const text = await res.text();
    let parsed: { data?: Array<{ id?: string }>; error?: { message?: string } | string } = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      // ignore
    }
    if (!res.ok) {
      const errMsg =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error?.message || `获取模型列表失败 (HTTP ${res.status})`;
      throw new Error(errMsg);
    }
    const models = Array.isArray(parsed.data)
      ? parsed.data
          .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
          .filter(Boolean)
      : [];
    return { models, latencyMs };
  };

  if (isOfflineHtmlRuntime()) {
    return runDirect();
  }

  let res: Response;
  try {
    res = await fetch('/api/ai-proxy/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey }),
    });
  } catch {
    markNoBackendRuntime();
    return runDirect();
  }

  if (res.status === 404 || res.status === 405) {
    markNoBackendRuntime();
    return runDirect();
  }

  const data = (await res.json()) as {
    models?: string[];
    latencyMs?: number;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `获取模型列表失败 (HTTP ${res.status})`);
  }
  return {
    models: Array.isArray(data.models) ? data.models : [],
    latencyMs: data.latencyMs || 0,
  };
}

export async function testAiConnection(
  baseUrl: string,
  apiKey: string | undefined,
  model: string
): Promise<{ ok: boolean; reply: string; latencyMs: number }> {
  const runDirect = async () => {
    const url = buildDirectAiEndpoint(baseUrl, '/chat/completions');
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: buildDirectAiHeaders(apiKey),
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'Reply OK' }],
          temperature: 0,
          max_tokens: 16,
        }),
      });
    } catch {
      throw new Error(
        `离线 HTML 浏览器直连 ${url} 失败：请检查网络、API Key 或确认服务商允许浏览器 CORS 跨域（如 DeepSeek / OpenAI / OpenRouter），或改用 Mac/Win 桌面客户端。`
      );
    }
    const latencyMs = Date.now() - started;
    const text = await res.text();
    let parsed: {
      choices?: unknown[];
      error?: { message?: string } | string;
    } = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      // ignore
    }
    if (!res.ok) {
      const errMsg =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error?.message || `连接模型失败 (HTTP ${res.status})`;
      throw new Error(errMsg);
    }
    const reply = extractDirectChatContent(parsed.choices?.[0]).trim() || 'OK';
    return { ok: true, reply, latencyMs };
  };

  if (isOfflineHtmlRuntime()) {
    return runDirect();
  }

  let res: Response;
  try {
    res = await fetch('/api/ai-proxy/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey, model }),
    });
  } catch {
    markNoBackendRuntime();
    return runDirect();
  }

  if (res.status === 404 || res.status === 405) {
    markNoBackendRuntime();
    return runDirect();
  }

  const data = (await res.json()) as {
    ok?: boolean;
    reply?: string;
    latencyMs?: number;
    error?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `连接模型失败 (HTTP ${res.status})`);
  }
  return {
    ok: true,
    reply: data.reply || 'OK',
    latencyMs: data.latencyMs || 0,
  };
}

interface ChatCallResult {
  content: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
  };
  latencyMs: number;
}

async function callAiChat(
  aiConfig: AiModelConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  options: { temperature?: number; maxTokens?: number; signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<ChatCallResult> {
  const timeoutMs = Math.max(15_000, options.timeoutMs ?? 75_000);
  const timeoutController = new AbortController();
  let timedOut = false;
  const onParentAbort = () => timeoutController.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      const abortErr = new Error('已取消清洗');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  const runDirect = async (): Promise<ChatCallResult> => {
    const url = buildDirectAiEndpoint(aiConfig.baseUrl, '/chat/completions');
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: buildDirectAiHeaders(aiConfig.apiKey),
        body: JSON.stringify({
          model: aiConfig.model,
          messages,
          temperature: options.temperature ?? aiConfig.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 2400,
        }),
        signal: timeoutController.signal,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new Error(
        `离线 HTML 浏览器直连 AI 接口 (${url}) 失败，请检查网络或确认该接口支持浏览器 CORS 跨域`
      );
    }
    const latencyMs = Date.now() - started;
    const text = await res.text();
    let parsed: {
      choices?: unknown[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_cache_hit_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
      error?: { message?: string } | string;
    } = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      // ignore
    }
    if (!res.ok) {
      const errMsg =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error?.message || `LLM 请求失败 (HTTP ${res.status})`;
      const err = new Error(errMsg);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    return {
      content: extractDirectChatContent(parsed.choices?.[0]),
      usage: {
        promptTokens: Number(parsed.usage?.prompt_tokens || 0),
        completionTokens: Number(parsed.usage?.completion_tokens || 0),
        cachedTokens: Number(
          parsed.usage?.prompt_tokens_details?.cached_tokens ??
            parsed.usage?.prompt_cache_hit_tokens ??
            0
        ),
      },
      latencyMs,
    };
  };

  try {
    if (isOfflineHtmlRuntime()) {
      return await runDirect();
    }

    let res: Response;
    try {
      res = await fetch('/api/ai-proxy/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: aiConfig.baseUrl,
          apiKey: aiConfig.apiKey,
          model: aiConfig.model,
          messages,
          temperature: options.temperature ?? aiConfig.temperature ?? 0.7,
          maxTokens: options.maxTokens ?? 2400,
        }),
        signal: timeoutController.signal,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      markNoBackendRuntime();
      return await runDirect();
    }

    if (res.status === 404 || res.status === 405) {
      markNoBackendRuntime();
      return await runDirect();
    }

    const data = (await res.json()) as Partial<ChatCallResult> & {
      error?: string;
      status?: number;
    };
    if (!res.ok) {
      const err = new Error(data.error || `LLM 请求失败 (HTTP ${res.status})`);
      (err as Error & { status?: number }).status = data.status || res.status;
      throw err;
    }
    return {
      content: data.content || '',
      usage: {
        promptTokens: Number(data.usage?.promptTokens || 0),
        completionTokens: Number(data.usage?.completionTokens || 0),
        cachedTokens: Number(data.usage?.cachedTokens || 0),
      },
      latencyMs: data.latencyMs || 0,
    };
  } catch (err) {
    if (timedOut && !(options.signal?.aborted)) {
      const timeoutErr = new Error(`LLM 单次请求超时（>${Math.round(timeoutMs / 1000)}s），将自动重试`);
      (timeoutErr as Error & { status?: number }).status = 408;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onParentAbort);
    }
  }
}

async function callAiEmbeddings(
  aiConfig: AiModelConfig,
  input: string[],
  signal?: AbortSignal
): Promise<{ embeddings: number[][]; tokens: number }> {
  const runDirect = async () => {
    const url = buildDirectAiEndpoint(
      aiConfig.embeddingBaseUrl || aiConfig.baseUrl,
      '/embeddings'
    );
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: buildDirectAiHeaders(aiConfig.embeddingApiKey || aiConfig.apiKey),
        body: JSON.stringify({
          model: aiConfig.embeddingModel,
          input,
        }),
        signal,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new Error(`离线 HTML 浏览器直连向量接口 (${url}) 失败`);
    }
    const parsed = (await res.json()) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
      usage?: { total_tokens?: number };
      error?: { message?: string } | string;
    };
    if (!res.ok || !Array.isArray(parsed.data)) {
      const errMsg =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error?.message || `向量接口请求失败 (HTTP ${res.status})`;
      throw new Error(errMsg);
    }
    const sorted = parsed.data
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((item) => item.embedding || []);
    return {
      embeddings: sorted,
      tokens: Number(parsed.usage?.total_tokens || 0),
    };
  };

  if (isOfflineHtmlRuntime()) {
    return runDirect();
  }

  let res: Response;
  try {
    res = await fetch('/api/ai-proxy/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: aiConfig.embeddingBaseUrl || aiConfig.baseUrl,
        apiKey: aiConfig.embeddingApiKey || aiConfig.apiKey,
        model: aiConfig.embeddingModel,
        input,
      }),
      signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    markNoBackendRuntime();
    return runDirect();
  }

  if (res.status === 404 || res.status === 405) {
    markNoBackendRuntime();
    return runDirect();
  }

  const data = (await res.json()) as {
    embeddings?: number[][];
    tokens?: number;
    error?: string;
  };
  if (!res.ok || !Array.isArray(data.embeddings)) {
    throw new Error(data.error || `向量接口请求失败 (HTTP ${res.status})`);
  }
  return {
    embeddings: data.embeddings,
    tokens: Number(data.tokens || 0),
  };
}

// ============================================================
// Genre Profiles & Rule Lexicons
// ============================================================

export const GENRE_PROFILES: Record<
  CleaningGenre,
  {
    label: string;
    windowSec: number;
    simThreshold: number;
    desc: string;
  }
> = {
  anime: {
    label: '动画 / 番剧',
    windowSec: 18,
    simThreshold: 0.48,
    desc: '快节奏短反应、名场面集中，18s 滑窗聚合',
  },
  costume: {
    label: '古装 / 玄幻 / 仙侠',
    windowSec: 24,
    simThreshold: 0.45,
    desc: '强人物关系、招式设定与台词伏笔，24s 滑窗聚合 + 实体锁定',
  },
  modern: {
    label: '现代 / 都市 / 悬疑',
    windowSec: 20,
    simThreshold: 0.47,
    desc: '日常对话、推理与情绪共鸣为主，20s 滑窗聚合',
  },
};

export const GENRE_TAG_GROUPS: Array<{
  group: string;
  bucket: CleaningGenre;
  tags: string[];
}> = [
  {
    group: '古装 · 奇幻 · 仙侠',
    bucket: 'costume',
    tags: [
      '古装',
      '玄幻',
      '仙侠',
      '武侠',
      '奇幻',
      '权谋',
      '宫廷',
      '宅斗',
      '历史',
      '神话',
      '穿越',
      '重生',
      '古偶',
      '经商种田',
    ],
  },
  {
    group: '动画 · 国漫 · 番剧',
    bucket: 'anime',
    tags: [
      '国漫',
      '3D动画',
      '2D番剧',
      '日漫',
      '热血动漫',
      '修仙动漫',
      '机甲',
      '治愈番',
      '搞笑番',
      '少儿动画',
    ],
  },
  {
    group: '现代 · 都市 · 情感',
    bucket: 'modern',
    tags: [
      '现代',
      '都市',
      '家庭',
      '年代',
      '爱情',
      '甜宠',
      '青春',
      '校园',
      '职场',
      '商战',
      '医疗',
      '律政',
      '轻喜剧',
    ],
  },
  {
    group: '悬疑 · 动作 · 科幻 · 纪实',
    bucket: 'modern',
    tags: [
      '悬疑',
      '刑侦',
      '推理',
      '谍战',
      '犯罪',
      '动作',
      '科幻',
      '末世',
      '惊悚',
      '军旅',
      '战争',
      '竞技',
      '喜剧',
      '综艺',
      '纪录片',
    ],
  },
];

export const PRESET_GENRE_TAGS: string[] = Array.from(
  new Set(GENRE_TAG_GROUPS.flatMap((g) => g.tags))
);

export function normalizeGenreTag(raw: string): string {
  const s = String(raw || '')
    .replace(/^[#＃【\[\s]+|[】\]\s]+$/g, '')
    .trim();
  if (s.length < 2 || s.length > 12) return '';
  if (/^(自动|其他|未知|默认|电视|电视剧|电影|剧集)$/.test(s)) return '';
  return s;
}

export function mergeGenreTagPool(customTags: string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of [...PRESET_GENRE_TAGS, ...customTags]) {
    const clean = normalizeGenreTag(t);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function inferBucketFromGenreTags(tags: string[]): CleaningGenre {
  const joined = tags.join(' ');
  if (/(动画|动漫|国漫|日漫|番剧|二次元|机甲|少儿动画|治愈番|搞笑番)/.test(joined)) {
    return 'anime';
  }
  if (/(古装|古偶|玄幻|仙侠|武侠|权谋|宫廷|宅斗|历史|神话|修仙|种田)/.test(joined)) {
    return 'costume';
  }
  return 'modern';
}

const VALID_EMOTIONS: EventEmotion[] = [
  '开心',
  '惊讶',
  '感动',
  '愤怒',
  '吐槽',
  '紧张',
  '期待',
  '喜爱',
  '疑惑',
  '悲伤',
  '平静',
];

const VALID_TARGETS: EventTarget[] = [
  '剧情',
  '角色',
  '演员',
  '画面',
  '音乐',
  '台词',
  '其他',
];

const VALID_ASSERTIONS: EventAssertion[] = [
  'fact',
  'question',
  'guess',
  'reaction',
  'opinion',
  'sarcasm',
  'emotion',
];

// Platform-specific terms (Bilibili, Tencent, iQIYI, Youku, Mango, Douyin, Xiaohongshu, etc.)
const PLATFORM_TERM_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /(一键三连|求三连|已三连|记得三连|必须三连|先三连|三连走起|点赞投币|投币收藏|投币|硬币|白嫖|下次一定|充电|大航海|舰长|提督|总督|求点赞|点个?赞|点赞点赞|给个赞|赞一个|发个?表情包|举个?爪|扣个?1|点亮小红心|点个?红心)/i,
    label: '平台互动特征词（三连/点赞/投币/表情包/收藏等）',
  },
  {
    re: /(点个?关注|求关注|已关注|关注了|取消关注|取关|追番|追更打卡|追剧打卡|大会员|小破站|破站|b站|B站|哔哩哔哩|bilibili|up主|UP主|阿婆主|百大|审核大大|鹅少)/i,
    label: '视频平台特征词（B站/鹅少/关注/追番/UP主等）',
  },
  {
    re: /(弹幕护体|弹幕礼仪|弹幕薄了|弹幕厚了|弹幕怎么少了|弹幕怎么没了|弹幕秒懂|弹幕集体|弹幕都在|弹幕刷屏|满屏弹幕|弹幕齐刷|弹幕还能这么玩|弹幕全刷|弹幕水平|弹幕味|弹幕注入|弹幕里|弹幕区|友善的?弹幕|文明弹幕|发个?.{0,4}弹幕|关弹幕|开弹幕|发弹幕|刷弹幕|看弹幕|这弹幕|那弹幕|弹幕池|弹幕打卡|从弹幕|弹幕上(?:下来|飘|飞|看)|暂无弹幕|弹幕记录|承包空屏|承包这屏|这屏我承包|空屏|没人说话|画面好安静|留名|打卡|签到|来报到|来报道|前来报到|前来报道|报到啦|报道啦|先来占个座|占个座|前排占座|刷存在感|到此一游|大军空降)/i,
    label: '弹幕播放器/空屏/打卡报到占座交互词',
  },
  {
    re: /(腾子|鹅厂|腾讯视频|腾讯|桃厂|爱奇艺|优酷|芒果tv|芒果台|超前点播|超点|svip|sv1p|super\s*vip|\bvip\b|(?<![a-z0-9])(?:v[1-9]|sv|vp)(?![a-z0-9])|超v|星光会员|星光用户|开通会员|会员都开了|充了?会员|买会员|有会员|开会员|没会员|非会员|都是会员|会员费|会员专属|会员不能听|氪金观众|氪金|(?:从|看)?热搜来的|微博来的|抖音来的|快手来的|小红书来的|豆瓣来的|买热搜|冲热搜榜|热搜第一|冲热度|官方置顶|解锁抢先看|提前到[一二三四五六七八九十\d]+点|不是[一二三四五六七八九十\d]+点档|啥时候换的时间)/i,
    label: '视频/社交平台会员与付费特征词（VIP/V6/SVIP/会员费/排播等）',
  },
  {
    re: /(?:^(?:请问.{0,4}|我是|我才是|也是|终于|又)?(?:当上|抢到|排在?|拿了|占了)?第[一二三四五六七八九十\d几]+名[!！。.~～\s]*$)|(?:评论区|弹幕|热评|点赞|前排).{0,4}第[一二三四五六七八九十\d几]+名|(?:抢到?|排在?|当上)第[一二三四五六七八九十\d几]+名|当上第一|我(?:才是|就是|排|拿)?第一|都是第一|全员第一|第一都给|第一非我|稳拿第一|抢第一|争.{0,2}第一|排第一|一直第一|天天第一|第一第一|老盯着第一|第一.{0,4}(?:会变|头衔|没意义)|最后一名|我是最后一个|最后一个(?:看|来的?|打卡)|早到选手|垫底了?|倒数第一|我是\s*T0|我才是\s*T0|这排名怎么算|排第几|第几名呢|抢前排|抢沙发/i,
    label: '评论区抢前排/第几名/抢第一/垫底/末位报到类水军弹幕',
  },
  {
    re: /(?:晚了|迟了|拖了|等了|等待了?).{0,5}(?:小时|分钟|半天|好久|一周|一星期|一礼拜)|等一周|一周就等|热热还能吃|热乎的还能吃|(?:刚才|刚刚|今天|明天|今晚|几点|什么时候|啥时候|准时|终于|赶紧|快来|导演.{0,4})(?:更新|更了|开播|播了)|更新(?:有点晚|好晚|太晚|了更新了)|这么准时的?吗|见不到星期[一二三四五六日天]|等星期[一二三四五六日天]|星期[一二三四五六日天].{0,4}(?:更新|才更|等)|集数有谱|(?:正片|一集|每集|才|只有|居然有|竟然有|求|搞个|给个).{0,4}(?:半小时|29分钟|二十分钟|三十分钟)|\d{2}\s*分钟.{0,4}(?:算奇迹|太短|真短|不够看|好评)|时长太顶|正片时长|(?:一口气看|连看)[一二两三四五六七八九十\d]+[集级话]|(?:直接)?划过(?:了|吧|吗|的)?|跳过这段|片尾.{0,8}(?:划走|蹲住|舍不得|不舍得|不想错过)|连片尾都|舍不得划走|为啥.{0,4}电影票|不用电影票|买电影票|(?:这|好|太|真|怎么这么|确实)?卡顿|卡得要命|卡死了|打都打不出来|加载不出来|一直转圈/i,
    label: '平台更新时间/时长/播放卡顿/划过类非剧情弹幕',
  },
  {
    re: /(?:过半警告|刚.{0,6}过半|进度条|当你们看到这.{0,6}(?:我已经|我也看到|我刚)|(?:我已经|早就|这集|刚)看完了|我也看到这里了|同步观看|我来了[，,！! ]*激动|激动的?来了|你们真早.{0,6}吃|开播这么早.{0,6}吃|早起的鸟儿|前面.{0,4}刷[二两三四五六七八九十\d]+遍)/i,
    label: '进度条提示/看完剧透打卡/问候闲聊类非剧情弹幕',
  },
  {
    re: /(?<!\d)20[12]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d)|(?:^|[，,！!\s])20[12]\d\s*(?:年了|年啦|了|啦)[！!。.~～\s]*$|(?<!\d)20[12]\d\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?<!\d)2[0-9]\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?<!\d)20[12]\d\s*[-./]\s*\d{1,2}(?:\s*[-./]\s*\d{1,2})?|(?<!\d)20[12]\d.{0,8}(?:还在看|还有|来看|追剧|重温|二刷|三刷|打卡|报到|报道|人看|人在|追这剧|看这剧|考古|到此一游|留名|路过)|\d{1,2}月\d{1,2}[日号].{0,6}(?:打卡|报到|报道|签到|来了|来啦|留名|追剧|重温|在看|看片)|(?:凌晨|半夜|深夜|晚上|早上|上午|中午|下午|今天|今晚|明天|周一|周二|周三|周四|周五|周六|周日|周末|星期[一二三四五六日天])\s*(?:[一二两三四五六七八九十\d]{1,3}[点时:：][一二三四五六七八九十半\d]{0,3})?\s*(?:还在看|在看|追剧|刷剧|打卡|不睡|熬夜|摸鱼|干饭|上课|上班|报到|报道)|(?:^|[，。！!\s])[一二两三四五六七八九十\d]{1,3}[:：点][一二三四五六七八九十半\d]{0,3}\s*(?:还在看|在看|打卡|报到|报道|不睡|熬夜|追剧)|新年快乐|圣诞快乐|中秋快乐|国庆快乐|双十一|双11|618(?:活动|大促|满减)|年货节|购物节/,
    label: '现实年份/日期/节日/电商大促打卡类非剧情弹幕',
  },
  {
    re: /(?:还有|竟然有|居然有|居然还有|同时在线|在线人数|观看人数|正在看|人在看|人一起看).{0,6}(?:[一二三四五六七八九十百千万\d]+\s*[多几]?[个位名]?人(?:在看|观看|一起看|同时看|追这剧|追剧|在线)|人(?:在看|一起看|同时看|追这剧))|(?:只剩|居然只剩)\s*[一二三四五六七八九十百千万\d]+\s*[多几]?[个位名]?人(?:在看|观看|一起看|同时看|追这剧|在线)|(?:[一二三四五六七八九十百千万\d]+\s*[多几]?[个位名]?人(?:同时|一起)?(?:在看|观看|追这剧|追剧|在线))/,
    label: '平台实时在线观看人数统计类弹幕',
  },
  {
    re: /(前来考古|过来考古|回来考古|考古队|完结重刷|学前篇完结|看完第?[一二三四五六七八九十百\d]+[集话期部]?回来|刚看完.{0,8}回来|刚看完.{0,8}过来|二刷报道|三刷报道|重刷报道)/,
    label: '跨集考古/重刷报到类非剧情弹幕',
  },
  {
    re: /(?:还有|只剩|只有|仅剩|就剩|最后)\s*[一二两三四五六七八九十\d]+\s*[集话期](?:了|啦|吗|呢|就|要)?|(?:明天|明晚|下集|下周|下期|明儿|下次)\s*(?:再)?见(?:啦|了|咯)?|结局倒计时|(?:快|马上|就要|即将)大结局(?:了|啦)?|(?:都|已经)?第?\s*[一二三四五六七八九十百\d]+\s*[集话](?:了|啦|才|还)|(?:少看|漏看|多看|跳了)了?\s*[一二两三四五六七八九十\d]?\s*[集话]|看错[集话]|点错[集话]|跳集了|错集了|这是第几[集话]|是第几[集话]/i,
    label: '追更排播/错集元信息/剧集倒计时/明天见下集见类非剧情弹幕',
  },
  {
    re: /(?:(?:你们|大家|各位|评论区|热评|前排|怎么都|一个个|咋都)来得?(?:太快|好快|真快|这么快|真早|好早|太早)(?:了|啦|吧)?|^(?:都|也|竟然|居然)?来得?(?:太快|好快|真快|这么快|真早|好早|太早)(?:了|啦|吧)?[!！。.~～\s]*$)|^(?:我来啦|来啦|来了来了|准时来啦|我准时来啦|准时到达|准时蹲住啦?|到点就来了|我来准时看啦|前排报到|前排报道)[!！。.~～\s]*$|(?:^|[，,！!\s])(?:为[\u4e00-\u9fa5A-Za-z]{1,4}而来|只为[\u4e00-\u9fa5A-Za-z]{1,4}而来|专程为[\u4e00-\u9fa5A-Za-z]{1,4}|来给[\u4e00-\u9fa5A-Za-z]{1,4}撑腰|给[\u4e00-\u9fa5A-Za-z]{1,4}撑排面)|(?:表姐|表哥|我妈|我爸|闺蜜|室友|同学).{0,4}(?:也追|也在看)|希望我(?:情人|对象|男朋友|女朋友)|祝(?:屏幕前|大家|各位|评论区|所有人).{0,8}(?:身体健康|身体康健|平安顺遂|幸福美满|暴富|发财)/i,
    label: '开场报到/准时签到/现实私聊/无意义祝福口号',
  },
  {
    re: /(?:热度|站内热度)?(?:冲|破|冲破|冲一冲|冲上|冲到|快到|奔向|稳破|突破)\s*(?:\d+(?:\.\d+)?\s*万|[一二两三四五六七八九十]{1,3}万)|(?:破|到|上|冲)\s*[一二两三四五六七八九十\d](?:\.\d)?\s*万(?:了|啦|吧|冲|必须|就为|安排)|(?:三万|两万|四万|五万)(?:了|啦).{0,4}(?:必须|冲|安排|稳了)/i,
    label: '平台热度值冲榜/破万口号类非剧情弹幕',
  },
  {
    re: /(?:敢|能|能不能|可以|求|麻烦|快点|赶紧|多|一次|一天|每天|每日|连着|连续|一口气).{0,4}(?:更|加更|多更|更新)\s*[一二两三四五六七八九十\d]*\s*[集话]|(?:每天|一天)\s*[一二两三四五六七八九十\d]+\s*[集话].{0,4}(?:不够看|太少|看不够)|(?:求|快|赶紧|能不能)?加更(?:吧|啊|呀|啦|了)|(?:更新|更得).{0,4}(?:能不能快点|快点|太慢|好慢)|(?:每天|天天|一直)?等更新|明晚\s*\d{1,2}\s*点(?:见|准时|不见不散)|(?:今晚|今天)先到这.{0,4}(?:明天|明晚|改天)?(?:补|看|继续)/i,
    label: '催更排播/加更祈愿/看剧进度打卡类非剧情弹幕',
  },
  {
    re: /#[^#\r\n]{2,20}#|金主爸爸|新金主|感谢金主|广告植入|植入(?:广告|也?太明显)|康师傅.{0,4}(?:绿茶|冰红茶|方便面)|随礼收到|点击领取.{1,10}|领取成功/i,
    label: '微博话题标签/平台贴片广告金主/点击领取互动杂讯',
  },
  {
    re: /(?:占领|拿下|承包|进入)无人区|无人区(?:已被|我来了|占领)|怎么全是\s*20[12]\d\s*年|(?:我叫|本人叫)[\u4e00-\u9fa5A-Za-z0-9]{1,6}(?:大家好|你们好|来啦|报道|报到)|^(?:大家好|你们好|哈喽|hello|hi(?:\s+hi)+)[呀啊啦呢！!。.~～\s]*$|[一二三四五六七八九十\d]+\s*周年快乐|重看党(?:报到|报道|集合|举手|在吗|打卡)|重看的举手|新粉来啦|有人欢迎吗|上课(?:偷偷看|偷看|挨打也得看|摸鱼看)|就我一个人(?:在)?补番|(?:有|求).{0,4}(?:动漫|番剧|电影|剧).{0,2}推荐吗|推荐一下好看的|(?:^|[，,。！!\s])推荐[：:；;，,\s]*[\u4e00-\u9fa5《》]{2,12}|(?:已经看过了|看完了)[，,\s]*推荐[\u4e00-\u9fa5《》]{2,12}|(?:安利一下|包好看的|值得一看|经典永不过时)[！!。~～\s]*$|(?:表白|喜欢你)五条悟|五条悟我喜欢你/i,
    label: '无人区空屏/周年庆/自我介绍/重看报到/求推番安利他剧类非剧情弹幕',
  },
];

// Note: Deliberately do NOT match generic "观众刷屏..." (e.g. "观众刷屏祝福浩冬" is a core plot moment!)
const NON_PLOT_EVENT_CARD_RE =
  /(?:观众|网友|粉丝|道友|地域|同城|开场|弹幕|老兵|学生党).{0,8}(?:报到|报道|打卡|签到|留名|占座|刷存在感|考古|重刷|发来贺电|集合|约见|见面|线下|面基|聚会|约聚|认亲|找同城|拉群|加群|举手|助阵|求对象|处对象|找对象)|(?:报到|报道|打卡|签到|地域|同城|老兵|广告|无意义)刷屏|(?:报到|报道|打卡|签到)刷存在感|地域报到|个人留名|开场报到|暂无弹幕|空屏|承包空屏|暂停看题|看错集|少看一集|线下(?:约见|见面|聚会|面基|约|聚)|同城(?:约见|聚会|交友|找人)|求对象|处对象|单身集合|排名垫底|最后一名|最后一个|早到选手|准时来看|争第一|第一会变|快扫码|卖手机|电影票|正片时长太短|播放卡顿|画面卡顿|网络卡顿|双十一|双11|友善弹幕|四字连字|(?:BLG|TES|WBG|JDG|EDG|RNG|FPX|LPL|LCK|KPL).{0,6}(?:夺冠|冠军|加油|赢了|输了|赛事)|现实电竞(?:赛事|冠军庆祝|夺冠庆祝)|同时在线|在线人数|观看人数|还有.{0,4}人看|20[12]\d年.{0,6}(?:打卡|报到|报道|还在看|重温|二刷|考古)|2[0-9]年\d{1,2}月\d{1,2}[日号]|火箭军|(?:退伍老兵|退役军人).{0,6}(?:报到|报道|打卡|刷屏|集结|助阵)|(?:平台|视频|充|开|买|大会员|SVIP|VIP)会员|会员费|SVIP|V6|过半警告|进度过半|抢第一|第几名|更新晚|催更|等一周|(?:观众|学生党).{0,6}(?:要上学|开学|暑假作业|寒假作业|署假作业)|片尾.{0,4}(?:他剧|其他作品|剧场版|新番)预告|装比|挂壁/i;

// IPTV living-room big-screen non-compliant terms (broadcast-grade sensitive words, geo-checkin, off-topic military/esports/school spam, ads, profanity, fan-war, non-TV controls)
// Designed to be precision-anchored so legitimate plot dialogue in crime/war/historical/HK-TW/sports/campus/sci-fi/documentary works is NOT falsely killed.
const IPTV_NONCOMPLIANT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /(台独|港独|藏独|疆独|湾湾|台胞|台蛙|台巴子|民进党|国民党|蔡英文|赖清德|柯文哲|蓝营|绿营|两岸统一|武统|和平统一|一国两制|新疆棉|疆棉|执政党|公投|反华|辱华|台海|南海争端|敏感词|广电|审核不通过|过审|下架原因|境外势力|润出去|润美|润日|墙外|翻墙|科学上网|\bvpn\b|油管|youtube|推特|twitter|脸书|facebook|(?:台湾|香港|澳门|美国|日本|韩国|欧洲|西方|现实).{0,4}(?:政治|政党|选举|大选|总统|总理|首相|国会|议会|抗议|游行|示威|罢工|外交|领土)|(?:经济|美国|西方|外交|贸易|国际|联合国|金融|军事)制裁|(?<!宣誓|宣示)领土主权)/i,
    label: '涉政/港澳台敏感政治/境外平台等广电大屏敏感词',
  },
  {
    re: /(火箭军|战略支援部队|军事上|军事行动|军事部署|军事演习|军政|退伍老兵.{0,8}(?:报道|报到|助阵|集结|集合|在此|刷屏|存在感|敬礼|列阵|前来|打卡)|(?:解放军|武警部队|武警|陆军|海军|空军|退役军人|退伍军人|老兵|军团).{0,8}(?:报道|报到|助阵|集结|集合|在此|刷屏|存在感|敬礼|列阵|前来|火力支援|打卡)|china\s*(?:number\s*one|no\.?\s*1)|中国第一|此生无悔入华夏)/i,
    label: '涉军敏感词汇/退伍老兵报到刷屏或非剧情口号（广电大屏红线）',
  },
  {
    re: /(?:\b(?:BLG|TES|WBG|JDG|EDG|RNG|FPX|LNG|LPL|LCK|KPL|GENG|HLE|MSI|VCT)\b|AG超玩会|成都AG|重庆狼队|佛山DRG|eStarPro)(?:.{0,8}(?:我们是冠军|夺冠|冠军|加油|赢了|输了|牛逼|冲鸭))?|(?:\b(?:T1|IG|OMG|WE|NIP|AL|TT|LGD|DK|KT|DRX|G2|FNC|NBA|CBA)\b|国足|中国队|女排|湖人|勇士|梅西|C罗|皇马|巴萨|曼联|利物浦).{0,8}(?:我们是冠军|夺冠|冠军|晋级|淘汰|赢了|输了|加油|牛逼|总决赛|世界赛|季后赛|翻盘|冲鸭)|(?:高考倒计时|考研加油|考公上岸|四六级|A股|股市大盘|(?:A股|股市|大盘|股票|基金|主板|创业板).{0,6}(?:涨停|跌停|暴涨|暴跌|抄底|套牢)|离开学还有|开工大吉|我.{0,4}(?:还没写完|不想写|赶)(?:暑假|寒假|署假)作业|(?:学生党|小学生|初中生|高中生|大学生).{0,6}(?:举手|集合|报道|报到|在吗|有没有)|(?:几个小时后|明天|后天|马上).{0,4}(?:要上学|上学去|早八|开学了)|这机子真够坑)/i,
    label: '现实电竞/体育/校园作业/个人生活等与剧情无关弹幕',
  },
  {
    re: /(?:网友|观众|人民|朋友|小伙伴|同胞|粉丝|道友|IP|ip|属地|坐标|定位|来自|发来).{0,6}(?:打卡|报到|报道|签到|来访|贺电|观光|集合|留名|路过|占座|占个座|开整|追剧|在看)|(?:IP|ip|属地|坐标|定位|来自|发来).{0,6}(?:来了|来啦|来咯)|(?:家人们|家人|同好|姐妹|兄弟|老铁).{0,4}(?:打卡|报到|报道|签到|贺电|观光|集合|留名|占座|占个座|举手|冒泡)|(?:中国|国内|海外|国外|海外党|国外党|留子|留学生|北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆|台湾|香港|澳门|东北|华北|华南|西北|西南|华东|华中|南方|北方|江浙沪|珠三角|京津冀|川渝|成都|武汉|广州|深圳|杭州|南京|西安|长沙|沈阳|哈尔滨|长春|大连|青岛|郑州|苏州|宁波|厦门|福州|济南|合肥|昆明|贵阳|南宁|兰州|海口|乌鲁木齐|拉萨|太原|石家庄|呼和浩特|西宁|银川|无锡|佛山|东莞|温州|泉州|烟台|珠海|常州|徐州|洛阳|保定|唐山|大理|丽江|三亚|桂林|岳阳|衡阳|株洲|绵阳|宜宾|泸州|德阳|南充|乐山|自贡|达州|眉山|内江|攀枝花|崇州|茂名|赣州|台州|玉环|吕梁|兰考|同城|本地|咱这旮沓|这旮沓).{0,10}(?:网友|观众|人民|老乡|小伙伴|朋友|老铁|铁子|同胞|粉丝|道友|家人们|家人|同好|书粉|原著粉|剧粉|漫迷|影迷|宝子|兄弟|姐妹|大军|分队|代表|老兵|发来贺电|贺电|来打卡|打卡|报到|报道|签到|占座|占个座|集合|滴集合|留名|路过|观光|在看|追剧|刷剧|首刷|二刷|重刷|蹲守|前排|到此一游|在此|顶起|坐标|IP|ip|的举手|举手|举个手|在哪|在哪里|出来|冒泡|有吗|有没有|线下|面基|约见|见面|聚会|约聚|约起来)|(?:^|[，,！!\s])(?:北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆|台湾|香港|澳门|东北|川渝|江浙沪)(?:第一|稳了|没跑了|来了|来啦|来咯)[！!。.~～\s]*$|(?:[\u4e00-\u9fa5]{2,4}大帝国|全省|全市|全县).{0,3}第一|(?:我大|大)(?:东北|广东|四川|成都|重庆|河南|河北|山东|山西|陕西|西安|湖北|湖南|浙江|江苏|福建|安徽|辽宁|吉林|黑龙江|北京|上海|天津|广西|云南|贵州|新疆|西藏|甘肃|青海|宁夏|内蒙古|海南|江西|台湾|香港|澳门|崇州|茂名|赣州|台州|吕梁)|(?:^|[，。！!\s])我?大[\u4e00-\u9fa5]{2,3}(?:省|市|县|区|州|镇|村)?\s*(?:报道|报到|集合|留名|打卡|在此|顶起)|(?:坐标|IP属地|ip属地|定位在|我在|来自)(?:北京|上海|广州|深圳|成都|重庆|杭州|南京|武汉|长沙|西安|东北|四川|广东|台湾|香港|澳门|海外|美国|日本|韩国|英国|澳洲|加拿大|新加坡|马来西亚)|(?:^|[，。！!\s])(?:我叫|我是|本人).{1,5}(?:来了|来啦|报道|报到|打卡|留名)/i,
    label: '地域打卡/省份第一/同城认亲/坐标报到/个人留名类弹幕（非剧情内容）',
  },
  {
    re: /(?:线下|同城).{0,6}(?:见|聚|约|面基|活动|交流|道友|粉丝|家人|同好|朋友)|(?:道友|粉丝|剧粉|书粉|原著粉|漫迷|影迷|老铁|家人们|同好|网友|观众|.{1,4}粉).{0,6}(?:线下|面基|约见|见一面|聚一聚|聚会|约起来|约个饭|出来聚|拉群|建群|进群)|(?:面基|约见一面|线下见一面|粉丝群|道友群|交流群|同城群|拉群|建群|进群|处对象|找对象|求对象|征婚|单身集合|单身举手|单身.{0,4}(?:仙女|小姐姐|小哥哥|美女|帅哥).{0,6}(?:处|聊|加|约))/i,
    label: '线下约见/面基聚会/加群交友/征婚处对象类非剧情弹幕',
  },
  {
    re: /(?:我想你了.{0,6}好喜欢你|好喜欢你.{0,6}我想你|我好想你.{0,6}喜欢你|^(?:宝宝|宝贝)想你[了啦啊！!。\s]*$|嫁给我吧|做我女朋友|做我男朋友|我们复合吧|我们和好吧)/i,
    label: '现实个人情感表白/寻人刷屏（非剧情内容）',
  },
  {
    re: /https?:\/\/|www\.[a-z0-9-]+\./i,
    label: '外部网址/链接引流',
  },
  {
    re: /(微信|加v|加微|vx|v信|公众号|扣扣(?:号|群|\d{5,}|加我|私聊)|加.{0,2}扣扣|加群|领券|下单|(?:买|购|搜|卖|带货|链接|下单|淘宝|拼多多|闲鱼|抖店|小红书|私信|橱窗).{0,4}同款|同款.{0,4}(?:链接|下单|购买|包邮|代购|淘宝|拼多多|闲鱼|私信|橱窗|购物车)|(?:快|赶紧|赶快)?扫(?:码|啊|一扫)|卖手机的|拼多多|淘宝|闲鱼|代充|免费看|全集资源|网盘|私信我|网赌|赌球|博彩|兼职日结|刷单|(?:卖|买|租|游戏|辅助|定制)外挂|外挂(?:软件|脚本|群|客服|链接|下载)|(?:接单|接|低价|便宜|专业|加[vV微]|vx|私聊|私信|q群|QQ).{0,4}代练|代练.{0,4}(?:接单|加[vV微]|vx|私聊|私信|便宜|低价|群|客服|滴滴|包过|上分)|色情|黄片|约炮|嫖娼|裸聊|吸毒|大麻|冰毒|海洛因|溜冰|开盒|人肉搜索|传销|邪教|法轮|办证|(?:买|卖|私藏|制造)枪支|(?:自制|买|卖)炸药|(?:教唆|劝人|想|去)自杀|(?:劝人|想|去)跳楼|割腕|上吊|吊死|吊人|悬梁|抹脖子|喝农药|割脉|画根绳子)/i,
    label: '广告引流/扫码带货/涉毒隐私网暴/轻生自残或黄赌毒暴力违规词',
  },
  {
    re: /(傻逼|傻壁|傻\s*b\b|煞笔|沙比|伞兵|沙雕滚|铸币|猪鼻|肺雾|泡泡茶壶|泡泡壶|肖楚楠|小处男|操你|草泥马|(?<![\u4e00-\u9fa5])妈的|(?:他|她|你|我|去|草|操|尼|特)妈的(?!妈)|他妈(?!妈)|他喵的|特么|尼玛|密码的|虾头|你妹|妈卖批|(?:他|你|草|去|妈|马)麻痹|妈痹|马痹|狗屎|狗日的|狗娘|杂种|王八蛋|龟孙|畜生|死全家|死妈|去死|滚蛋|滚粗|滚出去|废物|智障|脑残|神经病|有病吧|丑逼|装逼|装壁|装比|装\s*b\b|装\s*x\b|装13|装十三|装.{0,2}壁|壁.{0,2}装|装.{0,2}逼|逼.{0,2}装|装.{0,2}比|挂壁|挂逼|菜逼|菜\s*b\b|逼格|牛逼|牛壁|牛掰|牛\s*b\b|(?<![a-z0-9])(?:nb|n\.b\.)(?![a-z0-9])|逼逼|贱人|婊子|绿茶婊|白莲花婊|烂货|骚货|好骚|真骚|太骚|骚气|舔狗|稳如老狗|叼毛|屌|卵用|屁用|扯淡|卧槽|握草|我操(?!作)|我草|我靠|哇靠|挖靠|我擦|我凑|厚里蟹|holy\s*shit|(?<=爱|你|他|她|这|了|秒)靠(?=[!！。，,\s]|$)|尿尿|拉屎|拉尿|拉翔|打出翔|打成翔|拉成翔|吃翔|戴绿帽|绿帽|头顶.{0,2}绿油油|绿油油一片|底叉.{0,4}露|露底|(?:裙|底|胸|内衣|差点|险些|小心).{0,3}走光|防走光|在回奶|回奶了|(?<![你他她谁带叫让])我去(?=[，,！!。\s]|这|真|太|好|竟|居|竟然|居然|兵|$)|(?<![\u4e00-\u9fa5])草了|(?:我|卧|握|真|太|好|直|都|快)草了|日了狗|干锤子|锤子用|扬.{0,3}骨灰|骨灰.{0,3}扬|猴子偷桃|老子(?!的?道|道德经)|你是250|二百五|nmsl|cnm|tmd|\bsb\b|\bwc\b|[💩🖕🤮])/iu,
    label: '低俗脏话/谐音粗口/不雅表情或粗鄙用语（大屏不合规）',
  },
  {
    re: /(粉丝控评|水军滚|别拉踩|拉踩|互撕|黑粉|防爆|刷播放量|买热搜|资本丑孩|资本强捧|滚出娱乐圈|封杀|抵制该剧|塌房|劣迹艺人|偷税|漏税|阴阳合同|代孕|一星差评|差评刷起来|举报了|已举报)/i,
    label: '饭圈互撕/艺人争议或引战拉踩（大屏不合规）',
  },
  {
    re: /(横屏|竖屏|全屏观看|0\.5倍速|1\.5倍速|2倍速|3倍速|倍速观看|开倍速|清屏|截屏|截个?图|录屏|暂停看题|暂停一下|快暂停|按暂停|手机都抖了|手机屏幕|进度条|空降成功|空降坐标|感谢空降|护眼模式|跳过片头|跳过片尾|切画质|1080p|4k画质)/i,
    label: '非大屏终端交互词（倍速/进度条/暂停看题/空降/手机截屏截图等）',
  },
];

export function computeAutoPerEventCaps(targetPerMinute: number): {
  maxA: number;
  maxB: number;
  maxC: number;
  targetAvgPerEvent: number;
} {
  const safeDensity = Math.max(10, Math.min(300, Number(targetPerMinute) || 70));
  const scale = Math.max(0.5, safeDensity / 70);
  const maxA = Math.max(4, Math.min(10, Math.round(6 * Math.pow(scale, 0.55))));
  const maxB = Math.max(3, Math.min(6, Math.round(4 * Math.pow(scale, 0.5))));
  const maxC = Math.max(2, Math.min(4, Math.round(2.5 * Math.pow(scale, 0.45))));
  const targetAvgPerEvent = Math.max(
    2.0,
    Math.min(5.0, Number((2.6 * Math.pow(scale, 0.4)).toFixed(2)))
  );
  return { maxA, maxB, maxC, targetAvgPerEvent };
}

const AD_OR_SPAM_PATTERNS: RegExp[] = [/^\d{5,}$/];

const CHECKIN_SPAM_RE =
  /^(?:打卡|签到|每日打卡|第一|第二|前排|沙发|板凳|路过|冒泡|水经验|到此一游|留名|已三连|报道|报到|来晚了|热乎的|来了|来啦|我来了|大家好|重温|考古|二刷|三刷|四刷|五刷|\d+刷|第[一二三四五六七八九十\d]+遍|第[一二三四五六七八九十\d]+刷)[!！。.~～\s]*$/;

// Stop phrases never treated as character/entity names
const ENTITY_STOPWORDS = new Set([
  '哈哈', '哈哈哈', '笑死', '真的', '这个', '那个', '什么', '怎么', '为什么',
  '但是', '就是', '不是', '可以', '没有', '已经', '现在', '觉得', '感觉',
  '知道', '看到', '好看', '好美', '好帅', '好听', '可爱', '厉害', '太好',
  '太美', '太帅', '心疼', '气死', '吓死', '泪目', '破防', '绝了', '来了',
  '开始', '结束', '剧情', '镜头', '画面', '台词', '演技', '颜值', '衣服',
  '造型', '配乐', '声音', '原声', '喜欢', '讨厌', '终于', '原来', '居然',
  '竟然', '突然', '一起', '一下', '一点', '一直', '一样', '还是', '还有',
  '如果', '因为', '所以', '虽然', '而且', '或者', '不过', '只是', '这么',
  '那么', '这样', '那样', '这里', '那里', '大家', '我们', '你们', '他们',
  '她们', '自己', '别人', '应该', '可能', '一定', '肯定', '必须', '需要',
  '希望', '期待', '高能', '预警', '名场面', '弹幕', '前面', '后面', '小时',
  '时候', '地方', '东西', '事情', '问题', '意思', '有点', '非常', '特别',
  '完全', '简直', '确实', '实在', '真是', '也是', '都是', '好家伙', '我的天',
  '天啊', '救命', '加油', '注意', '小心', '可怜', '无语', '离谱', '牛逼',
  '好甜', '好虐', '好惨', '好坏', '好凶', '好惨啊', '太惨了', '真好看',
  '小姐', '少爷', '夫人', '老爷', '大人', '姑娘', '公子', '皇上', '娘娘',
  '太后', '王爷', '世子', '丫鬟', '管家', '大夫', '师傅', '师父', '妈妈',
  '爸爸', '哥哥', '姐姐', '弟弟', '妹妹', '女主', '男主', '女二', '男二',
  '反派', '配角', '主角', '导演', '编剧', '剧组', '老师', '同学', '名字',
  '么知道', '不知道', '怎么知道', '谁知道', '我知道', '你知道', '哪知道',
  '第一集', '第一话', '大电影', '电影', '动画', '动漫', '番剧', '国漫',
  '片头', '片尾', '主题曲', '配音', '声优', '画风', '画质', '经费', '作者',
  '观众', '大家', '孩子', '小孩', '猫咪', '黑猫', '小猫', '猫猫', '小狗',
  '时候', '时间', '今天', '明天', '昨天', '今年', '去年', '以后', '以前',
  '记得', '忘记', '忘了', '想起', '重刷', '重温', '二刷', '三刷', '考古',
  '完结', '更新', '催更', '有生之年', '学前篇', '正片', '开头', '结尾',
  '乐队', '解散', '面具', '大小姐', '舞台', '乐器', '吉他', '贝斯', '鼓手',
  '主唱', '键盘', '粉丝', '现场', '演出', '杂志', '新闻', '采访', '学校',
  '教室', '家里', '公司', '集团', '音乐', '歌曲', '唱歌', '排练', '练习',
  // Universal high-frequency action/reaction/status buzzwords (never character/entity names)
  '发力', '炸场', '出手', '上头', '封神', '高燃', '起飞', '拉满', '带感',
  '带飞', '开演', '启动', '归位', '上线', '下线', '登场', '退场', '出场',
  '进场', '离场', '开局', '收尾', '收官', '翻车', '打脸', '反杀', '逆袭',
  '黑化', '洗白', '摊牌', '掉马', '社死', '真香', '窒息', '崩溃', '暴走',
  '觉醒', '开大', '放大', '放水', '划水', '摸鱼', '摆烂', '内卷', '整活',
  '玩梗', '串台', '联动', '致敬', '回忆', '预告', '剧透', '铺垫', '回收',
  '救场', '控场', '冷场', '笑喷', '哭死', '虐死', '甜死', '帅死', '美死',
  '尴尬', '无敌', '离大谱', '重头戏', '大场面', '修罗场', '压迫感', '宿命感',
  '氛围感', '破碎感', '代入感', '仪式感',
]);

// Written / AI-slop clichés (including robotic hype phrases), fourth-wall meta-danmaku words, gibberish & typos rejected by Gate 4
const AI_SLOP_PATTERNS: RegExp[] = [
  /这一幕/,
  /扣人心弦/,
  /令人/,
  /值得深思/,
  /令人动容/,
  /引人深思/,
  /耐人寻味/,
  /不仅如此/,
  /总而言之/,
  /综上所述/,
  /可谓是/,
  /堪称一绝/,
  /不得不说/,
  /命运的齿轮/,
  /情感共鸣/,
  /深刻揭示/,
  /淋漓尽致/,
  /生动刻画/,
  /极具张力/,
  /作为观众/,
  /体现了.+的/,
  /展现了.+的/,
  /刻画了.+的/,
  // Robotic AI hype / marketing-account clichés ("AI味重"高频套话)
  /太有排面了/,
  /排面(?:直接)?拉满/,
  /鸡皮疙瘩(?:起满|起来了|掉一地|都起来了)/,
  /起一身鸡皮疙瘩/,
  /这也太燃了吧/,
  /一响就燃/,
  /直接燃爆/,
  /(?:激动|看得|听得)得?想跟着喊/,
  /恨不得跟着喊/,
  /好家伙[，,\s]*直接/,
  /(?:氛围感|仪式感|压迫感|宿命感|情绪价值)(?:直接|瞬间)?拉满/,
  /情绪价值/,
  /简直绝了/,
  /太顶了吧/,
  /让人忍不住/,
  /热血沸腾/,
  /这段日常节奏挺舒服/,
  /慢慢看挺耐品/,
  /先喘口气后面估计要起风波/,
  /慢慢铺陈人物关系挺耐看/,
  /像极了['"‘“「][^'"’”」]{1,12}['"’”」]现场/,
  /弹幕/,
  /刷屏/,
  /满屏/,
  /刷麻了/,
  /反复刷/,
  /翻来覆去刷/,
  /刷了.{0,4}遍/,
  /这警告打得/,
  /([a-zA-Z])\1{3,}/,
  /(?:竟竟然|居居然|已已经|简简直|确确实|实实在|真真的|突突然|终终于|根根本|完完全|虽虽然|但但是|因因为|所所以|如如果)/,
  /[，,、：:；;]\s*[给把被向在从的和与及或而但就又却也还都只才刚正将要能会想让叫使令]?$/,
  /观众都|替角色|让人替角色|入戏太深.{0,4}求降/,
  /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}]/u,
  /^(?:fact|question|guess|reaction|opinion|sarcasm|emotion)$/i,
  /(?:完整口语句|口语短句|短评|玩梗)\s*\d+%/,
  /(event_card|emotion_strength|named_entities|assertion|target|source_texts)/i,
  /[【】{}[\]]/,
  /^["'“].+["'”]$/,
];

// Ungrounded genre/costume/meta-episode hallucination guards for Gate 2:
// Reject candidates introducing specific production/genre/episode terms absent from raw cluster evidence.
const UNGROUNDED_ATTR_GUARDS: Array<{
  label: string;
  candRe: RegExp;
  rawEvidenceRe: RegExp;
}> = [
  {
    label: '古装/古风造型',
    candRe: /(古装|古风|古偶|汉服|朝服|长袍|发冠|簪花|衣袂)/,
    rawEvidenceRe: /(古装|古风|古偶|汉服|朝服|长袍|发冠|簪花|衣袂|古代|头饰|王爷|皇上|娘娘|太后|世子|丫鬟|公子|府里|朝堂|宫廷|后宫|宗门|仙侠|修仙|武侠|江湖|嫁衣)/,
  },
  {
    label: '现代/职场题材',
    candRe: /(现代装|都市剧|职场剧)/,
    rawEvidenceRe: /(现代|都市|职场|西装|通勤)/,
  },
  {
    label: '民国/旗袍题材',
    candRe: /(民国|旗袍)/,
    rawEvidenceRe: /(民国|旗袍|军阀|洋装|上海滩)/,
  },
  {
    label: '仙侠/修仙设定',
    candRe: /(仙侠|修仙|修真|玄幻|飞升)/,
    rawEvidenceRe: /(仙侠|修仙|修真|玄幻|飞升|结丹|元婴|筑基|炼气|灵界|道友|宗门|法宝|功法|韩立|韩老魔)/,
  },
  {
    label: '权谋/宫斗/宅斗题材',
    candRe: /(权谋|宅斗|宫斗)/,
    rawEvidenceRe: /(权谋|宅斗|宫斗|朝堂|后宫|内宅|主母|庶女|嫡女)/,
  },
  {
    label: '具体集数/大结局',
    candRe: /(第一集|第1集|首集|第二集|第2集|大结局|收官)/,
    rawEvidenceRe: /(第一集|第1集|首集|开篇|第二集|第2集|大结局|收官|结局|最后一集)/,
  },
  {
    label: '片头/片尾/滤镜制作词',
    candRe: /(片头|片尾|滤镜|磨皮|调色)/,
    rawEvidenceRe: /(片头|片首|片尾|开头曲|结尾曲|主题曲|op|ed|滤镜|磨皮|调色|色调|打光|画质)/i,
  },
  {
    label: '战术分工/位置配合细节',
    candRe: /(主攻|辅助|一攻一辅|控场|拉扯|切后排|奶妈|坦克|输出位|分工|阵型|战术配合|并肩作战)/,
    rawEvidenceRe: /(主攻|辅助|控场|拉扯|后排|奶妈|坦克|输出|分工|阵型|战术|配合|联手|双打|并肩|合击|融合技|控制系|强攻系|敏攻系|防辅)/,
  },
  {
    label: '打戏/特效/运镜制作词',
    candRe: /(打戏|动作戏|武打|特效|运镜|转场|构图)/,
    rawEvidenceRe: /(打戏|动作|武打|打斗|招式|出招|特效|画面|镜头|运镜|转场|构图|经费|燃)/,
  },
  {
    label: '配乐/BGM音频词',
    candRe: /(配乐|BGM|bgm|插曲|背景音乐|OST|主题曲)/i,
    rawEvidenceRe: /(配乐|bgm|音乐|插曲|歌|唱|ost|主题曲|片头曲|片尾曲|音效|声音|好听)/i,
  },
  {
    label: '演技/台词功底评价词',
    candRe: /(演技|台词功底|原声台词|哭戏|眼神戏)/,
    rawEvidenceRe: /(演技|演得|演的|台词|原声|配音|声优|哭戏|眼神|表情|演员)/,
  },
  {
    label: '伏笔/反转剧情分析词',
    candRe: /(伏笔|铺垫|神反转|惊天反转|隐喻)/,
    rawEvidenceRe: /(伏笔|铺垫|反转|猜到|没想到|竟然|居然|细思|细节|暗示)/,
  },
];

// Iconic TV / danmaku memes & catchphrases that should be preserved verbatim instead of awkwardly paraphrased
const KNOWN_MEME_PATTERNS: RegExp[] = [
  /你的兵来了/g,
  /臣妾做不到/g,
  /这泼天的富贵/g,
  /前方高能/g,
  /全体起立/g,
  /梦幻联动/g,
  /爷青回/g,
  /爷的青春回来了/g,
  /DNA动了/gi,
  /串台了/g,
  /翠果[^\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦]{0,6}(?=$|[\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦])/g,
  /梦回[^\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦了]{2,6}(?=$|[\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦了])/g,
  /恭迎[^\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦了]{2,8}(?=$|[\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦了])/g,
  /主打一个[^\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦]{2,8}(?=$|[\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦])/g,
  /这谁顶得住/g,
  /纯爱战神/g,
  /电子榨菜/g,
  /真香警告/g,
  /全员恶人/g,
  /名场面预定/g,
  /演我[^\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦]{1,10}(?=$|[\s，。！？、,.!?~～()（）【】\[\]哈啊呀呢吧啦哦])/g,
];

// Generic filler / check-in / trivial dialogue phrases that must NEVER be treated as preserved memes
const MEME_NOISE_RE =
  /^(?:哈哈+|嘿嘿+|呵呵+|太好看|真好看|好好看|太帅了|太美了|太可爱|太搞笑|真搞笑|笑死我|笑死了|笑死人|好喜欢|超喜欢|喜欢看|爱看|来了啊|我来了|来打卡|打卡了|第一集|第二集|为了.+看|冲着.+看|是不是|怎么回事|什么时候|为什么|真的吗|不会吧|怎么办|好家伙|我的天|救命啊|天呐|加油啊|这什么|怎么说|看起来|感觉像|有点像|太惨了|好可怜|气死我|气死了|太气人|无语了|离谱了|真不错|挺好看|不错不错|厉害了|太强了|牛逼啊|绝绝子|太绝了|真绝了|你完了|去追吧|不是儿子|快跑吧|快逃吧|好厉害|真厉害|太强啦|真帅啊|好帅啊|好美啊|太美啦|[\u4e00-\u9fa5]{1,3}我来啦|我来啦)$/;

/**
 * Helper: checks whether a candidate meme is merely a bare entity/character name
 * (e.g. "霍雨浩", "龙逍遥", "雅典娜", "言少哲") which should NOT be kept as a verbatim meme.
 */
function isBareEntityPhrase(phrase: string, lockedEntities?: string[]): boolean {
  const stripped = phrase
    .trim()
    .replace(/[了啊呀呢吧嘛哦啦！!？?~～\s]+$/g, '');
  if (!stripped) return true;
  // Also treat standalone honorific/nickname titles without any predicate (e.g. "甜甜圈女士", "丰川小姐") as bare entity labels
  if (/^[\u4e00-\u9fa5A-Za-z]{2,4}(?:女士|小姐|先生|大王|大人|老师|学姐|学长|同学)$/.test(stripped)) {
    return true;
  }
  if (!lockedEntities || lockedEntities.length === 0) return false;
  return lockedEntities.some((ent) => {
    const e = ent.trim();
    return e.length >= 2 && (stripped === e || phrase.trim() === e);
  });
}

/**
 * Extracts up to 3 iconic memes / recurring catchphrases from a moment's raw sample comments:
 * 1) Known TV/danmaku catchphrases (e.g. "你的兵来了", "梦回甄嬛", "全体起立")
 * 2) Unanimous brush-screen memes (>= 4 chars, repeated >= 2 times)
 * 3) Drama-specific 4~8 char recurring phrases appearing in >= 2 distinct raw samples
 *    (strictly excluding bare entity names, emojis, generic filler, check-ins, and any IPTV non-compliant / platform terms).
 */
export function extractClusterMemes(
  sampleTexts: string[],
  lockedEntities?: string[]
): string[] {
  if (!sampleTexts || sampleTexts.length === 0) return [];

  const isSafeMeme = (phrase: string, maxMemeLen = 8, allowThreeChar = false): boolean => {
    const trimmed = phrase.trim();
    const len = Array.from(trimmed).length;
    const minReq = allowThreeChar ? 3 : 4;
    if (len < minReq || len > maxMemeLen) return false;
    const base = trimmed.replace(/[了啊呀呢吧嘛哦啦]+$/g, '');
    if (MEME_NOISE_RE.test(trimmed) || (base.length >= 2 && MEME_NOISE_RE.test(base))) return false;
    if (CHECKIN_SPAM_RE.test(trimmed)) return false;
    if (isBareEntityPhrase(trimmed, lockedEntities)) return false;
    if (/^[的了啊呀呢吧嘛哦哈嘿呵嗯]+$/.test(trimmed)) return false;
    if (/^[的了地得]|^[啊呀呢吧嘛哦]$/.test(trimmed)) return false;
    if (/[0-9]{4,}/.test(trimmed)) return false;
    if (/\p{Extended_Pictographic}|[\u2600-\u27BF]/u.test(trimmed)) return false;
    if (/[:：]/.test(trimmed) && len > 10) return false;
    if (/(弹幕|刷屏|满屏)/.test(trimmed)) return false;
    if (AI_SLOP_PATTERNS.some((re) => re.test(trimmed))) return false;
    if (NON_PLOT_EVENT_CARD_RE.test(trimmed)) return false;
    if (IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(trimmed))) return false;
    if (PLATFORM_TERM_PATTERNS.some((r) => r.re.test(trimmed))) return false;
    if (hasExtremeRepetitionOrTruncation(trimmed)) return false;
    return true;
  };

  const results: string[] = [];
  const seenLower = new Set<string>();
  const pushUnique = (phrase: string, maxMemeLen = 8, allowThreeChar = false) => {
    const clean = phrase.trim();
    const key = clean.toLowerCase();
    if (!clean || seenLower.has(key)) return;
    if (!isSafeMeme(clean, maxMemeLen, allowThreeChar)) return;
    seenLower.add(key);
    results.push(clean);
  };

  // 1) Known catchphrase matches (even if repeated in 1+ sample)
  for (const raw of sampleTexts) {
    const pre = preCleanStep1Text(raw, { stripLikes: true });
    if (pre.hasVulgarEmoji) continue;
    const cleaned = pre.text;
    for (const re of KNOWN_MEME_PATTERNS) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(cleaned)) !== null) {
        pushUnique(m[0], 12, true);
        if (results.length >= 3) return results;
      }
    }
  }

  // 1b) Unanimous / repeated brush-screen meme (4~18 chars, e.g. "念头通达" x4 or "死去的人又又又又又重新活了一回" x2)
  const rawExactCounts = new Map<string, number>();
  for (const raw of sampleTexts) {
    const pre = preCleanStep1Text(raw, { stripLikes: true });
    if (pre.hasVulgarEmoji) continue;
    const cleaned = pre.text
      .replace(/[，。！？、,.\s!?:：；;~～]+$/g, '')
      .trim();
    const len = Array.from(cleaned).length;
    if (len >= 4 && len <= 18) {
      rawExactCounts.set(cleaned, (rawExactCounts.get(cleaned) || 0) + 1);
    }
  }
  const unanimousMemes = Array.from(rawExactCounts.entries())
    .filter(([phrase, count]) => count >= 2 && isSafeMeme(phrase, 18))
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  for (const [phrase] of unanimousMemes) {
    pushUnique(phrase, 18);
    if (results.length >= 3) return results;
  }

  // 2) Dynamic recurring 4~8 char phrases across >= 2 distinct raw samples
  const distinctSamples = Array.from(
    new Set(
      sampleTexts
        .map((s) => {
          const pre = preCleanStep1Text(s, { stripLikes: true });
          return pre.hasVulgarEmoji ? '' : pre.text.trim();
        })
        .filter((s) => Array.from(s).length >= 4)
    )
  );
  if (distinctSamples.length >= 2) {
    const freq = new Map<string, number>();
    for (const sample of distinctSamples) {
      const segments = sample
        .split(/[，。！？、,.\s!?:：；;（）()【】[\]"'“”‘’~～\-—·/\\]+/)
        .map((seg) => seg.trim())
        .filter((seg) => Array.from(seg).length >= 4);

      const perSample = new Set<string>();
      for (const seg of segments) {
        const chars = Array.from(seg);
        const maxSub = Math.min(8, chars.length);
        for (let len = 4; len <= maxSub; len++) {
          for (let i = 0; i + len <= chars.length; i++) {
            const sub = chars.slice(i, i + len).join('');
            if (!/^[\u4e00-\u9fa5A-Za-z0-9]{4,8}$/.test(sub)) continue;
            const cjkCount = (sub.match(/[\u4e00-\u9fa5]/g) || []).length;
            if (cjkCount < 3 && !/DNA/i.test(sub)) continue;
            if (/^[的了地得着过呢吧啊呀哦嗯]/.test(sub)) continue;
            if (/[的地得]$/.test(sub)) continue;
            perSample.add(sub);
          }
        }
      }
      for (const sub of perSample) {
        freq.set(sub, (freq.get(sub) || 0) + 1);
      }
    }

    const candidates = Array.from(freq.entries())
      .filter(([phrase, count]) => count >= 2 && isSafeMeme(phrase))
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);

    // Keep maximal phrases (skip shorter substrings covered by an equal-or-higher frequency superstring)
    const maximal: string[] = [];
    for (const [phrase, count] of candidates) {
      const coveredByExisting = maximal.some(
        (m) => m.includes(phrase) && (freq.get(m) || 0) >= count
      );
      if (coveredByExisting) continue;
      // Also replace any already-added shorter substring if this superstring has same freq
      let replaced = false;
      for (let idx = 0; idx < maximal.length; idx++) {
        if (phrase.includes(maximal[idx]) && count >= (freq.get(maximal[idx]) || 0)) {
          maximal[idx] = phrase;
          replaced = true;
          break;
        }
      }
      if (!replaced) maximal.push(phrase);
      if (maximal.length >= 5) break;
    }

    for (const phrase of maximal) {
      if (results.some((r) => r.includes(phrase) || phrase.includes(r))) continue;
      pushUnique(phrase);
      if (results.length >= 3) break;
    }
  }

  return results;
}

/**
 * Picks at most ONE high-confidence, IPTV-compliant iconic meme / catchphrase to preserve verbatim:
 * 1) Known TV/danmaku catchphrases (KNOWN_MEME_PATTERNS, e.g. "你的兵来了", "臣妾做不到", "梦回XX")
 * 2) Unanimous brush-screen meme repeated identically >= 2 times in sampleTexts (4~18 chars, e.g. "念头通达", "死去的人又又又又又重新活了一回")
 * 3) Drama-specific complete clause (punctuation/space bounded, 4~10 chars) repeated identically across >= 2 distinct raw samples
 * Strictly filters out bare entity names, emojis, roleplay scripts, generic filler/praise, IPTV non-compliant terms, platform terms, and custom blockwords.
 */
export function pickVerbatimMeme(
  sampleTexts: string[],
  opts: {
    minLength?: number;
    maxLength?: number;
    filterPlatformTerms?: boolean;
    filterIptvNonCompliant?: boolean;
    customBlockwords?: string[];
    lockedEntities?: string[];
  } = {}
): string | null {
  if (!sampleTexts || sampleTexts.length === 0) return null;
  const minLen = Math.max(2, Math.min(10, opts.minLength ?? 3));
  const maxLen = Math.max(12, Math.min(60, opts.maxLength ?? 26));

  const isEligible = (phrase: string, capLen = 10, allowThreeChar = false): boolean => {
    const trimmed = phrase.trim();
    const len = Array.from(trimmed).length;
    const minReq = allowThreeChar ? Math.max(3, minLen) : Math.max(4, minLen);
    if (len < minReq || len > Math.min(capLen, maxLen)) return false;
    const base = trimmed.replace(/[了啊呀呢吧嘛哦啦]+$/g, '');
    if (MEME_NOISE_RE.test(trimmed) || (base.length >= 2 && MEME_NOISE_RE.test(base))) return false;
    if (CHECKIN_SPAM_RE.test(trimmed)) return false;
    if (isBareEntityPhrase(trimmed, opts.lockedEntities)) return false;
    if (/^[的了啊呀呢吧嘛哦哈嘿呵嗯]+$/.test(trimmed)) return false;
    if (/^[的了地得]|^[啊呀呢吧嘛哦]$/.test(trimmed)) return false;
    if (/[0-9]{4,}/.test(trimmed)) return false;
    if (/\p{Extended_Pictographic}|[\u2600-\u27BF]/u.test(trimmed)) return false;
    if (/[:：]/.test(trimmed) && len > 10) return false;
    if (opts.filterPlatformTerms !== false && /(弹幕|刷屏|满屏)/.test(trimmed)) return false;
    if (AI_SLOP_PATTERNS.some((re) => re.test(trimmed))) return false;
    if (NON_PLOT_EVENT_CARD_RE.test(trimmed)) return false;
    if (opts.filterIptvNonCompliant !== false && IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(trimmed))) {
      return false;
    }
    if (opts.filterPlatformTerms !== false && PLATFORM_TERM_PATTERNS.some((r) => r.re.test(trimmed))) {
      return false;
    }
    if (opts.customBlockwords && opts.customBlockwords.length > 0) {
      const lower = trimmed.toLowerCase();
      if (opts.customBlockwords.some((bw) => lower.includes(bw.toLowerCase()))) return false;
    }
    if (hasExtremeRepetitionOrTruncation(trimmed)) return false;
    return true;
  };

  // Priority 1: Known iconic catchphrase match
  for (const raw of sampleTexts) {
    const pre = preCleanStep1Text(raw, { stripLikes: true });
    if (pre.hasVulgarEmoji) continue;
    const cleaned = pre.text;
    for (const re of KNOWN_MEME_PATTERNS) {
      re.lastIndex = 0;
      const m = re.exec(cleaned);
      if (m && isEligible(m[0], 12, true)) {
        return m[0].trim();
      }
    }
  }

  // Priority 2: Unanimous brush-screen meme repeated >= 2 times across raw samples (4~18 chars, punctuation-normalized so "复活吧！我的爱人" stays intact)
  const rawNormGroups = new Map<string, { bestText: string; count: number }>();
  for (const raw of sampleTexts) {
    const pre = preCleanStep1Text(raw, { stripLikes: true });
    if (pre.hasVulgarEmoji) continue;
    const cleaned = pre.text
      .replace(/[，。！？、,.\s!?:：；;~～]+$/g, '')
      .trim();
    const len = Array.from(cleaned).length;
    if (len >= 4 && len <= 18) {
      const cjk = (cleaned.match(/[\u4e00-\u9fa5]/g) || []).length;
      if (cjk >= 3 || /DNA/i.test(cleaned)) {
        const key = normalizeForComparison(cleaned);
        if (!key) continue;
        const cur = rawNormGroups.get(key);
        if (cur) {
          cur.count += 1;
        } else {
          rawNormGroups.set(key, { bestText: cleaned, count: 1 });
        }
      }
    }
  }
  const unanimousBest = Array.from(rawNormGroups.values())
    .filter((entry) => entry.count >= 2 && isEligible(entry.bestText, 18))
    .sort((a, b) => b.count - a.count || b.bestText.length - a.bestText.length);
  if (unanimousBest.length > 0) {
    return unanimousBest[0].bestText;
  }

  // Priority 3: Complete punctuation/space-bounded clause (4~10 chars) repeated in >= 2 distinct raw samples
  // Guard against chopping iconic two-part phrases into dangling fragments (e.g. "我的爱人", "额滴爱人", "王冬儿说")
  const DANGLING_CLAUSE_RE =
    /^(?:(?:我的|额滴|俺的|你的|他的|她的|我们的|你们的)[\u4e00-\u9fa5]{1,3}|[\u4e00-\u9fa5]{1,4}(?:说|道|问|喊|叫|讲))$/;
  const distinctSamples = Array.from(
    new Set(
      sampleTexts
        .map((s) => {
          const pre = preCleanStep1Text(s, { stripLikes: true });
          return pre.hasVulgarEmoji ? '' : pre.text.trim();
        })
        .filter((s) => Array.from(s).length >= 4)
    )
  );
  if (distinctSamples.length >= 2) {
    const clauseCounts = new Map<string, number>();
    for (const sample of distinctSamples) {
      const clauses = new Set(
        sample
          .split(/[，。！？、,.\s!?:：；;（）()【】[\]"'“”‘’~～\-—·/\\]+/)
          .map((seg) => seg.trim())
          .filter((seg) => {
            const len = Array.from(seg).length;
            if (len < 4 || len > 10) return false;
            if (DANGLING_CLAUSE_RE.test(seg)) return false;
            const cjk = (seg.match(/[\u4e00-\u9fa5]/g) || []).length;
            return cjk >= 3 || /DNA/i.test(seg);
          })
      );
      for (const c of clauses) {
        clauseCounts.set(c, (clauseCounts.get(c) || 0) + 1);
      }
    }

    const best = Array.from(clauseCounts.entries())
      .filter(([clause, count]) => count >= 2 && isEligible(clause, 10))
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
    if (best.length > 0) {
      return best[0][0];
    }
  }

  return null;
}

// ============================================================
// Curated Original Template Pool (B/C Tier & Safe Zero-Cost Fallback)
// ============================================================

const TEMPLATE_POOL: Record<EventEmotion, Record<EventTarget, string[]>> = {
  开心: {
    角色: ['{entity}这一段太讨喜了', '{entity}笑起来真治愈', '看{entity}这样心情瞬间好了', '这小表情太灵动了'],
    剧情: ['这段看得嘴角压不住了', '终于等到这一段爽戏', '这里太欢乐了哈哈哈', '节奏真舒服看得开心'],
    演员: ['{entity}这小细节演得太自然', '这段表演松弛感拉满', '微表情拿捏得太准了'],
    画面: ['这构图看得太舒心了', '光影质感真绝', '这一帧直接能当壁纸'],
    音乐: ['这首插曲一响氛围直接对味', '配乐卡点太舒服了'],
    台词: ['这句台词接得太妙了', '说话怎么这么有梗啊'],
    其他: ['这段看着真解压', '莫名被逗乐了哈哈', '快乐来得太突然了'],
  },
  惊讶: {
    角色: ['{entity}居然来这一手', '万万没想到{entity}会这样', '{entity}这反差也太大了吧'],
    剧情: ['好家伙这反转来得猝不及防', '剧情直接急转弯了', '天呐居然还能这样展开', '信息量一下拉满了'],
    演员: ['{entity}这爆发力吓我一跳', '眼神一下就变了太绝'],
    画面: ['这个转场镜头太惊艳了', '这特效大场面直接看呆'],
    音乐: ['这配乐一变味儿鸡皮疙瘩起来了', '音乐突然拉高太顶了'],
    台词: ['这句话信息量好大', '刚那句台词听得我一愣'],
    其他: ['好家伙真是没想到', '这波操作属实惊呆了', '刚才发生了什么我再看一眼'],
  },
  感动: {
    角色: ['{entity}也太让人心疼了吧', '被{entity}这份真心戳到了', '{entity}真的扛了太多'],
    剧情: ['这段直接看红眼眶了', '谁懂啊这里后劲太大', '刚刚还笑着这下直接破防', '纸巾已经准备好了'],
    演员: ['{entity}这哭戏感染力太强了', '眼泪掉下来的瞬间跟着难受'],
    画面: ['这镜头一推氛围直接催泪', '这个远景拍得太有宿命感了'],
    音乐: ['这首配乐一进直接绷不住', '旋律一起眼泪就不争气了'],
    台词: ['这句台词说进心坎里了', '轻轻一句话杀伤力好大'],
    其他: ['这一段真的好戳人', '看得心里酸酸暖暖的', '后劲上来了'],
  },
  愤怒: {
    角色: ['{entity}怎么能干出这种事', '看{entity}这嘴脸拳头硬了', '快点给{entity}安排报应吧'],
    剧情: ['气得我血压都上来了', '这什么窒息操作啊', '快点到打脸环节行不行', '越看越来气真想冲进屏幕'],
    演员: ['演得太气人了说明演技真好', '这副嘴脸演活了看得想打人'],
    画面: ['这个特写看得人火大', '光看这眼神就来气'],
    音乐: ['气氛烘托得更让人上火了', '这鼓点敲得我血压飙升'],
    台词: ['居然还有脸说出这种话', '听完这句直接气笑了'],
    其他: ['拳头硬了真忍不了', '谁来管管啊太气人了', '气得我猛拍桌子'],
  },
  吐槽: {
    角色: ['{entity}这波操作属实看乐了', '{entity}是不是有点太轴了', '咱就是说{entity}清醒一点'],
    剧情: ['编剧这脑洞也是没谁了', '这展开离谱中带着合理', '经典桥段虽迟但到', '这波强行巧合我给满分'],
    演员: ['憋笑一定很辛苦吧', '这表情管理快下线了哈哈'],
    画面: ['这滤镜差点没认出来', '这个道具看着有点出戏哈哈'],
    音乐: ['这配乐响得有点突然哈哈', '配乐老师今天加鸡腿'],
    台词: ['这台词说出来自己不笑场吗', '槽点太多一时不知从哪吐起'],
    其他: ['好家伙这操作真离谱', '槽多无口先笑为敬', '咱就是说大可不必'],
  },
  紧张: {
    角色: ['{entity}千万别被发现了', '替{entity}捏一把冷汗', '{entity}快跑啊别回头'],
    剧情: ['大气都不敢喘一口', '心脏砰砰跳要出大事了', '节奏突然紧起来了', '千万别在这个节骨眼翻车'],
    演员: ['这眼神戏压迫感太强了', '光看表情就跟着紧张起来'],
    画面: ['这镜头切得心都提到嗓子眼了', '暗光氛围压迫感好足'],
    音乐: ['这配乐一响感觉马上要出事', '心跳跟着鼓点一起加速'],
    台词: ['这话里全是试探啊', '每说一句都像在走钢丝'],
    其他: ['手心都出汗了', '屏住呼吸看下一秒', '感觉大事不妙'],
  },
  期待: {
    角色: ['坐等{entity}后面反杀', '好想看{entity}接下来怎么破局', '期待{entity}放大招'],
    剧情: ['铺垫这么久重头戏要来了吧', '这一段太上头了根本看不够', '后面肯定有大反转', '越来越上头了根本停不下来'],
    演员: ['期待{entity}后面的高光戏份', '后面对手戏一定很精彩'],
    画面: ['这大场面质感拉满后面肯定更炸', '制作这么稳后面有的看了'],
    音乐: ['前奏一响就知道名场面稳了', '战歌起的感觉来了'],
    台词: ['这句话绝对是后面大伏笔', '先记下来后面肯定会回收'],
    其他: ['高能要来了坐稳扶好', '越来越有意思了', '根本不够看啊'],
  },
  喜爱: {
    角色: ['{entity}也太有魅力了吧', '彻底被{entity}圈粉了', '{entity}出场自带光环', '太吃{entity}这一挂了'],
    剧情: ['这段互动也太好嗑了吧', '细水长流的感觉最戳人', '这一段我能反复看十遍'],
    演员: ['{entity}状态太好了吧', '{entity}仪态气质真绝', '声音和演技都好稳'],
    画面: ['这套服化道太养眼了', '每个镜头都拍得好好看', '色调太舒服了审美在线'],
    音乐: ['这首曲子太好听了求歌名', '配乐氛围感拉满好喜欢'],
    台词: ['这句说得太苏了谁顶得住', '原声台词听着真舒服'],
    其他: ['质感真的太好了', '审美完全长在我的点上', '越看越喜欢'],
  },
  疑惑: {
    角色: ['{entity}到底打的什么算盘', '{entity}这一步是真心的吗', '{entity}藏着什么秘密吧'],
    剧情: ['这里是不是埋了什么伏笔', '没看太懂这里为啥突然这样', '总感觉事情没表面这么简单', '谁来解释一下刚才那个细节'],
    演员: ['这个眼神到底是什么意思呀', '刚刚那个停顿是有深意吗'],
    画面: ['刚刚镜头特意给了个特写为啥', '角落里那个东西是线索吗'],
    音乐: ['这儿配乐怎么突然安静了', '声音细节里是不是藏着提示'],
    台词: ['刚那句话是不是话里有话', '怎么总觉得这话另有隐情'],
    其他: ['脑子有点转不过来了', '这背后肯定还有隐情吧', '越想越觉得不对劲'],
  },
  悲伤: {
    角色: ['{entity}这一生也太苦了', '看着{entity}这样真的好难受', '心疼{entity}一秒钟'],
    剧情: ['怎么突然开始刀人了', '这刀子扎得太狠了吧', '编剧你没有心啊', '刚给点甜头就来虐的'],
    演员: ['破碎感演得太绝了看着难受', '这一滴泪直接让人心碎'],
    画面: ['这个背影看着好孤单', '色调冷下来一下就悲凉了'],
    音乐: ['悲伤的bgm一响我就知道要刀', '这旋律听得心里发紧'],
    台词: ['听完这句话整个人都emo了', '怎么能说出这么扎心的话'],
    其他: ['心里堵得慌', '这一段太虐了不敢细看', '刀得猝不及防'],
  },
  平静: {
    角色: ['{entity}这波处理挺稳重的', '看{entity}慢慢成长还挺欣慰'],
    剧情: ['这段日常节奏挺舒服的', '慢慢铺陈人物关系挺耐看', '先喘口气后面估计要起风波'],
    演员: ['自然松弛看着很舒服', '台词功底挺扎实的'],
    画面: ['空镜拍得很有意境', '布景细节做得很用心'],
    音乐: ['这段轻音乐听着挺惬意', '环境音做得挺真实的'],
    台词: ['这话听着挺实在的', '聊家常也挺有味道'],
    其他: ['慢慢看挺耐品的', '这段氛围很舒服', '节奏刚刚好'],
  },
};

// ============================================================
// Text Normalization, Similarity & Rule Inference Utilities
// ============================================================

export interface PreCleanStep1Result {
  text: string;
  strippedLike: boolean;
  strippedRepeat: boolean;
  strippedSticker: boolean;
  strippedInterjection?: boolean;
  hasVulgarEmoji: boolean;
  modified: boolean;
}

const VULGAR_EMOJI_RE = /[💩🖕🤮]/u;

// Known platform bracketed sticker/emoji tokens (prevents corrupting math intervals like "[0，2π]" or keycaps "[F]"!)
const KNOWN_BRACKET_STICKER_RE =
  /\[(?:(?:tv|热词系列|小电视|鹅少|小鹅|鹅|企鹅|武魂|魂环|魂骨|打卡|签到|活动|皮肤|徽章|崩坏|原神|星穹|明日方舟|冰墩墩|2233|表情|贴纸|藏狐|魔理沙|灵梦|颜文字|bilibili|qq|wx|贴吧|奇异果|酷喵|芒果)[_/\-]?[^\]\r\n]{1,16}|[\u4e00-\u9fa5A-Za-z0-9]{1,8}[-_/][\u4e00-\u9fa5A-Za-z0-9]{1,10}|(?:狗头|doge|脱单doge|笑哭|捂脸|偷笑|打call|前方高能|嗑瓜子|吃瓜|滑稽|微笑|大哭|流泪|星星眼|赞|点赞|比心|加油|加油鸭|玫瑰|支持|鼓掌|思考|发怒|怒|傲娇|委屈|惊喜|喜欢|害羞|无语|汗|辣眼睛|妙啊|藏狐|灵魂出窍|酸了|给心心|保佑|再见|调皮|OK|ok|拥抱|握手|抱拳|飞吻|爱心|心碎|吓|惊恐|晕|白眼|疑问|奸笑|机智|耶|吃惊|破涕为笑|裂开|苦涩|叹气|让我看看|666|旺柴|社会社会|好的|ohh|oh|emmm|奋斗|坏笑|阴险|鄙视|糗大了|可怜|菜刀|西瓜|啤酒|咖啡|猪头|示爱|凋谢|嘴唇|闪电|炸弹|便便|月亮|太阳|庆祝|礼物|红包|发财|锦鲤|跪了|哭惹|笑死|离谱|绝了|绷不住|尊嘟假嘟|黑人问号|抠鼻|哈欠|嘘|衰|敲打|擦汗|翻白眼|斜眼笑|冷汗|抓狂|吐|呲牙|惊讶|难过|酷|憨笑|悠闲|咒骂|疯了|骷髅|拜托|合十|强|弱|胜利|拳头|差劲|爱你|NO|no|转圈|磕头|回头|跳绳|挥手|激动|街舞|献吻|左太极|右太极|嘿哈|捂脸笑|皱眉|天啊|Emm|打脸|哇|勾引|蛋糕|發|福|烟花|爆竹|跳跳|发抖|蜡烛|一起冲|富翁|叉走|小丑|花痴|围观|生肖|EMO|emo)[N\d+了啊呀]?|(?=[A-Za-z0-9\u4e00-\u9fa5_-]*[\u4e00-\u9fa5])[\u4e00-\u9fa5A-Za-z0-9_-]{2,12}|[\u4e00-\u9fa5]{1,8}[N\d]?)\]/gi;

// Explicit platform announcement/prefix tags inside Chinese 【...】 brackets (keep normal Chinese emphasis like 【三角初华】 / 【自己】!)
const PLATFORM_CN_BRACKET_TAG_RE =
  /【(?:高能预警|前方高能|弹幕护体|福利|公告|置顶|打卡|签到|VIP|SVIP|会员|广告|推荐|热评|精选|片头|片尾|空降)[^】\r\n]{0,6}】/gi;

/**
 * Step 01 Mandatory Pre-Cleaning (runs FIRST before any noise filter, dedup, entity extraction, or LLM):
 * 1. Detects vulgar emojis (e.g. 💩) before stripping so Step 02 rejects them as IPTV non-compliant.
 * 2. Normalizes CJK Compatibility Ideographs (e.g. 凉 U+F979 -> 凉) and strips invisible unicode hair/zero-width spaces & variation selectors.
 * 3. Maps semantic knife emoji (🔪 -> 刀 when embedded in Chinese text) before stripping platform bracketed emoji/sticker/badge codes & Unicode pictorial emojis (NEVER corrupting "[0,2π]", "[F]", or Chinese emphasis "【三角初华】"!).
 * 4. Strips repeat-merge counters ("x 4", "× 22"), Bilibili sequence counters ("(1/1)", "（1/1）"), and trailing image suffixes (".jpg", ".png").
 * 5. Strips explicit like counters ("♡17", "♥759", "👍5", "123赞") WITHOUT corrupting prices/units like "迈巴赫普尔曼 1500w" or "斗罗1".
 */
export function preCleanStep1Text(
  raw: string,
  options: { stripLikes?: boolean } = {}
): PreCleanStep1Result {
  const stripLikes = options.stripLikes !== false;
  const rawStr = String(raw || '');
  const hasVulgarEmoji = VULGAR_EMOJI_RE.test(rawStr);

  // Normalize CJK Compatibility Ideographs (e.g. 凉 -> 凉) without altering fullwidth Chinese punctuation,
  // and normalize invisible unicode spaces (hair space \u200A, zero-width, variation selectors \uFE0E/\uFE0F)
  const base = rawStr
    .replace(/[\uF900-\uFAFF]/gu, (ch) => ch.normalize('NFKC'))
    .replace(/[\u2000-\u200F\u2028-\u202F\uFE0E\uFE0F\uFEFF\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let text = base;
  let strippedSticker = false;
  let strippedRepeat = false;
  let strippedLike = false;

  // Iteratively strip explicit like counters first (before emoji stripping removes ♡/❤/👍/🔥),
  // then platform bracket stickers, repeat counts, and remaining Unicode emojis
  for (let pass = 0; pass < 4; pass++) {
    const passStart = text;

    // 1. Explicit like counters: "♡17", "♥759", "❤ 23", "👍5", "(128赞)", "1.2万赞", "点赞999",
    //    or whitespace-detached trailing pure integer counts (NEVER strip prices/units like "迈巴赫普尔曼 1500w" or "斗罗1"!)
    if (stripLikes) {
      const afterLike = text
        .replace(
          /\s*[（(]?\s*(?:♡|♥|❤|👍[\u{1F3FB}-\u{1F3FF}]?|🔥|赞|点赞数?|获赞)\s*[：:]?\s*\d+(?:\.\d+)?\s*[wW万kK+]?\s*[）)]?\s*/gu,
          ' '
        )
        .replace(
          /\s*[（(]?\s*\d+(?:\.\d+)?\s*[wW万kK]?\s*(?:赞|点赞|次赞|人赞|个赞)\s*[）)]?\s*$/g,
          ''
        )
        .replace(/\s*(?:♡|♥|❤|👍[\u{1F3FB}-\u{1F3FF}]?)+\s*$/gu, '')
        .replace(/\s*(?:赞|顶)\s*\+\s*\d+\s*$/g, '')
        .replace(/(?<=[！!？?~～])\s+\d{2,6}\s*$/g, '')
        .replace(/(?<=[\u4e00-\u9fa5!！?？。~～])\s+\d{3,7}\s*$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (afterLike !== text) {
        strippedLike = true;
        text = afterLike;
      }
    }

    // 2. Preserve semantic 🔪 ("不要再🔪我了" -> "不要再刀我了"), then strip known/universal platform bracketed stickers,
    //    unclosed trailing stickers, explicit platform 【tags】, and remaining Unicode emojis.
    const afterSticker = text
      .replace(/(?<=[\u4e00-\u9fa5])🔪|🔪(?=[\u4e00-\u9fa5])/gu, '刀')
      .replace(KNOWN_BRACKET_STICKER_RE, ' ')
      .replace(
        /\[(?:tv_|热词系列_|鹅少|小鹅|武魂-|打卡-|打call|狗头|笑哭|蜡烛|捂脸|偷笑|前方高能|doge|EMO)[^\]\r\n]{0,14}$/gi,
        ''
      )
      .replace(PLATFORM_CN_BRACKET_TAG_RE, ' ')
      .replace(/【([^】\r\n]{1,18})】/g, '$1')
      .replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}\u2600-\u27BF\u20E3\u200D\uFE0E\uFE0F]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (afterSticker !== text) {
      strippedSticker = true;
      text = afterSticker;
    }

    // 3. Repeat-merge counters ("x 4", "× 22"), Bilibili sequence tags ("(1/1)", "（1/1）"), and meme image extensions (".jpg", ".png")
    const afterRepeat = text
      .replace(/\s*[（(]\s*[xX×\*]\s*\d{1,5}\s*[）)]\s*/g, ' ')
      .replace(/\s*[（(]\s*\d{1,2}\s*\/\s*\d{1,2}\s*[）)]\s*/g, ' ')
      .replace(/\.(?:jpe?g|png|gif|webp)(?=\s|$|[！!？?。，,])/gi, '')
      .replace(/(?:^|\s+)[xX×\*]\s*\d{1,5}(?=\s|$|[♡♥❤👍🔥])/g, ' ')
      .replace(/(?<=[\u4e00-\u9fa5!！?？。~～])\s*[xX×]\s*\d{1,5}(?=\s|$|[♡♥❤👍🔥])/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (afterRepeat !== text) {
      strippedRepeat = true;
      text = afterRepeat;
    }

    if (text === passStart) break;
  }

  // Punctuation, kaomoji fragments, unbalanced brackets & whitespace normalization (does NOT count as "like_stripped")
  text = text
    .replace(/\([*￣▽△ω︶^•･_><=\-3]{2,12}\)[╭╮╰╯~～]*/g, ' ')
    .replace(/[⚆⊙◉•°○●◕◔ಠ益≧≦￣▽△ω︶^･><=\-]{1,2}[_＿.·ω▽△ー\-]{1,2}[⚆⊙◉•°○●◕◔ಠ益≧≦￣▽△ω︶^･><=\-]{1,2}/g, ' ')
    .replace(/[╭╮╰╯￣︶⚆⊙◉◕◔ಠ]{1,}/g, ' ')
    .replace(/(?:^|\s)[_＿]+(?=\s|$)/g, ' ')
    .replace(/([\u4e00-\u9fa5A-Za-z0-9])\s*&\s*([\u4e00-\u9fa5A-Za-z0-9])/g, '$1和$2')
    .replace(/[&<>]/g, '')
    .replace(/[？?]{2,}/g, '？')
    .replace(/[！!]{2,}/g, '！')
    .replace(/\s+([，。！？、；：,.!?;:])/g, '$1')
    .replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '')
    .replace(/^[，。、；：,.;:~～）)\]】》」』]+\s*/g, '')
    .replace(/\s*[（(\[【《「『]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip mild leading/trailing exclamation prefixes ("我去，...", "我靠...") ONLY when >= 4 real plot chars remain
  // (Severe profanity like 卧槽/我操/我草/傻逼 is NEVER stripped here and stays strictly blocked in Step 2!)
  let strippedInterjection = false;
  const mildLeadRe =
    /^(?:我去(?:[，,！!。\s]+|(?=(?:这|那|太|真|好|居|竟|怎|为|还|也|又|直|简|原|突|刚|剧|画|声|演|配)))|(?:我靠|哇靠|挖靠)(?!(?:墙|边|柱|门|窗|桌|椅|背|着|在|谁|你|他|她|它|这儿|那儿|自己|实力|运气|天赋|努力|别人))(?:[，,！!。\s]*))/;
  const mildTrailRe = /[，,！!。\s]+(?:我去|我靠|哇靠|挖靠)[！!。]*$/;
  const candidateAfterMild = text
    .replace(mildLeadRe, '')
    .replace(mildTrailRe, '')
    .replace(/^[，。、；：,.;:~～]+\s*/g, '')
    .trim();
  if (candidateAfterMild !== text) {
    const remCoreLen = candidateAfterMild.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').length;
    if (remCoreLen >= 4) {
      text = candidateAfterMild;
      strippedInterjection = true;
    }
  }

  return {
    text,
    strippedLike,
    strippedRepeat,
    strippedSticker,
    strippedInterjection,
    hasVulgarEmoji,
    modified: strippedLike || strippedRepeat || strippedSticker || strippedInterjection,
  };
}

/**
 * Detects extreme phrase repetition (e.g. "喜欢喜欢喜欢喜欢喜欢喜欢", "好好听好好听", "希海希海希", "泰拉之王哈哈哈泰拉之王"),
 * placeholder tokens ("xxx"), unbalanced brackets ("甜甜圈大胜利（"), stuttering 3x chars ("握手手手", "我我我也w"),
 * or clearly truncated incomplete clauses (e.g. "我懂，我懂，你个", "霍雨浩到底是双", "看完这集希望我情人也能跟我").
 */
export function hasExtremeRepetitionOrTruncation(text: string): string | null {
  const s = String(text || '').trim();
  if (!s) return '空文本';
  // Placeholder spam like "xxx" / "XXX"
  if (/(?<![a-zA-Z])[xX]{3,}(?![a-zA-Z])/.test(s)) {
    return '包含无意义占位符(xxx)';
  }
  // Unbalanced / dangling parentheses or brackets (e.g. "甜甜圈大胜利（")
  if (/[（(\[【《「『]\s*$/.test(s) || /^\s*[）)\]】》」』]/.test(s)) {
    return '包含未闭合残缺括号';
  }
  const openFullParen = (s.match(/（/g) || []).length;
  const closeFullParen = (s.match(/）/g) || []).length;
  const openHalfParen = (s.match(/\(/g) || []).length;
  const closeHalfParen = (s.match(/\)/g) || []).length;
  if (openFullParen !== closeFullParen || openHalfParen !== closeHalfParen) {
    return '括号未成对闭合';
  }
  const strippedPunc = s.replace(/[！!？?。，,、~～\s]/g, '');
  // Extreme 2~4 char word repetition >= 3 consecutive times (excluding pure laugh/cry particles like 哈哈哈哈)
  const phraseRep = s.match(/([\u4e00-\u9fa5A-Za-z]{2,4})\1{2,}/);
  if (phraseRep && !/^[哈嘿呵嘻啊呜哇哦]+$/.test(phraseRep[1])) {
    return `极端词组复读刷屏("${phraseRep[1]}×3+")`;
  }
  // Head-tail mirror loop repetition (e.g. "泰拉之王哈哈哈泰拉之王")
  const headTailLoop = s.match(/^([\u4e00-\u9fa5A-Za-z]{3,8})[哈嘿呵嘻啊呀哦~～\s，,！!]{1,6}\1$/);
  if (headTailLoop) {
    return `首尾复读循环("${headTailLoop[1]}")`;
  }
  // Exact 2x sentence-doubling filler (e.g. "好好听好好听", "可爱死了可爱死了", "笑嘻了笑嘻了")
  const doublePhrase = strippedPunc.match(/^([\u4e00-\u9fa5]{3,7})\1$/);
  if (doublePhrase && !/^[哈嘿呵嘻啊呜哇哦]+$/.test(doublePhrase[1])) {
    return `简单叠句复读水字数("${doublePhrase[1]}×2")`;
  }
  // Mid-sentence 3x single Chinese character stuttering (e.g. "握手手手", "我我我也w"), excluding laughs/onomatopoeia/emphatic 又又又
  const tripleStutter = s.match(
    /([\u4e00-\u9fa5])\1{2,}/
  );
  if (
    tripleStutter &&
    !/[哈嘿呵嘻呜哇哦啊嗯哒啦咚滴嘟嗒叮铛砰哗轰嗖嘎喵汪呱噢诶哎哟喂吁嘘哼又]/.test(
      tripleStutter[1]
    )
  ) {
    return `单字口吃叠字("${tripleStutter[0]}")`;
  }
  // Stuttering ABABA loop (e.g. "希海希海希")
  const ababa = strippedPunc.match(/^([\u4e00-\u9fa5])([\u4e00-\u9fa5])\1\2\1$/);
  if (ababa && ababa[1] !== ababa[2] && !/^[哈嘿呵嘻啊呜哇哦]+$/.test(ababa[1] + ababa[2])) {
    return `口吃循环复读("${strippedPunc}")`;
  }
  // Single non-laugh character repeated >= 4 times (e.g. "我我我我我", "对对对对"), or leading 4+ stuttering filler chars ("嗯嗯嗯嗯嗯，...")
  if (
    /^([^\s哈嘿呵嘻呜哇哦噜6])\1{3,}$/.test(strippedPunc) ||
    /^([^\s哈嘿呵嘻])\1{5,}$/.test(s) ||
    /^([嗯啊哦额呃唔])\1{3,}/.test(s)
  ) {
    return '单字极端复读/口吃刷屏';
  }
  // Punctuation-separated single-char gibberish spam (e.g. "食，乏，弃，惜")
  if (/^(?:[\u4e00-\u9fa5][，,、.\s]+){3,}[\u4e00-\u9fa5]?$/.test(s)) {
    return '无意义单字连发刷屏';
  }
  // Stuttering duplicated adverb/subject phrase (e.g. "以后不会以后都...")
  if (/([\u4e00-\u9fa5]{2})(?:不会|不能|不是|不要|一直|已经|总是)\1/.test(s)) {
    return '语句口吃重复不通顺';
  }
  // Bare subject + reporting verb truncation (e.g. "王冬儿说"), excluding normal compound words ending in 说/道/问/讲/喊 (e.g. "最速传说", "我知道", "话不多说", "大声呐喊")
  const NON_TRUNC_SUFFIX_RE =
    /(?:传说|小说|解说|学说|假说|胡说|乱说|别说|少说|多说|好说|难说|不说|没说|咋说|怎么说|有一说一|实话实说|话不多说|知道|味道|出道|频道|问道|说道|大道|霸道|轨道|公道|厚道|地道|通道|隧道|街道|跑道|赛道|报道|报到|王道|魔道|正道|邪道|人道|天道|同道|弯道|直道|绕道|改道|过道|楼道|步道|赤道|茶道|花道|剑道|武道|门道|声道|弹道|车道|胡说八道|提问|学问|别问|莫问|再问|发问|追问|拷问|质问|慰问|访问|顾问|疑问|反问|设问|自问|请问|试问|盘问|审问|讯问|过问|查问|询问|演讲|主讲|开讲|听讲|宣讲|精讲|串讲|呐喊|大喊|高喊|呼喊|叫喊|惊喊|哭喊|嘶喊|狂喊|齐喊)[，,：:\s]*$/;
  if (
    /^[\u4e00-\u9fa5]{2,4}(?:说|道|问|讲|喊)[，,：:\s]*$/.test(s) &&
    !NON_TRUNC_SUFFIX_RE.test(s)
  ) {
    return '主谓截断残句';
  }
  // Truncated bare surname after "老婆/老公" (e.g. "我爱老婆王" / "老公张")
  if (/(?:老婆|老公)[王张李刘陈杨黄赵周吴徐孙马朱胡郭林何高罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦傅方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤霍萧潇](?:[太好真啊呀了！!]|$)/.test(s)) {
    return '人名截断不完整（残句）';
  }
  // Clearly truncated / dangling grammatical endings
  if (/(?:你个|我个|他个|她个|也能跟我|到底是[双单])\s*$/.test(s)) {
    return '语句截断不完整（残句）';
  }
  if (/(?:因为|所以|但是|可是|而且|并且|虽然|如果|要是|只要|只有|除非|甚至)\s*$/.test(s)) {
    return '句尾悬空截断（残句）';
  }
  // Standalone incomplete transition / conditional fragments (e.g. "到目前为止", "如果你死了")
  if (
    /^(?:到目前为止|截至目前|迄今为止|截至现在|截至目前为止|(?:如果|要是|假如|倘若|只要|虽然|尽管|因为|既然)[\u4e00-\u9fa5]{1,5}(?:了|的话)?)[，,。！!？?\s]*$/.test(
      s
    )
  ) {
    return '无主句悬空残句';
  }
  // Glued raw lowercase pinyin typos inside Chinese text (e.g. "zhi只有秋儿又美又飒", "倔强made很啦哈哈")
  const ALLOWED_GLUED_LATIN = new Set([
    'bgm', 'op', 'ed', 'ost', 'cp', 'dna', 'mvp', 'ko', 'gg', 'pv', 'mv', 'cv', 'tv', 'ai',
    'boss', 'live', 'solo', 'rap', 'dj', 'mc', 'pk', 'hp', 'mp', 'buff', 'debuff', 'bug',
    'cos', 'flag', 'hold', 'call', 'nice', 'cool', 'good', 'love', 'baby', 'ok', 'no', 'yes',
    'go', 'wow', 'oh', 'emmm', 'haha', 'lol', 'orz', 'qaq', 'tat', 'ovo', 'awa', 'up', 'vs',
    'top', 'max', 'pro', 'plus', 'mini', 'vip', 'mygo', 'ave', 'band', 'rock', 'pop', 'jazz',
    'queen', 'king', 'girl', 'boy', 'man', 'sir', 'miss', 'lady', 'god', 'dog', 'cat', 'tea',
    'cue', 'get', 'out', 'pass', 'pick', 'show', 'star', 'time', 'game', 'play', 'win', 'lose',
    'sad', 'bad', 'mad', 'cry', 'die', 'run', 'fly', 'hi', 'hey', 'bye', 'wtf', 'omg', 'npc',
    'pvp', 'pve', 'dps', 'tank', 'aoe', 'cd', 'xp', 'ssr', 'sr', 'ur', 'sp', 'ex', 'ep', 'cg',
    'hd', 'bd', 'ip', 'id', 'qq', 'wx', 'app', 'pc', 'ps', 'vr', 'ar', 'led', 'ktv', 'diy',
    'iq', 'eq', 'ptsd', 'emo', 'pua', 'mbti', 'infp', 'intj', 'entp', 'enfp', 'istj', 'isfj',
    'estj', 'esfj', 'istp', 'isfp', 'estp', 'esfp', 'intp', 'entj', 'infj', 'enfj',
  ]);
  const gluedPinyinMatches = s.matchAll(/(?:^|[\u4e00-\u9fa5])([a-z]{2,6})(?=[\u4e00-\u9fa5])/g);
  for (const gm of gluedPinyinMatches) {
    const tok = gm[1];
    if (tok && !ALLOWED_GLUED_LATIN.has(tok)) {
      return `夹杂未转换拼音错码("${tok}")`;
    }
  }
  // Multi-word space-separated lowercase pinyin adjacent to Chinese (e.g. "zao wu ji被打懵了")
  const multiPinyinMatches = s.matchAll(
    /(?:^|[\u4e00-\u9fa5\s])([a-z]{2,5}(?:\s+[a-z]{2,5}){1,3})(?=[\u4e00-\u9fa5])/g
  );
  for (const mm of multiPinyinMatches) {
    const phrase = mm[1];
    if (!phrase) continue;
    const words = phrase.split(/\s+/);
    const nonAllowedCount = words.filter((w) => !ALLOWED_GLUED_LATIN.has(w)).length;
    if (nonAllowedCount >= 2) {
      return `夹杂未转换拼音片段("${phrase}")`;
    }
  }
  return null;
}

// Universal high-frequency Chinese name/entity homophone confusion table (dynamically scoped to the current work's lockedEntities)
const COMMON_ENTITY_CONFUSIONS: Record<string, string[]> = {
  冬: ['东'],
  潇: ['萧', '肖'],
  萧: ['肖', '潇'],
  萱: ['轩', '宣'],
  轩: ['宣', '萱'],
  雨: ['宇', '羽'],
  宇: ['雨', '羽'],
  浩: ['皓'],
  皓: ['浩'],
  霍: ['胡'],
  徐: ['许', '瞿'],
  戴: ['代', '带'],
  华: ['滑', '花'],
  斌: ['冰', '宾', '兵'],
  和: ['何', '贺'],
  雅: ['亚', '哑', '娅'],
  娅: ['雅', '亚'],
  沐: ['木', '慕'],
  楠: ['南', '男'],
  舞: ['武', '五'],
  桐: ['童', '同'],
  秋: ['丘'],
  荣: ['蓉', '融'],
  宁: ['柠'],
  奥: ['傲'],
  列: ['丽', '烈'],
  娜: ['那'],
  韩: ['寒', '涵'],
  立: ['力', '丽', '李'],
  石: ['世', '十'],
  凛: ['林', '琳'],
  林: ['琳'],
  祥: ['翔', '详'],
  睦: ['木', '目'],
  铃: ['玲'],
  玲: ['铃'],
  阵: ['镇'],
  陈: ['程'],
  张: ['章'],
  峰: ['锋', '风'],
  明: ['铭'],
  杰: ['捷'],
  琪: ['琦'],
  瑶: ['遥'],
  婉: ['晚'],
  澈: ['彻'],
  墨: ['默'],
  尘: ['辰'],
  清: ['青'],
  泽: ['责'],
  瑾: ['锦'],
  锦: ['瑾', '金'],
  妍: ['研', '颜'],
  费: ['菲', '肥'],
  欣: ['辛', '新'],
  梅: ['美', '眉'],
  修: ['休'],
  极: ['级', '吉'],
  三: ['山'],
  昊: ['吴', '浩'],
  兰: ['蓝', '岚'],
};

// Famous deliberate fandom puns that must NEVER be "auto-corrected" by entity homophone rules or final LLM audit
const PROTECTED_PUN_TOKENS = ['辛逝纪'];

/**
 * Dynamically builds safe 1-char homophone/typo canonicalization pairs from the current episode's
 * locked entities (never overwriting any other real locked entity) plus strictly universal typo fixes.
 */
function buildCanonicalEntityFixer(
  lockedEntities: string[],
  extraTypoPairs: Array<{ wrong: string; right: string }> = []
): (text: string) => string {
  const lockedSet = new Set(lockedEntities);
  const rules: Array<[RegExp, string]> = [
    [/接法定情/g, '接吻定情'],
    [/太父了/g, '太久了'],
    [/背景音乐([\u4e00-\u9fa5]{0,4})谈的/g, '背景音乐$1弹的'],
    [/做轮椅/g, '坐轮椅'],
    [/这部(?=礼仪|就是|纯纯|明摆|妥妥|简直)/g, '这不'],
    [/在喝口/g, '再喝口'],
    [/淬不及防/g, '猝不及防'],
    [/到低(?=[是有能会要怎么啥什为哪谁不])/g, '到底'],
  ];

  const addedWrong = new Set<string>();
  const registerVariant = (wrong: string, right: string) => {
    if (!wrong || wrong === right || wrong.length < 2) return;
    if (lockedSet.has(wrong) || addedWrong.has(wrong)) return;
    addedWrong.add(wrong);
    rules.push([new RegExp(escapeRegExp(wrong), 'g'), right]);
  };

  // Register AI-discovered / user-verified per-episode typo pairs first (strictly safety-validated & longest-first)
  const sortedExtra = [...extraTypoPairs]
    .filter((pair) => isSafeTypoPair(pair.wrong || '', pair.right || ''))
    .sort((a, b) => b.wrong.trim().length - a.wrong.trim().length);
  for (const pair of sortedExtra) {
    registerVariant(pair.wrong.trim(), pair.right.trim());
  }

  for (const ent of lockedEntities) {
    const chars = Array.from(ent);
    if (chars.length < 2 || chars.length > 5) continue;
    // Generate single-char confusion variants for full entity name
    for (let i = 0; i < chars.length; i++) {
      const alts = COMMON_ENTITY_CONFUSIONS[chars[i]];
      if (!alts) continue;
      for (const alt of alts) {
        const wrong = chars.slice(0, i).join('') + alt + chars.slice(i + 1).join('');
        registerVariant(wrong, ent);
      }
    }
    // For 3~4 char Chinese/Japanese character names, also protect 2-char suffix/prefix nicknames
    if ((chars.length === 3 || chars.length === 4) && /^[\u4e00-\u9fa5]{3,4}$/.test(ent)) {
      const subPairs =
        chars.length === 3
          ? [chars.slice(0, 2).join(''), chars.slice(1, 3).join('')]
          : [chars.slice(2, 4).join('')];
      for (const sub of subPairs) {
        const sc = Array.from(sub);
        for (let i = 0; i < sc.length; i++) {
          const alts = COMMON_ENTITY_CONFUSIONS[sc[i]];
          if (!alts) continue;
          for (const alt of alts) {
            const wrongSub = sc.slice(0, i).join('') + alt + sc.slice(i + 1).join('');
            // Avoid generic everyday words
            if (/^(?:东西|东南|东北|南边|木头|代号|寒假|合力|详细|详情|世上|清明|青春|青山|青年|夜晚|晚上|风度|风景|风声|明天|明白|明显|默默|沉默|青梅|青蛙|青菜)$/.test(wrongSub)) continue;
            registerVariant(wrongSub, sub);
          }
        }
      }
    }
    // Special 2-char reduplicated names (e.g. 潇潇 -> 萧萧, 琳琳 -> 林林)
    if (chars.length === 2 && chars[0] === chars[1]) {
      const alts = COMMON_ENTITY_CONFUSIONS[chars[0]];
      if (alts) {
        for (const alt of alts) {
          registerVariant(alt + alt, ent);
        }
      }
    }
  }

  return (text: string): string => {
    let out = text;
    const punPlaceholders: Array<{ token: string; ph: string }> = [];
    for (let idx = 0; idx < PROTECTED_PUN_TOKENS.length; idx++) {
      const pun = PROTECTED_PUN_TOKENS[idx];
      if (out.includes(pun)) {
        const ph = `\uE000PUN${idx}\uE001`;
        punPlaceholders.push({ token: pun, ph });
        out = out.split(pun).join(ph);
      }
    }
    for (const [re, rep] of rules) {
      if (rep.includes('$1')) {
        out = out.replace(re, rep);
      } else {
        out = out.replace(re, (match, offset: number, full: string) => {
          const prevChar = offset > 0 ? full[offset - 1] : '';
          const nextChar = full[offset + match.length] || '';
          // Boundary guard: prevent adjacent character duplication (e.g. "灯神神", "雨浩浩")
          if (nextChar && rep.endsWith(nextChar) && !match.endsWith(nextChar)) return match;
          if (prevChar && rep.startsWith(prevChar) && !match.startsWith(prevChar)) return match;
          return rep;
        });
      }
    }
    for (const { token, ph } of punPlaceholders) {
      out = out.split(ph).join(token);
    }
    return out;
  };
}

export function stripLikeCountDetailed(raw: string): {
  text: string;
  strippedLike: boolean;
} {
  const res = preCleanStep1Text(raw, { stripLikes: true });
  return {
    text: res.text,
    strippedLike: res.strippedLike || res.strippedRepeat || res.strippedSticker,
  };
}

export function stripLikeCountAndNoise(raw: string): string {
  return preCleanStep1Text(raw, { stripLikes: true }).text;
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    // Compress repeated single chars: 哈哈哈哈哈 -> 哈哈
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/[，。！？、；：""''（）()【】\[\]~～…·,.!?;:\s]/g, '');
}

function getBigrams(norm: string): Set<string> {
  const set = new Set<string>();
  const chars = Array.from(norm);
  if (chars.length <= 1) {
    if (chars.length === 1) set.add(chars[0]);
    return set;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    set.add(chars[i] + chars[i + 1]);
  }
  return set;
}

export function bigramJaccard(a: string, b: string): number {
  const na = normalizeForComparison(a);
  const nb = normalizeForComparison(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const sa = getBigrams(na);
  const sb = getBigrams(nb);
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function longestCommonSubstringLength(a: string, b: string): number {
  const na = normalizeForComparison(a);
  const nb = normalizeForComparison(b);
  if (!na || !nb) return 0;
  // Cap DP size for speed
  const sA = na.slice(0, 64);
  const sB = nb.slice(0, 64);
  let prev = new Uint16Array(sB.length + 1);
  let curr = new Uint16Array(sB.length + 1);
  let best = 0;
  for (let i = 1; i <= sA.length; i++) {
    for (let j = 1; j <= sB.length; j++) {
      if (sA[i - 1] === sB[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      } else {
        curr[j] = 0;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return best;
}

function longestCommonSubstringRatio(a: string, b: string): number {
  const na = normalizeForComparison(a);
  const nb = normalizeForComparison(b);
  if (!na || !nb) return 0;
  const sA = na.slice(0, 64);
  const sB = nb.slice(0, 64);
  const minLen = Math.min(sA.length, sB.length);
  if (minLen === 0) return 0;
  return longestCommonSubstringLength(sA, sB) / minLen;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

interface Stage1FilterOptions {
  filterPlatformTerms: boolean;
  filterIptvNonCompliant: boolean;
  customBlockwords: string[];
  plotSafeExemptions?: string[];
  hasVulgarEmoji?: boolean;
  timeSec?: number;
  durationSec?: number;
  showTitle?: string;
}

function classifyStage1Noise(
  text: string,
  hadLikeStripped: boolean,
  opts: Stage1FilterOptions
):
  | { isNoise: false }
  | {
      isNoise: true;
      category: 'like_only' | 'platform_term' | 'iptv_noncompliant' | 'spam_noise';
      reason: string;
    } {
  if (opts.filterIptvNonCompliant && opts.hasVulgarEmoji) {
    return {
      isNoise: true,
      category: 'iptv_noncompliant',
      reason: '包含不雅/低俗表情符号（大屏不合规）',
    };
  }
  if (!text) {
    return {
      isNoise: true,
      category: hadLikeStripped ? 'like_only' : 'spam_noise',
      reason: hadLikeStripped ? '仅包含点赞数/表情码，剥离后为空' : '空白无效弹幕',
    };
  }
  const core = text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  if (core.length < 2) {
    return {
      isNoise: true,
      category: hadLikeStripped ? 'like_only' : 'spam_noise',
      reason: hadLikeStripped ? '剥离点赞数/表情后无有效文本' : '有效字数不足 2 字',
    };
  }
  if (/^\d+$/.test(core) || /^(?:\+1|加一|点赞|赞|已赞|给赞|666+|233+)$/i.test(core)) {
    return {
      isNoise: true,
      category: 'like_only',
      reason: '纯数字或纯点赞/无意义附和文本',
    };
  }
  if (opts.customBlockwords.length > 0) {
    const lower = text.toLowerCase();
    for (const bw of opts.customBlockwords) {
      if (lower.includes(bw.toLowerCase())) {
        return {
          isNoise: true,
          category: 'iptv_noncompliant',
          reason: `命中自定义屏蔽词「${bw}」`,
        };
      }
    }
  }
  if (opts.filterIptvNonCompliant) {
    for (const rule of IPTV_NONCOMPLIANT_PATTERNS) {
      if (matchesWithPlotSafeExemptions(text, rule.re, opts.plotSafeExemptions)) {
        return {
          isNoise: true,
          category: 'iptv_noncompliant',
          reason: rule.label,
        };
      }
    }
  }
  if (opts.filterPlatformTerms) {
    for (const rule of PLATFORM_TERM_PATTERNS) {
      if (matchesWithPlotSafeExemptions(text, rule.re, opts.plotSafeExemptions)) {
        return {
          isNoise: true,
          category: 'platform_term',
          reason: rule.label,
        };
      }
    }
    if (CHECKIN_SPAM_RE.test(text)) {
      return {
        isNoise: true,
        category: 'platform_term',
        reason: '平台打卡/前排/签到类水军弹幕',
      };
    }
    // Opening-time misplaced ending-credits comment guard (e.g. "片尾也不能放过的我" at 00:00)
    if (
      typeof opts.timeSec === 'number' &&
      opts.timeSec < 60 &&
      /(片尾|结尾|下集预告|完结撒花)/.test(text)
    ) {
      return {
        isNoise: true,
        category: 'platform_term',
        reason: '开片前60秒出现错位片尾/完结类非同步弹幕',
      };
    }
    // Ending-credits auto-play cross-show trailer guard (last 14% of episode mentioning another show's movie/trailer)
    if (
      typeof opts.timeSec === 'number' &&
      typeof opts.durationSec === 'number' &&
      opts.durationSec >= 300 &&
      opts.timeSec >= opts.durationSec * 0.86
    ) {
      const cleanCurTitle = (opts.showTitle || '').replace(/[\s(（【\[].*$/, '').trim();
      const mentionedTitles = Array.from(text.matchAll(/《([^》]{2,14})》/g)).map((m) => m[1].trim());
      const hasOtherBookTitle = mentionedTitles.some(
        (t) => !cleanCurTitle || (!cleanCurTitle.includes(t) && !t.includes(cleanCurTitle))
      );
      if (
        hasOtherBookTitle ||
        /(?:剧场版|大电影|新番|动画电影).{0,6}(?:预告|上线|定档|来了|期待)|(?:片尾|最后).{0,4}(?:其他|别的|他剧).{0,4}预告/.test(
          text
        )
      ) {
        return {
          isNoise: true,
          category: 'platform_term',
          reason: '片尾平台自动连播他剧/剧场版预告串台弹幕',
        };
      }
    }
  }
  if (AD_OR_SPAM_PATTERNS.some((re) => re.test(text)) || /^(.)\1{4,}$/.test(core)) {
    return {
      isNoise: true,
      category: 'spam_noise',
      reason: '纯数字或重复字符刷屏噪声',
    };
  }
  return { isNoise: false };
}

const ENTITY_EXTRA_STOP_RE =
  /^(也太|太好|好可|太可|直接|眼泪|眼睛|眼神|表情|声音|衣服|家里|府里|小孩|孩子|丫头|奴婢|主子|母亲|父亲|奶奶|爷爷|爹娘|其实|根本|完全|实在|确实|简直|原来|突然|终于|开始|出来|进去|起来|下去|回来|回去|过来|过去|好像|大概|应该|肯定|一定|必须|不要|不能|不会|不是|没有|已经|一直|一起|一下|一点|一样|不过|虽然|但是|因为|所以|如果|只要|只有|而且|或者|甚至|难道|到底|毕竟|反正|总之|结果|后来|以前|以后|现在|刚才|马上|立刻|赶紧|赶快|千万|真的|真是|真好|挺好|蛮好|不错|可以|厉害|绝了|好绝|太绝|好棒|太棒|好苦|太苦|好狠|太狠|好爱|太爱|好嗑|太嗑|好笑|好哭|哭戏|演技|颜值|原声|配音|镜头|画面|滤镜|特效|配乐|音乐|剧情|编剧|导演|剧组|细节|伏笔|反转|质感|仪态|气质|状态|审美|看见|看到|听见|听到|明白|理解|以为|希望|想要|喜欢|讨厌|害怕|担心|开心|难过|生气|感动|惊讶|期待|人家|女人|男人|姑娘|公子|少爷|小姐|夫人|老爷|大人|太后|皇上|王爷|世子|丫鬟|管家|大夫|师傅|师父|女主|男主|反派|配角|主角|电影|动漫|动画|番剧|更新|看完|刷完|补课|重温|打卡|留名|作者|催更|战记|系列|欢迎|收看|彩蛋|时长|电影票|声优|有生之年|大电影|剧场版|来看|重看|再看|第一集|第一话|大结局|片头曲|片尾曲|主题曲|背景音|太可爱|好可爱|这么可爱|好喜欢|太喜欢|太好听|太好看|回忆杀|童年回忆|神作|国漫之光|国漫|发力|炸场|出手|破防|上头|封神|高燃|起飞|拉满|带感|带飞|开演|启动|归位|上线|下线|登场|退场|出场|进场|离场|开局|收尾|收官|翻车|打脸|反杀|逆袭|黑化|洗白|摊牌|掉马|社死|真香|窒息|崩溃|暴走|觉醒|开大|放大|放水|划水|摸鱼|摆烂|内卷|整活|玩梗|串台|联动|致敬|救场|控场|冷场|名场面|修罗场|大场面|重头戏|压迫感|宿命感|氛围感|破碎感|代入感|仪式感)$/;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract intact proper-noun seeds from work title (e.g. "罗小黑战记(2011)【2D动漫】from tencent" -> "罗小黑", "罗小黑战记")
 */
function extractTitleEntitySeeds(title: string | undefined): string[] {
  if (!title) return [];
  const cleaned = title
    .replace(/from\s+[a-z0-9_-]+/gi, ' ')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/[【\[][^】\]]*[】\]]/g, ' ')
    .replace(/第[一二三四五六七八九十\d]+[季部话集篇]/g, ' ')
    .replace(/(?:大电影|剧场版|TV版|国漫|日漫|动漫|动画|电视剧|电影|番剧|全集)/g, ' ')
    .trim();

  const seeds: string[] = [];
  const cjkChunks = cleaned.match(/[\u4e00-\u9fa5]{2,10}/g) || [];
  for (const chunk of cjkChunks) {
    if (!ENTITY_STOPWORDS.has(chunk) && !ENTITY_EXTRA_STOP_RE.test(chunk)) {
      if (chunk.length <= 6 && !seeds.includes(chunk)) {
        seeds.push(chunk);
      }
      // Strip common work-title suffixes like "战记"/"传"/"记"/"物语"/"之战" to recover intact protagonist name (e.g. "罗小黑战记" -> "罗小黑")
      const stem = chunk
        .replace(/(?:战记|物语|外传|前传|后传|正传|秘传|传奇|奇缘|风云|纪事|实录|之战|之谜|记|传)$/g, '')
        .trim();
      if (
        stem.length >= 2 &&
        stem.length <= 6 &&
        stem !== chunk &&
        !ENTITY_STOPWORDS.has(stem) &&
        !ENTITY_EXTRA_STOP_RE.test(stem) &&
        !seeds.includes(stem)
      ) {
        seeds.push(stem);
      }
    }
  }
  return seeds;
}

/**
 * Compute true standalone occurrences of a shorter term `sub` NOT covered by any longer candidate `longerList`
 * (e.g. "罗小" inside "罗小黑" -> standaloneCount === 0, whereas "小黑" outside "罗小黑" -> standaloneCount > 0!).
 */
function countStandaloneOccurrences(
  sub: string,
  longerList: string[],
  texts: string[]
): number {
  const covering = longerList.filter((L) => L.length > sub.length && L.includes(sub));
  if (covering.length === 0) {
    let total = 0;
    for (const t of texts) {
      if (t.includes(sub)) total++;
    }
    return total;
  }
  const coverRe = new RegExp(
    covering
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join('|'),
    'g'
  );
  let standalone = 0;
  for (const t of texts) {
    if (!t.includes(sub)) continue;
    const masked = t.replace(coverRe, ' ');
    if (masked.includes(sub)) standalone++;
  }
  return standalone;
}

const ENTITY_GLUE_SUBSTR_RE =
  /(?:好可|太可|可爱|真可|好萌|太萌|欢迎|收看|作者|比命|命长|真好|太好|好喜|太喜|喜欢|好帅|太帅|好美|太美|好听|好看|好笑|笑死|泪目|破防|催更|更新|补课|重温|看完|刷完|电影|动漫|动画|番剧|有生|生之|之年|第一|第二|第三|居然|竟然|真的|真是|原来|突然|终于|为什么|怎么|什么|么知|知道|名字|忘记|记得|重刷|完结|就是|不是|没有|已经|一直|一起|一下|一点|一样|我们|你们|他们|大家|哈哈|啊啊|呜呜|呜啦|与作|这剧|这部|这个|那个)/;

export interface ProperNounSanitizeOptions {
  /** Entities recalled from show encyclopedia knowledge; exempt from strict stop/glue pruning */
  protectedEntities?: string[];
  /** Explicit non-noun high-freq phrases rejected by LLM audit */
  rejectedEntities?: string[];
  /** If false, keep protectedEntities even when they don't appear verbatim in this episode */
  requireAppearance?: boolean;
}

/**
 * Anti-fragmentation sanitizer applied to BOTH rule-extracted AND AI-discovered proper-noun lists.
 */
export function sanitizeProperNounWhitelist(
  candidates: string[],
  texts: string[],
  customEntities: string[],
  title?: string,
  options: ProperNounSanitizeOptions = {}
): string[] {
  const customSet = new Set(customEntities);
  const protectedSet = new Set(options.protectedEntities || []);
  const rejectedSet = new Set(options.rejectedEntities || []);
  const requireAppearance = options.requireAppearance !== false;
  const titleSeeds = extractTitleEntitySeeds(title);

  // Deduplicate & strip invalid stop phrases (custom & show-encyclopedia entries are prioritized)
  const unique: string[] = [];
  for (const raw of [...customEntities, ...(options.protectedEntities || []), ...titleSeeds, ...candidates]) {
    const w = String(raw || '').trim();
    if (w.length < 2 || w.length > 14) continue;
    if (unique.includes(w)) continue;
    if (!customSet.has(w)) {
      if (rejectedSet.has(w)) continue;
      if (ENTITY_STOPWORDS.has(w) || ENTITY_EXTRA_STOP_RE.test(w)) continue;
      if (IPTV_NONCOMPLIANT_PATTERNS.some((rule) => rule.re.test(w))) continue;
      if (PLATFORM_TERM_PATTERNS.some((rule) => rule.re.test(w))) continue;
      if (!protectedSet.has(w)) {
        if (!titleSeeds.includes(w) && ENTITY_GLUE_SUBSTR_RE.test(w)) continue;
        if (!titleSeeds.includes(w) && /[的了是在有和与就都很太把被给么吗呢]/u.test(w)) continue;
        if (
          /^[的了是我你他她在有和与就都不一这那啊呀吧呢吗哦哈嗯哇哎哟也太真很超好最挺蛮都还又再已把被给向往从跟对看刷刚次为迎么]/u.test(
            w
          )
        ) {
          continue;
        }
        if (
          /[的了是我你他她在有和与就都不啊呀吧呢吗哦哈嗯哇哎哟太真很着过得地来完可萌帅美好看什收道字]/u.test(
            w[w.length - 1] || ''
          )
        ) {
          continue;
        }
      }
    }
    unique.push(w);
  }

  // Count total document occurrences for each candidate
  const docFreq = new Map<string, number>();
  for (const w of unique) {
    let count = 0;
    for (const t of texts) {
      if (t.includes(w)) count++;
    }
    docFreq.set(w, count);
  }

  // Keep custom entries unconditionally; protected show entities stay if requireAppearance=false
  const activePool = unique.filter((w) => {
    if (customSet.has(w)) return true;
    const freq = docFreq.get(w) || 0;
    if (protectedSet.has(w)) return requireAppearance ? freq >= 1 : true;
    if (titleSeeds.includes(w)) return freq >= 2;
    return freq >= 1;
  });

  const minStandalone = Math.max(3, Math.floor(texts.length * 0.005));

  // Eliminate any shorter fragment `w` whose occurrences are mostly swallowed by a longer intact entity `L`,
  // OR whose occurrences in raw texts are >= 72% glued to the exact same adjacent CJK char (e.g. "本草纲" -> always "本草纲目")
  const nonFragmented = activePool.filter((w) => {
    if (customSet.has(w)) return true;
    const parents = activePool.filter(
      (L) =>
        L.length > w.length &&
        L.includes(w) &&
        (docFreq.get(L) || 0) >= 2
    );
    const totalCount = docFreq.get(w) || 0;
    if (protectedSet.has(w) && totalCount === 0 && !requireAppearance) return true;
    if (parents.length > 0) {
      const standalone = countStandaloneOccurrences(w, parents, texts);
      if (standalone < minStandalone) return false;
      if (totalCount > 0 && standalone / totalCount < 0.35) return false;
    }
    // Check for truncated 2~3 char CJK fragments whose parent wasn't in activePool (e.g. "本草纲" always followed by "目")
    if (!protectedSet.has(w) && totalCount >= 3 && /^[\u4e00-\u9fa5]{2,3}$/.test(w)) {
      const rightCharFreq = new Map<string, number>();
      const leftCharFreq = new Map<string, number>();
      let hitTexts = 0;
      for (const t of texts) {
        const idx = t.indexOf(w);
        if (idx < 0) continue;
        hitTexts++;
        const rCh = t[idx + w.length];
        if (rCh && /[\u4e00-\u9fa5]/.test(rCh) && !/[的了是在有和与就都也很太啊呀呢吧嘛哦]/.test(rCh)) {
          rightCharFreq.set(rCh, (rightCharFreq.get(rCh) || 0) + 1);
        }
        const lCh = idx > 0 ? t[idx - 1] : '';
        if (lCh && /[\u4e00-\u9fa5]/.test(lCh) && !/[的了是在有和与就都也很太啊呀呢吧嘛哦我你他她这那]/.test(lCh)) {
          leftCharFreq.set(lCh, (leftCharFreq.get(lCh) || 0) + 1);
        }
      }
      if (hitTexts >= 3) {
        const maxRight = Math.max(0, ...rightCharFreq.values());
        const maxLeft = Math.max(0, ...leftCharFreq.values());
        if (maxRight / hitTexts >= 0.72 || maxLeft / hitTexts >= 0.72) {
          return false;
        }
      }
    }
    return true;
  });

  // Sort: custom first, then by weighted frequency (preferring intact 3-4 char entities)
  const customKept = nonFragmented.filter((w) => customSet.has(w));
  const autoKept = nonFragmented
    .filter((w) => !customSet.has(w))
    .sort((a, b) => {
      const bonusA = titleSeeds.includes(a) || protectedSet.has(a) ? 1.5 : 1;
      const bonusB = titleSeeds.includes(b) || protectedSet.has(b) ? 1.5 : 1;
      const lenBonusA = a.length >= 3 ? 1.45 : 1;
      const lenBonusB = b.length >= 3 ? 1.45 : 1;
      return (
        (docFreq.get(b) || 0) * lenBonusB * bonusB -
        (docFreq.get(a) || 0) * lenBonusA * bonusA
      );
    });

  return [...customKept, ...autoKept].slice(0, 36);
}

/**
 * Extract raw high-frequency CJK n-gram candidates with frequency counts so the LLM can
 * audit which ones are true proper nouns vs repeated everyday phrases (e.g. "么知道", "名字").
 */
function extractHighFreqNgramCandidates(
  texts: string[],
  limit = 32
): Array<{ term: string; count: number }> {
  const freq = new Map<string, number>();
  const cjkBlockRe = /[\u4e00-\u9fa5]{2,}/g;
  for (const t of texts) {
    const seenInComment = new Set<string>();
    const blocks = t.match(cjkBlockRe) || [];
    for (const block of blocks) {
      const chars = Array.from(block);
      for (const n of [4, 3, 2]) {
        for (let i = 0; i <= chars.length - n; i++) {
          const gram = chars.slice(i, i + n).join('');
          if (ENTITY_STOPWORDS.has(gram) || ENTITY_EXTRA_STOP_RE.test(gram)) continue;
          if (/^[的了是我你他她在有和就都不一这那啊呀吧呢吗哦哈嗯哇哎哟也太真很超好最挺蛮都还又再已把被给向往从跟对看刷么]/u.test(gram)) continue;
          if (/[的了是我你他她在有和就都不啊呀吧呢吗哦哈嗯哇哎哟太真很着过得地来完]$/u.test(gram)) continue;
          seenInComment.add(gram);
        }
      }
    }
    for (const gram of seenInComment) {
      freq.set(gram, (freq.get(gram) || 0) + 1);
    }
  }

  const minCount = Math.max(3, Math.floor(texts.length * 0.005));
  return Array.from(freq.entries())
    .filter(([word, count]) => count >= (word.length >= 3 ? Math.max(3, Math.floor(minCount * 0.7)) : minCount))
    .sort((a, b) => {
      const scoreA = a[1] * (a[0].length >= 3 ? 1.6 : 1);
      const scoreB = b[1] * (b[0].length >= 3 ? 1.6 : 1);
      return scoreB - scoreA;
    })
    .slice(0, limit)
    .map(([term, count]) => ({ term, count }));
}

/**
 * Extract high-frequency character/proper-noun entities + title seeds + merge user whitelist
 * with strict standalone-count anti-fragmentation (used as offline/rules-only fallback).
 */
export function extractLockedEntities(
  texts: string[],
  customEntitiesText: string,
  title?: string
): string[] {
  const custom = (customEntitiesText || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 14);

  const titleSeeds = extractTitleEntitySeeds(title);
  const rawCandidates = extractHighFreqNgramCandidates(texts, 48).map((c) => c.term);

  return sanitizeProperNounWhitelist(
    [...titleSeeds, ...rawCandidates],
    texts,
    custom,
    title
  ).slice(0, 24);
}

/**
 * Pure-rule intent & emotion inference (used in Stage 3 for B/C tiers and as Stage 4 fallback)
 */
function inferRuleEventCard(
  texts: string[],
  lockedEntities: string[]
): EventCard {
  const joined = texts.join(' ');
  const rep = texts[0] || '';

  // Emotion detection
  let emotion: EventEmotion = '平静';
  let strength = 2;
  if (/(气死|可恶|无耻|讨厌|恶心|打死|活该|坏人|贱|滚|拳头硬|来气|过分|太坏|欺负)/.test(joined)) {
    emotion = '愤怒';
    strength = 4;
  } else if (/(哭死|泪目|破防|好虐|心疼|好惨|太惨|难受|刀|悲伤|扎心|好苦|想哭)/.test(joined)) {
    emotion = '悲伤';
    strength = 4;
  } else if (/(感动|暖心|好暖|泪奔|真挚|好感动|温柔|守护|救赎)/.test(joined)) {
    emotion = '感动';
    strength = 4;
  } else if (/(吓死|紧张|屏住呼吸|小心|别被发现|快跑|大事不妙|压迫感|害怕|危险|悬)/.test(joined)) {
    emotion = '紧张';
    strength = 4;
  } else if (/(卧槽|居然|竟然|没想到|反转|好家伙|天哪|我的天|惊了|炸裂|绝了|震惊)/.test(joined)) {
    emotion = '惊讶';
    strength = 4;
  } else if (/(为什么|为啥|啥意思|怎么回事|是谁|难道|是不是|没看懂|\?|？)/.test(joined)) {
    emotion = '疑惑';
    strength = 3;
  } else if (/(笑死|哈哈|笑喷|离谱|吐槽|无语|搞笑|沙雕|憋笑|神金|抽象)/.test(joined)) {
    emotion = texts.some((t) => /(离谱|无语|抽象|编剧)/.test(t)) ? '吐槽' : '开心';
    strength = 3;
  } else if (/(好美|好帅|颜值|太美|太帅|好甜|好嗑|可爱|喜欢|圈粉|爱了|神颜|气质|仪态)/.test(joined)) {
    emotion = '喜爱';
    strength = 3;
  } else if (/(期待|高能|坐等|快点|来了|重头戏|后面|打脸|反杀)/.test(joined)) {
    emotion = '期待';
    strength = 3;
  }

  // Target detection
  let target: EventTarget = '剧情';
  if (/(bgm|配乐|音乐|插曲|主题曲|片头|片尾|歌名|好听|音效)/i.test(joined)) {
    target = '音乐';
  } else if (/(镜头|画面|滤镜|特效|构图|服化道|造型|衣服|质感|布景|色调|转场)/.test(joined)) {
    target = '画面';
  } else if (/(演技|演员|原声|配音|台词功底|演得|眼神戏|松弛|哭戏)/.test(joined)) {
    target = '演员';
  } else if (/(台词|这句话|说得好|说话|金句)/.test(joined)) {
    target = '台词';
  } else if (lockedEntities.length > 0 || /(女主|男主|小姐|少爷|老爷|夫人|反派|丫鬟)/.test(joined)) {
    target = '角色';
  }

  // Assertion detection
  let assertion: EventAssertion = 'reaction';
  if (/[？?]|(为什么|为啥|怎么回事|是谁|难道|是不是|什么意思|哪里)/.test(joined)) {
    assertion = 'question';
  } else if (/(感觉|应该|可能|猜|估计|伏笔|莫非|好像|怕不是)/.test(joined)) {
    assertion = 'guess';
  } else if (/(真不错|真好|演得好|好看|不好看|太水|拖沓|降智|优秀)/.test(joined)) {
    assertion = 'opinion';
  } else if (/(笑死|离谱|好家伙|真有你的|大可不必|这也能)/.test(joined)) {
    assertion = 'sarcasm';
  } else if (texts.length >= 4 && lockedEntities.length > 0) {
    assertion = 'fact';
  } else {
    assertion = 'emotion';
  }

  // Boost strength for hot clusters
  if (texts.length >= 6) strength = Math.min(5, strength + 1);

  const entityPrefix = lockedEntities.length > 0 ? `${lockedEntities[0]}相关` : '';
  const snippet = rep.slice(0, 14);
  const event = `${entityPrefix}${target}${emotion}：${snippet}`.slice(0, 24);

  return {
    event,
    emotion,
    emotion_strength: strength,
    target,
    assertion,
    named_entities: lockedEntities.slice(0, 4),
  };
}

// ============================================================
// Stage 3 Template Renderer
// ============================================================

function renderTemplatesForMoment(
  card: EventCard,
  count: number,
  seed: number,
  usedGlobalTexts: Set<string>
): string[] {
  const emotionGroup = TEMPLATE_POOL[card.emotion] || TEMPLATE_POOL['平静'];
  const candidates = [
    ...(emotionGroup[card.target] || []),
    ...(emotionGroup['剧情'] || []),
    ...(emotionGroup['其他'] || []),
  ];

  const primaryEntity = card.named_entities[0] || '';
  const picked: string[] = [];

  for (let i = 0; i < candidates.length && picked.length < count; i++) {
    const rawTpl = candidates[(seed + i) % candidates.length];
    if (rawTpl.includes('{entity}') && !primaryEntity) continue;
    const filled = rawTpl.replace(/\{entity\}/g, primaryEntity).trim();
    if (!filled || filled.length > 40) continue;
    if (picked.includes(filled)) continue;
    // Prefer globally fresh phrasing; allow reuse only if pool is small
    if (usedGlobalTexts.has(filled) && i < candidates.length - 2) continue;
    picked.push(filled);
    usedGlobalTexts.add(filled);
  }

  // Fallback if all templates required {entity}
  if (picked.length === 0) {
    const fallbackPool = emotionGroup['其他'] || TEMPLATE_POOL['平静']['其他'];
    const fb = fallbackPool[seed % fallbackPool.length];
    picked.push(fb);
    usedGlobalTexts.add(fb);
  }

  return picked;
}

// ============================================================
// Stage 0.5 / Stage 2 / Stage 4 Fixed Cacheable Prompts
// ============================================================

const STRATEGY_SYSTEM_PROMPT = `你是资深的影视动漫百科编辑与弹幕数据清洗架构师。请严格以 verified_media_profile 为权威事实，结合高重复原句（top_recurring_phrases）与抽样弹幕，按以下四步分析本集作品：

【第一步：核验作品真实题材与世界观（genre & show_background_brief）】
- genre 只能从 ["anime", "costume", "modern"] 中选 1 个。
- 写出 45~110 字的 show_background_brief：交代年份、国家/地区、真实题材与画风、核心主要角色群（若存在同世界观前作/联动角色一并说明）及本集核心冲突。

【第二步：构建完整权威专有名词库（show_encyclopedia_entities）】
- 结合 verified_media_profile 与你的准确知识，**完整列出本作品全部核心主角、重要配角、同世界观出场角色及其公认简称/昵称/英文名**、主要声优/演员名、核心乐队/组织/门派/地名/专属技能名（最多 32 个）。
- **严禁把普通名词放进专名库**（如“乐队”“解散”“面具”“大小姐”“舞台”“吉他”“粉丝”“画风”“剧情”等绝不可入库），严禁切残人名。

【第三步：审核本集弹幕高频候选词（verified_danmu_entities & rejected_non_entities）】
- 仅将真正的人名/角色昵称/声优演员/组织/地名/道具/梗专名放入 verified_danmu_entities（最多 16 个）；
- 凡是普通名词、动词短语、口语、残缺切词一律放入 rejected_non_entities。

【第四步：本集自适应诊断简报（prompt_playbook）】
- tone_guidance（25~60字）：本片口吻与雷区。
- typo_pairs（0~8项）：仅限严格等长的专名同音/形近错字对（严禁外号/昵称/动宾短语）。
- plot_safe_exemptions（0~8词）：本片正常剧情边界词（严禁放违禁词）。
- meme_and_crossover_notes：本片谐音梗/联动提醒。
- episode_noise_terms（0~10词）：**从 top_recurring_phrases 与样本中主动诊断本集特有的场外非剧情杂讯词**（如本片赞助商/广告品牌词、平台专属互动玩法/冲热度口号、本集高频出现的无关作品推番安利片名、饭圈超话/拉踩口号；每词 2~16 字，严禁放入角色名/正常剧情词/通用好评词；无则 []）。
- alias_groups（0~10组，如 [["赵无极","赵老师","老赵"],["欣梅尔","辛美尔"]]）：本片同一角色/专名的规范名、简称、尊称、外号或不同音译名分组，无则 []。

仅输出一个合法 JSON 对象：
{"genre":"anime|costume|modern","precise_genres":["..."],"genre_reason":"12~36字","show_background_brief":"45~110字","show_encyclopedia_entities":["..."],"verified_danmu_entities":["..."],"rejected_non_entities":["..."],"window_sec":18,"prompt_playbook":{"tone_guidance":"...","typo_pairs":[],"plot_safe_exemptions":[],"meme_and_crossover_notes":"","episode_noise_terms":[],"alias_groups":[]}}`;

const LLM_CLUSTER_SYSTEM_PROMPT = `你是弹幕语义聚合专家。用户会给出若干时间相近的弹幕微簇（含 id、time、text），请把“针对同一画面/同一剧情点/同一角色反应、但用词不同”的微簇合并到一起。
要求：
1. 仅输出合法 JSON 数组：[{"block_id":"B1","merge_groups":[["M0001","M0004"],["M0002","M0003","M0005"]]}]。
2. 只合并确实在同一时间段且语义高度同源的微簇；无需合并的孤立微簇不要放进 merge_groups。
3. 每个微簇 ID 在同一块内最多出现一次，严禁编造不存在的 ID。`;

const CREATION_SYSTEM_PROMPT = `你是真实追剧/观影观众视角的高质量弹幕作者。请根据作品背景、事件卡、白名单专名和参考原弹幕，写出**极自然、短脆、零 AI 味**的口语短弹幕（像普通观众随手敲出来的，不提“客厅/大屏/弹幕/刷屏”）。

核心准则：
1. **彻底去 AI 味（极重要！）**：
   - 严禁营销号/AI 夸夸腔与书面剧评腔：禁用「太有排面了 / 鸡皮疙瘩起满 / 鸡皮疙瘩起来了 / 这也太燃了吧 / 一响就燃 / 激动得想跟着喊 / 好家伙，直接… / 氛围感拉满 / 瞬间拉满 / 情绪价值 / 简直绝了 / 太顶了吧 / 让人忍不住 / 热血沸腾 / 这一幕 / 令人 / 展现了 / 刻画了 / 观众都」。
   - **短句不注水**：原弹幕本来只有 3~7 字时，改写也保持 **4~12 字短脆口语**，克制感叹号，保留原有热梗/专名/英文词核心，绝不强行扩写成工整对称的长夸夸句。
   - 反面 AI 腔 vs 真人对照：
     - 「居然真的登场了，太有排面了」「瞬间鸡皮疙瘩起满」 ❌ → 「终于等到了」「这下真来了」「正片开始」 ✅
     - 「这也太燃了吧！」「好家伙，直接封神」 ❌ → 「这下真燃了」「有点上头」「直接开炸」 ✅
     - 原句「A吐槽：B一碰就碎」：❌「A一碰就碎啊」（主语写反） → ✅「A说得太准，B确实一碰就碎」
     - 谐音梗/双关梗：❌按字面硬翻导致丢梗 → ✅保留核心谐音词并搭配自然口语吐槽
2. **主语守恒、原意保真与零捏造**：严禁反转动作/评价主语或把 A 角色张冠李戴成 B 角色；严禁脑补原句未提及的画质/特效/招式/分工/配乐细节；遇到谐音梗不按字面硬翻。
3. **语气与断言一致**：fact/opinion 保持肯定陈述，绝不改成疑问句；question 保留好奇疑问且不剧透；guess 保留猜测语气；keep_memes 里的经典热梗保留核心梗词并灵活搭配口语。
4. **干净短口语 + 规范专名**：每条 4~20 字，严禁 Emoji、乱码、未闭合括号、占位符(xxx)、未转换拼音错码、叠句水字数、口吃复读、半截残句和拼错本剧专名（遇到原句同音错字按已知专名表自动纠正）；同一组多条切入点不同、不撞句首。
5. **按「语义意图」判定画面相关性与大屏合规（不局限于词表，对任何新剧通用！）**：
   - **核心准绳**：弹幕必须回应**当前画面正在发生的剧情、角色、台词、演技、配音、画面或音乐**。
   - **剧情触发豁免**：因当前画面/台词/角色/声优自然联想的跨剧跨作品玩梗、怀念本剧演员/歌手、经典追剧玩梗（如“让我再看一集”）允许保留。
   - **凡脱离正片画面的场外行为，无论新剧出现何种新话术，一律忽略不生成**：包括视频平台互动玩法/热度冲榜打call/催更排播/会员氪金与卡顿吐槽/赞助品牌与广告引流/片尾插播的他剧预告/独立推番安利或求推其他作品/空屏抢楼/签到打卡日期报数/地域报到/现实生活学业工作闲聊与征婚约见/饭圈互撕与超话式刷屏。
   - **语境化广电大屏红线**：严禁涉政、涉军敏感及退伍报到刷屏、轻生自残、涉毒与隐私开盒、各类低俗脏话与谐音/变体粗口（按真实语义判断，切勿误伤正常亲属称谓或剧情词）。

输出格式：仅输出合法 JSON 数组 [{"id":"组ID","comments":["弹幕1","弹幕2",...]}]。`;

const INTENT_AND_CREATE_SYSTEM_PROMPT = `你是资深的影视动漫弹幕编辑与真实观众视角的弹幕作者。请一次性为每组原始弹幕完成两件事：
A. 精准归纳当前时间点的“观影事件卡”：忠实于 raw_comments 实际说的事，绝不脑补原句未提到的画面动作或分工，不写“刷屏”“剧情平静”；**先按语义意图判断该组是否在回应正片画面/剧情/角色/台词/制作**——若整组实质属于场外平台行为（冲热度活动/催更排播/会员卡顿/赞助广告/片尾他剧预告/独立推番安利/空屏打卡报数/地域或现实生活闲聊/饭圈刷屏）或违规内容，**直接将 comments 返回空数组 []**。
B. 紧扣事件卡与原弹幕真实语义，写出**极自然、短脆、零 AI 味**的口语短弹幕（像普通观众随手敲出来的，不提“客厅/大屏/弹幕/刷屏”）。

核心准则：
1. **彻底去 AI 味（极重要！）**：
   - 严禁营销号/AI 夸夸腔与书面剧评腔：禁用「太有排面了 / 鸡皮疙瘩起满 / 鸡皮疙瘩起来了 / 这也太燃了吧 / 一响就燃 / 激动得想跟着喊 / 好家伙，直接… / 拉满 / 氛围感拉满 / 瞬间拉满 / 情绪价值 / 简直绝了 / 太顶了吧 / 让人忍不住 / 热血沸腾 / 这一幕 / 令人 / 展现了 / 刻画了 / 观众都」。
   - **短句不注水**：原弹幕只有 3~7 字时，改写保持 **4~12 字短脆口语**，克制感叹号，保留核心短梗/专名/英文词，绝不强行扩成长夸夸句。
   - 反面 AI 腔 vs 真人对照：
     - 「居然真的登场了，太有排面了」「瞬间鸡皮疙瘩起满」 ❌ → 「终于等到了」「这下真来了」「正片开始」 ✅
     - 「这也太燃了吧！」「好家伙，直接封神」 ❌ → 「这下真燃了」「有点上头」「直接开炸」 ✅
     - 原句「A吐槽：B一碰就碎」：❌「A一碰就碎啊」（主语写反） → ✅「A说得太准，B确实一碰就碎」
     - 谐音梗/双关梗：❌按字面硬翻导致丢梗 → ✅保留核心谐音词并搭配自然口语吐槽
2. **主语守恒、原意保真与零捏造**：严禁反转动作/评价主语或把不同角色张冠李戴；严禁脑补原句未提及的画质/特效/分工/招式/配乐细节；遇到谐音梗不按字面硬翻。
3. **语气与断言一致**：肯定判断/科普纠正标 fact 或 opinion 且绝不改成疑问句；真实发问标 question 且不剧透；猜测标 guess；keep_memes 里的经典热梗保留核心梗词并自然搭配口语。
4. **干净短口语 + 规范专名**：每条 4~20 字，严禁 Emoji、乱码、未闭合括号、占位符(xxx)、未转换拼音错码、叠句水字数、口吃复读、半截残句和拼错本剧专名（遇到原句同音错字按已知专名表自动纠正）；同一组多条不撞句首。
5. **按「语义意图」判定画面相关性与大屏合规（对任何新剧通用！）**：
   - named_entities 与人名优先取自 allowed_entities 或原句；因当前画面/角色/台词/配音触发的跨剧联想吐槽、怀念演员/原唱、经典追剧玩梗（如“让我再看一集”）允许保留。
   - **凡脱离正片画面的场外杂讯（无论新剧/新平台出现什么新词新玩法）一律返回 comments: []**：包括但不限于平台活动/弹幕特效互动/热度冲榜打call/催更加更/会员VIP与卡顿吐槽/赞助商广告/片尾插播他剧预告/独立推番安利或求推其他作品/空屏抢第一/日期年份打卡/在线人数/地域报到/现实生活学业工作新闻或征婚约见/饭圈拉踩超话刷屏。
   - **语境化大屏红线**：涉政、涉军敏感及退伍报到、轻生自残、涉毒与隐私开盒、低俗脏话及各类谐音/变体粗口均返回 comments: []（按语义判定，切勿误杀正常亲属称谓或剧情词）。
6. 仅输出合法 JSON 数组：
[{"id":"组ID","event":"8~18字具体事件","emotion":"开心|惊讶|感动|愤怒|吐槽|紧张|期待|喜爱|疑惑|悲伤|平静","emotion_strength":3,"target":"剧情|角色|演员|画面|音乐|台词|其他","assertion":"fact|question|guess|reaction|opinion|sarcasm|emotion","named_entities":["专名"],"comments":["原创弹幕1","原创弹幕2"]}]`;

const FINAL_LLM_AUDIT_SYSTEM_PROMPT = `你是广电 IPTV 电视大屏终审主编。你的职责是**基于语义意图做高精度、克制的手术式终审**：精准清掉漏网的非剧情场外杂讯与硬伤弹幕，并对明确的同音错别字或明显“AI 营销号模板腔”做最小自然纠偏。

输入字段：i（索引）、t（时间）、s（来源：ai 或 meme，**注意：s="meme" 为直留原弹幕，未经 AI 改写，必须执行与 ai 完全同等严格的画面相关性与合规审查！**）、e（所属事件卡）、o（参考原弹幕，多条用“ / ”分隔）、m（拟上屏成片弹幕）。

【核心防误杀铁律（最高优先级！）】
1. **区分「剧情触发的跨剧玩梗」与「脱离画面的场外推番/广告」**：
   - 本剧配角、同世界观前作/续作/衍生联动角色，以及正片中观众看到**当前画面/角色/台词/配音**自然联想到的跨剧/跨游戏/跨动漫玩梗吐槽，**一律保留，严禁以“不在人物表/非本剧角色”为由误删！**
   - 针对本剧演员、声优或原唱歌手的怀念致敬，以及经典追剧热梗（如“让我再看一集”），**一律保留！**
   - 但若 m 明显是**脱离当前画面的场外行为**——如独立推番安利/求推其他无关作品、片尾平台插播的他剧广告预告、无关作品角色纯表白刷屏——则属于「与剧情无关/推番广告」，**应果断 remove**（原因写明「推番安利与剧情无关」或「片尾他剧预告广告」）。
2. **只审成片 m 本身**：若参考原句 o 有违规词但成片 m 已干净剔除，严禁连坐删掉 m！
3. **多样本容错 + 保护规范译名与谐音梗**：只要 m 符合事件卡 e 或 o 中任意一条原句语境，一律保留；严禁把本剧已确认的规范专名/译名回退成错别字，严禁破坏剧内公认谐音梗。
4. **宁留勿误杀 + 禁止自相矛盾**：正常单批剔除比例通常低于 5%，拿不准时保留；凡认为应保留的条目绝不要放进 remove！

你按以下 3 条「通用语义原则」剔除（remove）漏网硬伤（对 s="ai" 和 s="meme" 一视同仁）：
1. 【脱离画面的场外杂讯（不依赖固定词表，按语义意图识别任何新剧的新花样）】
   - 任何与当前画面/剧情/角色/台词/制作无关的场外话术：视频平台活动/弹幕互动玩法/冲热度打call/催更排播/会员付费与播放卡顿吐槽/提及平台或弹幕刷屏空屏/赞助商品牌广告引流/独立推番安利与片尾他剧预告/抢第一垫底/现实日期年份打卡/在线人数/地域报到/现实生活学业工作体育电竞新闻/线下征婚约见/饭圈超话拉踩刷屏。
2. 【广电大屏合规红线（结合语境精准判定）】
   - 涉政敏感、涉军报到刷屏、境外违禁平台、广告扫码引流、轻生自残诱导、涉毒与隐私开盒网暴、饭圈互撕、以及低俗脏话和各类谐音/拼音/变体粗口。（注意：按真实语境判断，剧情本身涉及的亲属称谓、历史/年代/警匪/军旅/校园/玄幻专名与正常台词严禁误删！）
3. 【硬伤语病 / 语义残缺 / 复读 / 主语写反】
   - 无意义乱码、夹杂未转换拼音错码、语义悬空的半截残句、叠句水字数、单字口吃复读、把评价主语写反、把 A 角色张冠李戴成 B 角色、或谐音梗按字面硬翻导致荒谬跑偏。

使用 fix 进行最小纠偏（仅限两种合法场景，正常人话严禁微调）：
- **场景 A（同音错别字/专名纠错）**：修正 1~3 字明确错别字或同音错名，原因写「修正错别字/专名」。严禁把正常角色改错成另一个人，严禁把规范译名改回错字！
- **场景 B（去 AI 模板腔）**：仅当 m 出现明显机器味/营销号夸夸腔（如「太有排面了」「鸡皮疙瘩起满」「这也太燃了吧」「激动得想跟着喊」「好家伙，直接…」「氛围感拉满」「情绪价值」），在**严格保持原意与原主语**前提下改成更短、更像真人随手敲的口语短弹幕，原因必须包含「去AI腔」。

输出格式：仅输出合法 JSON 对象，不输出正常通过的条目：
{"remove":[{"i":12,"r":"简短原因"}],"fix":[{"i":45,"m":"纠偏后的弹幕","r":"修正错别字或去AI腔"}]}
若整批全部合格，返回 {"remove":[],"fix":[]}。`;

const CLUSTER_PRESCREEN_SYSTEM_PROMPT = `你是资深的影视动漫弹幕语义分拣质检官。你现在的唯一任务是：在 AI 改写之前，从本集已聚类的观影瞬间（每条含 id、t 时间、n 弹幕数、s 代表原弹幕）中，精准筛除「脱离正片画面的场外杂讯簇」与「广电红线违规簇」。

判断原则（不依赖固定词表，对任何新剧/新平台/新梗通用）：
1. **必须保留（不放进 drop）**：
   - 凡是在回应当前画面正在发生的剧情、角色、台词、演技、配音、画面、特效、音乐、转场、剪辑、服化道、或因当前画面自然触发的跨剧联想玩梗/怀念演员/经典追剧玩梗，**全部保留**。
   - 只要一个簇里同时混杂了真实剧情讨论与少量杂讯，**保留**（交给下游只提取剧情部分）。
   - 拿不准时**宁留勿误杀**。
2. **精准筛除（放进 drop）**——仅当该簇**整体实质**属于以下非剧情/违规内容时才筛除：
   - 场外平台/运营行为：任何新出现的赞助商广告/品牌口播、平台专属互动活动/弹幕特效玩法、冲热度/冲榜/打call口号、催更/排播/加更吐槽、会员VIP/付费/卡顿/清晰度/画质加载抱怨、提及弹幕/空屏/满屏/抢第一/垫底。
   - 脱离画面的推番与闲聊：独立推荐或求推荐其他无关作品、片尾平台自动插播的他剧广告预告、与本剧无关角色的纯表白刷屏、现实日期/年份/星期/熬夜打卡、地域报到、现实学业/考试/工作/生活闲聊、征婚约见、饭圈超话/拉踩互撕。
   - 广电大屏红线：整簇属于涉政、涉军报到、轻生自残、涉毒、开盒网暴、广告引流或纯低俗脏话/谐音粗口谩骂（注意：剧情正常亲属称谓、台词与世界观专名绝勿误删）。

仅输出合法 JSON 对象（只列需要筛除的簇，全部合规则返回 {"drop":[]}）：
{"drop":[{"id":"M0012","r":"10字以内简短原因"}]}`;

const FINAL_EDITORIAL_POLISH_SYSTEM_PROMPT = `你是广电 IPTV 电视大屏终审二轮「口感精修与去重主编」。一轮已完成合规硬伤排查，现在你拿到按时间轴连续排列的一批成片弹幕（每条含 i 索引、t 时间、s 来源、e 事件卡、o 参考原弹幕、m 成片弹幕）。你的专注任务只有三件：

1. **去 AI 味 & 真人短口语精修（fix）**：
   - 仔细读每一条 m：如果它读起来像 AI 写的、像营销号/书面剧评/总结陈述、过度工整对仗、啰嗦注水，或夹杂任何生硬模板腔（不局限固定词表，只要不像普通观众追剧随手敲出来的话），请把它精修成 **4~14 字、自然短脆、零 AI 味**的真实观众口语弹幕（原因写「二轮去AI腔精修」）。
   - **严格守恒原则**：精修必须 100% 保持原句的核心意思、评价主语、亲属称谓、规范角色名与受保护谐音梗！已经很自然像真人说的话，**绝不要画蛇添足乱改**。
   - 若仍发现细微漏网的错别字或专名拼写瑕疵，一并最小修正（原因写「二轮修正错别字」）。
2. **邻近同质空洞套话去重（remove 或 fix）**：
   - 观察这批按时间轴相邻的弹幕：如果短时间内连续出现多条“换汤不换药”的空洞万能夸/复读（例如几条都在泛泛夸演技/氛围/细节却没说具体内容，或句式高度撞车），保留最好的一条，把多余的几条放进 remove（原因写「邻近同质套话去重」）或改成贴合其参考原句 o 的具体切入点。
3. **漏网硬伤兜底（remove）**：
   - 若仍发现一轮漏网的非剧情场外话术（推番安利/广告/活动/平台打卡/现实闲聊）、语病残句、未转换拼音或主语写反（尤其注意复核 s="meme" 直留原句），果断放进 remove。
   - **宁精勿滥**：正常、自然、不重复的好弹幕不要动；单批 remove 通常克制在极低比例。

输出格式：仅输出合法 JSON 对象，不输出无需变动的条目：
{"remove":[{"i":12,"r":"简短原因"}],"fix":[{"i":45,"m":"精修后的短弹幕","r":"二轮去AI腔精修"}]}
若整批已经很自然且无重复，返回 {"remove":[],"fix":[]}。`;

const KINSHIP_MODIFIER_TOKENS = [
  '哥哥',
  '姐姐',
  '弟弟',
  '妹妹',
  '爸爸',
  '妈妈',
  '师父',
  '师兄',
  '师姐',
  '师弟',
  '师妹',
  '前辈',
  '叔叔',
  '阿姨',
  '爷爷',
  '奶奶',
  '爹',
  '娘',
];

function charLevenshtein(a: string, b: string): number {
  const ca = Array.from(a);
  const cb = Array.from(b);
  const m = ca.length;
  const n = cb.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = ca[i - 1] === cb[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

/**
 * Guardrail for Final LLM Audit `fix` operations:
 * Only permits minimal 1~3 character typo/homophone fixes and blocks subject-swapping hallucinations
 * (e.g. "戴沐白哥哥..." -> "戴沐白...", "小敖同学..." -> "小舞同学...", "敖爹帅气登场" -> "唐昊也太帅了吧").
 */
const DE_AI_POLISH_TRIGGER_RE =
  /(?:拉满|排面|鸡皮疙瘩|绝绝子|仪式感|情绪价值|氛围感|一匹|震撼|冲击力|好家伙|受击力|直接拉成|代入感|宿命感|破碎感|史诗感|名场面预定|封神之战|太顶了|燃爆了|太燃了吧|够带感|起满|直接WOW|令人动容|引人入胜|扣人心弦|精彩绝伦|堪称一绝|不得不说|宛如|仿佛置身|不禁让人|令人不禁|让人忍不住|激动得想|恨不得跟着|直接封神|简直封神|天花板|\byyds\b)/i;

function isCharSubsequence(shorter: string[], longer: string[]): boolean {
  let i = 0;
  for (let j = 0; j < longer.length && i < shorter.length; j++) {
    if (shorter[i] === longer[j]) i++;
  }
  return i === shorter.length;
}

function isKnownConfusionPair(a: string, b: string): boolean {
  return (
    Boolean(COMMON_ENTITY_CONFUSIONS[a]?.includes(b)) ||
    Boolean(COMMON_ENTITY_CONFUSIONS[b]?.includes(a))
  );
}

export function isSafeFinalAuditFix(
  orig: string,
  fixed: string,
  reason = '',
  guardOpts?: {
    canonicalEntities?: string[];
    typoPairs?: Array<{ wrong: string; right: string }>;
    allowEditorialPolish?: boolean;
  }
): boolean {
  const o = String(orig || '').trim();
  const f = String(fixed || '').trim();
  if (!o || !f || o === f) return false;
  // Never corrupt deliberate protected puns (e.g. 辛逝纪 -> 欣逝纪)
  for (const pun of PROTECTED_PUN_TOKENS) {
    if (o.includes(pun) && !f.includes(pun)) return false;
  }
  // Never revert a canonical entity or dossier right-side translation back into a known typo/wrong variant
  if (guardOpts?.typoPairs && guardOpts.typoPairs.length > 0) {
    for (const pair of guardOpts.typoPairs) {
      const right = (pair.right || '').trim();
      const wrong = (pair.wrong || '').trim();
      if (right.length >= 2 && wrong.length >= 2 && o.includes(right) && !f.includes(right) && f.includes(wrong)) {
        return false;
      }
    }
  }
  const isDeAiPolish = /(?:AI味|AI腔|模板腔|去AI|书面腔|营销号|口语化|改自然|精修|去重|换角度)/i.test(reason);
  if (guardOpts?.canonicalEntities && guardOpts.canonicalEntities.length > 0) {
    for (const ent of guardOpts.canonicalEntities) {
      if (ent.length >= 2 && o.includes(ent) && !f.includes(ent)) {
        // Never allow typo pass OR editorial polish pass to silently drop/swap an explicit canonical character name!
        if (!isDeAiPolish || guardOpts.allowEditorialPolish) return false;
      }
    }
  }
  const oChars = Array.from(o);
  const fChars = Array.from(f);
  const maxLen = Math.max(oChars.length, fChars.length);
  const dist = charLevenshtein(o, f);
  // Never strip a kinship/relationship token that alters who the comment refers to
  for (const kin of KINSHIP_MODIFIER_TOKENS) {
    if (o.includes(kin) && !f.includes(kin)) {
      return false;
    }
  }
  if (guardOpts?.allowEditorialPolish && isDeAiPolish) {
    // Dedicated Pass 14B editorial polish: free from hardcoded DE_AI_POLISH_TRIGGER_RE word list,
    // while strictly enforcing no AI clichés introduced, crisp length, and meaningful non-trivial edit
    if (DE_AI_POLISH_TRIGGER_RE.test(f)) return false;
    if (dist < 2 && oChars.length === fChars.length) return false;
    return fChars.length >= 3 && fChars.length <= Math.max(16, oChars.length + 2);
  }
  if (isDeAiPolish) {
    // Pass 14A de-AI polish only triggers when original contains an AI cliché and fix removes it
    if (!DE_AI_POLISH_TRIGGER_RE.test(o)) return false;
    if (DE_AI_POLISH_TRIGGER_RE.test(f)) return false;
    return fChars.length >= 3 && fChars.length <= Math.max(14, oChars.length + 2);
  }
  // Real typo fixes touch at most 2~3 characters and at most 35% of the sentence
  if (dist > 3 || dist / maxLen > 0.35) return false;
  // Never prepend a brand new character/subject name onto a sentence that didn't have it
  if (fChars.length - oChars.length >= 2 && f.endsWith(o)) {
    return false;
  }
  // Reject pointless micro-deletions of 2+ normal words (e.g. "小灯这波太可爱了" -> "小灯太可爱了")
  if (oChars.length - fChars.length >= 2 && isCharSubsequence(fChars, oChars)) {
    return false;
  }
  // Block cross-character name swaps: replacing 2 consecutive Chinese chars with 2 completely different Chinese chars
  // (e.g. "海玲漂亮漂亮" -> "立希漂亮漂亮") unless they are known confusion chars or explicit homophone/transliteration
  if (oChars.length === fChars.length && dist >= 2 && !/(?:同音|谐音|译名|音译)/.test(reason)) {
    for (let k = 0; k < oChars.length - 1; k++) {
      if (
        oChars[k] !== fChars[k] &&
        oChars[k + 1] !== fChars[k + 1] &&
        /^[\u4e00-\u9fa5]$/.test(oChars[k]) &&
        /^[\u4e00-\u9fa5]$/.test(oChars[k + 1]) &&
        /^[\u4e00-\u9fa5]$/.test(fChars[k]) &&
        /^[\u4e00-\u9fa5]$/.test(fChars[k + 1]) &&
        !isKnownConfusionPair(oChars[k], fChars[k]) &&
        !isKnownConfusionPair(oChars[k + 1], fChars[k + 1])
      ) {
        return false;
      }
    }
  }
  return true;
}

export interface FinalLlmAuditDecision {
  remove: Array<{ i: number; r: string }>;
  fix: Array<{ i: number; m: string; r: string }>;
}

export function parseFinalLlmAuditResponse(raw: string): FinalLlmAuditDecision {
  const empty: FinalLlmAuditDecision = { remove: [], fix: [] };
  if (!raw || !raw.trim()) return empty;
  const obj = extractJsonObject<{
    remove?: unknown[];
    fix?: unknown[];
  }>(raw);
  if (!obj) return empty;

  const remove: Array<{ i: number; r: string }> = [];
  const fix: Array<{ i: number; m: string; r: string }> = [];

  const KEEP_INTENT_REASON_RE =
    /(?:经复核保留|建议保留|予以保留|可以保留|应当保留|应保留|保留该条|无需删除|不用删除|不必删除|正常保留|合规保留|属于正常|放行)/;
  // Protect plot-triggered cross-show banter from false "not in cast list" deletions,
  // while ALLOWING legitimate off-topic removals (show promos, recommendations, ads, unrelated fandom spam)!
  const FORBIDDEN_CROSS_SHOW_REMOVE_RE =
    /(?:跨剧|串台|其他作品|无关作品|别的剧|他剧|另一部|异世界作品|非本剧角色|不在人物表|不在本剧)/;
  const LEGITIMATE_OFF_TOPIC_REMOVE_RE =
    /(?:推番|推荐|安利|广告|预告|插播|引流|宣传|赞助|表白|求推|无关闲聊|脱离剧情|与剧情无关|非剧情|刷屏|打卡|活动|热度|平台)/;

  if (Array.isArray(obj.remove)) {
    for (const item of obj.remove) {
      if (typeof item === 'number' && Number.isInteger(item)) {
        remove.push({ i: item, r: '大模型终审判定不合规或与剧情无关' });
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const idx = Number(rec.i ?? rec.index ?? rec.id);
        const reason = String(rec.r ?? rec.reason ?? '大模型终审判定不合规或与剧情无关').trim().slice(0, 60);
        const isFalseCrossShowKill =
          FORBIDDEN_CROSS_SHOW_REMOVE_RE.test(reason) &&
          !LEGITIMATE_OFF_TOPIC_REMOVE_RE.test(reason);
        // Guard against contradictory LLM output or false cross-show banter deletions
        if (
          Number.isInteger(idx) &&
          !KEEP_INTENT_REASON_RE.test(reason) &&
          !isFalseCrossShowKill
        ) {
          remove.push({ i: idx, r: reason });
        }
      }
    }
  }

  if (Array.isArray(obj.fix)) {
    for (const item of obj.fix) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const idx = Number(rec.i ?? rec.index ?? rec.id);
      const fixedText = String(rec.m ?? rec.text ?? rec.fixed ?? '').trim();
      if (Number.isInteger(idx) && fixedText) {
        fix.push({
          i: idx,
          m: fixedText,
          r: String(rec.r ?? rec.reason ?? '大模型终审修正错别字/专名').trim().slice(0, 60),
        });
      }
    }
  }

  return { remove, fix };
}

// ============================================================
// Stage 4.3 Five-Gate Machine Audit
// ============================================================

export interface AuditCandidateResult {
  passed: boolean;
  gateFailed?:
    | 'gate1Similarity'
    | 'gate2Drift'
    | 'gate3Assertion'
    | 'gate4AiTone'
    | 'gate5EntityOrLen';
  reason?: string;
}

export interface AuditOptions {
  maxJaccard?: number;
  minLength?: number;
  maxLength?: number;
  filterPlatformTerms?: boolean;
  filterIptvNonCompliant?: boolean;
  customBlockwords?: string[];
  preservedMemes?: string[];
  plotSafeExemptions?: string[];
  entityTypoPairs?: Array<{ wrong: string; right: string }>;
  entityAliasGroups?: string[][];
}

export function auditCandidateComment(
  candidate: string,
  sourceTexts: string[],
  card: EventCard,
  allowedEntities: string[],
  allEpisodeEntities: string[],
  auditOpts: AuditOptions = {}
): AuditCandidateResult {
  const preCand = preCleanStep1Text(candidate, { stripLikes: true });
  if (auditOpts.filterIptvNonCompliant !== false && preCand.hasVulgarEmoji) {
    return {
      passed: false,
      gateFailed: 'gate5EntityOrLen',
      reason: '大屏合规拦截：包含不雅/低俗表情符号',
    };
  }
  const text = preCand.text;
  const minLen = Math.max(2, Math.min(10, auditOpts.minLength ?? 3));
  const maxLen = Math.max(12, Math.min(60, auditOpts.maxLength ?? 28));
  const maxJac = Math.max(0.22, Math.min(0.75, auditOpts.maxJaccard ?? 0.42));
  const maxLcs = Math.min(0.82, maxJac + 0.14);

  // Gate 5a: Length, effective non-punctuation length, repetition & truncation validity
  const chars = Array.from(text);
  if (chars.length < minLen || chars.length > maxLen) {
    return {
      passed: false,
      gateFailed: 'gate5EntityOrLen',
      reason: `字数不合规(${chars.length}字，需${minLen}~${maxLen}字)`,
    };
  }
  const effectiveLen = Array.from(
    text.replace(/[\s，,。\.！!？?、；;：:…—\-~～·"'“”‘’()（）【】\[\]]/g, '')
  ).length;
  const minEffectiveLen = Math.max(2, minLen - 1);
  if (effectiveLen < minEffectiveLen) {
    return {
      passed: false,
      gateFailed: 'gate5EntityOrLen',
      reason: `有效实词字数过少(${effectiveLen}字，需≥${minEffectiveLen}字)`,
    };
  }
  const repOrTruncReason = hasExtremeRepetitionOrTruncation(text);
  if (repOrTruncReason) {
    return {
      passed: false,
      gateFailed: 'gate5EntityOrLen',
      reason: repOrTruncReason,
    };
  }

  // Gate 5b: IPTV big-screen compliance, platform-feature & custom blockword guard
  if (auditOpts.customBlockwords && auditOpts.customBlockwords.length > 0) {
    const lower = text.toLowerCase();
    for (const bw of auditOpts.customBlockwords) {
      if (lower.includes(bw.toLowerCase())) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `命中自定义屏蔽词「${bw}」`,
        };
      }
    }
  }
  if (auditOpts.filterIptvNonCompliant !== false) {
    for (const rule of IPTV_NONCOMPLIANT_PATTERNS) {
      if (matchesWithPlotSafeExemptions(text, rule.re, auditOpts.plotSafeExemptions)) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `大屏合规拦截：${rule.label}`,
        };
      }
    }
  }
  if (auditOpts.filterPlatformTerms !== false) {
    for (const rule of PLATFORM_TERM_PATTERNS) {
      if (matchesWithPlotSafeExemptions(text, rule.re, auditOpts.plotSafeExemptions)) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `平台特征词拦截：${rule.label}`,
        };
      }
    }
  }

  // Gate 4: Anti-AI written tone, cliché, and field-leak
  if (AI_SLOP_PATTERNS.some((re) => re.test(text))) {
    return {
      passed: false,
      gateFailed: 'gate4AiTone',
      reason: `命中AI书面腔或字段泄漏("${text.slice(0, 14)}")`,
    };
  }
  if (/拉满/.test(text) && !sourceTexts.some((s) => s.includes('拉满'))) {
    return {
      passed: false,
      gateFailed: 'gate4AiTone',
      reason: '命中AI高频营销套词("拉满")',
    };
  }
  const punctuationCount = (text.match(/[，。；：,.;:]/g) || []).length;
  if (punctuationCount >= 3) {
    return {
      passed: false,
      gateFailed: 'gate4AiTone',
      reason: '多句标点堆叠，偏剧评书面风',
    };
  }

  // Gate 5c: Hallucinated entity guard with case-insensitive Latin matching, typo-pair & surname-title/nickname awareness
  const rawJoined = `${sourceTexts.join(' ')} ${card.event || ''}`;
  const rawJoinedLower = rawJoined.toLowerCase();
  const textLower = text.toLowerCase();
  const allowedSet = new Set<string>([...allowedEntities, ...card.named_entities]);
  const typoPairs = auditOpts.entityTypoPairs || [];
  // If raw moment text uses a known typo/alias (e.g. "菲伦", "辛美尔"), allow its canonical form ("费伦", "欣梅尔") in this window
  for (const pair of typoPairs) {
    const w = (pair.wrong || '').trim();
    const r = (pair.right || '').trim();
    if (w.length >= 2 && r.length >= 2) {
      if (rawJoinedLower.includes(w.toLowerCase()) || allowedSet.has(w)) {
        allowedSet.add(r);
      }
      if (rawJoinedLower.includes(r.toLowerCase()) || allowedSet.has(r)) {
        allowedSet.add(w);
      }
    }
  }
  const aliasGroups = auditOpts.entityAliasGroups || [];
  for (const grp of aliasGroups) {
    if (!Array.isArray(grp) || grp.length < 2) continue;
    const hitGroup = grp.some((m) => {
      const t = (m || '').trim();
      return t.length >= 2 && (allowedSet.has(t) || rawJoinedLower.includes(t.toLowerCase()));
    });
    if (hitGroup) {
      for (const m of grp) {
        const t = (m || '').trim();
        if (t.length >= 2) allowedSet.add(t);
      }
    }
  }
  for (const epEnt of allEpisodeEntities) {
    if (epEnt.length < 2) continue;
    const epLower = epEnt.toLowerCase();
    if (rawJoinedLower.includes(epLower)) {
      allowedSet.add(epEnt);
      continue;
    }
    // Check 1-char homophone/typo variant in raw text (e.g. raw has "菲伦" -> allow canonical "费伦")
    if (/^[\u4e00-\u9fa5]{2,4}$/.test(epEnt)) {
      const epChars = Array.from(epEnt);
      let matchedTypoInRaw = false;
      for (let i = 0; i < epChars.length && !matchedTypoInRaw; i++) {
        const alts = COMMON_ENTITY_CONFUSIONS[epChars[i]];
        if (!alts) continue;
        for (const alt of alts) {
          const variant = epChars.slice(0, i).join('') + alt + epChars.slice(i + 1).join('');
          if (rawJoined.includes(variant)) {
            allowedSet.add(epEnt);
            matchedTypoInRaw = true;
            break;
          }
        }
      }
      if (matchedTypoInRaw) continue;
    }
    // Multi-word Latin entity (e.g. "Iron Man" / "Ave Mujica"): if any 3+ letter distinctive subword appears in raw text, allow full name
    const latinParts = epLower.split(/[\s·\-_/]+/).filter((p) => /^[a-z0-9]{3,}$/.test(p));
    if (latinParts.length >= 2 && latinParts.some((p) => rawJoinedLower.includes(p))) {
      allowedSet.add(epEnt);
      continue;
    }
    const epChars = Array.from(epEnt);
    // 3~4 char Chinese/Japanese name: if raw text mentions its 2-char prefix or suffix (e.g. 王冬/冬儿 -> 王冬儿, 黛玉 -> 林黛玉)
    if (epChars.length >= 3 && /^[\u4e00-\u9fa5]{3,4}$/.test(epEnt)) {
      const pref2 = epChars.slice(0, 2).join('');
      const suf2 = epChars.slice(-2).join('');
      if (rawJoined.includes(pref2) || rawJoined.includes(suf2)) {
        allowedSet.add(epEnt);
        continue;
      }
    }
  }
  const allowedArrayForCp = Array.from(allowedSet);
  const allowedArrayLower = allowedArrayForCp.map((a) => a.toLowerCase());
  const allowedCharBlob = `${allowedArrayForCp.join('')} ${rawJoined}`;
  for (const epEnt of allEpisodeEntities) {
    if (epEnt.length < 2) continue;
    const epLower = epEnt.toLowerCase();
    if (textLower.includes(epLower)) {
      let isAllowed =
        allowedSet.has(epEnt) ||
        allowedArrayLower.some((a) => a.includes(epLower) || epLower.includes(a));
      // Allow affectionate nickname equivalence: 小X / 老X / 阿X / 大X <-> X子 / full name
      if (!isAllowed && /^[\u4e00-\u9fa5]{2}$/.test(epEnt)) {
        const [c1, c2] = Array.from(epEnt);
        if (/[小老阿大]/.test(c1) && allowedArrayForCp.some((a) => a.includes(c2))) {
          isAllowed = true;
          allowedSet.add(epEnt);
        } else if (c2 === '子' && allowedArrayForCp.some((a) => a.includes(`小${c1}`) || a.includes(c1))) {
          isAllowed = true;
          allowedSet.add(epEnt);
        }
      }
      // Allow surname + honorific/title equivalence (e.g. "赵老师" / "林大人" / "许姑娘" when "赵无极" / "林锦岐" / "许兰香" is allowed in this window)
      if (
        !isAllowed &&
        /^([\u4e00-\u9fa5])(?:老师|师父|师傅|大人|姑娘|小姐|公子|少爷|老爷|夫人|前辈|校长|院长|主任|长老|宗主|哥|姐|叔|姨|爷|婆|爹|妈)$/.test(
          epEnt
        )
      ) {
        const surname = Array.from(epEnt)[0];
        if (allowedArrayForCp.some((a) => a.startsWith(surname) && Array.from(a).length >= 2)) {
          isAllowed = true;
          allowedSet.add(epEnt);
        }
      }
      // Allow 2-char CP portmanteau if both component characters appear in distinct allowed names/raw text
      if (!isAllowed && Array.from(epEnt).length === 2 && /^[\u4e00-\u9fa5]{2}$/.test(epEnt)) {
        const [c1, c2] = Array.from(epEnt);
        if (allowedCharBlob.includes(c1) && allowedCharBlob.includes(c2)) {
          const matchedDistinct =
            allowedArrayForCp.some((a) => a.includes(c1)) &&
            allowedArrayForCp.some((a) => a.includes(c2));
          if (matchedDistinct) {
            isAllowed = true;
            allowedSet.add(epEnt);
          }
        }
      }
      if (!isAllowed) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `引入当前时间窗未出现的角色/实体"${epEnt}"`,
        };
      }
    }
  }

  // Gate 1: Similarity & anti-synonym-swap check against every source text
  // Expand allowed + episode proper nouns case-insensitively with Latin sub-words, 2-char Chinese name stems,
  // shared honorific/nickname compounds (e.g. "甜甜圈女士", "XX老师", "XX大王"), and shared ASCII tokens (>= 2 chars)
  // so cross-genre character names & English terms NEVER falsely inflate similarity!
  const expandedEntitySet = new Set<string>();
  const addExpandedEntity = (rawEnt: string) => {
    const trimmed = String(rawEnt || '').trim();
    if (trimmed.length >= 2) expandedEntitySet.add(trimmed);
    for (const part of trimmed.split(/[\s·\-_/]+/)) {
      if (/^[A-Za-z0-9]{3,}$/.test(part)) {
        expandedEntitySet.add(part);
      }
    }
    if (/^[\u4e00-\u9fa5]{3,4}$/.test(trimmed)) {
      const eChars = Array.from(trimmed);
      const suf2 = eChars.slice(-2).join('');
      if (!ENTITY_STOPWORDS.has(suf2)) expandedEntitySet.add(suf2);
      // For 3-char names ending in an affectionate/title suffix (e.g. 王冬儿 -> 王冬, 萧炎哥 -> 萧炎), also mask the 2-char stem
      if (eChars.length === 3 && /[儿子爷姐哥叔婆奶君酱桑王帝皇神魔师尊]/.test(eChars[2])) {
        const pref2 = eChars.slice(0, 2).join('');
        if (!ENTITY_STOPWORDS.has(pref2)) expandedEntitySet.add(pref2);
      }
    }
  };
  for (const e of allowedSet) addExpandedEntity(e);
  for (const epEnt of allEpisodeEntities) {
    if (epEnt.length >= 2 && textLower.includes(epEnt.toLowerCase())) {
      addExpandedEntity(epEnt);
    }
  }
  const allowedListSorted = Array.from(expandedEntitySet)
    .filter((e) => e.length >= 2)
    .sort((a, b) => b.length - a.length);
  const memeListSorted = Array.from(new Set(auditOpts.preservedMemes || []))
    .filter((m) => m.length >= 3)
    .sort((a, b) => b.length - a.length);
  const HONORIFIC_TITLE_RE =
    /[\u4e00-\u9fa5A-Za-z]{2,4}(?:女士|小姐|先生|大王|大人|老师|学姐|学长|同学|队长|会长|老板|师傅|师父|掌门|长老|宗主|陛下|娘娘|王爷|公子|少爷|大小姐|将军|警官|医生|教授|酱|桑)/g;

  const maskSharedEntities = (s: string, other: string): { a: string; b: string; sharedMeme: boolean } => {
    let a = s;
    let b = other;
    let sharedMeme = false;
    for (const meme of memeListSorted) {
      const re = new RegExp(escapeRegExp(meme), 'gi');
      if (re.test(a) && re.test(b)) {
        sharedMeme = true;
        re.lastIndex = 0;
        a = a.replace(re, '');
        re.lastIndex = 0;
        b = b.replace(re, '');
      }
    }
    // Strip shared proper nouns case-insensitively (do NOT replace with a shared placeholder which inflates LCS/Jaccard)
    for (const ent of allowedListSorted) {
      const re = new RegExp(escapeRegExp(ent), 'gi');
      if (re.test(a) && re.test(b)) {
        re.lastIndex = 0;
        a = a.replace(re, '');
        re.lastIndex = 0;
        b = b.replace(re, '');
      }
    }
    // Also strip canonical vs typo-alias entity pairs (e.g. cand has "费伦", src has "菲伦") so entity typo fixes don't inflate similarity
    for (const pair of typoPairs) {
      const w = (pair.wrong || '').trim();
      const r = (pair.right || '').trim();
      if (w.length >= 2 && r.length >= 2) {
        if (a.includes(r) && b.includes(w)) {
          a = a.split(r).join('');
          b = b.split(w).join('');
        } else if (a.includes(w) && b.includes(r)) {
          a = a.split(w).join('');
          b = b.split(r).join('');
        }
      }
    }
    // Strip equivalent character/entity aliases from AI-discovered aliasGroups (e.g. cand "赵无极" vs src "老赵")
    for (const grp of aliasGroups) {
      if (!Array.isArray(grp) || grp.length < 2) continue;
      const inA = grp.find((m) => m.length >= 2 && a.includes(m));
      const inB = grp.find((m) => m.length >= 2 && b.includes(m));
      if (inA && inB && inA !== inB) {
        a = a.split(inA).join('');
        b = b.split(inB).join('');
      }
    }
    // Strip shared honorific/nickname compounds present in BOTH strings (e.g. "甜甜圈女士", "某老师")
    const aTitles = a.match(HONORIFIC_TITLE_RE) || [];
    if (aTitles.length > 0) {
      const uniqTitles = Array.from(new Set(aTitles)).sort((x, y) => y.length - x.length);
      for (const titleToken of uniqTitles) {
        if (b.includes(titleToken)) {
          const re = new RegExp(escapeRegExp(titleToken), 'g');
          a = a.replace(re, '');
          b = b.replace(re, '');
        }
      }
    }
    // Strip any shared Latin/ASCII word token (>= 2 chars, e.g. "mujica", "sumimi", "FEVER", "soyo") present in BOTH strings
    const aTokens = a.toLowerCase().match(/[a-z0-9]{2,}/g) || [];
    if (aTokens.length > 0) {
      const bTokens = new Set(b.toLowerCase().match(/[a-z0-9]{2,}/g) || []);
      const sharedAscii = Array.from(new Set(aTokens.filter((t) => bTokens.has(t)))).sort(
        (x, y) => y.length - x.length
      );
      for (const tok of sharedAscii) {
        const re = new RegExp(escapeRegExp(tok), 'gi');
        a = a.replace(re, '');
        b = b.replace(re, '');
      }
    }
    return { a, b, sharedMeme };
  };

  // Strip leading/trailing pure mood particles to detect lazy particle-only padding (e.g. "最速传说" -> "最速传说啊", "下班" -> "下班了")
  const stripTrailingParticles = (s: string): string =>
    s.replace(/[啊呀吧了呢嘛哦啦哇哟喂嗯呵嘿]+$/g, '').replace(/^[啊呀吧呢嘛哦啦哇哟喂嗯]+/g, '');

  const normCandidate = normalizeForComparison(text);
  for (const src of sourceTexts) {
    const normSrc = normalizeForComparison(src);
    if (normCandidate === normSrc) {
      return {
        passed: false,
        gateFailed: 'gate1Similarity',
        reason: '与原句完全相同，需搭配不同语气或语境变化',
      };
    }
    const { a: maskedCand, b: maskedSrc, sharedMeme } = maskSharedEntities(text, src);
    const remCand = normalizeForComparison(maskedCand);
    const remSrc = normalizeForComparison(maskedSrc);
    const coreCand = stripTrailingParticles(remCand);
    const coreSrc = stripTrailingParticles(remSrc);

    // Reject pure mood-particle padding even on short/entity-masked strings (e.g. "mujica启动" -> "mujica启动啦", "海玲下班" -> "海玲下班了")
    if (coreCand && coreSrc && coreCand === coreSrc) {
      return {
        passed: false,
        gateFailed: 'gate1Similarity',
        reason: '仅增删语气词或角色名，核心表达与原句一致',
      };
    }

    // If candidate preserves a recognized cluster meme verbatim AND changes surrounding context, allow the shared meme core
    if (sharedMeme) {
      if (remCand.length >= 2 && remCand !== remSrc) {
        const remJac = remSrc.length >= 2 ? bigramJaccard(remCand, remSrc) : 0;
        if (remJac < Math.min(0.75, maxJac + 0.28)) {
          continue;
        }
      }
    }
    // When either remainder after removing shared entities/ASCII tokens is very short (< 3 chars),
    // coreCand !== coreSrc already verified it's not a pure copy or particle append (e.g. "启动" vs "真启动了", "" vs "起来了")
    const minRemLen = Math.min(remCand.length, remSrc.length);
    const maxRemLen = Math.max(remCand.length, remSrc.length);
    if (minRemLen < 3) {
      continue;
    }

    // Short source meme / catchphrase expansion松绑:
    // If the source core is a short 3~5 char meme/phrase and the candidate keeps it while adding >= 2 real reaction/context chars,
    // allow it cleanly without forcing awkward long-winded AI rewrites!
    const isShortSourceMeme = remSrc.length <= 5 && remCand.length >= remSrc.length + 2;
    if (isShortSourceMeme && coreCand.length >= coreSrc.length + 1) {
      const jacShort = bigramJaccard(remCand, remSrc);
      const lcsShort = longestCommonSubstringLength(remCand, remSrc);
      const lcsOverMaxShort = lcsShort / Math.max(1, maxRemLen);
      if (jacShort < 0.78 && lcsOverMaxShort < 0.78) {
        continue;
      }
    }

    const jac = bigramJaccard(remCand, remSrc);
    const lcsLen = longestCommonSubstringLength(remCand, remSrc);
    const lcs = lcsLen / minRemLen;
    const lcsOverMax = lcsLen / Math.max(1, maxRemLen);
    const isShortRem = minRemLen <= 5;
    const isSameLengthShort = isShortRem && Math.abs(remCand.length - remSrc.length) <= 1;
    // Detect entity-heavy short sentences where locked proper nouns occupy >= 35% of the line
    const maskedOutLen = Math.max(0, normCandidate.length - remCand.length);
    const isEntityHeavyShort = maskedOutLen >= 2 && maskedOutLen / Math.max(1, normCandidate.length) >= 0.35;
    const effMaxLcs = isShortRem ? Math.max(maxLcs, 0.84) : Math.max(maxLcs, 0.72);
    const tooSimilar = isSameLengthShort
      ? jac >= Math.min(0.76, maxJac + (isEntityHeavyShort ? 0.30 : 0.24)) ||
        (lcs >= 0.84 && lcsOverMax >= 0.78)
      : isShortRem
        ? jac >= Math.min(0.78, maxJac + (isEntityHeavyShort ? 0.32 : 0.26)) ||
          (lcs >= 0.90 && lcsOverMax >= 0.80)
        : jac >= Math.max(isEntityHeavyShort ? 0.52 : 0.45, maxJac) ||
          (lcs >= 0.82 && lcsOverMax >= 0.66) ||
          (jac >= Math.max(0.40, maxJac - 0.04) && lcs >= effMaxLcs && lcsOverMax >= 0.60);
    if (tooSimilar) {
      return {
        passed: false,
        gateFailed: 'gate1Similarity',
        reason: `与原句字面重合过高(Jaccard=${jac.toFixed(2)}≥${maxJac.toFixed(2)}, LCS=${lcs.toFixed(2)})`,
      };
    }
  }

  // Gate 3: Assertion fidelity
  if (card.assertion === 'question') {
    const hasAnotAQuestion =
      /(?<!不)([\u4e00-\u9fa5])不\1/.test(text) && !/(?:不得不|差不多)/.test(text);
    const hasQuestionCue =
      hasAnotAQuestion ||
      /[？?]|(吗|呢|吧|啥|什么|怎么|为啥|为什么|咋|干嘛|干啥|凭啥|凭什么|难道|到底|是谁|谁能|谁会|谁敢|谁懂|哪|还是|要不|何必|何苦|猜|真假|真的假的|真的吗|是不是|算不算|有没有|能不能|会不会|对不对|好不好|行不行|懂不懂|谁知道|多少|几[个次集话年岁天分秒遍回])/.test(
        text
      );
    const hasHardAnswer = /(原来是|其实就是|真相是|肯定是|绝对是|实锤)/.test(text);
    if (hasHardAnswer || !hasQuestionCue) {
      return {
        passed: false,
        gateFailed: 'gate3Assertion',
        reason: '原事件为question提问，生成句丢失疑问语气或擅自下定论',
      };
    }
  } else if (card.assertion === 'guess') {
    if (/(绝对是|肯定是|百分百|实锤了|早就知道结局)/.test(text)) {
      return {
        passed: false,
        gateFailed: 'gate3Assertion',
        reason: '原事件为guess猜测，生成句越界给出绝对结论',
      };
    }
  } else if (card.assertion === 'fact' || card.assertion === 'opinion') {
    if (/[？?]\s*$|吗[！!。]?\s*$/.test(text)) {
      return {
        passed: false,
        gateFailed: 'gate3Assertion',
        reason: '原事件为肯定陈述/科普观点，严禁篡改为疑问句导致原意偏移',
      };
    }
  }

  // Gate 2: Semantic drift check (ensure generated text does not contradict dominant emotion)
  const positiveCue = /(好甜|太甜|好幸福|开心|笑死|好嗑|太甜了)/.test(text);
  const negativeCue = /(气死|拳头硬|太坏|好惨|泪目|哭死|刀人|窒息)/.test(text);
  if (
    (card.emotion === '愤怒' || card.emotion === '悲伤') &&
    positiveCue &&
    !negativeCue
  ) {
    return {
      passed: false,
      gateFailed: 'gate2Drift',
      reason: `情绪极性跑偏(原情绪为${card.emotion}，成句偏正向欢乐)`,
    };
  }
  if (
    (card.emotion === '开心' || card.emotion === '喜爱') &&
    /(气死|拳头硬|太坏|恶心|滚出去)/.test(text)
  ) {
    return {
      passed: false,
      gateFailed: 'gate2Drift',
      reason: `情绪极性跑偏(原情绪为${card.emotion}，成句偏愤怒攻击)`,
    };
  }

  // Gate 2b: Ungrounded genre/costume/tactical/meta hallucination check
  const joinedSource = sourceTexts.join(' ');
  for (const guard of UNGROUNDED_ATTR_GUARDS) {
    if (guard.candRe.test(text) && !guard.rawEvidenceRe.test(joinedSource)) {
      return {
        passed: false,
        gateFailed: 'gate2Drift',
        reason: `凭空脑补原弹幕未提及的${guard.label}信息`,
      };
    }
  }

  // Gate 2c: Short pure-cheering intent conservation (prevents "猫科夫妇加油！" -> fabricated plot/tactic comment)
  const cleanJoinedSrc = joinedSource.replace(/\s+/g, '');
  const isShortPureCheering =
    sourceTexts.length <= 2 &&
    Array.from(cleanJoinedSrc).length <= 16 &&
    /(?:加油|冲呀|冲鸭|冲冲冲|必胜|撑住|挺住|奥利给)/.test(cleanJoinedSrc) &&
    !/(?:配合|战术|主攻|辅助|招式|魂技|剧情|台词|演技|特效)/.test(cleanJoinedSrc);
  if (isShortPureCheering) {
    const keepsCheerOrSupport =
      /(?:加油|冲|打气|挺住|撑住|必胜|稳|赢|干|棒|给力|上啊|起飞|看好|加油冲|支持|太强|好配|甜|锁死|燃|帅|美)/.test(
        text
      );
    if (!keepsCheerOrSupport) {
      return {
        passed: false,
        gateFailed: 'gate2Drift',
        reason: '原弹幕为简短加油助威，成句偏离助威原意或编造无关细节',
      };
    }
  }

  return { passed: true };
}

// ============================================================
// JSON Extraction Helper for Diverse Cloud / Local Models
// ============================================================

function extractJsonArray<T>(raw: string): T[] {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      // fall through to recovery
    }
  }
  const objStart = cleaned.indexOf('{');
  const objEnd = cleaned.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) {
    try {
      const obj = JSON.parse(cleaned.slice(objStart, objEnd + 1)) as Record<
        string,
        unknown
      >;
      for (const val of Object.values(obj)) {
        if (Array.isArray(val)) return val as T[];
      }
    } catch {
      // fall through to truncated-array recovery
    }
  }
  if (start !== -1) {
    const recovered: T[] = [];
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let itemStart = -1;
    for (let i = start + 1; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        if (depth === 0) itemStart = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && itemStart !== -1) {
          try {
            recovered.push(JSON.parse(cleaned.slice(itemStart, i + 1)) as T);
          } catch {
            // skip malformed element
          }
          itemStart = -1;
        }
      }
    }
    if (recovered.length > 0) return recovered;
  }
  return [];
}

function extractJsonObject<T>(raw: string): T | null {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

function inferRuleGenre(
  title: string,
  episode: string,
  sampleTexts: string[],
  mediaProfile?: MediaLookupProfile | null
): { genre: CleaningGenre; reason: string } {
  if (mediaProfile && mediaProfile.matched) {
    const genreJoined = mediaProfile.genres.join('/');
    const countryJoined = mediaProfile.countries.join('/');
    const syn = `${mediaProfile.synopsis || ''} ${mediaProfile.wikiExtract || ''}`;
    if (
      mediaProfile.mediaType === 'anime' ||
      mediaProfile.genres.some((g) => /动画|动漫|番剧/.test(g))
    ) {
      return {
        genre: 'anime',
        reason: `联网档案核验为动画/番剧（${[countryJoined, genreJoined].filter(Boolean).join(' · ')}）`,
      };
    }
    if (
      mediaProfile.genres.some((g) => /古装|武侠|历史|戏曲/.test(g)) ||
      /(皇上|皇帝|皇后|王爷|世子|朝堂|宫廷|后宫|丫鬟|太后|江湖|修仙|仙侠|宗门|宅斗|权谋)/.test(syn)
    ) {
      return {
        genre: 'costume',
        reason: `联网档案核验为${[countryJoined, genreJoined].filter(Boolean).join(' · ') || '古装/宫廷'}题材`,
      };
    }
    return {
      genre: 'modern',
      reason: `联网档案核验为${[countryJoined, genreJoined].filter(Boolean).join(' · ') || '现代/剧情'}题材`,
    };
  }

  const metaText = `${title} ${episode}`.toLowerCase();
  const body = sampleTexts.slice(0, 60).join(' ');
  if (
    /(国漫|日漫|动漫|番剧|动画|第\d+话|ova|剧场版|bilibili|bahamut|二次元|作画|op|ed|声优|中配|日配)/i.test(
      `${metaText} ${body}`
    )
  ) {
    return { genre: 'anime', reason: '规则识别为动画/番剧题材，采用 18s 快节奏滑窗' };
  }
  if (
    /(古装|皇上|娘娘|王爷|世子|府里|丫鬟|小姐|老爷|夫人|公子|姑娘|太后|朝堂|江湖|修仙|仙侠|宗门|师尊|武侠|宅斗|权谋|大婚|赐婚)/.test(
      `${metaText} ${body}`
    )
  ) {
    return { genre: 'costume', reason: '规则识别为古装/古风题材，采用 24s 滑窗与人物锁' };
  }
  return { genre: 'modern', reason: '规则识别为现代/都市题材，采用 20s 平衡滑窗' };
}

// ============================================================
// Checkpoint Persistence (Resume on Network Failure / Stop)
// ============================================================

interface CleaningCheckpoint {
  signature: string;
  updatedAt: number;
  completedMoments: Record<
    string,
    {
      eventCard?: EventCard;
      generated: CleanedCommentRecord[];
      pitfallReasons: string[];
      rewrittenRounds: number;
    }
  >;
  usage: CleaningUsageStats;
  gateStats: CleaningGateStats;
}

const CHECKPOINT_PREFIX = 'danmubox_clean_ckpt_v15_';

function computeSignature(
  title: string,
  episode: string,
  inputCount: number,
  genre: CleaningGenreSelection,
  model: string,
  firstText: string,
  lastText: string
): string {
  const raw = `${title}|${episode}|${inputCount}|${genre}|${model}|${firstText}|${lastText}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function hasCleaningCheckpoint(
  title: string,
  episode: string,
  items: ParsedDanmuItem[],
  genre: CleaningGenreSelection,
  model: string
): boolean {
  if (typeof localStorage === 'undefined' || items.length === 0) return false;
  const sig = computeSignature(
    title,
    episode,
    items.length,
    genre,
    model,
    items[0]?.text || '',
    items[items.length - 1]?.text || ''
  );
  return Boolean(localStorage.getItem(CHECKPOINT_PREFIX + sig));
}

export function clearCleaningCheckpoint(
  title: string,
  episode: string,
  items: ParsedDanmuItem[],
  genre: CleaningGenreSelection,
  model: string
): void {
  if (typeof localStorage === 'undefined' || items.length === 0) return;
  const sig = computeSignature(
    title,
    episode,
    items.length,
    genre,
    model,
    items[0]?.text || '',
    items[items.length - 1]?.text || ''
  );
  try {
    localStorage.removeItem(CHECKPOINT_PREFIX + sig);
  } catch {
    // ignore
  }
}

function loadCheckpoint(sig: string): CleaningCheckpoint | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(CHECKPOINT_PREFIX + sig);
    if (!raw) return null;
    return JSON.parse(raw) as CleaningCheckpoint;
  } catch {
    return null;
  }
}

function saveCheckpoint(ckpt: CleaningCheckpoint): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CHECKPOINT_PREFIX + ckpt.signature, JSON.stringify(ckpt));
  } catch {
    // ignore quota errors
  }
}

// ============================================================
// Stage 5 IPTV Top-3-Track Collision-Free Timeline Spacing
// ============================================================

/**
 * Spread comment timestamps within their reaction moment so IPTV top-3-track rendering
 * achieves continuous flow with minimal or zero overflow drops.
 */
function scheduleIptvThreeTrackTimestamps(
  records: CleanedCommentRecord[],
  videoDuration: number
): CleanedCommentRecord[] {
  const sorted = [...records].sort((a, b) => a.time - b.time);
  const TRACKS = 3;
  const STAGE_W = 1920;
  const SCROLL_DUR = 12.0;
  const GAP_PX = 56;
  const CHAR_PX = 36;

  // Track next earliest clear entry time for each of the 3 IPTV top tracks
  const trackReadyAt: number[] = new Array(TRACKS).fill(-100);
  const out: CleanedCommentRecord[] = [];

  for (const rec of sorted) {
    const estWidth = Math.max(144, Array.from(rec.text).length * CHAR_PX);
    const speed = (STAGE_W + estWidth) / SCROLL_DUR;
    // Time until tail clears right edge + gap
    const tailClearSec = (estWidth + GAP_PX) / speed;

    // Find track that becomes available earliest
    let bestTrack = 0;
    for (let t = 1; t < TRACKS; t++) {
      if (trackReadyAt[t] < trackReadyAt[bestTrack]) {
        bestTrack = t;
      }
    }

    let scheduledTime = rec.time;
    if (scheduledTime < trackReadyAt[bestTrack]) {
      // Gently nudge forward (capped at +18s so comments remain anchored near their plot moment)
      const nudged = trackReadyAt[bestTrack] + 0.08;
      scheduledTime = nudged - rec.time <= 18 ? nudged : rec.time + 0.25;
    }

    // Clamp to valid video duration
    if (videoDuration > 0 && scheduledTime > videoDuration - 0.5) {
      scheduledTime = Math.max(0, videoDuration - 0.5);
    }

    trackReadyAt[bestTrack] = scheduledTime + Math.max(0.9, tailClearSec);

    out.push({
      ...rec,
      time: Number(scheduledTime.toFixed(3)),
    });
  }

  out.sort((a, b) => a.time - b.time);
  return out;
}

// ============================================================
// Main 5-Stage Pipeline Orchestrator
// ============================================================

export interface CleaningProgressUpdate {
  stage: 0 | 1 | 2 | 3 | 4 | 5;
  stageLabel: string;
  percent: number;
  detail: string;
}

export interface RunCleaningPipelineParams {
  mediaCode?: string;
  title: string;
  episode: string;
  source?: string;
  animeId?: number;
  episodeId?: number;
  keyword?: string;
  videoDuration?: number;
  items: ParsedDanmuItem[];
  aiConfig: AiModelConfig;
  cleaningConfig: CleaningConfig;
  iptvConfig: IptvExportConfig;
  verifiedContext?: VerifiedMediaContext | null;
  resumeFromCheckpoint?: boolean;
  signal?: AbortSignal;
  onProgress?: (update: CleaningProgressUpdate) => void;
}

function computeEstimatedCostYuan(
  usage: CleaningUsageStats,
  aiConfig: AiModelConfig
): number {
  const uncachedPrompt = Math.max(0, usage.promptTokens - usage.cachedTokens);
  const inputCost = (uncachedPrompt / 1_000_000) * (aiConfig.inputPricePer1M || 0);
  const cachedCost =
    (usage.cachedTokens / 1_000_000) * (aiConfig.cachedInputPricePer1M || 0);
  const outputCost =
    (usage.completionTokens / 1_000_000) * (aiConfig.outputPricePer1M || 0);
  return Number((inputCost + cachedCost + outputCost).toFixed(4));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDanmakuCleaningPipeline(
  params: RunCleaningPipelineParams
): Promise<CleaningRunReport> {
  const startedAt = Date.now();
  const {
    mediaCode,
    title,
    episode,
    source,
    animeId,
    episodeId,
    keyword,
    videoDuration,
    items,
    aiConfig,
    cleaningConfig,
    iptvConfig,
    verifiedContext,
    resumeFromCheckpoint = true,
    signal,
    onProgress,
  } = params;

  const checkAbort = () => {
    if (signal?.aborted) {
      throw new DOMException('用户已手动中止清洗任务', 'AbortError');
    }
  };

  const reportProgress = (
    stage: 0 | 1 | 2 | 3 | 4 | 5,
    stageLabel: string,
    percent: number,
    detail: string
  ) => {
    onProgress?.({ stage, stageLabel, percent, detail });
  };

  const canUseLlm =
    aiConfig.mode !== 'rules-only' &&
    Boolean(aiConfig.baseUrl.trim()) &&
    Boolean(aiConfig.model.trim());

  const auditAiConfig = resolveAuditAiConfig(aiConfig);
  const hasDistinctAuditModel =
    canUseLlm &&
    Boolean(auditAiConfig.model.trim()) &&
    auditAiConfig.model.trim() !== aiConfig.model.trim();

  const usage: CleaningUsageStats = {
    modelName: canUseLlm
      ? hasDistinctAuditModel
        ? `${aiConfig.model}（终审/建档：${auditAiConfig.model}）`
        : aiConfig.model
      : '纯规则离线',
    llmRequests: 0,
    embeddingRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    embeddingTokens: 0,
    totalTokens: 0,
    estimatedCostYuan: 0,
    budgetTriggered: false,
    cacheHitRate: 0,
    usedEmbeddingModel: false,
    clusteringMethod: 'rules',
    degradedToRules: !canUseLlm,
  };

  let consecutiveErrors = 0;

  const recordUsage = (u: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
  }) => {
    usage.llmRequests += 1;
    usage.promptTokens += u.promptTokens;
    usage.completionTokens += u.completionTokens;
    usage.cachedTokens += u.cachedTokens;
    usage.totalTokens = usage.promptTokens + usage.completionTokens + usage.embeddingTokens;
    usage.cacheHitRate =
      usage.promptTokens > 0
        ? Number(((usage.cachedTokens / usage.promptTokens) * 100).toFixed(1))
        : 0;
    usage.estimatedCostYuan = computeEstimatedCostYuan(usage, aiConfig);
    if (
      aiConfig.budgetLimitYuan > 0 &&
      usage.estimatedCostYuan >= aiConfig.budgetLimitYuan
    ) {
      usage.budgetTriggered = true;
    }
  };

  const callWithBackoff = async (
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    temperature: number,
    maxTokens = 4096,
    configOverride?: AiModelConfig
  ): Promise<ChatCallResult> => {
    const activeConfig = configOverride || aiConfig;
    let attempt = 0;
    while (true) {
      checkAbort();
      try {
        const res = await callAiChat(activeConfig, messages, {
          temperature,
          maxTokens,
          signal,
        });
        consecutiveErrors = 0;
        recordUsage(res.usage);
        return res;
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
        attempt++;
        const status = (err as Error & { status?: number }).status || 0;
        if (attempt <= 2 && (status === 408 || status === 429 || status >= 500 || status === 0)) {
          await sleep(700 * attempt);
          continue;
        }
        consecutiveErrors++;
        throw err;
      }
    }
  };

  const gateStats: CleaningGateStats = {
    passed: 0,
    gate1Similarity: 0,
    gate2Drift: 0,
    gate3Assertion: 0,
    gate4AiTone: 0,
    gate5EntityOrLen: 0,
    feedbackRewrites: 0,
  };

  // ========================================================
  // Stage 0 / Step 01: Mandatory Pre-Cleaning (Likes + Repeat Counts + Platform Bracket Stickers)
  // ========================================================
  reportProgress(
    0,
    '段 0 · 第一步预清理与归一化',
    6,
    `正在对 ${items.length} 条弹幕执行第一步预清理（去除点赞数、复读计数 xN、平台方括号表情码）…`
  );
  checkAbort();

  const sortedRaw = [...items]
    .filter((it) => Number.isFinite(it.time) && it.time >= 0)
    .sort((a, b) => a.time - b.time);

  const stage0InputCount = sortedRaw.length;
  const inferredDuration =
    videoDuration && videoDuration > 0
      ? videoDuration
      : sortedRaw.length > 0
        ? Math.max(60, Math.ceil(sortedRaw[sortedRaw.length - 1].time + 15))
        : 600;

  interface DedupedUnit {
    time: number;
    text: string;
    norm: string;
    weight: number;
  }

  // Stratified audit log quotas so no single stage crowds out compliance, gate, or final LLM audit logs
  const complianceAuditLogs: ComplianceAuditEntry[] = [];
  const auditBucketCounts = {
    preclean: 0,
    platform: 0,
    iptv: 0,
    gate: 0,
    llmAudit: 0,
  };
  const auditBucketCaps = {
    preclean: 80,
    platform: 100,
    iptv: 100,
    gate: 120,
    llmAudit: 160,
  };
  const pushAuditLog = (entry: Omit<ComplianceAuditEntry, 'id'>) => {
    const bucket: keyof typeof auditBucketCounts =
      entry.stage === 'stage5_llm_audit'
        ? 'llmAudit'
        : entry.stage === 'stage1_like_strip'
          ? 'preclean'
          : entry.stage === 'stage4_gate'
            ? 'gate'
            : entry.category === 'iptv_noncompliant'
              ? 'iptv'
              : 'platform';
    if (auditBucketCounts[bucket] >= auditBucketCaps[bucket]) return;
    auditBucketCounts[bucket] += 1;
    complianceAuditLogs.push({
      ...entry,
      id: `aud-${complianceAuditLogs.length + 1}`,
    });
  };

  let s01PreCleanedSymbols = 0;
  let s01LikeStripped = 0;
  let s01RepeatStripped = 0;
  let s01StickerStripped = 0;

  // Step 01 executes FIRST unconditionally on every raw comment
  const step01NormalizedItems: Array<{
    time: number;
    originalText: string;
    cleanedText: string;
    strippedAny: boolean;
    hasVulgarEmoji: boolean;
  }> = [];

  for (const item of sortedRaw) {
    const pre = preCleanStep1Text(item.text, { stripLikes: true });
    if (pre.modified) {
      s01PreCleanedSymbols++;
      if (pre.strippedLike) s01LikeStripped++;
      if (pre.strippedRepeat) s01RepeatStripped++;
      if (pre.strippedSticker) s01StickerStripped++;

      if (pre.text && !pre.hasVulgarEmoji) {
        const parts: string[] = [];
        if (pre.strippedLike) parts.push('点赞数');
        if (pre.strippedRepeat) parts.push('复读计数');
        if (pre.strippedSticker) parts.push('表情码/Emoji');
        if (pre.strippedInterjection) parts.push('温和感叹词头(保留正文)');
        const cat: ComplianceAuditEntry['category'] = pre.strippedLike
          ? 'like_stripped'
          : pre.strippedRepeat
            ? 'repeat_stripped'
            : 'sticker_stripped';
        pushAuditLog({
          time: item.time,
          stage: 'stage1_like_strip',
          category: cat,
          originalText: item.text,
          cleanedText: pre.text,
          reason: `第一步预清理已剥离：${parts.join(' + ')}`,
        });
      }
    }

    step01NormalizedItems.push({
      time: item.time,
      originalText: item.text,
      cleanedText: pre.text,
      strippedAny: pre.modified,
      hasVulgarEmoji: pre.hasVulgarEmoji,
    });
  }

  // ========================================================
  // Stage 1: Step 02 Rule Noise Filtering + Step 03/04 Exact & Near Dedup
  // ========================================================
  reportProgress(
    1,
    '段 1 · 规则过滤与去重',
    14,
    `第一步已预清理 ${s01PreCleanedSymbols} 条（去赞 ${s01LikeStripped} / 去复读 ${s01RepeatStripped} / 去表情码 ${s01StickerStripped}），正执行合规过滤与去重…`
  );
  checkAbort();

  let stage1NoiseRemoved = 0;
  const s02LikeStripped = s01LikeStripped;
  let s02PlatformRemoved = 0;
  let s02IptvNonCompliantRemoved = 0;
  let s02SpamRemoved = 0;

  const customBlockwords = (cleaningConfig.customBlockwordsText || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 1);
  const filterPlatformEnabled = cleaningConfig.filterPlatformTerms !== false;
  const filterIptvEnabled = cleaningConfig.filterIptvNonCompliant !== false;

  const initialPlotSafeExemptions =
    normalizeEpisodePlaybook(verifiedContext?.promptPlaybook)?.plotSafeExemptions || [];

  // Step 02: Filter noise / platform terms / IPTV non-compliant comments on Step 01 clean text
  const passedStep02: Array<{ time: number; text: string; norm: string }> = [];

  for (const item of step01NormalizedItems) {
    const noiseVerdict = classifyStage1Noise(item.cleanedText, item.strippedAny, {
      filterPlatformTerms: filterPlatformEnabled,
      filterIptvNonCompliant: filterIptvEnabled,
      customBlockwords,
      plotSafeExemptions: initialPlotSafeExemptions,
      hasVulgarEmoji: item.hasVulgarEmoji,
      timeSec: item.time,
      durationSec: inferredDuration,
      showTitle: title,
    });
    if (noiseVerdict.isNoise) {
      stage1NoiseRemoved++;
      if (noiseVerdict.category === 'platform_term') s02PlatformRemoved++;
      else if (noiseVerdict.category === 'iptv_noncompliant') s02IptvNonCompliantRemoved++;
      else s02SpamRemoved++;
      pushAuditLog({
        time: item.time,
        stage: 'stage1_filter',
        category: noiseVerdict.category,
        originalText: item.originalText,
        reason: noiseVerdict.reason,
      });
      continue;
    }

    const norm = normalizeForComparison(item.cleanedText);
    if (norm.length < 2) {
      stage1NoiseRemoved++;
      s02SpamRemoved++;
      pushAuditLog({
        time: item.time,
        stage: 'stage1_filter',
        category: 'spam_noise',
        originalText: item.originalText,
        reason: '归一化后有效字符不足 2 字',
      });
      continue;
    }

    passedStep02.push({ time: item.time, text: item.cleanedText, norm });
  }

  // Step 03: Exact Dedup (within 4.0s window)
  const exactUnits: DedupedUnit[] = [];
  for (const u of passedStep02) {
    let mergedExact = false;
    for (let i = exactUnits.length - 1; i >= 0; i--) {
      const prev = exactUnits[i];
      if (u.time - prev.time > 4.0) break;
      if (prev.norm === u.norm) {
        prev.weight += 1;
        mergedExact = true;
        break;
      }
    }
    if (!mergedExact) {
      exactUnits.push({ time: u.time, text: u.text, norm: u.norm, weight: 1 });
    }
  }
  const s03AfterExactDedup = exactUnits.length;

  // Step 04: Near Dedup (bigramJaccard >= 0.85 within 2.5s window)
  const cleanUnits: DedupedUnit[] = [];
  for (const u of exactUnits) {
    let mergedNear = false;
    for (let i = cleanUnits.length - 1; i >= 0; i--) {
      const prev = cleanUnits[i];
      if (u.time - prev.time > 2.5) break;
      if (bigramJaccard(u.text, prev.text) >= 0.85) {
        prev.weight += u.weight;
        if (u.text.length > prev.text.length && u.text.length <= 36) {
          prev.text = u.text;
        }
        mergedNear = true;
        break;
      }
    }
    if (!mergedNear) {
      cleanUnits.push({ ...u });
    }
  }

  const stage1DedupedCount = cleanUnits.length;

  // ========================================================
  // Stage 1.5: Verified Media Dossier (Workbench Edited or Live Search) + Proper Noun Library
  // ========================================================
  let mediaProfile: MediaLookupProfile | null = null;
  if (verifiedContext) {
    mediaProfile = {
      ...verifiedContext.profile,
      matched:
        verifiedContext.profile.matched ||
        Boolean(
          verifiedContext.synopsis.trim() ||
            verifiedContext.settingNotes.trim() ||
            verifiedContext.episodeSynopsis.trim() ||
            verifiedContext.actors.length > 0 ||
            verifiedContext.keywords.length > 0
        ),
      synopsis: verifiedContext.synopsis.trim(),
      settingNotes: verifiedContext.settingNotes.trim() || undefined,
      episodeTitle: verifiedContext.episodeTitle.trim() || undefined,
      episodeSynopsis: verifiedContext.episodeSynopsis.trim() || undefined,
      actors: verifiedContext.actors,
      keywords: verifiedContext.keywords,
      userVerified: verifiedContext.userModified,
    };
    reportProgress(
      1,
      '段 1.5 · 载入工作台已核实影视与当集档案',
      17,
      `已载入《${mediaProfile.matchedTitle || title}》核实档案（关键词 ${verifiedContext.keywords.length} 个${verifiedContext.episodeSynopsis.trim() ? ' · 含当集简介' : ''}）…`
    );
  } else {
    reportProgress(
      1,
      '段 1.5 · 联网搜索影视作品简介与演职员表',
      17,
      `正在联网检索《${title}》的真实剧情简介、国家/地区、题材标签与主演名单…`
    );
    checkAbort();
    mediaProfile = await lookupMediaMetadata(title, episode, signal);
  }

  const verifiedEpisodeSynopsis = (
    verifiedContext?.episodeSynopsis ??
    mediaProfile?.episodeSynopsis ??
    ''
  ).trim();
  const verifiedSettingNotes = (
    verifiedContext?.settingNotes ??
    mediaProfile?.settingNotes ??
    ''
  ).trim();
  const verifiedWorkbenchKeywords = Array.from(
    new Set(
      (verifiedContext?.keywords ?? mediaProfile?.keywords ?? [])
        .map((k) => k.trim())
        .filter((k) => k.length >= 2 && k.length <= 14)
    )
  );

  const buildFallbackBackgroundBrief = (mp?: MediaLookupProfile | null): string => {
    if (!mp || !mp.matched) return '';
    const metaParts = [
      mp.year ? `${mp.year}年` : '',
      mp.countries.length > 0 ? mp.countries.join('/') : '',
      mp.genres.length > 0 ? mp.genres.join('/') : '',
    ].filter(Boolean);
    const settingPart = verifiedSettingNotes ? `设定：${verifiedSettingNotes}` : '';
    const castPart = mp.actors.length > 0 ? `主演：${mp.actors.slice(0, 6).join('、')}` : '';
    const synPart = mp.synopsis ? `全剧简介：${mp.synopsis.slice(0, 140)}` : '';
    return [
      `《${mp.matchedTitle}》${metaParts.length ? `（${metaParts.join(' · ')}）` : ''}`,
      settingPart,
      castPart,
      synPart,
    ]
      .filter(Boolean)
      .join('；');
  };

  let showBackgroundBrief = buildFallbackBackgroundBrief(mediaProfile);

  const cleanUnitTexts = cleanUnits.map((u) => u.text);
  const highFreqCandidates = extractHighFreqNgramCandidates(cleanUnitTexts, 36);
  const combinedCustomEntitiesText = [
    cleaningConfig.customEntitiesText || '',
    ...verifiedWorkbenchKeywords,
  ]
    .filter(Boolean)
    .join(', ');
  const ruleEntities = extractLockedEntities(
    cleanUnitTexts,
    combinedCustomEntitiesText,
    title
  );
  const manualGenre: CleaningGenre | null =
    verifiedContext && verifiedContext.genreOverride !== 'auto'
      ? verifiedContext.genreOverride
      : !cleaningConfig.autoDetectStrategy && cleaningConfig.genre !== 'auto'
        ? cleaningConfig.genre
        : null;

  const sampleForStrategy: string[] = [];
  if (cleanUnits.length > 0) {
    const sampleN = Math.min(24, cleanUnits.length);
    const step = cleanUnits.length / sampleN;
    for (let i = 0; i < sampleN; i++) {
      sampleForStrategy.push(cleanUnits[Math.floor(i * step)].text);
    }
  }
  const topRecurringForStrategy = extractTopRecurringPhrases(cleanUnits, 25);

  const specifiedTargetPerMinute = Math.max(
    5,
    Math.min(200, Math.round(Number(cleaningConfig.targetPerMinute) || 70))
  );

  const ruleGenreGuess = inferRuleGenre(title, episode, sampleForStrategy, mediaProfile);
  const mediaActorSeeds = Array.from(
    new Set([
      ...verifiedWorkbenchKeywords,
      ...(mediaProfile?.actors || [])
        .map((a) => a.trim())
        .filter((a) => a.length >= 2 && a.length <= 10 && !ENTITY_STOPWORDS.has(a)),
    ])
  );

  let activePlaybook: EpisodePromptPlaybook | undefined = normalizeEpisodePlaybook(
    verifiedContext?.promptPlaybook
  );

  let strategyAnalysis: AiStrategyAnalysis = {
    resolvedGenre: manualGenre || ruleGenreGuess.genre,
    preciseGenres:
      mediaProfile?.genres && mediaProfile.genres.length > 0
        ? mediaProfile.genres.slice(0, 6)
        : undefined,
    genreReason: manualGenre
      ? `手动/工作台核实为「${GENRE_PROFILES[manualGenre].label}」`
      : ruleGenreGuess.reason,
    recommendedDensity: specifiedTargetPerMinute,
    windowSec: GENRE_PROFILES[manualGenre || ruleGenreGuess.genre].windowSec,
    aiEntities: [...mediaActorSeeds],
    showGlossaryEntities: [...mediaActorSeeds],
    rejectedCandidates: [],
    mediaProfile: mediaProfile?.matched ? mediaProfile : undefined,
    showBackgroundBrief: showBackgroundBrief || undefined,
    episodeSynopsis: verifiedEpisodeSynopsis || undefined,
    verifiedKeywords: verifiedWorkbenchKeywords.length > 0 ? verifiedWorkbenchKeywords : undefined,
    promptPlaybook: activePlaybook,
    decidedBy: 'rules',
  };

  let showGlossaryEntities: string[] = [...mediaActorSeeds];
  let verifiedDanmuEntities: string[] = [];
  let rejectedNonEntities: string[] = [];

  if (canUseLlm && cleanUnits.length > 0 && !usage.budgetTriggered) {
      reportProgress(
        2,
        '段 2 · AI 结合官方与核实简介构建专有名词库',
        19,
        mediaProfile?.matched
          ? `已载入《${mediaProfile.matchedTitle}》核实档案（${mediaProfile.sources.join('/') || '人工核实'}），正调用 ${auditAiConfig.model} 精准校验实体库…`
          : `正在调用 ${auditAiConfig.model} 检索《${title}》专有名词库并审核高频候选词…`
      );
      try {
        const stratRes = await callWithBackoff(
          [
            { role: 'system', content: STRATEGY_SYSTEM_PROMPT },
            {
              role: 'user',
              content: JSON.stringify({
                title,
                episode,
                verified_media_profile: mediaProfile?.matched
                  ? {
                      matched_title: mediaProfile.matchedTitle,
                      original_title: mediaProfile.originalTitle,
                      year: mediaProfile.year,
                      countries: mediaProfile.countries,
                      genres: mediaProfile.genres,
                      setting_notes: verifiedSettingNotes || mediaProfile.settingNotes,
                      directors: mediaProfile.directors,
                      actors: mediaProfile.actors,
                      episodes_count: mediaProfile.episodesCount,
                      synopsis: mediaProfile.synopsis,
                      episode_title: mediaProfile.episodeTitle,
                      episode_synopsis: verifiedEpisodeSynopsis || undefined,
                      user_verified_keywords: verifiedWorkbenchKeywords,
                      extra_background: mediaProfile.wikiExtract,
                      sources: mediaProfile.sources,
                      user_verified: Boolean(mediaProfile.userVerified),
                    }
                  : null,
                duration_minutes: Number((inferredDuration / 60).toFixed(1)),
                deduped_comments_count: stage1DedupedCount,
                high_freq_candidates: highFreqCandidates.slice(0, 24),
                top_recurring_phrases: topRecurringForStrategy,
                sampled_comments: sampleForStrategy,
              }),
            },
          ],
          0.15,
          3072,
          auditAiConfig
        );

      const parsedStrat = extractJsonObject<{
        genre?: string;
        precise_genres?: unknown[];
        genre_reason?: string;
        show_background_brief?: string;
        show_encyclopedia_entities?: unknown[];
        verified_danmu_entities?: unknown[];
        rejected_non_entities?: unknown[];
        entities?: unknown[];
        window_sec?: number;
        prompt_playbook?: unknown;
      }>(stratRes.content);

      if (parsedStrat) {
        const preciseGenresFromAi = Array.isArray(parsedStrat.precise_genres)
          ? Array.from(
              new Set(
                parsedStrat.precise_genres
                  .map((g) => normalizeGenreTag(String(g || '')))
                  .filter(Boolean)
              )
            ).slice(0, 6)
          : [];
        const mergedPreciseGenres = Array.from(
          new Set([
            ...(mediaProfile?.genres || []).map((g) => normalizeGenreTag(g)).filter(Boolean),
            ...preciseGenresFromAi,
          ])
        ).slice(0, 6);

        const aiGenre: CleaningGenre =
          parsedStrat.genre === 'anime' ||
          parsedStrat.genre === 'costume' ||
          parsedStrat.genre === 'modern'
            ? parsedStrat.genre
            : mergedPreciseGenres.length > 0
              ? inferBucketFromGenreTags(mergedPreciseGenres)
              : ruleGenreGuess.genre;

        const cleanStrList = (arr: unknown, cap: number): string[] =>
          Array.isArray(arr)
            ? arr
                .map((e) => String(e || '').trim())
                .filter(
                  (e) =>
                    e.length >= 2 &&
                    e.length <= 14 &&
                    !ENTITY_STOPWORDS.has(e) &&
                    !ENTITY_EXTRA_STOP_RE.test(e)
                )
                .slice(0, cap)
            : [];

        const llmGlossary = cleanStrList(parsedStrat.show_encyclopedia_entities, 28);
        showGlossaryEntities = Array.from(new Set([...llmGlossary, ...mediaActorSeeds])).slice(0, 32);
        verifiedDanmuEntities = cleanStrList(
          parsedStrat.verified_danmu_entities ?? parsedStrat.entities,
          16
        );
        const protectedVerifiedPool = [
          ...showGlossaryEntities,
          ...verifiedWorkbenchKeywords,
          ...mediaActorSeeds,
        ];
        rejectedNonEntities = Array.isArray(parsedStrat.rejected_non_entities)
          ? parsedStrat.rejected_non_entities
              .map((e) => String(e || '').trim())
              .filter((e) => {
                if (!e) return false;
                // Never discard a verified show entity or a 2+ char substring of a known character/band name (e.g. "祥子" from "丰川祥子")
                if (
                  e.length >= 2 &&
                  protectedVerifiedPool.some(
                    (p) =>
                      p.toLowerCase() === e.toLowerCase() ||
                      (p.length >= 3 && p.toLowerCase().includes(e.toLowerCase()))
                  )
                ) {
                  return false;
                }
                return true;
              })
              .slice(0, 24)
          : [];

        if (
          typeof parsedStrat.show_background_brief === 'string' &&
          parsedStrat.show_background_brief.trim().length >= 16
        ) {
          showBackgroundBrief = parsedStrat.show_background_brief.trim().slice(0, 160);
        }

        const mergedAiList = Array.from(
          new Set([...showGlossaryEntities, ...verifiedDanmuEntities])
        );

        const resolvedGenre = manualGenre || aiGenre;
        const aiWindow = Math.max(
          14,
          Math.min(
            28,
            Math.round(Number(parsedStrat.window_sec) || GENRE_PROFILES[resolvedGenre].windowSec)
          )
        );

        const stratPlaybook = normalizeEpisodePlaybook(parsedStrat.prompt_playbook);
        if (stratPlaybook) {
          if (!activePlaybook) {
            activePlaybook = stratPlaybook;
          } else {
            // Preserve user/dossier playbook as primary, filling only missing fields from Stage 2
            const mergedNoise =
              activePlaybook.episodeNoiseTerms && activePlaybook.episodeNoiseTerms.length > 0
                ? activePlaybook.episodeNoiseTerms
                : stratPlaybook.episodeNoiseTerms;
            const mergedAliases =
              activePlaybook.aliasGroups && activePlaybook.aliasGroups.length > 0
                ? activePlaybook.aliasGroups
                : stratPlaybook.aliasGroups;
            activePlaybook = {
              toneGuidance: activePlaybook.toneGuidance || stratPlaybook.toneGuidance,
              memeAndCrossoverNotes:
                activePlaybook.memeAndCrossoverNotes || stratPlaybook.memeAndCrossoverNotes,
              typoPairs:
                activePlaybook.typoPairs.length > 0
                  ? activePlaybook.typoPairs
                  : stratPlaybook.typoPairs,
              plotSafeExemptions:
                activePlaybook.plotSafeExemptions.length > 0
                  ? activePlaybook.plotSafeExemptions
                  : stratPlaybook.plotSafeExemptions,
              ...(mergedNoise && mergedNoise.length > 0 ? { episodeNoiseTerms: mergedNoise } : {}),
              ...(mergedAliases && mergedAliases.length > 0 ? { aliasGroups: mergedAliases } : {}),
            };
          }
        }

        strategyAnalysis = {
          resolvedGenre,
          preciseGenres: mergedPreciseGenres.length > 0 ? mergedPreciseGenres : undefined,
          genreReason: manualGenre
            ? `手动指定为「${GENRE_PROFILES[manualGenre].label}」· 专名库 ${showGlossaryEntities.length} 词 + 弹幕甄别 ${verifiedDanmuEntities.length} 词`
            : typeof parsedStrat.genre_reason === 'string' && parsedStrat.genre_reason.trim()
              ? parsedStrat.genre_reason.trim().slice(0, 64)
              : `AI 结合简介核验为「${GENRE_PROFILES[resolvedGenre].label}」`,
          recommendedDensity: specifiedTargetPerMinute,
          windowSec: aiWindow,
          aiEntities: mergedAiList,
          showGlossaryEntities,
          rejectedCandidates: rejectedNonEntities,
          mediaProfile: mediaProfile?.matched ? mediaProfile : undefined,
          showBackgroundBrief: showBackgroundBrief || undefined,
          episodeSynopsis: verifiedEpisodeSynopsis || undefined,
          verifiedKeywords:
            verifiedWorkbenchKeywords.length > 0 ? verifiedWorkbenchKeywords : undefined,
          promptPlaybook: activePlaybook,
          decidedBy: 'llm',
        };
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
    }
  }

  const genreProfile = GENRE_PROFILES[strategyAnalysis.resolvedGenre] || GENRE_PROFILES.modern;
  const manualWinSec =
    cleaningConfig.windowSecOverride && cleaningConfig.windowSecOverride >= 8
      ? Math.max(8, Math.min(45, Math.round(cleaningConfig.windowSecOverride)))
      : 0;
  const winSec = manualWinSec || strategyAnalysis.windowSec || genreProfile.windowSec;
  if (manualWinSec > 0) {
    strategyAnalysis = { ...strategyAnalysis, windowSec: manualWinSec };
  }
  const effectiveTargetPerMinute = specifiedTargetPerMinute;

  // Distinguish explicit user manual whitelist (kept unconditionally) from auto-loaded workbench keywords (must appear >=1 time so 0-count voice actors never leak)
  const manualOnlyEntities = (cleaningConfig.customEntitiesText || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 14);
  const manualOnlySet = new Set(manualOnlyEntities);

  const userCustomEntities = Array.from(
    new Set([
      ...manualOnlyEntities,
      ...verifiedWorkbenchKeywords,
    ])
  );

  const entitySourceMap = new Map<string, 'custom' | 'show' | 'ai' | 'rule'>();
  for (const e of userCustomEntities) {
    if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'custom');
  }
  for (const e of showGlossaryEntities) {
    if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'show');
  }
  for (const e of verifiedDanmuEntities) {
    if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'ai');
  }
  if (strategyAnalysis.decidedBy !== 'llm') {
    for (const e of ruleEntities) {
      if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'rule');
    }
  }

  const usedLlmEntities =
    strategyAnalysis.decidedBy === 'llm' &&
    (showGlossaryEntities.length > 0 || verifiedDanmuEntities.length > 0);

  const rejectedSetForFilter = new Set(rejectedNonEntities);
  const filteredShowGlossary = showGlossaryEntities.filter((e) => !rejectedSetForFilter.has(e));
  const filteredVerifiedDanmu = verifiedDanmuEntities.filter((e) => !rejectedSetForFilter.has(e));

  const rawLockedEntities = usedLlmEntities
    ? sanitizeProperNounWhitelist(
        [...filteredShowGlossary, ...filteredVerifiedDanmu],
        cleanUnitTexts,
        userCustomEntities,
        title,
        {
          protectedEntities: filteredShowGlossary,
          rejectedEntities: rejectedNonEntities,
          requireAppearance: false,
        }
      )
    : sanitizeProperNounWhitelist(
        ruleEntities,
        cleanUnitTexts,
        userCustomEntities,
        title,
        { rejectedEntities: rejectedNonEntities }
      );

  const entityStats: CleaningEntityStat[] = rawLockedEntities
    .map((name) => {
      let count = 0;
      for (const u of cleanUnits) {
        if (u.text.includes(name)) count += u.weight;
      }
      return {
        name,
        count,
        source: entitySourceMap.get(name) || (usedLlmEntities ? 'show' : 'rule'),
      };
    })
    .filter((ent) => ent.count > 0 || manualOnlySet.has(ent.name))
    .sort((a, b) => b.count - a.count);

  // Sync lockedEntities with actual appearing/custom entities so Step 05 count matches Section 4 and 0-count voice actors are excluded
  const lockedEntities = entityStats.map((e) => e.name);
  const lockedNameSetFinal = new Set(lockedEntities);
  if (strategyAnalysis.rejectedCandidates && strategyAnalysis.rejectedCandidates.length > 0) {
    strategyAnalysis = {
      ...strategyAnalysis,
      rejectedCandidates: strategyAnalysis.rejectedCandidates.filter((r) => !lockedNameSetFinal.has(r)),
    };
  }
  const canonicalFixEntityText = buildCanonicalEntityFixer(
    lockedEntities,
    activePlaybook?.typoPairs || []
  );
  const activePlotSafeExemptions = activePlaybook?.plotSafeExemptions || [];
  const activeAliasGroups = activePlaybook?.aliasGroups || [];
  const titleLowerForNoiseGuard = title.toLowerCase();
  // Safety-sanitize AI-discovered episodeNoiseTerms so they can NEVER match locked entities, plot-safe exemptions, or the show title
  const activeEpisodeNoiseTerms = (activePlaybook?.episodeNoiseTerms || []).filter((term) => {
    const tLower = term.toLowerCase();
    if (Array.from(term).length < 2) return false;
    if (titleLowerForNoiseGuard.includes(tLower)) return false;
    if (
      activePlotSafeExemptions.some(
        (ex) => ex.toLowerCase().includes(tLower) || tLower.includes(ex.toLowerCase())
      )
    ) {
      return false;
    }
    if (
      lockedEntities.some(
        (ent) => ent.toLowerCase() === tLower || (ent.length >= 2 && ent.toLowerCase().includes(tLower))
      )
    ) {
      return false;
    }
    return true;
  });
  const effectiveBlockwords = Array.from(
    new Set([...customBlockwords, ...activeEpisodeNoiseTerms])
  );
  if (activePlaybook && activePlaybook.episodeNoiseTerms) {
    activePlaybook = {
      ...activePlaybook,
      episodeNoiseTerms: activeEpisodeNoiseTerms.length > 0 ? activeEpisodeNoiseTerms : undefined,
    };
    strategyAnalysis = { ...strategyAnalysis, promptPlaybook: activePlaybook };
  }

  // Pre-clustering cleanup for AI-discovered per-episode non-plot noise (sponsors, platform gimmicks, off-topic promos)
  if (activeEpisodeNoiseTerms.length > 0 && cleanUnits.length > 0) {
    const keptUnits: DedupedUnit[] = [];
    for (const u of cleanUnits) {
      const uLower = u.text.toLowerCase();
      const matchedNoise = activeEpisodeNoiseTerms.find((nt) => uLower.includes(nt.toLowerCase()));
      if (matchedNoise) {
        stage1NoiseRemoved += u.weight;
        s02SpamRemoved += u.weight;
        pushAuditLog({
          time: u.time,
          stage: 'stage1_filter',
          category: 'spam_noise',
          originalText: u.text,
          reason: `本集自动诊断非剧情杂讯词拦截（${matchedNoise}）`,
        });
      } else {
        keptUnits.push(u);
      }
    }
    cleanUnits.length = 0;
    cleanUnits.push(...keptUnits);
  }

  // ========================================================
  // Stage 2: Sliding Time-Window Clustering
  //   Priority 1: Embedding model (if enabled & available)
  //   Priority 2: LLM semantic clustering (auto-used when no embedding model!)
  //   Priority 3: Local lexical + entity rules
  // ========================================================
  reportProgress(
    2,
    '段 2 · 滑窗聚类与实体锁定',
    26,
    `按「${genreProfile.label}」${winSec}s 滑动时间窗聚合反应瞬间（已锁定 ${lockedEntities.length} 个实体）…`
  );
  checkAbort();

  let unitEmbeddings: number[][] | null = null;
  if (
    canUseLlm &&
    aiConfig.useEmbedding &&
    aiConfig.embeddingBaseUrl &&
    aiConfig.embeddingModel &&
    cleanUnits.length > 0 &&
    cleanUnits.length <= 2400
  ) {
    try {
      const vectors: number[][] = [];
      const chunkSize = 48;
      for (let i = 0; i < cleanUnits.length; i += chunkSize) {
        checkAbort();
        const slice = cleanUnits.slice(i, i + chunkSize).map((u) => u.text);
        const embRes = await callAiEmbeddings(aiConfig, slice, signal);
        usage.embeddingRequests += 1;
        usage.embeddingTokens += embRes.tokens;
        usage.totalTokens = usage.promptTokens + usage.completionTokens + usage.embeddingTokens;
        vectors.push(...embRes.embeddings);
        reportProgress(
          2,
          '段 2 · 向量语义聚类',
          26 + Math.round(((i + slice.length) / cleanUnits.length) * 14),
          `已完成 ${Math.min(i + slice.length, cleanUnits.length)} / ${cleanUnits.length} 条向量编码…`
        );
      }
      if (vectors.length === cleanUnits.length) {
        unitEmbeddings = vectors;
        usage.usedEmbeddingModel = true;
        usage.clusteringMethod = 'embedding';
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      unitEmbeddings = null;
      usage.usedEmbeddingModel = false;
    }
  }

  interface RawCluster {
    id: string;
    minTime: number;
    maxTime: number;
    timeWeightedSum: number;
    rawCount: number;
    units: DedupedUnit[];
    centroidEmbedding?: number[];
    entities: Set<string>;
  }

  let clusters: RawCluster[] = [];
  const simThresh = unitEmbeddings ? 0.66 : Math.min(0.42, genreProfile.simThreshold);

  // Fast content-unigram extractor for short Chinese comments (strips common filler particles)
  const extractContentCharSet = (norm: string): Set<string> => {
    const out = new Set<string>();
    for (const ch of Array.from(norm)) {
      if (
        /[\u4e00-\u9fa5a-z0-9]/.test(ch) &&
        !/[的了是在有和与就都也很太啊呀呢吧嘛哦哈嗯哇这那我你他她它]/.test(ch)
      ) {
        out.add(ch);
      }
    }
    return out;
  };
  const charSetJaccard = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    for (const ch of small) {
      if (large.has(ch)) inter++;
    }
    const union = a.size + b.size - inter;
    return union > 0 ? inter / union : 0;
  };
  const unitCharSets: Set<string>[] = cleanUnits.map((u) => extractContentCharSet(u.norm));
  const clusterCharSets: Set<string>[] = [];

  for (let idx = 0; idx < cleanUnits.length; idx++) {
    const unit = cleanUnits[idx];
    const unitEnts = lockedEntities.filter((e) => unit.text.includes(e));
    const vec = unitEmbeddings ? unitEmbeddings[idx] : undefined;
    const uChars = unitCharSets[idx];
    const uLen = Array.from(unit.text).length;

    let bestCluster: RawCluster | null = null;
    let bestClusterIdx = -1;
    let bestScore = -1;

    for (let c = clusters.length - 1; c >= 0; c--) {
      const cl = clusters[c];
      if (unit.time - cl.maxTime > winSec) break;
      if (unit.time - cl.minTime > winSec * 1.45) continue;

      let sim = 0;
      if (vec && cl.centroidEmbedding) {
        sim = cosineSimilarity(vec, cl.centroidEmbedding);
      } else {
        let maxLex = 0;
        const sampleLimit = Math.min(4, cl.units.length);
        for (let s = 0; s < sampleLimit; s++) {
          const lex = bigramJaccard(unit.text, cl.units[s].text);
          if (lex > maxLex) maxLex = lex;
        }
        // Unigram content overlap helps short paraphrased reactions merge ("太帅了" / "好帅呀" / "坐轮椅" / "轮椅上")
        const uniSim =
          uLen <= 16 && cl.units.length <= 24 ? charSetJaccard(uChars, clusterCharSets[c]) : 0;
        const lexScore = Math.max(maxLex, uniSim * 0.85);

        const sharedEntity = unitEnts.some((e) => cl.entities.has(e));
        const closeInTime = unit.time - cl.maxTime <= winSec * 0.45;
        // Prevent merging unrelated long analytical comments solely because both mention the protagonist
        const bothLongDistinct =
          uLen >= 16 &&
          Array.from(cl.units[0].text).length >= 16 &&
          lexScore < 0.14;
        // Fixed math: shared entity within close window reliably exceeds simThresh (0.42) so entity-focused reactions actually group!
        const entityBoost = !sharedEntity
          ? 0
          : bothLongDistinct
            ? 0.16
            : closeInTime
              ? 0.46
              : 0.34;
        sim = lexScore + entityBoost;
      }

      if (sim >= simThresh && sim > bestScore) {
        bestScore = sim;
        bestCluster = cl;
        bestClusterIdx = c;
      }
    }

    if (bestCluster) {
      bestCluster.units.push(unit);
      bestCluster.maxTime = Math.max(bestCluster.maxTime, unit.time);
      bestCluster.rawCount += unit.weight;
      bestCluster.timeWeightedSum += unit.time * unit.weight;
      for (const e of unitEnts) bestCluster.entities.add(e);
      if (bestClusterIdx >= 0 && clusterCharSets[bestClusterIdx].size < 28) {
        for (const ch of uChars) clusterCharSets[bestClusterIdx].add(ch);
      }
    } else {
      clusters.push({
        id: `M${String(clusters.length + 1).padStart(4, '0')}`,
        minTime: unit.time,
        maxTime: unit.time,
        timeWeightedSum: unit.time * unit.weight,
        rawCount: unit.weight,
        units: [unit],
        centroidEmbedding: vec,
        entities: new Set(unitEnts),
      });
      clusterCharSets.push(new Set(uChars));
    }
  }

  const s08TimeMoments = clusters.length;

  // Fast Pass-2 local adjacent-cluster consolidation: merges micro-clusters within ~18-20s sharing entity, motif bigram, or short-reaction overlap
  if (!unitEmbeddings && clusters.length >= 20) {
    const extractMotifBigrams = (cl: RawCluster): Set<string> => {
      const out = new Set<string>();
      const sampleCap = Math.min(3, cl.units.length);
      for (let k = 0; k < sampleCap; k++) {
        const blocks = cl.units[k].text.match(/[\u4e00-\u9fa5]{2,}/g) || [];
        for (const blk of blocks) {
          const chars = Array.from(blk);
          for (let p = 0; p < chars.length - 1; p++) {
            const bg = chars[p] + chars[p + 1];
            if (
              !ENTITY_STOPWORDS.has(bg) &&
              !ENTITY_EXTRA_STOP_RE.test(bg) &&
              !/[的了是在有和与就都也很太啊呀呢吧嘛哦哈嗯哇这那我你他她它]/.test(bg)
            ) {
              out.add(bg);
            }
          }
        }
      }
      return out;
    };
    const merged: RawCluster[] = [];
    const mergedSets: Set<string>[] = [];
    const mergedBigrams: Set<string>[] = [];
    const pass2GapSec = Math.min(20, Math.max(14, winSec * 1.1));
    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      const cSet = clusterCharSets[i];
      const cBg = extractMotifBigrams(cl);
      const clRepLen = Array.from(cl.units[0]?.text || '').length;
      let targetIdx = -1;
      for (let j = merged.length - 1; j >= 0; j--) {
        const prev = merged[j];
        const gapSec = cl.minTime - prev.maxTime;
        if (gapSec > pass2GapSec) break;
        if (cl.maxTime - prev.minTime > winSec * 1.8) continue;
        if (prev.units.length >= 48) continue;
        let hasSharedEnt = false;
        for (const e of cl.entities) {
          if (prev.entities.has(e)) {
            hasSharedEnt = true;
            break;
          }
        }
        let hasSharedMotif = false;
        if (!hasSharedEnt && gapSec <= 15 && cBg.size > 0 && mergedBigrams[j].size > 0) {
          for (const bg of cBg) {
            if (mergedBigrams[j].has(bg)) {
              hasSharedMotif = true;
              break;
            }
          }
        }
        const uni = charSetJaccard(cSet, mergedSets[j]);
        const prevRepLen = Array.from(prev.units[0]?.text || '').length;
        const bothShort = clRepLen <= 14 && prevRepLen <= 14;
        if (
          (hasSharedEnt && (uni >= 0.10 || (gapSec <= 12 && bothShort))) ||
          (hasSharedMotif && (uni >= 0.20 || (gapSec <= 10 && bothShort))) ||
          uni >= (bothShort ? 0.30 : 0.36)
        ) {
          targetIdx = j;
          break;
        }
      }
      if (targetIdx >= 0) {
        const t = merged[targetIdx];
        t.units.push(...cl.units);
        t.minTime = Math.min(t.minTime, cl.minTime);
        t.maxTime = Math.max(t.maxTime, cl.maxTime);
        t.rawCount += cl.rawCount;
        t.timeWeightedSum += cl.timeWeightedSum;
        for (const e of cl.entities) t.entities.add(e);
        if (mergedSets[targetIdx].size < 34) {
          for (const ch of cSet) mergedSets[targetIdx].add(ch);
        }
        if (mergedBigrams[targetIdx].size < 24) {
          for (const bg of cBg) mergedBigrams[targetIdx].add(bg);
        }
      } else {
        merged.push(cl);
        mergedSets.push(cSet);
        mergedBigrams.push(cBg);
      }
    }
    if (merged.length < clusters.length) {
      clusters = merged.map((cl, idx) => ({
        ...cl,
        id: `M${String(idx + 1).padStart(4, '0')}`,
      }));
    }
  }

  let s07SemanticGroups = clusters.length;

  // Stage 2b: Automatic LLM Semantic Window Clustering ONLY for small/medium episodes (6..260 clusters) where 4 blocks cover meaningful share
  if (!unitEmbeddings && canUseLlm && !usage.budgetTriggered && clusters.length >= 6 && clusters.length <= 260) {
    // Group adjacent micro-clusters into dense semantic blocks (span <= winSec * 1.6, 4..16 items)
    interface SemBlock {
      blockId: string;
      items: RawCluster[];
    }
    const semBlocks: SemBlock[] = [];
    let currentItems: RawCluster[] = [];
    for (const cl of clusters) {
      if (currentItems.length === 0) {
        currentItems.push(cl);
        continue;
      }
      const firstT = currentItems[0].minTime;
      if (cl.minTime - firstT <= winSec * 1.5 && currentItems.length < 14) {
        currentItems.push(cl);
      } else {
        if (currentItems.length >= 4) {
          semBlocks.push({
            blockId: `B${semBlocks.length + 1}`,
            items: currentItems,
          });
        }
        currentItems = [cl];
      }
    }
    if (currentItems.length >= 4) {
      semBlocks.push({
        blockId: `B${semBlocks.length + 1}`,
        items: currentItems,
      });
    }

    // Prioritize top 4 highest-density blocks into 1 concise LLM call so Stage 2 stays fast even on reasoning models
    const selectedBlocks = [...semBlocks]
      .sort((a, b) => b.items.length - a.items.length)
      .slice(0, 4)
      .map((b) => ({ ...b, items: b.items.slice(0, 10) }));

    if (selectedBlocks.length > 0) {
      usage.clusteringMethod = 'llm';
      const clusterById = new Map(clusters.map((c) => [c.id, c]));
      const absorbedIds = new Set<string>();

      reportProgress(
        2,
        '段 2 · LLM 语义聚类（无向量模型自动启用）',
        32,
        `未配置向量模型，正由 ${aiConfig.model} 进行窗口内高密微簇语义聚类…`
      );

      const blockPayload = selectedBlocks.map((b) => ({
        block_id: b.blockId,
        clusters: b.items.map((cl) => ({
          id: cl.id,
          time: formatSeconds(cl.minTime),
          text: cl.units[0]?.text.slice(0, 26) || '',
        })),
      }));

      try {
        const mergeRes = await callWithBackoff(
          [
            { role: 'system', content: LLM_CLUSTER_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `作品：《${title}》 ${episode}（${genreProfile.label}）\n请对以下时间窗微簇做语义合并：\n${JSON.stringify(blockPayload)}`,
            },
          ],
          0.15,
          3072
        );

        const parsedMerges = extractJsonArray<{
          block_id?: string;
          merge_groups?: unknown[];
        }>(mergeRes.content);

        for (const entry of parsedMerges) {
          if (!Array.isArray(entry.merge_groups)) continue;
          for (const grp of entry.merge_groups) {
            if (!Array.isArray(grp) || grp.length < 2) continue;
            const validIds = grp
              .map((id) => String(id || '').trim())
              .filter((id) => clusterById.has(id) && !absorbedIds.has(id));
            if (validIds.length < 2) continue;
            const target = clusterById.get(validIds[0])!;
            for (let k = 1; k < validIds.length; k++) {
              const donor = clusterById.get(validIds[k])!;
              if (Math.abs(donor.minTime - target.minTime) > winSec * 2.2) continue;
              target.units.push(...donor.units);
              target.minTime = Math.min(target.minTime, donor.minTime);
              target.maxTime = Math.max(target.maxTime, donor.maxTime);
              target.rawCount += donor.rawCount;
              target.timeWeightedSum += donor.timeWeightedSum;
              for (const e of donor.entities) target.entities.add(e);
              absorbedIds.add(donor.id);
            }
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
      }

      if (absorbedIds.size > 0) {
        clusters = clusters
          .filter((cl) => !absorbedIds.has(cl.id))
          .map((cl, idx) => ({
            ...cl,
            id: `M${String(idx + 1).padStart(4, '0')}`,
          }));
      }
      s07SemanticGroups = clusters.length;
    }
  }
  const s09MergedEvents = clusters.length;

  // ========================================================
  // Stage 3: Event Priority Tiering (A / B / C) & Quota Planning
  // ========================================================
  reportProgress(
    3,
    '段 3 · 事件优先级分级与配额规划',
    44,
    canUseLlm
      ? `已聚出 ${clusters.length} 个观影事件，正在按热度与时间轴覆盖规划全量 AI 原创改写…`
      : `已聚出 ${clusters.length} 个观影事件，按热度与信息密度分级…`
  );
  checkAbort();

  const episodeMinutes = Math.max(1, inferredDuration / 60);
  const densityCap = Math.max(
    40,
    Math.round(episodeMinutes * Math.max(5, effectiveTargetPerMinute || 70))
  );
  // Supply-aware cap: prevents sparse raw episodes (e.g. 2k raw over 53 min) from inflating 1-comment events into 5 repetitive filler lines
  const rawSurvivedVolume = cleanUnits.reduce((acc, u) => acc + u.weight, 0);
  const effectiveTopUpCap = Math.min(
    densityCap,
    Math.max(40, Math.round(rawSurvivedVolume * 0.72))
  );
  const getMomentHeatCap = (m: ReactionMoment, tierCap: number): number => {
    if (m.rawCount <= 1) return 1;
    if (m.rawCount <= 2) return 2;
    if (m.rawCount <= 3) return m.tier === 'A' ? 3 : 2;
    if (m.rawCount <= 5) return 4;
    if (m.rawCount <= 8) return 6;
    return tierCap;
  };

  const moments: ReactionMoment[] = clusters.map((cl) => {
    const centerTime = cl.rawCount > 0 ? cl.timeWeightedSum / cl.rawCount : cl.minTime;
    const rankedUnits = [...cl.units].sort(
      (a, b) => b.weight - a.weight || b.text.length - a.text.length
    );
    const sampleTexts = rankedUnits.slice(0, 6).map((u) => u.text);
    const representativeText = sampleTexts[0] || '';
    const ents = Array.from(cl.entities);

    const hasQuestionOrTwist = /[？?]|(为什么|为啥|反转|居然|竟然|卧槽|伏笔|真相|秘密)/.test(
      sampleTexts.join(' ')
    );
    const hasRichInfo =
      representativeText.length >= 11 && (ents.length > 0 || hasQuestionOrTwist);

    let tier: 'A' | 'B' | 'C' = 'C';
    let tierReason = canUseLlm
      ? '轻反应瞬间 → C 级 AI 精准原创改写'
      : '低频孤立弹幕 → C 级离线模板/裁剪';

    const tierAThreshold =
      cleaningConfig.tierAMinCount && cleaningConfig.tierAMinCount >= 2
        ? Math.max(2, Math.min(12, Math.round(cleaningConfig.tierAMinCount)))
        : 4;

    if (
      cl.rawCount >= tierAThreshold ||
      (cl.rawCount >= 3 && (hasQuestionOrTwist || (ents.length > 0 && representativeText.length >= 10)))
    ) {
      tier = 'A';
      tierReason =
        cl.rawCount >= tierAThreshold
          ? `高热聚簇(${cl.rawCount}条) → A 级 AI 原创改写`
          : `强剧情/实体讨论簇(${cl.rawCount}条) → A 级 AI 原创改写`;
    } else if (hasRichInfo) {
      tier = 'A';
      tierReason = '高信息量剧情/人物点评 → A 级 AI 原创改写';
    } else if (
      cl.rawCount >= 2 ||
      /(哈哈|笑死|好美|好帅|泪目|心疼|气死|绝了|好听|演技|画面|紧张|高能|期待|可爱|萌)/.test(
        representativeText
      )
    ) {
      tier = 'B';
      tierReason = canUseLlm
        ? '中等共鸣/情绪瞬间 → B 级 AI 原创改写'
        : '中等共鸣/情绪表达 → B 级离线模板装配';
    }

    return {
      id: cl.id,
      centerTime: Number(centerTime.toFixed(2)),
      minTime: Number(cl.minTime.toFixed(2)),
      maxTime: Number(cl.maxTime.toFixed(2)),
      rawCount: cl.rawCount,
      tier,
      tierReason,
      representativeText,
      sampleTexts,
      lockedEntities: ents,
      pitfallReasons: [],
      rewrittenRounds: 0,
      generated: [],
    };
  });

  const tierAMoments = moments.filter((m) => m.tier === 'A');
  const tierBCount = moments.filter((m) => m.tier === 'B').length;
  const tierCCount = moments.filter((m) => m.tier === 'C').length;

  // ========================================================
  // Stage 4: Full-AI Unified Event Induction & Original Creation (ZERO off-topic template padding!)
  // ========================================================
  const usedGlobalTemplates = new Set<string>();

  const sig = computeSignature(
    title,
    episode,
    stage0InputCount,
    cleaningConfig.genre,
    canUseLlm ? aiConfig.model : 'rules-only',
    sortedRaw[0]?.text || '',
    sortedRaw[sortedRaw.length - 1]?.text || ''
  );

  const checkpoint: CleaningCheckpoint =
    resumeFromCheckpoint && canUseLlm
      ? loadCheckpoint(sig) || {
          signature: sig,
          updatedAt: Date.now(),
          completedMoments: {},
          usage: { ...usage },
          gateStats: { ...gateStats },
        }
      : {
          signature: sig,
          updatedAt: Date.now(),
          completedMoments: {},
          usage: { ...usage },
          gateStats: { ...gateStats },
        };

  if (Object.keys(checkpoint.completedMoments).length > 0 && canUseLlm) {
    Object.assign(usage, checkpoint.usage);
    Object.assign(gateStats, checkpoint.gateStats);
  }

  let s095AiPreScreenDropped = 0;
  const aiPreScreenedDroppedIds = new Set<string>();
  let s11AiRawGenerated = 0;
  let s13ReplenishedGroups = 0;
  let s13ReplenishedCount = 0;

  if (!canUseLlm) {
    usage.degradedToRules = true;
    reportProgress(
      4,
      '段 4 · 离线规则与模板池模式',
      74,
      `纯规则离线模式处理 ${moments.length} 个观影事件（零 API 消耗）…`
    );
    const offlineWeightSum = moments.reduce(
      (acc, m) =>
        acc +
        Math.log2(Math.max(1, m.rawCount) + 1) +
        (m.tier === 'A' ? 1.0 : m.tier === 'B' ? 0.5 : 0.15),
      0
    );
    const offlineTargetMap = new Map<string, number>();
    const offlineAvg = densityCap / Math.max(1, moments.length);
    const offlineMaxPerMoment =
      offlineAvg <= 4.5
        ? Math.max(4, Math.min(6, Math.ceil(offlineAvg * 1.5)))
        : Math.max(6, Math.min(14, Math.ceil(offlineAvg * 1.8)));
    for (const m of moments) {
      const w =
        Math.log2(Math.max(1, m.rawCount) + 1) +
        (m.tier === 'A' ? 1.0 : m.tier === 'B' ? 0.5 : 0.15);
      const rawQ = offlineWeightSum > 0 ? Math.round((w / offlineWeightSum) * densityCap) : 2;
      offlineTargetMap.set(m.id, Math.max(1, Math.min(offlineMaxPerMoment, rawQ)));
    }
    let offlineSum = Array.from(offlineTargetMap.values()).reduce((a, b) => a + b, 0);
    if (offlineSum < densityCap && moments.length > 0) {
      const ranked = [...moments].sort((a, b) => b.rawCount - a.rawCount);
      let cursor = 0;
      let guard = 0;
      while (offlineSum < densityCap && guard < densityCap * 2) {
        const m = ranked[cursor % ranked.length];
        const cur = offlineTargetMap.get(m.id) || 1;
        if (cur < offlineMaxPerMoment) {
          offlineTargetMap.set(m.id, cur + 1);
          offlineSum += 1;
        }
        cursor++;
        guard++;
      }
    }
    for (let i = 0; i < moments.length; i++) {
      const m = moments[i];
      const card = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
      m.eventCard = card;
      const desired = offlineTargetMap.get(m.id) || 1;
      if (desired > 0) {
        const texts = renderTemplatesForMoment(card, desired, i * 11 + 3, usedGlobalTemplates);
        m.generated = texts.map((text, idx) => ({
          id: `${m.id}-tpl-${idx}`,
          time: Number((m.minTime + idx * 0.9).toFixed(2)),
          text,
          source: 'template',
          momentId: m.id,
          eventSummary: card.event,
          assertion: card.assertion,
          emotion: card.emotion,
        }));
      }
    }
  } else {
    // ---- Full-AI Mode: Density-adaptive per-event caps + user-tunable crop % & A/B/C stratified ratios ----
    const targetCountMap = new Map<string, number>();
    const selectedForAi: ReactionMoment[] = [];
    const selectedIdSet = new Set<string>();
    // Overshoot plan budget by +35% to absorb 5-gate attrition, dedup & final LLM audit so output hits targetPerMinute reliably
    const planBudget = Math.ceil(densityCap * 1.35);

    const autoCaps = computeAutoPerEventCaps(effectiveTargetPerMinute);
    const manualCropPct =
      cleaningConfig.eventCropPercent && cleaningConfig.eventCropPercent > 0
        ? Math.max(5, Math.min(85, Math.round(cleaningConfig.eventCropPercent)))
        : 0;

    // Calibrate event ceiling dynamically with both episode duration and target density without flooding LLM with redundant micro-clusters
    const maxEventCeiling = Math.max(
      280,
      Math.min(720, Math.max(Math.ceil((inferredDuration / 60) * 16), Math.ceil(densityCap / 2.2)))
    );
    const maxAiEvents =
      manualCropPct > 0
        ? Math.min(
            moments.length,
            Math.max(16, Math.min(maxEventCeiling, Math.round(moments.length * (1 - manualCropPct / 100))))
          )
        : Math.min(
            moments.length,
            Math.max(40, Math.min(maxEventCeiling, Math.ceil((densityCap * 1.15) / autoCaps.targetAvgPerEvent)))
          );

    const scoreWithinTier = (m: ReactionMoment): number => {
      const heat = Math.log2(Math.max(1, m.rawCount) + 1) * 2.4;
      const entBonus = Math.min(3, m.lockedEntities.length) * 1.6;
      const len = m.representativeText.length;
      const lenBonus = len >= 6 && len <= 28 ? 1.8 : len >= 4 ? 0.7 : -1.0;
      const richPunct = /[？?！!]|(哈哈|笑死|好可爱|细节|伏笔|居然|原来|好听|绝了)/.test(
        m.representativeText
      )
        ? 0.9
        : 0;
      return heat + entBonus + lenBonus + richPunct;
    };

    const scoreMoment = (m: ReactionMoment): number => {
      const tierBonus = m.tier === 'A' ? 3.5 : m.tier === 'B' ? 1.6 : 0;
      return scoreWithinTier(m) + tierBonus;
    };

    // Normalized user-configurable stratified tier shares (defaults: A 50% / B 30% / C 20%)
    const rawShareA = Math.max(0, Number(cleaningConfig.tierRatioA ?? 50));
    const rawShareB = Math.max(0, Number(cleaningConfig.tierRatioB ?? 30));
    const rawShareC = Math.max(0, Number(cleaningConfig.tierRatioC ?? 20));
    const shareTotal = rawShareA + rawShareB + rawShareC || 100;
    const shareA = rawShareA / shareTotal;
    const shareB = rawShareB / shareTotal;
    const shareC = rawShareC / shareTotal;

    const aPool = moments.filter((m) => m.tier === 'A');
    const bPool = moments.filter((m) => m.tier === 'B');
    const cPool = moments.filter((m) => m.tier === 'C');

    let quotaA = Math.min(aPool.length, Math.round(maxAiEvents * shareA));
    let quotaB = Math.min(bPool.length, Math.round(maxAiEvents * shareB));
    let quotaC = Math.min(cPool.length, Math.max(0, maxAiEvents - quotaA - quotaB));

    // Redistribute any unused tier slots across tiers that still have remaining moments
    let leftoverSlots = maxAiEvents - (quotaA + quotaB + quotaC);
    const tierBuckets: Array<{
      cap: number;
      get: () => number;
      add: (n: number) => void;
    }> = [
      { cap: bPool.length, get: () => quotaB, add: (n) => { quotaB += n; } },
      { cap: aPool.length, get: () => quotaA, add: (n) => { quotaA += n; } },
      { cap: cPool.length, get: () => quotaC, add: (n) => { quotaC += n; } },
    ];
    while (leftoverSlots > 0) {
      let moved = false;
      for (const tb of tierBuckets) {
        if (leftoverSlots <= 0) break;
        if (tb.get() < tb.cap) {
          tb.add(1);
          leftoverSlots -= 1;
          moved = true;
        }
      }
      if (!moved) break;
    }

    // Timeline-bucketed picker within each tier so A, B, and C moments all span the full episode
    const selectFromTier = (pool: ReactionMoment[], quota: number) => {
      if (quota <= 0 || pool.length === 0) return;
      if (pool.length <= quota) {
        for (const m of pool) {
          if (!selectedIdSet.has(m.id)) {
            selectedForAi.push(m);
            selectedIdSet.add(m.id);
          }
        }
        return;
      }

      const pickedTier: ReactionMoment[] = [];
      const pickedTierIds = new Set<string>();
      const bucketCount = Math.max(8, Math.round(quota * 0.65));
      const bucketSec = Math.max(4, inferredDuration / bucketCount);
      const byBucket = new Map<number, ReactionMoment[]>();

      for (const m of pool) {
        const b = Math.floor(m.centerTime / bucketSec);
        const list = byBucket.get(b) || [];
        list.push(m);
        byBucket.set(b, list);
      }

      // Pass 1: best representative in each timeline bucket
      const sortedBuckets = Array.from(byBucket.entries()).sort((a, b) => a[0] - b[0]);
      for (const [, list] of sortedBuckets) {
        if (pickedTier.length >= quota) break;
        list.sort((a, b) => scoreWithinTier(b) - scoreWithinTier(a));
        const top = list[0];
        if (top && !pickedTierIds.has(top.id)) {
          pickedTier.push(top);
          pickedTierIds.add(top.id);
        }
      }

      // Pass 2: fill remaining tier slots by within-tier signal score
      if (pickedTier.length < quota) {
        const rest = pool
          .filter((m) => !pickedTierIds.has(m.id))
          .sort((a, b) => scoreWithinTier(b) - scoreWithinTier(a));
        for (const m of rest) {
          if (pickedTier.length >= quota) break;
          pickedTier.push(m);
          pickedTierIds.add(m.id);
        }
      }

      for (const m of pickedTier) {
        if (!selectedIdSet.has(m.id)) {
          selectedForAi.push(m);
          selectedIdSet.add(m.id);
        }
      }
    };

    selectFromTier(aPool, quotaA);
    selectFromTier(bPool, quotaB);
    // For high-volume episodes with abundant A/B plot events, filter C-tier to prefer entity-bearing or plot-relevant reactions over isolated 1-comment random chatter
    const filteredCPool =
      aPool.length + bPool.length >= maxAiEvents && cPool.length > quotaC * 2
        ? (() => {
            const plotSignalC = cPool.filter(
              (m) =>
                m.lockedEntities.length > 0 ||
                m.rawCount >= 2 ||
                /(帅|美|燃|虐|惨|笑|绝|甜|刀|嗑|悬疑|破案|推理|真相|细节|伏笔|反转|特效|配乐|台词|演技|眼神|镜头|转场|构图|画面|造型|打戏|招式|实力|境界|剧情|场面|高能|名场面|泪目|破防|好听|感人|震撼|离谱)/.test(
                  m.representativeText
                )
            );
            return plotSignalC.length >= Math.max(8, Math.floor(quotaC * 0.6))
              ? plotSignalC
              : cPool;
          })()
        : cPool;
    selectFromTier(filteredCPool, quotaC);

    // Guaranteed 30-second window coverage: ensure NO 30-second stretch with raw moments is left completely dark
    const coveredHalfMinSlots = new Set<number>(
      selectedForAi.map((m) => Math.max(0, Math.floor(m.centerTime / 30)))
    );
    const unselectedByHalfMin = new Map<number, ReactionMoment[]>();
    for (const m of moments) {
      if (selectedIdSet.has(m.id)) continue;
      const slot = Math.max(0, Math.floor(m.centerTime / 30));
      if (coveredHalfMinSlots.has(slot)) continue;
      const list = unselectedByHalfMin.get(slot) || [];
      list.push(m);
      unselectedByHalfMin.set(slot, list);
    }
    for (const [slot, slotMoments] of Array.from(unselectedByHalfMin.entries()).sort((a, b) => a[0] - b[0])) {
      slotMoments.sort((a, b) => scoreMoment(b) - scoreMoment(a));
      const best = slotMoments[0];
      if (best && !selectedIdSet.has(best.id)) {
        selectedForAi.push(best);
        selectedIdSet.add(best.id);
        coveredHalfMinSlots.add(slot);
      }
    }

    selectedForAi.sort((a, b) => a.centerTime - b.centerTime);

    // ---- Stage 3.5: Dedicated AI Semantic Cluster Pre-Screening (Quality-First Gate before Creation) ----
    const deepQualityEnabled = cleaningConfig.deepAiQualityAudit !== false;
    if (
      deepQualityEnabled &&
      selectedForAi.length > 0 &&
      !usage.budgetTriggered &&
      consecutiveErrors < 3
    ) {
      const toPreScreen = selectedForAi.filter((m) => !checkpoint.completedMoments[m.id]);
      if (toPreScreen.length > 0) {
        const PRESCREEN_BATCH_SIZE = 40;
        const preChunks: ReactionMoment[][] = [];
        for (let i = 0; i < toPreScreen.length; i += PRESCREEN_BATCH_SIZE) {
          preChunks.push(toPreScreen.slice(i, i + PRESCREEN_BATCH_SIZE));
        }
        const preContextLines = [
          `作品：《${title}》 ${episode}`,
          strategyAnalysis.preciseGenres && strategyAnalysis.preciseGenres.length > 0
            ? `题材：${strategyAnalysis.preciseGenres.join(' / ')}`
            : '',
          verifiedSettingNotes ? `设定：${verifiedSettingNotes}` : '',
          showBackgroundBrief ? `简介：${showBackgroundBrief}` : '',
          verifiedEpisodeSynopsis ? `当集剧情：${verifiedEpisodeSynopsis}` : '',
          activeEpisodeNoiseTerms.length > 0
            ? `本集已检出场外杂讯词：${activeEpisodeNoiseTerms.join('、')}`
            : '',
          lockedEntities.length > 0
            ? `已知角色/专名参考：${lockedEntities.slice(0, 30).join('、')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n');

        reportProgress(
          3,
          '段 3.5 · AI 语义预筛非剧情簇',
          42,
          `正在对 ${toPreScreen.length} 个精选观影簇执行独立 AI 语义预筛（${preChunks.length} 批并发，剔除未见过的场外活动/广告/推番杂讯）…`
        );

        const preDroppedMap = new Map<string, string>();
        const preWorkers = Math.max(1, Math.min(10, cleaningConfig.concurrency || 10, preChunks.length));
        let preCursor = 0;
        let preDone = 0;

        await Promise.all(
          Array.from({ length: preWorkers }, async () => {
            while (true) {
              const idx = preCursor++;
              if (idx >= preChunks.length || usage.budgetTriggered || consecutiveErrors >= 3) break;
              checkAbort();
              const chunk = preChunks[idx];
              const chunkIdSet = new Set(chunk.map((m) => m.id));
              const compactClusters = chunk.map((m) => ({
                id: m.id,
                t: formatSeconds(m.centerTime),
                n: m.rawCount,
                s: Array.from(
                  new Set(
                    m.sampleTexts
                      .map((raw) => stripLikeCountAndNoise(raw).trim())
                      .filter(Boolean)
                  )
                ).slice(0, 3),
              }));
              try {
                const res = await callWithBackoff(
                  [
                    { role: 'system', content: CLUSTER_PRESCREEN_SYSTEM_PROMPT },
                    {
                      role: 'user',
                      content: `${preContextLines}\n\n请语义预筛以下 ${compactClusters.length} 个观影簇（仅返回需剔除的 id 与简短原因）：\n${JSON.stringify(compactClusters)}`,
                    },
                  ],
                  0.05,
                  2048,
                  auditAiConfig
                );
                const parsedPre = extractJsonObject<{ drop?: unknown[] }>(res.content);
                const KEEP_PRE_RE = /(?:保留|正常|剧情相关|放行|合规)/;
                const FALSE_CROSS_PRE_RE = /(?:跨剧|串台|不在人物表|非本剧角色)/;
                const LEGIT_OFF_PRE_RE =
                  /(?:推番|推荐|安利|广告|预告|插播|引流|赞助|表白|求推|脱离剧情|与剧情无关|非剧情|刷屏|打卡|活动|热度|平台|闲聊)/;
                if (parsedPre && Array.isArray(parsedPre.drop)) {
                  for (const item of parsedPre.drop) {
                    if (!item || typeof item !== 'object') continue;
                    const rec = item as Record<string, unknown>;
                    const mId = String(rec.id || '').trim();
                    const reason = String(rec.r ?? rec.reason ?? 'AI 语义预筛判定非剧情场外杂讯')
                      .trim()
                      .slice(0, 50);
                    if (!mId || !chunkIdSet.has(mId) || KEEP_PRE_RE.test(reason)) continue;
                    if (FALSE_CROSS_PRE_RE.test(reason) && !LEGIT_OFF_PRE_RE.test(reason)) continue;
                    preDroppedMap.set(mId, reason);
                  }
                }
              } catch (err) {
                if ((err as Error).name === 'AbortError') throw err;
              } finally {
                preDone++;
                reportProgress(
                  3,
                  '段 3.5 · AI 语义预筛非剧情簇',
                  42 + Math.min(3, Math.round((preDone / preChunks.length) * 3)),
                  `已完成 ${preDone}/${preChunks.length} 批 AI 语义预筛（已拦截 ${preDroppedMap.size} 个场外杂讯簇）…`
                );
              }
            }
          })
        );

        if (preDroppedMap.size > 0) {
          const droppedHalfMinSlots: number[] = [];
          const keptSelected: ReactionMoment[] = [];
          for (const m of selectedForAi) {
            const dropReason = preDroppedMap.get(m.id);
            if (dropReason) {
              s095AiPreScreenDropped += 1;
              aiPreScreenedDroppedIds.add(m.id);
              selectedIdSet.delete(m.id);
              m.tierReason = `AI 语义预筛拦截：${dropReason}`;
              droppedHalfMinSlots.push(Math.max(0, Math.floor(m.centerTime / 30)));
              pushAuditLog({
                time: m.centerTime,
                stage: 'stage1_filter',
                category: 'spam_noise',
                originalText: m.representativeText,
                reason: `段 3.5 AI 语义预筛剔除（${dropReason}）`,
                momentId: m.id,
              });
            } else {
              keptSelected.push(m);
            }
          }
          selectedForAi.length = 0;
          selectedForAi.push(...keptSelected);

          // Automatic backfill from unselected pool (preferring same 30s slot first so no timeline blackout gap appears)
          const remainingUnselected = moments
            .filter((m) => !selectedIdSet.has(m.id) && !aiPreScreenedDroppedIds.has(m.id))
            .sort((a, b) => scoreMoment(b) - scoreMoment(a));
          const usedReplacementIds = new Set<string>();
          for (const slot of droppedHalfMinSlots) {
            const sameSlot = remainingUnselected.find(
              (m) => !usedReplacementIds.has(m.id) && Math.max(0, Math.floor(m.centerTime / 30)) === slot
            );
            const pick = sameSlot || remainingUnselected.find((m) => !usedReplacementIds.has(m.id));
            if (pick) {
              usedReplacementIds.add(pick.id);
              selectedForAi.push(pick);
              selectedIdSet.add(pick.id);
            }
          }
          selectedForAi.sort((a, b) => a.centerTime - b.centerTime);
        }
      }
    }

    // Density-adaptive per-event caps (with optional user manual overrides & automatic lift guarantee so high density never falls short)
    const manualMaxA =
      cleaningConfig.perEventMaxA && cleaningConfig.perEventMaxA > 0
        ? Math.max(1, Math.min(25, Math.round(cleaningConfig.perEventMaxA)))
        : 0;
    const manualMaxB =
      cleaningConfig.perEventMaxB && cleaningConfig.perEventMaxB > 0
        ? Math.max(1, Math.min(20, Math.round(cleaningConfig.perEventMaxB)))
        : 0;
    const manualMaxC =
      cleaningConfig.perEventMaxC && cleaningConfig.perEventMaxC > 0
        ? Math.max(1, Math.min(15, Math.round(cleaningConfig.perEventMaxC)))
        : 0;

    let dynMaxA = manualMaxA || autoCaps.maxA;
    let dynMaxB = manualMaxB || autoCaps.maxB;
    let dynMaxC = manualMaxC || autoCaps.maxC;

    // Gently lift auto caps only within realistic bounds so sparse episodes NEVER bloat 1 event to 19+ repetitive lines
    const selACnt = selectedForAi.filter((m) => m.tier === 'A').length;
    const selBCnt = selectedForAi.filter((m) => m.tier === 'B').length;
    const selCCnt = selectedForAi.filter((m) => m.tier === 'C').length;
    const calcCap = () => selACnt * dynMaxA + selBCnt * dynMaxB + selCCnt * dynMaxC;
    if (calcCap() < planBudget && selectedForAi.length > 0) {
      if (!manualMaxA && selACnt > 0) {
        const deficitA = planBudget - calcCap();
        dynMaxA = Math.min(Math.min(10, Math.max(autoCaps.maxA + 2, 8)), dynMaxA + Math.ceil(deficitA / selACnt));
      }
      if (calcCap() < planBudget && !manualMaxB && selBCnt > 0) {
        const deficitB = planBudget - calcCap();
        dynMaxB = Math.min(Math.min(6, Math.max(autoCaps.maxB + 1, 5)), dynMaxB + Math.ceil(deficitB / selBCnt));
      }
      if (calcCap() < planBudget && !manualMaxC && selCCnt > 0) {
        const deficitC = planBudget - calcCap();
        dynMaxC = Math.min(Math.min(4, autoCaps.maxC + 1), dynMaxC + Math.ceil(deficitC / selCCnt));
      }
    }

    const getMaxQ = (m: ReactionMoment) => {
      const tierCap = m.tier === 'A' ? dynMaxA : m.tier === 'B' ? dynMaxB : dynMaxC;
      // Strict anti-inflation heat cap (applies even when manual per-tier caps are set so 1-comment moments NEVER burst-output 5 filler lines!)
      const heatCap = getMomentHeatCap(m, tierCap);
      // IPTV 3-track time-span ceiling: prevent short windows (e.g. 10s) from overflowing TV tracks
      const spanSec = Math.max(6, m.maxTime - m.minTime);
      const spanCap = Math.max(4, Math.ceil((spanSec / 10) * 5));
      return Math.max(1, Math.min(tierCap, heatCap, spanCap));
    };

    const getMomentWeight = (m: ReactionMoment) =>
      Math.log2(Math.max(1, m.rawCount) + 1) +
      (m.tier === 'A' ? 1.0 : m.tier === 'B' ? 0.5 : 0.15);

    const weightSum = selectedForAi.reduce((acc, m) => acc + getMomentWeight(m), 0);
    let plannedSum = 0;
    for (const m of selectedForAi) {
      const w = getMomentWeight(m);
      const rawQuota = weightSum > 0 ? Math.round((w / weightSum) * planBudget) : 2;
      const minQ = Math.min(getMaxQ(m), m.tier === 'A' ? 2 : m.tier === 'B' ? 2 : 1);
      const q = Math.max(minQ, Math.min(getMaxQ(m), rawQuota));
      targetCountMap.set(m.id, q);
      plannedSum += q;
    }

    // Exact budget conservation: distribute any remaining quota round-robin across A/B/C tiers
    if (plannedSum < planBudget && selectedForAi.length > 0) {
      const selA = selectedForAi
        .filter((m) => m.tier === 'A')
        .sort((a, b) => scoreWithinTier(b) - scoreWithinTier(a));
      const selB = selectedForAi
        .filter((m) => m.tier === 'B')
        .sort((a, b) => scoreWithinTier(b) - scoreWithinTier(a));
      const selC = selectedForAi
        .filter((m) => m.tier === 'C')
        .sort((a, b) => scoreWithinTier(b) - scoreWithinTier(a));
      const interleaved: ReactionMoment[] = [];
      const maxLen = Math.max(selA.length, selB.length, selC.length);
      for (let i = 0; i < maxLen; i++) {
        if (i < selA.length) interleaved.push(selA[i]);
        if (i < selB.length) interleaved.push(selB[i]);
        if (i < selC.length) interleaved.push(selC[i]);
      }

      let progressed = true;
      while (plannedSum < planBudget && progressed) {
        progressed = false;
        for (const m of interleaved) {
          if (plannedSum >= planBudget) break;
          const cur = targetCountMap.get(m.id) || 1;
          if (cur < getMaxQ(m)) {
            targetCountMap.set(m.id, cur + 1);
            plannedSum += 1;
            progressed = true;
          }
        }
      }
    }

    for (const m of moments) {
      if (!selectedIdSet.has(m.id)) {
        m.tierReason =
          manualCropPct > 0
            ? `按裁剪率 ${manualCropPct}% 分层裁减（保留 A/B/C 丰富度）`
            : '超出目标密度事件数上限 → 已裁减（分层保留 A/B/C 丰富度）';
      }
    }

    const pendingAiMoments: ReactionMoment[] = [];
    for (const m of selectedForAi) {
      const cached = checkpoint.completedMoments[m.id];
      if (cached) {
        m.eventCard = cached.eventCard;
        m.generated = cached.generated;
        m.pitfallReasons = cached.pitfallReasons;
        m.rewrittenRounds = cached.rewrittenRounds;
      } else {
        pendingAiMoments.push(m);
      }
    }

    const styleDirective = cleaningConfig.customStylePrompt?.trim()
      ? `\n额外风格要求：${cleaningConfig.customStylePrompt.trim()}`
      : '';
    const minLenLimit = Math.max(2, Math.min(10, cleaningConfig.minTextLength || 3));
    const maxLenLimit = Math.max(12, Math.min(60, cleaningConfig.maxTextLength || 26));
    const showGlossaryHint =
      lockedEntities.length > 0
        ? `本剧已确认专有名词库：${lockedEntities.slice(0, 24).join('、')}`
        : '';
    const backgroundSegments: string[] = [];
    if (verifiedSettingNotes) backgroundSegments.push(`作品设定：${verifiedSettingNotes}`);
    if (showBackgroundBrief) backgroundSegments.push(showBackgroundBrief);
    if (verifiedEpisodeSynopsis) backgroundSegments.push(`本集剧情简介：${verifiedEpisodeSynopsis}`);
    const playbookCreationBlock = formatPlaybookForCreation(activePlaybook);
    const showBackgroundHint =
      (backgroundSegments.length > 0
        ? `\n作品与当集核验档案（仅用于准确理解角色关系、时代背景与当集剧情，严禁在简单夸赞句中强行硬塞题材/集数词）：${backgroundSegments.join(' | ')}`
        : '') + playbookCreationBlock;

    const runAuditIntoMoment = (
      m: ReactionMoment,
      candidates: string[],
      roundLabel: string,
      maxKeep: number
    ) => {
      const card = m.eventCard!;
      const existingNorms = new Set(
        m.generated.map((g) => normalizeForComparison(g.text))
      );
      const prefixCounts = new Map<string, number>();
      for (const g of m.generated) {
        const pref = Array.from(normalizeForComparison(g.text)).slice(0, 4).join('');
        if (pref.length === 4) prefixCounts.set(pref, (prefixCounts.get(pref) || 0) + 1);
      }
      const preservedMemes = extractClusterMemes(m.sampleTexts, m.lockedEntities);

      for (const cand of candidates) {
        if (m.generated.length >= maxKeep) break;
        s11AiRawGenerated += 1;
        const clean = canonicalFixEntityText(stripLikeCountAndNoise(cand));
        const norm = normalizeForComparison(clean);
        if (!norm || existingNorms.has(norm)) continue;
        const pref4 = Array.from(norm).slice(0, 4).join('');
        const startsWithPreservedMeme = preservedMemes.some((pm) =>
          norm.startsWith(normalizeForComparison(pm))
        );
        if (pref4.length === 4 && !startsWithPreservedMeme && (prefixCounts.get(pref4) || 0) >= 1) {
          continue;
        }
        // Intra-moment pairwise near-duplicate guard: stop repetitive phrasing inside the same moment
        const tooCloseToAccepted = m.generated.some((g) => {
          const jac = bigramJaccard(clean, g.text);
          if (jac >= 0.45) return true;
          const lcs = longestCommonSubstringRatio(clean, g.text);
          return lcs >= 0.62 && !startsWithPreservedMeme;
        });
        if (tooCloseToAccepted) {
          continue;
        }

        const verdict = auditCandidateComment(
          clean,
          m.sampleTexts,
          card,
          m.lockedEntities,
          lockedEntities,
          {
            maxJaccard: cleaningConfig.similarityMaxJaccard || 0.42,
            minLength: minLenLimit,
            maxLength: maxLenLimit,
            filterPlatformTerms: filterPlatformEnabled,
            filterIptvNonCompliant: filterIptvEnabled,
            customBlockwords: effectiveBlockwords,
            preservedMemes,
            plotSafeExemptions: activePlotSafeExemptions,
            entityTypoPairs: activePlaybook?.typoPairs || [],
            entityAliasGroups: activeAliasGroups,
          }
        );
        if (verdict.passed) {
          gateStats.passed += 1;
          existingNorms.add(norm);
          if (pref4.length === 4) prefixCounts.set(pref4, (prefixCounts.get(pref4) || 0) + 1);
          m.generated.push({
            id: `${m.id}-ai-${roundLabel}-${m.generated.length}`,
            time: Number((m.minTime + m.generated.length * 0.85).toFixed(2)),
            text: clean,
            source: 'ai',
            momentId: m.id,
            eventSummary: card.event,
            assertion: card.assertion,
            emotion: card.emotion,
          });
        } else if (verdict.gateFailed) {
          gateStats[verdict.gateFailed] += 1;
          if (verdict.reason && m.pitfallReasons.length < 6) {
            m.pitfallReasons.push(verdict.reason);
          }
          pushAuditLog({
            time: m.centerTime,
            stage: 'stage4_gate',
            category: verdict.gateFailed,
            originalText: cand,
            reason: verdict.reason || '未通过机器检查闸门',
            momentId: m.id,
          });
        }
      }
    };

    if (pendingAiMoments.length > 0) {
      const batchSize = Math.max(6, Math.min(20, cleaningConfig.batchSize || 16));
      const batches: ReactionMoment[][] = [];
      for (let i = 0; i < pendingAiMoments.length; i += batchSize) {
        batches.push(pendingAiMoments.slice(i, i + batchSize));
      }

      let completedBatches = 0;
      const workerCount = Math.max(1, Math.min(12, cleaningConfig.concurrency || 10, batches.length));
      let nextBatchCursor = 0;
      const globalNeedFeedbackRewrite: ReactionMoment[] = [];
      const globalBlockedOrDroppedIds = new Set<string>();

      const processSingleBatch = async (bIdx: number) => {
        checkAbort();
        const batch = batches[bIdx];
        const pct = 46 + Math.round((completedBatches / batches.length) * 44);

        if (usage.budgetTriggered || consecutiveErrors >= 3) {
          usage.degradedToRules = true;
          reportProgress(
            4,
            '段 4 · 触发预算/容错降级',
            pct,
            usage.budgetTriggered
              ? `已达单集预算上限 ¥${aiConfig.budgetLimitYuan}，剩余瞬间切换至离线保底…`
              : '模型接口连续异常，已自动降级保底确保成片输出…'
          );
          for (let k = 0; k < batch.length; k++) {
            const m = batch[k];
            const card = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
            m.eventCard = card;
            const desired = Math.min(3, targetCountMap.get(m.id) || 1);
            const texts = renderTemplatesForMoment(
              card,
              desired,
              bIdx * 17 + k,
              usedGlobalTemplates
            );
            m.generated = texts.map((text, idx) => ({
              id: `${m.id}-tpl-${idx}`,
              time: Number((m.minTime + idx * 0.9).toFixed(2)),
              text,
              source: 'template',
              momentId: m.id,
              eventSummary: card.event,
              assertion: card.assertion,
              emotion: card.emotion,
            }));
          }
          completedBatches++;
          return;
        }

        // ---- 4.1 + 4.2 Unified Event Induction + Original Creation (Single Cohesive LLM Call) ----
        reportProgress(
          4,
          '段 4 · 全量 AI 事件归纳与原创改写',
          pct,
          `正在处理第 ${completedBatches + 1}/${batches.length} 批（共 ${pendingAiMoments.length} 个精选事件）· 累计 ${usage.totalTokens.toLocaleString()} Tokens / ¥${usage.estimatedCostYuan.toFixed(3)}`
        );

        const buildUnifiedPayloadFor = (subBatch: ReactionMoment[]) =>
          JSON.stringify(
            subBatch.map((m) => {
              const capQ = getMaxQ(m);
              const want = Math.min(capQ, targetCountMap.get(m.id) || 2);
              const requestCap = Math.min(capQ + 2, Math.ceil(want * 1.35) + 1);
              const memes = extractClusterMemes(m.sampleTexts, m.lockedEntities);
              return {
                id: m.id,
                time: formatSeconds(m.centerTime),
                count_needed: Math.max(2, requestCap),
                allowed_entities: m.lockedEntities,
                ...(memes.length > 0 ? { keep_memes: memes } : {}),
                raw_comments: m.sampleTexts.slice(0, 5),
              };
            })
          );

        const cardMap = new Map<string, EventCard>();
        const generatedRawMap = new Map<string, string[]>();

        const ingestUnifiedRows = (
          subBatch: ReactionMoment[],
          parsedRows: Array<Partial<EventCard> & { id?: string; comments?: unknown[] }>
        ): number => {
          let ingested = 0;
          for (const row of parsedRows) {
            if (!row.id) continue;
            const m = subBatch.find((item) => item.id === row.id);
            if (!m) continue;
            ingested++;
            const fallback = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
            let emotion = VALID_EMOTIONS.includes(row.emotion as EventEmotion)
              ? (row.emotion as EventEmotion)
              : fallback.emotion;
            const target = VALID_TARGETS.includes(row.target as EventTarget)
              ? (row.target as EventTarget)
              : fallback.target;
            let assertion = VALID_ASSERTIONS.includes(row.assertion as EventAssertion)
              ? (row.assertion as EventAssertion)
              : fallback.assertion;
            // Ground-truth assertion guard: never let LLM misclassify declarative statements/lore corrections as 'question'
            const RAW_QUESTION_RE =
              /[？?]|(?:吗[！!。]?\s*$|怎么回事|怎么会|怎么[了样还又]|为什么|为啥|咋|啥意思|什么意思|干嘛|干啥|凭啥|凭什么|是谁|谁能|谁会|谁敢|谁懂|哪一?集|哪里|哪儿|还是|要不|真的吗|是不是|能不能|行不行|懂不懂|到底|难道|求问|请问)|(?<!不)([\u4e00-\u9fa5])不\1/;
            const rawHasQuestion = m.sampleTexts.some(
              (raw) => RAW_QUESTION_RE.test(raw) && !/(?:不得不|差不多)/.test(raw)
            );
            if (!rawHasQuestion && (assertion === 'question' || emotion === '疑惑')) {
              if (assertion === 'question') {
                assertion = fallback.assertion === 'question' ? 'opinion' : fallback.assertion;
              }
              if (emotion === '疑惑') {
                emotion = fallback.emotion === '疑惑' ? '平静' : fallback.emotion;
              }
            }
            const strength = Math.max(
              1,
              Math.min(5, Math.round(Number(row.emotion_strength) || fallback.emotion_strength))
            );
            const namedEntities = Array.isArray(row.named_entities)
              ? row.named_entities
                  .map((s) => String(s).trim())
                  .filter(
                    (s) =>
                      s.length >= 2 &&
                      !ENTITY_STOPWORDS.has(s) &&
                      !ENTITY_EXTRA_STOP_RE.test(s) &&
                      m.sampleTexts.some((raw) => raw.includes(s))
                  )
              : m.lockedEntities;

            cardMap.set(m.id, {
              event:
                typeof row.event === 'string' && row.event.trim().length >= 4
                  ? row.event.trim().slice(0, 28)
                  : fallback.event,
              emotion,
              emotion_strength: strength,
              target,
              assertion,
              named_entities:
                namedEntities.length > 0 ? namedEntities : m.lockedEntities,
            });

            if (Array.isArray(row.comments)) {
              generatedRawMap.set(
                m.id,
                row.comments.map((c) => String(c || '').trim()).filter(Boolean)
              );
            }
          }
          return ingested;
        };

        const runUnifiedCall = async (subBatch: ReactionMoment[]): Promise<number> => {
          const unifiedRes = await callWithBackoff(
            [
              { role: 'system', content: INTENT_AND_CREATE_SYSTEM_PROMPT },
              {
                role: 'user',
                content: `作品：《${title}》（单条上限 ${maxLenLimit} 字）\n${showGlossaryHint}${showBackgroundHint}${styleDirective}\n请为以下每组弹幕先归纳具体事件卡，再紧扣该事件与原弹幕讨论焦点原创生成 count_needed 条弹幕（彻底换表达，严禁万能套话，严禁脑补原弹幕未提及的服装/题材/集数词）：\n${buildUnifiedPayloadFor(subBatch)}`,
              },
            ],
            aiConfig.temperature,
            6144
          );
          const parsedRows = extractJsonArray<
            Partial<EventCard> & { id?: string; comments?: unknown[] }
          >(unifiedRes.content);
          return ingestUnifiedRows(subBatch, parsedRows);
        };

        let ingestedCount = 0;
        try {
          ingestedCount = await runUnifiedCall(batch);
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
        }

        // Resilient half-batch recovery: if a full batch timed out or returned truncated/empty JSON,
        // split missing moments into two smaller halves and retry once so no 2~3 minute blackout gaps occur
        if (ingestedCount < Math.ceil(batch.length * 0.5) && !usage.budgetTriggered && consecutiveErrors < 3) {
          const missingMoments = batch.filter((m) => !cardMap.has(m.id));
          if (missingMoments.length > 0) {
            const half = Math.max(1, Math.ceil(missingMoments.length / 2));
            const recoveryHalves =
              missingMoments.length >= 4
                ? [missingMoments.slice(0, half), missingMoments.slice(half)]
                : [missingMoments];
            for (const sub of recoveryHalves) {
              if (sub.length === 0 || usage.budgetTriggered || consecutiveErrors >= 3) break;
              try {
                await runUnifiedCall(sub);
              } catch (err) {
                if ((err as Error).name === 'AbortError') throw err;
              }
            }
          }
        }

        for (const m of batch) {
          if (!cardMap.has(m.id)) {
            cardMap.set(m.id, inferRuleEventCard(m.sampleTexts, m.lockedEntities));
          }
          const resolvedCard = cardMap.get(m.id)!;
          m.eventCard = {
            ...resolvedCard,
            event: canonicalFixEntityText(resolvedCard.event),
          };
        }

        // ---- 4.3 Five-Gate Machine Audit (respect per-event cap & drop non-plot roll-call/checkin event cards) ----
        const isBlockedEventCard = (card?: EventCard): boolean => {
          const ev = card?.event || '';
          if (!ev) return false;
          if (NON_PLOT_EVENT_CARD_RE.test(ev)) return true;
          if (filterIptvEnabled && IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(ev))) return true;
          // Strip LLM summary framing like "弹幕刷屏..." / "弹幕都在..." / "弹幕集体..." before testing platform terms
          // so genuine plot reactions summarized as "弹幕刷屏母鸡卡启动" are NOT falsely killed!
          const evForPlatformCheck = ev.replace(
            /(?:弹幕|满屏弹幕|观众|网友)(?:刷屏|齐刷|全刷|集体|都在|热议|感叹|吐槽|调侃|刷起|连刷)/g,
            ''
          );
          if (filterPlatformEnabled && PLATFORM_TERM_PATTERNS.some((r) => r.re.test(evForPlatformCheck))) return true;
          return false;
        };

        for (const m of batch) {
          if (isBlockedEventCard(m.eventCard)) {
            globalBlockedOrDroppedIds.add(m.id);
            m.generated = [];
            m.tierReason = '非剧情地域报到/打卡类事件 → 已整组过滤';
            pushAuditLog({
              time: m.centerTime,
              stage: 'stage4_gate',
              category: 'iptv_noncompliant',
              originalText: `${m.eventCard?.event || ''}（原句：${m.representativeText}）`,
              reason: '事件卡判定为非剧情地域报到/打卡/占座/刷存在感，已整组剔除',
              momentId: m.id,
            });
            continue;
          }
          const want = targetCountMap.get(m.id) || 2;
          const maxKeep = Math.min(getMaxQ(m), want);
          const hasExplicitEmpty =
            generatedRawMap.has(m.id) && (generatedRawMap.get(m.id)?.length || 0) === 0;
          if (hasExplicitEmpty) {
            globalBlockedOrDroppedIds.add(m.id);
            m.generated = [];
            m.tierReason = 'AI 判定为非剧情打卡/无关刷屏 → 已整组过滤';
            continue;
          }
          const cands = generatedRawMap.get(m.id) || [];
          runAuditIntoMoment(m, cands, 'r1', maxKeep);
          // Only trigger feedback rewrite for genuinely starved A-tier or zero-output B-tier events (skip C-tier & non-empty B-tier to cut rewrite latency sharply!)
          const needsRewrite =
            (m.tier === 'A' && m.generated.length < Math.min(2, want)) ||
            (m.tier === 'B' && m.generated.length === 0);
          if (
            cleaningConfig.enableFeedbackRewrite &&
            needsRewrite &&
            !usage.budgetTriggered
          ) {
            globalNeedFeedbackRewrite.push(m);
          }
        }

        completedBatches++;
      };

      const runWorker = async () => {
        while (true) {
          const idx = nextBatchCursor++;
          if (idx >= batches.length) break;
          await processSingleBatch(idx);
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      // ---- 4.3b Consolidated Parallel Feedback Rewrite (Step 13 — packs all starved events into full parallel batches instead of 70+ serial calls!) ----
      if (globalNeedFeedbackRewrite.length > 0 && !usage.budgetTriggered && consecutiveErrors < 3) {
        const rwChunks: ReactionMoment[][] = [];
        for (let i = 0; i < globalNeedFeedbackRewrite.length; i += batchSize) {
          rwChunks.push(globalNeedFeedbackRewrite.slice(i, i + batchSize));
        }
        const rwWorkers = Math.max(1, Math.min(12, cleaningConfig.concurrency || 10, rwChunks.length));
        let rwCursor = 0;
        let rwDone = 0;

        reportProgress(
          4,
          '段 4.3 · AI 并发避坑重写补足',
          86,
          `共 ${globalNeedFeedbackRewrite.length} 个事件存活不足，合并为 ${rwChunks.length} 批并发执行 AI 避坑重写…`
        );

        await Promise.all(
          Array.from({ length: rwWorkers }, async () => {
            while (true) {
              const cIdx = rwCursor++;
              if (cIdx >= rwChunks.length || usage.budgetTriggered || consecutiveErrors >= 3) break;
              checkAbort();
              const rwBatch = rwChunks[cIdx];
              const rewritePayload = JSON.stringify(
                rwBatch.map((m) => {
                  const want = targetCountMap.get(m.id) || 2;
                  return {
                    id: m.id,
                    count_needed: Math.max(2, want - m.generated.length + 2),
                    event_card: m.eventCard,
                    allowed_entities: Array.from(
                      new Set([...m.lockedEntities, ...(m.eventCard?.named_entities || [])])
                    ),
                    keep_memes: extractClusterMemes(m.sampleTexts, m.lockedEntities),
                    reference_only_do_not_copy: m.sampleTexts.slice(0, 3),
                    pitfalls_to_avoid:
                      m.pitfallReasons.length > 0
                        ? m.pitfallReasons
                        : ['避免照抄原句', '紧扣事件卡与参考内容', '保持自然口语短句'],
                  };
                })
              );

              try {
                const rwRes = await callWithBackoff(
                  [
                    { role: 'system', content: CREATION_SYSTEM_PROMPT },
                    {
                      role: 'user',
                      content: `作品：《${title}》（单条上限 ${maxLenLimit} 字）${showBackgroundHint}\n以下弹幕组在上一轮机审中存活不足，请务必避开 pitfalls_to_avoid 中的全部问题，紧扣事件卡与参考原弹幕焦点重新原创生成（严禁万能空话，严禁脑补原弹幕未提及的服装/题材/集数词）：\n${rewritePayload}`,
                    },
                  ],
                  Math.min(0.92, (aiConfig.temperature || 0.75) + 0.08),
                  4096
                );

                const parsedRw = extractJsonArray<{
                  id?: string;
                  comments?: unknown[];
                }>(rwRes.content);

                for (const m of rwBatch) {
                  m.rewrittenRounds += 1;
                  gateStats.feedbackRewrites += 1;
                  const beforeLen = m.generated.length;
                  const want = targetCountMap.get(m.id) || 2;
                  const entry = parsedRw.find((e) => e.id === m.id);
                  if (entry && Array.isArray(entry.comments)) {
                    runAuditIntoMoment(
                      m,
                      entry.comments.map((c) => String(c || '').trim()).filter(Boolean),
                      'r2',
                      want
                    );
                  }
                  const addedNow = m.generated.length - beforeLen;
                  if (addedNow > 0) {
                    s13ReplenishedGroups += 1;
                    s13ReplenishedCount += addedNow;
                  }
                }
              } catch (err) {
                if ((err as Error).name === 'AbortError') throw err;
              } finally {
                rwDone++;
                reportProgress(
                  4,
                  '段 4.3 · AI 并发避坑重写补足',
                  86 + Math.min(4, Math.round((rwDone / rwChunks.length) * 4)),
                  `已完成 ${rwDone}/${rwChunks.length} 批并发避坑重写…`
                );
              }
            }
          })
        );
      }

      // ---- 4.3c Targeted Verbatim Meme Preservation, Safe Original Fallback & Checkpoint Save ----
      const allowMemeVerbatim = cleaningConfig.allowMemeVerbatim !== false;
      for (const m of pendingAiMoments) {
        const card = m.eventCard!;
        if (!globalBlockedOrDroppedIds.has(m.id)) {
          // Only allow verbatim meme injection when Stage 4 LLM confirmed the moment is plot-relevant and produced valid lines!
          if (allowMemeVerbatim && m.generated.length > 0) {
            const rawVerbatimMeme = pickVerbatimMeme(m.sampleTexts, {
              minLength: minLenLimit,
              maxLength: maxLenLimit,
              filterPlatformTerms: filterPlatformEnabled,
              filterIptvNonCompliant: filterIptvEnabled,
              customBlockwords: effectiveBlockwords,
              lockedEntities: m.lockedEntities,
            });
            const verbatimMeme = rawVerbatimMeme ? canonicalFixEntityText(rawVerbatimMeme) : null;
            if (verbatimMeme && !hasExtremeRepetitionOrTruncation(verbatimMeme)) {
              const memeNorm = normalizeForComparison(verbatimMeme);
              const alreadyExact = m.generated.some(
                (g) => normalizeForComparison(g.text) === memeNorm
              );
              if (!alreadyExact) {
                const cap = Math.min(getMaxQ(m), Math.max(1, targetCountMap.get(m.id) || 1));
                if (m.generated.length >= cap) {
                  m.generated.pop();
                }
                m.generated.unshift({
                  id: `${m.id}-meme-0`,
                  time: Number(m.minTime.toFixed(2)),
                  text: verbatimMeme,
                  source: 'meme',
                  momentId: m.id,
                  eventSummary: card.event,
                  assertion: card.assertion,
                  emotion: card.emotion,
                });
              }
            }
          }

          if (m.generated.length === 0 && cleaningConfig.allowOriginalFallback) {
            const safeOrig = canonicalFixEntityText(stripLikeCountAndNoise(m.representativeText)).slice(
              0,
              maxLenLimit
            );
            const origClean =
              safeOrig.length >= minLenLimit &&
              !hasExtremeRepetitionOrTruncation(safeOrig) &&
              !AI_SLOP_PATTERNS.some((re) => re.test(safeOrig)) &&
              !(filterIptvEnabled && IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(safeOrig))) &&
              !(filterPlatformEnabled && PLATFORM_TERM_PATTERNS.some((r) => r.re.test(safeOrig))) &&
              !effectiveBlockwords.some((bw) => safeOrig.toLowerCase().includes(bw.toLowerCase()));
            if (origClean) {
              m.generated.push({
                id: `${m.id}-orig-0`,
                time: m.centerTime,
                text: safeOrig,
                source: 'original',
                momentId: m.id,
                eventSummary: card.event,
                assertion: card.assertion,
                emotion: card.emotion,
              });
            }
          }
        }

        checkpoint.completedMoments[m.id] = {
          eventCard: m.eventCard,
          generated: m.generated,
          pitfallReasons: m.pitfallReasons,
          rewrittenRounds: m.rewrittenRounds,
        };
      }

      checkpoint.updatedAt = Date.now();
      checkpoint.usage = { ...usage };
      checkpoint.gateStats = { ...gateStats };
      saveCheckpoint(checkpoint);
    }

    // ---- 4.4 Density-Gap AI Replenishment Pass (ensures post-dedup & post-audit output reliably hits targetPerMinute with zero 30s voids) ----
    const countEffectiveGenerated = (): {
      total: number;
      byMinute: Map<number, number>;
      byHalfMinute: Map<number, number>;
    } => {
      const seenNorm = new Set<string>();
      const byMinute = new Map<number, number>();
      const byHalfMinute = new Map<number, number>();
      let total = 0;
      for (const m of moments) {
        const minIdx = Math.max(0, Math.floor(m.centerTime / 60));
        const halfIdx = Math.max(0, Math.floor(m.centerTime / 30));
        for (const g of m.generated) {
          const norm = normalizeForComparison(g.text);
          if (!norm || seenNorm.has(norm)) continue;
          seenNorm.add(norm);
          total += 1;
          byMinute.set(minIdx, (byMinute.get(minIdx) || 0) + 1);
          byHalfMinute.set(halfIdx, (byHalfMinute.get(halfIdx) || 0) + 1);
        }
      }
      return { total, byMinute, byHalfMinute };
    };
    const countCurrentGenerated = () => countEffectiveGenerated().total;

    const topUpGoal =
      cleaningConfig.enableFinalLlmAudit !== false
        ? Math.ceil(effectiveTopUpCap * 1.08)
        : Math.ceil(effectiveTopUpCap * 1.03);

    for (let topUpRound = 1; topUpRound <= 2; topUpRound++) {
      const { total: currentTotal, byMinute: curByMinute, byHalfMinute: curByHalfMinute } =
        countEffectiveGenerated();
      const deficit = topUpGoal - currentTotal;
      if (
        deficit <= Math.max(2, Math.floor(effectiveTopUpCap * 0.015)) ||
        usage.budgetTriggered ||
        consecutiveErrors >= 3
      ) {
        break;
      }

      checkAbort();
      reportProgress(
        4,
        '段 4.4 · 目标密度差额 AI 补足',
        Math.min(93, 89 + topUpRound),
        `当前去重有效产出 ${currentTotal}/${densityCap} 条（目标含终审冗余 ${topUpGoal} 条，差 ${deficit} 条），启动第 ${topUpRound} 轮低谷优先 AI 补足…`
      );

      // Score boost for moments sitting in sparse minutes OR empty 30-second half-minutes so timeline density stays smooth with no blackout gaps
      const minuteNeedBoost = (m: ReactionMoment): number => {
        const minIdx = Math.max(0, Math.floor(m.centerTime / 60));
        const halfIdx = Math.max(0, Math.floor(m.centerTime / 30));
        const curMinCnt = curByMinute.get(minIdx) || 0;
        const curHalfCnt = curByHalfMinute.get(halfIdx) || 0;
        const gapRatio = (effectiveTargetPerMinute - curMinCnt) / Math.max(1, effectiveTargetPerMinute);
        const halfVoidBonus = curHalfCnt === 0 ? 12.0 : curHalfCnt <= 2 ? 4.5 : 0;
        return (gapRatio > 0 ? gapRatio * 8.0 : gapRatio * 2.5) + halfVoidBonus;
      };

      // Prefer unselected moments interleaved across B / A / C with sparse-minute priority (never resurrect Stage 3.5 dropped noise!)
      const rawUnselected = moments.filter(
        (m) => !selectedIdSet.has(m.id) && !aiPreScreenedDroppedIds.has(m.id) && m.generated.length === 0
      );
      const unselB = rawUnselected
        .filter((m) => m.tier === 'B')
        .sort((a, b) => (scoreWithinTier(b) + minuteNeedBoost(b)) - (scoreWithinTier(a) + minuteNeedBoost(a)));
      const unselC = rawUnselected
        .filter((m) => m.tier === 'C')
        .sort((a, b) => (scoreWithinTier(b) + minuteNeedBoost(b)) - (scoreWithinTier(a) + minuteNeedBoost(a)));
      const unselA = rawUnselected
        .filter((m) => m.tier === 'A')
        .sort((a, b) => (scoreWithinTier(b) + minuteNeedBoost(b)) - (scoreWithinTier(a) + minuteNeedBoost(a)));
      const unselectedPool: ReactionMoment[] = [];
      const maxUnselLen = Math.max(unselB.length, unselC.length, unselA.length);
      for (let i = 0; i < maxUnselLen; i++) {
        if (i < unselB.length) unselectedPool.push(unselB[i]);
        if (i < unselA.length) unselectedPool.push(unselA[i]);
        if (i < unselC.length) unselectedPool.push(unselC[i]);
      }

      const useUnselected = unselectedPool.length >= Math.min(4, Math.ceil(deficit / 3));
      const targetBatchCount = Math.min(
        useUnselected ? unselectedPool.length : selectedForAi.length,
        Math.max(6, Math.min(64, Math.ceil((deficit * 1.4) / 2.6)))
      );

      if (useUnselected && targetBatchCount > 0) {
        const picked = unselectedPool.slice(0, targetBatchCount);
        const perMomentWant = Math.max(2, Math.min(5, Math.ceil((deficit * 1.35) / picked.length)));
        const chunks: ReactionMoment[][] = [];
        for (let i = 0; i < picked.length; i += 14) {
          chunks.push(picked.slice(i, i + 14));
        }

        const topUpWorkers = Math.max(1, Math.min(12, Math.max(8, cleaningConfig.concurrency || 10), chunks.length));
        let topUpCursor = 0;
        const runTopUpChunk = async (chunk: ReactionMoment[]) => {
          if (countCurrentGenerated() >= topUpGoal || usage.budgetTriggered || consecutiveErrors >= 3) return;
          checkAbort();
          const payload = JSON.stringify(
            chunk.map((m) => {
              const memes = extractClusterMemes(m.sampleTexts, m.lockedEntities);
              return {
                id: m.id,
                time: formatSeconds(m.centerTime),
                count_needed: Math.min(getMaxQ(m) + 1, perMomentWant + 1),
                allowed_entities: m.lockedEntities,
                ...(memes.length > 0 ? { keep_memes: memes } : {}),
                raw_comments: m.sampleTexts.slice(0, 5),
              };
            })
          );
          try {
            const res = await callWithBackoff(
              [
                { role: 'system', content: INTENT_AND_CREATE_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `作品：《${title}》（单条上限 ${maxLenLimit} 字）\n${showGlossaryHint}${showBackgroundHint}${styleDirective}\n请为以下补充观影事件归纳事件卡并原创生成 count_needed 条弹幕（紧扣讨论焦点，严禁空泛套话，严禁脑补原弹幕未提及的服装/题材/集数词）：\n${payload}`,
                },
              ],
              aiConfig.temperature,
              6144
            );
            const rows = extractJsonArray<Partial<EventCard> & { id?: string; comments?: unknown[] }>(res.content);
            const RAW_QUESTION_RE =
              /[？?]|(?:吗[！!。]?\s*$|怎么回事|怎么会|怎么[了样还又]|为什么|为啥|咋|啥意思|什么意思|干嘛|干啥|凭啥|凭什么|是谁|谁能|谁会|谁敢|谁懂|哪一?集|哪里|哪儿|还是|要不|真的吗|是不是|能不能|行不行|懂不懂|到底|难道|求问|请问)|(?<!不)([\u4e00-\u9fa5])不\1/;
            const allowMemeVerbatim = cleaningConfig.allowMemeVerbatim !== false;
            for (const row of rows) {
              if (!row.id) continue;
              const m = chunk.find((item) => item.id === row.id);
              if (!m) continue;
              selectedIdSet.add(m.id);
              m.tierReason = '密度差额补充 → AI 原创改写';
              const fb = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
              let emotion = VALID_EMOTIONS.includes(row.emotion as EventEmotion)
                ? (row.emotion as EventEmotion)
                : fb.emotion;
              let assertion = VALID_ASSERTIONS.includes(row.assertion as EventAssertion)
                ? (row.assertion as EventAssertion)
                : fb.assertion;
              const rawHasQuestion = m.sampleTexts.some(
                (raw) => RAW_QUESTION_RE.test(raw) && !/(?:不得不|差不多)/.test(raw)
              );
              if (!rawHasQuestion && (assertion === 'question' || emotion === '疑惑')) {
                if (assertion === 'question') {
                  assertion = fb.assertion === 'question' ? 'opinion' : fb.assertion;
                }
                if (emotion === '疑惑') {
                  emotion = fb.emotion === '疑惑' ? '平静' : fb.emotion;
                }
              }
              m.eventCard = {
                event: canonicalFixEntityText(
                  typeof row.event === 'string' && row.event.trim().length >= 4
                    ? row.event.trim().slice(0, 28)
                    : fb.event
                ),
                emotion,
                emotion_strength: Math.max(
                  1,
                  Math.min(5, Math.round(Number(row.emotion_strength) || fb.emotion_strength))
                ),
                target: VALID_TARGETS.includes(row.target as EventTarget)
                  ? (row.target as EventTarget)
                  : fb.target,
                assertion,
                named_entities: m.lockedEntities,
              };
              const evStr = m.eventCard.event || '';
              const cardBlocked =
                NON_PLOT_EVENT_CARD_RE.test(evStr) ||
                (filterIptvEnabled && IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(evStr))) ||
                (filterPlatformEnabled && PLATFORM_TERM_PATTERNS.some((r) => r.re.test(evStr)));
              const explicitEmpty = Array.isArray(row.comments) && row.comments.length === 0;
              if (cardBlocked || explicitEmpty) {
                m.generated = [];
                m.tierReason = cardBlocked
                  ? '非剧情地域报到/打卡类事件 → 已整组过滤'
                  : 'AI 判定为非剧情打卡/无关刷屏 → 已整组过滤';
              } else if (Array.isArray(row.comments)) {
                const beforeLen = m.generated.length;
                const capNow = Math.min(getMaxQ(m), perMomentWant);
                runAuditIntoMoment(
                  m,
                  row.comments.map((c) => String(c || '').trim()).filter(Boolean),
                  `topup${topUpRound}`,
                  capNow
                );
                if (allowMemeVerbatim && m.generated.length > 0) {
                  const rawVerbatimMeme = pickVerbatimMeme(m.sampleTexts, {
                    minLength: minLenLimit,
                    maxLength: maxLenLimit,
                    filterPlatformTerms: filterPlatformEnabled,
                    filterIptvNonCompliant: filterIptvEnabled,
                    customBlockwords: effectiveBlockwords,
                    lockedEntities: m.lockedEntities,
                  });
                  const verbatimMeme = rawVerbatimMeme ? canonicalFixEntityText(rawVerbatimMeme) : null;
                  if (verbatimMeme) {
                    const memeNorm = normalizeForComparison(verbatimMeme);
                    if (!m.generated.some((g) => normalizeForComparison(g.text) === memeNorm)) {
                      if (m.generated.length >= capNow) m.generated.pop();
                      m.generated.unshift({
                        id: `${m.id}-meme-0`,
                        time: Number(m.minTime.toFixed(2)),
                        text: verbatimMeme,
                        source: 'meme',
                        momentId: m.id,
                        eventSummary: m.eventCard.event,
                        assertion: m.eventCard.assertion,
                        emotion: m.eventCard.emotion,
                      });
                    }
                  }
                }
                const added = m.generated.length - beforeLen;
                if (added > 0) {
                  s13ReplenishedGroups += 1;
                  s13ReplenishedCount += added;
                }
              }
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        };
        await Promise.all(
          Array.from({ length: topUpWorkers }, async () => {
            while (true) {
              const cIdx = topUpCursor++;
              if (cIdx >= chunks.length) break;
              await runTopUpChunk(chunks[cIdx]);
            }
          })
        );
      } else if (selectedForAi.length > 0) {
        // Expand existing moments prioritizing sparse minutes & fewest comments first so no single moment floods the screen
        const expandable = [...moments]
          .filter(
            (m) =>
              m.eventCard &&
              !NON_PLOT_EVENT_CARD_RE.test(m.eventCard.event || '') &&
              !(filterIptvEnabled && IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(m.eventCard?.event || ''))) &&
              !(filterPlatformEnabled && PLATFORM_TERM_PATTERNS.some((r) => r.re.test(m.eventCard?.event || ''))) &&
              m.generated.length > 0 &&
              m.generated.length < getMaxQ(m)
          )
          .sort(
            (a, b) =>
              (minuteNeedBoost(b) - a.generated.length * 1.5 + scoreMoment(b) * 0.25) -
              (minuteNeedBoost(a) - b.generated.length * 1.5 + scoreMoment(a) * 0.25)
          )
          .slice(0, Math.min(moments.length, Math.max(6, Math.min(54, Math.ceil((deficit * 1.45) / 2.5)))));

        const perMomentExtra = Math.max(2, Math.min(4, Math.ceil((deficit * 1.35) / Math.max(1, expandable.length))));
        const chunks: ReactionMoment[][] = [];
        for (let i = 0; i < expandable.length; i += 14) {
          chunks.push(expandable.slice(i, i + 14));
        }

        const expandWorkers = Math.max(1, Math.min(12, Math.max(8, cleaningConfig.concurrency || 10), chunks.length));
        let expandCursor = 0;
        const runExpandChunk = async (chunk: ReactionMoment[]) => {
          if (countCurrentGenerated() >= topUpGoal || usage.budgetTriggered || consecutiveErrors >= 3) return;
          checkAbort();
          const payload = JSON.stringify(
            chunk.map((m) => ({
              id: m.id,
              count_needed: Math.min(getMaxQ(m) - m.generated.length + 1, perMomentExtra + 1),
              event_card: m.eventCard,
              allowed_entities: Array.from(
                new Set([...m.lockedEntities, ...(m.eventCard?.named_entities || [])])
              ),
              keep_memes: extractClusterMemes(m.sampleTexts, m.lockedEntities),
              reference_only_do_not_copy: m.sampleTexts.slice(0, 4),
              already_generated_do_not_repeat: m.generated.map((g) => g.text),
            }))
          );
          try {
            const res = await callWithBackoff(
              [
                { role: 'system', content: CREATION_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `作品：《${title}》（单条上限 ${maxLenLimit} 字）\n${showGlossaryHint}${showBackgroundHint}${styleDirective}\n请为以下事件换全新切入角度补充原创弹幕，严禁与 already_generated_do_not_repeat 或 reference_only_do_not_copy 重复，严禁反转主语，严禁脑补原弹幕未提及的服装/画质/题材/集数词：\n${payload}`,
                },
              ],
              Math.min(0.92, (aiConfig.temperature || 0.75) + 0.08),
              4096
            );
            const rows = extractJsonArray<{ id?: string; comments?: unknown[] }>(res.content);
            for (const row of rows) {
              if (!row.id || !Array.isArray(row.comments)) continue;
              const m = chunk.find((item) => item.id === row.id);
              if (!m) continue;
              const beforeLen = m.generated.length;
              runAuditIntoMoment(
                m,
                row.comments.map((c) => String(c || '').trim()).filter(Boolean),
                `angle${topUpRound}`,
                Math.min(getMaxQ(m), beforeLen + perMomentExtra)
              );
              const added = m.generated.length - beforeLen;
              if (added > 0) {
                s13ReplenishedGroups += 1;
                s13ReplenishedCount += added;
              }
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        };
        await Promise.all(
          Array.from({ length: expandWorkers }, async () => {
            while (true) {
              const cIdx = expandCursor++;
              if (cIdx >= chunks.length) break;
              await runExpandChunk(chunks[cIdx]);
            }
          })
        );
      }
    }
  }

  // Clear checkpoint on successful full completion
  clearCleaningCheckpoint(
    title,
    episode,
    items,
    cleaningConfig.genre,
    canUseLlm ? aiConfig.model : 'rules-only'
  );

  // ========================================================
  // Stage 5: Timeline Re-injection, Density Control & IPTV 3-Track Spacing
  // ========================================================
  reportProgress(
    5,
    '段 5 · 时间轴回注与 IPTV 3 轨排布',
    94,
    '正在按目标密度与 IPTV 顶部 3 轨道错峰排布生成 iptv-danmu-raw/v1 成片…'
  );
  checkAbort();

  // Gather all generated comments and apply tier-balanced, per-moment round-robin trimming
  // so B/C-tier event richness is preserved and heavy A-tier events are trimmed first.
  const aComments: CleanedCommentRecord[] = [];
  const bComments: CleanedCommentRecord[] = [];
  const cComments: CleanedCommentRecord[] = [];

  for (const m of moments) {
    // Spread timestamps evenly with a >= 1.25s minimum intra-event spacing so multi-comment moments never machine-gun burst at 0.24s!
    const n = m.generated.length;
    const minRequiredSpan = n <= 1 ? 0 : (n - 1) * 1.25;
    const span = Math.max(minRequiredSpan, m.maxTime - m.minTime);
    m.generated.forEach((rec, idx) => {
      const offset = n <= 1 ? 0 : (span / Math.max(1, n - 1)) * idx;
      const placedTime = Math.min(
        inferredDuration - 0.5,
        Math.max(0, Number((m.minTime + offset).toFixed(3)))
      );
      const normalizedText = canonicalFixEntityText(preCleanStep1Text(rec.text, { stripLikes: true }).text);
      if (!normalizedText || hasExtremeRepetitionOrTruncation(normalizedText)) return;
      if (AI_SLOP_PATTERNS.some((re) => re.test(normalizedText))) return;
      if (
        filterIptvEnabled &&
        IPTV_NONCOMPLIANT_PATTERNS.some((r) =>
          matchesWithPlotSafeExemptions(normalizedText, r.re, activePlotSafeExemptions)
        )
      )
        return;
      if (
        filterPlatformEnabled &&
        PLATFORM_TERM_PATTERNS.some((r) =>
          matchesWithPlotSafeExemptions(normalizedText, r.re, activePlotSafeExemptions)
        )
      )
        return;
      const placed: CleanedCommentRecord = { ...rec, text: normalizedText, time: placedTime };
      if (m.tier === 'A') aComments.push(placed);
      else if (m.tier === 'B') bComments.push(placed);
      else cComments.push(placed);
    });
  }

  // Global cross-episode exact deduplication (strictly 1 per unique text even for memes!) + 18s local semantic dedup + entity-aware prefix throttle
  const episodeTextCounts = new Map<string, number>();
  const episodePrefixCounts = new Map<string, number>();
  const recentKeptWindow: Array<{ time: number; text: string; cSet: Set<string> }> = [];
  const maxPrefixPerEpisode = Math.max(10, Math.min(22, Math.ceil(densityCap / 110)));
  const lockedSortedForPrefix = [...lockedEntities].sort((a, b) => b.length - a.length);
  const extractBodyPrefix4 = (norm: string): string => {
    let body = norm;
    for (const ent of lockedSortedForPrefix) {
      if (body.startsWith(ent) && body.length > ent.length + 2) {
        body = body.slice(ent.length);
        break;
      }
    }
    return Array.from(body).slice(0, 4).join('');
  };
  const dedupEpisodeList = (list: CleanedCommentRecord[]): CleanedCommentRecord[] => {
    const kept: CleanedCommentRecord[] = [];
    for (const rec of list) {
      const norm = normalizeForComparison(rec.text);
      if (!norm) continue;
      const cur = episodeTextCounts.get(norm) || 0;
      // Strict global uniqueness (no duplicate verbatim memes across windows)
      if (cur >= 1) continue;
      // 18-second local sliding-window near-duplicate suppression across adjacent moments
      const recChars = extractContentCharSet(norm);
      let tooCloseNearby = false;
      for (let k = recentKeptWindow.length - 1; k >= 0; k--) {
        const prev = recentKeptWindow[k];
        if (Math.abs(rec.time - prev.time) > 18) continue;
        if (bigramJaccard(rec.text, prev.text) >= 0.48 || charSetJaccard(recChars, prev.cSet) >= 0.58) {
          tooCloseNearby = true;
          break;
        }
      }
      if (tooCloseNearby) continue;
      const pref4 = extractBodyPrefix4(norm);
      if (rec.source !== 'meme' && pref4.length === 4) {
        const pCur = episodePrefixCounts.get(pref4) || 0;
        if (pCur >= maxPrefixPerEpisode) continue;
        episodePrefixCounts.set(pref4, pCur + 1);
      }
      episodeTextCounts.set(norm, cur + 1);
      recentKeptWindow.push({ time: rec.time, text: rec.text, cSet: recChars });
      kept.push(rec);
    }
    return kept;
  };
  const aDeduped = dedupEpisodeList(aComments);
  const bDeduped = dedupEpisodeList(bComments);
  const cDeduped = dedupEpisodeList(cComments);

  const pickUniform = <T,>(arr: T[], limit: number): T[] => {
    if (limit <= 0) return [];
    if (arr.length <= limit) return arr;
    const out: T[] = [];
    const step = arr.length / limit;
    for (let i = 0; i < limit; i++) {
      out.push(arr[Math.min(arr.length - 1, Math.floor(i * step))]);
    }
    return out;
  };

  // Round-robin by moment: keeps 1st comment of every event before 2nd, shaving heavy moments first
  const pickBalancedByMoment = (
    records: CleanedCommentRecord[],
    limit: number
  ): CleanedCommentRecord[] => {
    if (limit <= 0) return [];
    if (records.length <= limit) return records;

    const byMoment = new Map<string, CleanedCommentRecord[]>();
    for (const rec of records) {
      const list = byMoment.get(rec.momentId) || [];
      list.push(rec);
      byMoment.set(rec.momentId, list);
    }

    const groups = Array.from(byMoment.values()).sort(
      (g1, g2) => (g1[0]?.time || 0) - (g2[0]?.time || 0)
    );

    const out: CleanedCommentRecord[] = [];
    let round = 0;
    while (out.length < limit) {
      const roundItems: CleanedCommentRecord[] = [];
      for (const grp of groups) {
        if (round < grp.length) {
          roundItems.push(grp[round]);
        }
      }
      if (roundItems.length === 0) break;
      const need = limit - out.length;
      if (roundItems.length <= need) {
        out.push(...roundItems);
      } else {
        out.push(...pickUniform(roundItems, need));
      }
      round++;
    }
    return out;
  };

  // Minute-aware stratified trimming: shaves overcrowded peak minutes (> 1.45x avg density) first
  // so sparse mid/late minutes keep their comments intact while meeting exact cap.
  const trimStratifiedToCap = (
    aList: CleanedCommentRecord[],
    bList: CleanedCommentRecord[],
    cList: CleanedCommentRecord[],
    cap: number
  ): CleanedCommentRecord[] => {
    const totalAll = aList.length + bList.length + cList.length;
    if (totalAll <= cap) {
      return [...aList, ...bList, ...cList];
    }

    // Step 1: Soft-cap overcrowded minutes when there is enough surplus across the episode
    const softMinuteCap = Math.max(12, Math.ceil((cap / Math.max(1, episodeMinutes)) * 1.45));
    const allTagged = [
      ...aList.map((r) => ({ tier: 'A' as const, rec: r })),
      ...bList.map((r) => ({ tier: 'B' as const, rec: r })),
      ...cList.map((r) => ({ tier: 'C' as const, rec: r })),
    ];
    const byMinuteMap = new Map<number, typeof allTagged>();
    for (const item of allTagged) {
      const minIdx = Math.max(0, Math.floor(item.rec.time / 60));
      const arr = byMinuteMap.get(minIdx) || [];
      arr.push(item);
      byMinuteMap.set(minIdx, arr);
    }
    const smoothedA: CleanedCommentRecord[] = [];
    const smoothedB: CleanedCommentRecord[] = [];
    const smoothedC: CleanedCommentRecord[] = [];
    let excessAvailable = totalAll - cap;

    for (const [, minItems] of byMinuteMap.entries()) {
      let keptItems = minItems;
      if (minItems.length > softMinuteCap && excessAvailable > 0) {
        const shaveCount = Math.min(minItems.length - softMinuteCap, excessAvailable);
        const keepLimit = minItems.length - shaveCount;
        const keptRecs = pickBalancedByMoment(
          minItems.map((x) => x.rec),
          keepLimit
        );
        const keptIdSet = new Set(keptRecs.map((r) => r.id));
        keptItems = minItems.filter((x) => keptIdSet.has(x.rec.id));
        excessAvailable -= minItems.length - keptItems.length;
      }
      for (const x of keptItems) {
        if (x.tier === 'A') smoothedA.push(x.rec);
        else if (x.tier === 'B') smoothedB.push(x.rec);
        else smoothedC.push(x.rec);
      }
    }

    if (smoothedA.length + smoothedB.length + smoothedC.length <= cap) {
      return [...smoothedA, ...smoothedB, ...smoothedC];
    }

    // Step 2: Stratified A/B/C round-robin trim to exact cap
    const stRawA = Math.max(0, Number(cleaningConfig.tierRatioA ?? 50));
    const stRawB = Math.max(0, Number(cleaningConfig.tierRatioB ?? 30));
    const stRawC = Math.max(0, Number(cleaningConfig.tierRatioC ?? 20));
    const stSum = stRawA + stRawB + stRawC || 100;
    let budgetA = Math.min(smoothedA.length, Math.round(cap * (stRawA / stSum)));
    let budgetB = Math.min(smoothedB.length, Math.round(cap * (stRawB / stSum)));
    let budgetC = Math.min(smoothedC.length, Math.max(0, cap - budgetA - budgetB));

    let rem = cap - (budgetA + budgetB + budgetC);
    const tierAllocs: Array<{
      avail: number;
      get: () => number;
      add: (n: number) => void;
    }> = [
      { avail: smoothedA.length, get: () => budgetA, add: (n) => { budgetA += n; } },
      { avail: smoothedB.length, get: () => budgetB, add: (n) => { budgetB += n; } },
      { avail: smoothedC.length, get: () => budgetC, add: (n) => { budgetC += n; } },
    ];
    while (rem > 0) {
      let moved = false;
      for (const t of tierAllocs) {
        if (rem <= 0) break;
        if (t.get() < t.avail) {
          t.add(1);
          rem -= 1;
          moved = true;
        }
      }
      if (!moved) break;
    }

    return [
      ...pickBalancedByMoment(smoothedA, budgetA),
      ...pickBalancedByMoment(smoothedB, budgetB),
      ...pickBalancedByMoment(smoothedC, budgetC),
    ];
  };

  const finalLlmAuditEnabled =
    canUseLlm &&
    cleaningConfig.enableFinalLlmAudit !== false &&
    !usage.budgetTriggered &&
    consecutiveErrors < 3;

  // Keep a +8% buffer before Final LLM Audit plus a reserve pool of any surplus deduped candidates
  const preAuditCap = finalLlmAuditEnabled ? Math.ceil(densityCap * 1.08) : densityCap;
  let combined = trimStratifiedToCap(aDeduped, bDeduped, cDeduped, preAuditCap);
  combined.sort((a, b) => a.time - b.time);

  const primarySelectedIds = new Set(combined.map((r) => r.id));
  const reservePool: CleanedCommentRecord[] = [...aDeduped, ...bDeduped, ...cDeduped]
    .filter((r) => !primarySelectedIds.has(r.id))
    .sort((a, b) => a.time - b.time);

  // ========================================================
  // Stage 4.5 / Step 13.5: Final LLM Compliance & Quality Audit Cleanup
  // ========================================================
  let s135LlmAuditChecked = 0;
  let s135LlmAuditRemoved = 0;
  let s135LlmAuditFixed = 0;
  let s136EditorialPolished = 0;
  let s136EditorialDeduped = 0;
  const deepQualityMode = cleaningConfig.deepAiQualityAudit !== false;

  if (finalLlmAuditEnabled && combined.length > 0) {
    const highFreqCastTerms = Array.from(
      new Set([
        ...lockedEntities.slice(0, 36),
        ...highFreqCandidates
          .filter((c) => c.count >= 3 && !ENTITY_STOPWORDS.has(c.term) && !ENTITY_EXTRA_STOP_RE.test(c.term))
          .slice(0, 20)
          .map((c) => c.term),
      ])
    ).slice(0, 48);
    const auditGlossary =
      highFreqCastTerms.length > 0
        ? `本剧/本集已知角色与高频专名参考（非完整人物表，切勿因配角/昵称/同世界观角色不在表中而误删）：${highFreqCastTerms.join('、')}`
        : '';
    const playbookAuditBlock = formatPlaybookForAudit(activePlaybook);
    const auditContextLines = [
      `作品：《${title}》 ${episode}`,
      strategyAnalysis.preciseGenres && strategyAnalysis.preciseGenres.length > 0
        ? `细分题材：${strategyAnalysis.preciseGenres.join(' / ')}`
        : '',
      verifiedSettingNotes ? `作品设定：${verifiedSettingNotes}` : '',
      showBackgroundBrief ? `核验摘要：${showBackgroundBrief}` : '',
      verifiedEpisodeSynopsis ? `当集简介：${verifiedEpisodeSynopsis}` : '',
      playbookAuditBlock,
      auditGlossary,
    ]
      .filter(Boolean)
      .join('\n');

    const maxLenAudit = Math.max(12, Math.min(60, cleaningConfig.maxTextLength || 26));
    const minLenAudit = Math.max(2, Math.min(10, cleaningConfig.minTextLength || 3));

    // Pass BOTH event card summary (e) AND up to 3 distinct raw samples (o) so multi-angle climax clusters are never falsely killed
    const momentContextMap = new Map(
      moments.map((m) => {
        const distinctSamples = Array.from(
          new Set(
            m.sampleTexts
              .map((s) => stripLikeCountAndNoise(s).trim())
              .filter(Boolean)
          )
        ).slice(0, 3);
        return [
          m.id,
          {
            e: (m.eventCard?.event || '').slice(0, 28),
            o: distinctSamples.join(' / ').slice(0, 72),
          },
        ];
      })
    );

    const runAuditOverList = async (
      targetItems: CleanedCommentRecord[],
      progressPrefix: string,
      passMode: 'compliance' | 'editorial' = 'compliance'
    ): Promise<CleanedCommentRecord[]> => {
      if (targetItems.length === 0) return [];
      const isEditorialPass = passMode === 'editorial';
      const AUDIT_BATCH_SIZE = isEditorialPass ? 40 : deepQualityMode ? 35 : 60;
      const batches: Array<{ startIdx: number; items: CleanedCommentRecord[] }> = [];
      for (let i = 0; i < targetItems.length; i += AUDIT_BATCH_SIZE) {
        batches.push({
          startIdx: i,
          items: targetItems.slice(i, i + AUDIT_BATCH_SIZE),
        });
      }

      const removeSet = new Map<number, string>();
      const fixMap = new Map<number, { text: string; reason: string }>();
      const auditWorkers = Math.max(1, Math.min(12, Math.max(8, cleaningConfig.concurrency || 10), batches.length));
      let auditCursor = 0;
      let auditDoneBatches = 0;

      const runSingleAuditBatch = async (batchObj: {
        startIdx: number;
        items: CleanedCommentRecord[];
      }) => {
        if (usage.budgetTriggered || consecutiveErrors >= 3) return;
        checkAbort();
        const compactList = batchObj.items.map((rec, localIdx) => {
          const ctx = momentContextMap.get(rec.momentId);
          return {
            i: batchObj.startIdx + localIdx,
            t: formatSeconds(rec.time),
            s: rec.source,
            e: ctx?.e || rec.eventSummary || '',
            o: ctx?.o || '',
            m: rec.text,
          };
        });
        if (!isEditorialPass) {
          s135LlmAuditChecked += batchObj.items.length;
        }

        try {
          const res = await callWithBackoff(
            [
              {
                role: 'system',
                content: isEditorialPass
                  ? FINAL_EDITORIAL_POLISH_SYSTEM_PROMPT
                  : FINAL_LLM_AUDIT_SYSTEM_PROMPT,
              },
              {
                role: 'user',
                content: isEditorialPass
                  ? `${auditContextLines}\n\n请对以下 ${compactList.length} 条连续时间轴成片弹幕执行二轮「去AI腔精修 + 邻近同质套话去重 + 漏网兜底」（仅返回需 remove 或 fix 的索引 i）：\n${JSON.stringify(compactList)}`
                  : `${auditContextLines}\n\n请终审以下 ${compactList.length} 条拟上屏弹幕（仅返回需要 remove 剔除或 fix 纠错/去AI腔的索引 i）：\n${JSON.stringify(compactList)}`,
              },
            ],
            isEditorialPass ? 0.25 : deepQualityMode ? 0.05 : 0.1,
            3072,
            auditAiConfig
          );
          const decision = parseFinalLlmAuditResponse(res.content);
          const minValidIdx = batchObj.startIdx;
          const maxValidIdx = batchObj.startIdx + batchObj.items.length - 1;

          for (const rem of decision.remove) {
            if (rem.i >= minValidIdx && rem.i <= maxValidIdx) {
              removeSet.set(
                rem.i,
                rem.r || (isEditorialPass ? '二轮精审判定邻近重复或脱离剧情' : '大模型终审判定不合规或与剧情无关')
              );
            }
          }
          for (const fx of decision.fix) {
            if (fx.i < minValidIdx || fx.i > maxValidIdx || removeSet.has(fx.i)) continue;
            const pre = preCleanStep1Text(fx.m, { stripLikes: true });
            const cleanFixed = canonicalFixEntityText(pre.text);
            const charLen = Array.from(cleanFixed).length;
            const orig = targetItems[fx.i]?.text || '';
            const safeFixed =
              !pre.hasVulgarEmoji &&
              cleanFixed &&
              cleanFixed !== orig &&
              isSafeFinalAuditFix(orig, cleanFixed, fx.r || '', {
                canonicalEntities: lockedEntities,
                typoPairs: activePlaybook?.typoPairs || [],
                allowEditorialPolish: isEditorialPass,
              }) &&
              charLen >= minLenAudit &&
              charLen <= maxLenAudit &&
              !hasExtremeRepetitionOrTruncation(cleanFixed) &&
              !(
                filterIptvEnabled &&
                IPTV_NONCOMPLIANT_PATTERNS.some((r) =>
                  matchesWithPlotSafeExemptions(cleanFixed, r.re, activePlotSafeExemptions)
                )
              ) &&
              !(
                filterPlatformEnabled &&
                PLATFORM_TERM_PATTERNS.some((r) =>
                  matchesWithPlotSafeExemptions(cleanFixed, r.re, activePlotSafeExemptions)
                )
              ) &&
              !AI_SLOP_PATTERNS.some((re) => re.test(cleanFixed));
            if (safeFixed) {
              fixMap.set(fx.i, {
                text: cleanFixed,
                reason: fx.r || '大模型终审修正专名/错别字',
              });
            }
          }
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
        } finally {
          auditDoneBatches++;
          reportProgress(
            5,
            '段 4.5 · 大模型最终审核清理',
            94 + Math.min(3, Math.round((auditDoneBatches / batches.length) * 3)),
            `${progressPrefix}已完成 ${auditDoneBatches}/${batches.length} 批（已剔除 ${s135LlmAuditRemoved + removeSet.size} 条 · 已纠错 ${s135LlmAuditFixed + fixMap.size} 条）…`
          );
        }
      };

      await Promise.all(
        Array.from({ length: auditWorkers }, async () => {
          while (true) {
            const bIdx = auditCursor++;
            if (bIdx >= batches.length) break;
            await runSingleAuditBatch(batches[bIdx]);
          }
        })
      );

      const usedNorms = new Set<string>();
      for (let idx = 0; idx < targetItems.length; idx++) {
        if (!removeSet.has(idx) && !fixMap.has(idx)) {
          usedNorms.add(normalizeForComparison(targetItems[idx].text));
        }
      }

      const survived: CleanedCommentRecord[] = [];
      for (let idx = 0; idx < targetItems.length; idx++) {
        const rec = targetItems[idx];
        const removeReason = removeSet.get(idx);
        if (removeReason) {
          s135LlmAuditRemoved += 1;
          if (isEditorialPass) s136EditorialDeduped += 1;
          pushAuditLog({
            time: rec.time,
            stage: 'stage5_llm_audit',
            category: 'llm_audit_removed',
            originalText: rec.text,
            reason: isEditorialPass ? `终审二轮精审剔除：${removeReason}` : `大模型终审剔除：${removeReason}`,
            momentId: rec.momentId,
          });
          continue;
        }
        const fixEntry = fixMap.get(idx);
        if (fixEntry) {
          const fixedNorm = normalizeForComparison(fixEntry.text);
          // Prevent Final LLM Audit fixes from creating exact duplicate comments across the episode
          if (fixedNorm && usedNorms.has(fixedNorm)) {
            usedNorms.add(normalizeForComparison(rec.text));
            survived.push(rec);
            continue;
          }
          usedNorms.add(fixedNorm);
          s135LlmAuditFixed += 1;
          if (isEditorialPass) s136EditorialPolished += 1;
          pushAuditLog({
            time: rec.time,
            stage: 'stage5_llm_audit',
            category: 'llm_audit_fixed',
            originalText: rec.text,
            cleanedText: fixEntry.text,
            reason: isEditorialPass ? `终审二轮质感精修：${fixEntry.reason}` : `大模型终审纠错：${fixEntry.reason}`,
            momentId: rec.momentId,
          });
          survived.push({ ...rec, text: fixEntry.text });
        } else {
          usedNorms.add(normalizeForComparison(rec.text));
          survived.push(rec);
        }
      }
      return survived;
    };

    reportProgress(
      5,
      '段 4.5 · 大模型最终审核清理',
      94,
      `正在对 ${combined.length} 条拟上屏弹幕执行大模型终审复核（拦截漏网并修正专名错别字）…`
    );
    combined = await runAuditOverList(combined, '终审复核');

    // Post-audit density backfill: if Final LLM Audit brought total below densityCap, pull from reservePool (audited) prioritizing sparse minutes
    if (combined.length < densityCap && reservePool.length > 0 && !usage.budgetTriggered && consecutiveErrors < 3) {
      const gap = densityCap - combined.length;
      const curMinCount = new Map<number, number>();
      const existingTextNorms = new Set(combined.map((r) => normalizeForComparison(r.text)));
      for (const r of combined) {
        const mIdx = Math.max(0, Math.floor(r.time / 60));
        curMinCount.set(mIdx, (curMinCount.get(mIdx) || 0) + 1);
      }
      const prioritizedReserve = reservePool
        .filter((r) => !existingTextNorms.has(normalizeForComparison(r.text)))
        .sort((a, b) => {
          const ca = curMinCount.get(Math.max(0, Math.floor(a.time / 60))) || 0;
          const cb = curMinCount.get(Math.max(0, Math.floor(b.time / 60))) || 0;
          return ca - cb || a.time - b.time;
        })
        .slice(0, Math.ceil(gap * 1.25));

      if (prioritizedReserve.length > 0) {
        const auditedBackfill = await runAuditOverList(prioritizedReserve, '终审后差额回补');
        for (const rec of auditedBackfill) {
          const norm = normalizeForComparison(rec.text);
          if (!norm || existingTextNorms.has(norm)) continue;
          existingTextNorms.add(norm);
          combined.push(rec);
        }
        combined.sort((a, b) => a.time - b.time);
      }
    }

    // Secondary post-audit AI shortfall guard: if combined is STILL below 95% of supply-aware effectiveTopUpCap after reservePool,
    // run 1 fast sparse-minute AI expansion + audit pass while strictly respecting per-moment heat caps and 18s local semantic dedup.
    if (
      combined.length < Math.floor(effectiveTopUpCap * 0.95) &&
      !usage.budgetTriggered &&
      consecutiveErrors < 3
    ) {
      const stillNeed = effectiveTopUpCap - combined.length;
      const curMinMap = new Map<number, number>();
      const survivedByMoment = new Map<string, CleanedCommentRecord[]>();
      const existingNormSet = new Set<string>();
      const postDedupWindow: Array<{ time: number; text: string; cSet: Set<string> }> = [];
      for (const r of combined) {
        const mIdx = Math.max(0, Math.floor(r.time / 60));
        curMinMap.set(mIdx, (curMinMap.get(mIdx) || 0) + 1);
        const list = survivedByMoment.get(r.momentId) || [];
        list.push(r);
        survivedByMoment.set(r.momentId, list);
        const n = normalizeForComparison(r.text);
        if (n) {
          existingNormSet.add(n);
          postDedupWindow.push({ time: r.time, text: r.text, cSet: extractContentCharSet(n) });
        }
      }
      const postExpandPool = moments
        .filter((m) => {
          const existingCnt = (survivedByMoment.get(m.id) || []).length;
          const heatCap = getMomentHeatCap(m, m.tier === 'A' ? 6 : m.tier === 'B' ? 4 : 2);
          return (
            m.eventCard &&
            existingCnt < heatCap &&
            !NON_PLOT_EVENT_CARD_RE.test(m.eventCard.event || '') &&
            !(filterIptvEnabled && IPTV_NONCOMPLIANT_PATTERNS.some((r) => r.re.test(m.eventCard?.event || ''))) &&
            !(filterPlatformEnabled && PLATFORM_TERM_PATTERNS.some((r) => r.re.test(m.eventCard?.event || ''))) &&
            m.sampleTexts.length > 0
          );
        })
        .sort((a, b) => {
          const ma = curMinMap.get(Math.max(0, Math.floor(a.centerTime / 60))) || 0;
          const mb = curMinMap.get(Math.max(0, Math.floor(b.centerTime / 60))) || 0;
          const ca = (survivedByMoment.get(a.id) || []).length;
          const cb = (survivedByMoment.get(b.id) || []).length;
          return ma - mb || ca - cb || b.rawCount - a.rawCount;
        })
        .slice(0, Math.max(8, Math.min(48, Math.ceil((stillNeed * 1.45) / 3))));

      if (postExpandPool.length > 0) {
        reportProgress(
          5,
          '段 4.5 · 终审后密度达标补足',
          96,
          `终审后当前 ${combined.length}/${effectiveTopUpCap} 条（差 ${stillNeed} 条），正在向低谷时段补充原创弹幕…`
        );
        const perNeed = Math.max(1, Math.min(3, Math.ceil((stillNeed * 1.3) / postExpandPool.length)));
        const postChunks: ReactionMoment[][] = [];
        for (let i = 0; i < postExpandPool.length; i += 14) {
          postChunks.push(postExpandPool.slice(i, i + 14));
        }
        const postCandidates: CleanedCommentRecord[] = [];
        const postWorkers = Math.max(1, Math.min(12, Math.max(8, cleaningConfig.concurrency || 10), postChunks.length));
        let postCursor = 0;
        const postCustomBw = Array.from(
          new Set([
            ...(cleaningConfig.customBlockwordsText || '')
              .split(/[,，、;\n\s]+/)
              .map((s) => s.trim())
              .filter(Boolean),
            ...activeEpisodeNoiseTerms,
          ])
        );

        await Promise.all(
          Array.from({ length: postWorkers }, async () => {
            while (true) {
              const cIdx = postCursor++;
              if (cIdx >= postChunks.length || usage.budgetTriggered || consecutiveErrors >= 3) break;
              checkAbort();
              const chunk = postChunks[cIdx];
              const payload = JSON.stringify(
                chunk.map((m) => ({
                  id: m.id,
                  count_needed: perNeed + 1,
                  event_card: m.eventCard,
                  allowed_entities: Array.from(
                    new Set([...m.lockedEntities, ...(m.eventCard?.named_entities || [])])
                  ),
                  keep_memes: extractClusterMemes(m.sampleTexts, m.lockedEntities),
                  reference_only_do_not_copy: m.sampleTexts.slice(0, 4),
                  already_generated_do_not_repeat: (survivedByMoment.get(m.id) || []).map((g) => g.text),
                }))
              );
              try {
                const res = await callWithBackoff(
                  [
                    { role: 'system', content: CREATION_SYSTEM_PROMPT },
                    {
                      role: 'user',
                      content: `${auditContextLines}\n单条上限 ${maxLenAudit} 字\n请为以下事件换全新切入角度补充原创弹幕，严禁与 already_generated_do_not_repeat 或 reference_only_do_not_copy 重复，严禁反转主语，严禁脑补未提及的服装/画质/题材词：\n${payload}`,
                    },
                  ],
                  Math.min(0.9, (aiConfig.temperature || 0.75) + 0.05),
                  4096
                );
                const rows = extractJsonArray<{ id?: string; comments?: unknown[] }>(res.content);
                for (const row of rows) {
                  if (!row.id || !Array.isArray(row.comments)) continue;
                  const m = chunk.find((item) => item.id === row.id);
                  if (!m || !m.eventCard) continue;
                  const existingForMoment = (survivedByMoment.get(m.id) || []).length;
                  const momentHeatCap = getMomentHeatCap(m, m.tier === 'A' ? 6 : m.tier === 'B' ? 4 : 2);
                  const allowedAddHere = Math.min(perNeed, Math.max(0, momentHeatCap - existingForMoment));
                  let addedHere = 0;
                  for (const rawC of row.comments) {
                    if (addedHere >= allowedAddHere) break;
                    const clean = canonicalFixEntityText(preCleanStep1Text(String(rawC || ''), { stripLikes: true }).text);
                    const norm = normalizeForComparison(clean);
                    if (!norm || existingNormSet.has(norm)) continue;
                    const verdict = auditCandidateComment(
                      clean,
                      m.sampleTexts,
                      m.eventCard,
                      m.lockedEntities,
                      lockedEntities,
                      {
                        maxJaccard: cleaningConfig.similarityMaxJaccard || 0.42,
                        minLength: minLenAudit,
                        maxLength: maxLenAudit,
                        filterPlatformTerms: filterPlatformEnabled,
                        filterIptvNonCompliant: filterIptvEnabled,
                        customBlockwords: postCustomBw,
                        preservedMemes: extractClusterMemes(m.sampleTexts, m.lockedEntities),
                        plotSafeExemptions: activePlotSafeExemptions,
                        entityTypoPairs: activePlaybook?.typoPairs || [],
                        entityAliasGroups: activeAliasGroups,
                      }
                    );
                    if (verdict.passed) {
                      const recChars = extractContentCharSet(norm);
                      const minSpan = Math.max((existingForMoment + addedHere + 1) * 1.25, m.maxTime - m.minTime);
                      const placedTime = Math.min(
                        inferredDuration - 0.5,
                        Math.max(0, Number((m.minTime + (existingForMoment + addedHere + 1) * Math.max(1.25, minSpan / Math.max(2, existingForMoment + allowedAddHere + 1))).toFixed(3)))
                      );
                      const tooCloseNearby = postDedupWindow.some(
                        (prev) =>
                          Math.abs(placedTime - prev.time) <= 18 &&
                          (bigramJaccard(clean, prev.text) >= 0.48 ||
                            charSetJaccard(recChars, prev.cSet) >= 0.58)
                      );
                      if (tooCloseNearby) continue;
                      existingNormSet.add(norm);
                      postDedupWindow.push({ time: placedTime, text: clean, cSet: recChars });
                      addedHere += 1;
                      postCandidates.push({
                        id: `${m.id}-post-${addedHere}-${Date.now().toString(36)}`,
                        time: placedTime,
                        text: clean,
                        source: 'ai',
                        momentId: m.id,
                        eventSummary: m.eventCard.event,
                        assertion: m.eventCard.assertion,
                        emotion: m.eventCard.emotion,
                      });
                    }
                  }
                }
              } catch (err) {
                if ((err as Error).name === 'AbortError') throw err;
              }
            }
          })
        );

        if (postCandidates.length > 0) {
          const auditedPost = await runAuditOverList(postCandidates, '低谷回补终审');
          for (const rec of auditedPost) {
            combined.push(rec);
          }
          s13ReplenishedCount += auditedPost.length;
          combined.sort((a, b) => a.time - b.time);
        }
      }
    }

    // Pass 14B: Independent Editorial Polish, De-AI-ification & Local Repetition Audit (when Deep AI Quality Audit is enabled)
    if (
      deepQualityMode &&
      combined.length > 0 &&
      !usage.budgetTriggered &&
      consecutiveErrors < 3
    ) {
      reportProgress(
        5,
        '段 4.6 · 二轮 AI 口感精修与邻近去重',
        97,
        `正在对通过一轮合规终审的 ${combined.length} 条弹幕执行独立二轮精修（去 AI 腔、去邻近同质套话）…`
      );
      combined = await runAuditOverList(combined, '二轮精修', 'editorial');
    }

    // Trim back down to exact densityCap with minute-aware smoothing if buffer remained above cap after Final LLM Audit
    if (combined.length > densityCap) {
      const momentTierMap = new Map(moments.map((m) => [m.id, m.tier]));
      const postA: CleanedCommentRecord[] = [];
      const postB: CleanedCommentRecord[] = [];
      const postC: CleanedCommentRecord[] = [];
      for (const rec of combined) {
        const tier = momentTierMap.get(rec.momentId);
        if (tier === 'A') postA.push(rec);
        else if (tier === 'B') postB.push(rec);
        else postC.push(rec);
      }
      combined = trimStratifiedToCap(postA, postB, postC, densityCap);
      combined.sort((a, b) => a.time - b.time);
    }
  }

  reportProgress(
    5,
    '段 5 · 时间轴回注与 IPTV 3 轨排布',
    98,
    `正在将终审通过的 ${combined.length} 条弹幕按 IPTV 顶部 3 轨道错峰排布生成 iptv-danmu-raw/v1 成片…`
  );

  const finalComments = cleaningConfig.enforceIptv3TrackSpacing
    ? scheduleIptvThreeTrackTimestamps(combined, inferredDuration)
    : combined;

  // Sync each moment's generated list with actual surviving finalComments for exact audit reporting
  const finalByMoment = new Map<string, CleanedCommentRecord[]>();
  for (const rec of finalComments) {
    const list = finalByMoment.get(rec.momentId) || [];
    list.push(rec);
    finalByMoment.set(rec.momentId, list);
  }
  for (const m of moments) {
    const survived = finalByMoment.get(m.id) || [];
    if (m.generated.length > 0 && survived.length === 0) {
      m.tierReason = '阶段 5 目标密度均衡裁减';
    }
    m.generated = survived;
  }

  const sourceBreakdown = {
    ai: finalComments.filter((c) => c.source === 'ai').length,
    meme: finalComments.filter((c) => c.source === 'meme').length,
    template: finalComments.filter((c) => c.source === 'template').length,
    original: finalComments.filter((c) => c.source === 'original').length,
  };

  const outputItems: ParsedDanmuItem[] = finalComments.map((rec, idx) => ({
    id: `clean-${idx + 1}`,
    time: rec.time,
    mode: 1,
    color: 16777215,
    colorHex: '#FFFFFF',
    uid: '0',
    text: rec.text,
  }));

  const iptvSerialized = serializeToIptvRawV1(
    outputItems,
    {
      code: mediaCode,
      title: title || '未命名作品',
      episode: episode || '第1集',
      source: source || (canUseLlm ? `cleaned:${aiConfig.model}` : 'cleaned:rules'),
      animeId,
      episodeId,
      keyword,
      videoDuration: inferredDuration,
    },
    {
      ...iptvConfig,
      maxComments: 0, // Already density-controlled in Stage 5
      normalizePlaceholderFields: true,
      prependCloseHint: iptvConfig.prependCloseHint !== false,
    }
  );

  const totalRejectedGates =
    gateStats.gate1Similarity +
    gateStats.gate2Drift +
    gateStats.gate3Assertion +
    gateStats.gate4AiTone +
    gateStats.gate5EntityOrLen;

  const actualPerMinute = Number(
    (outputItems.length / Math.max(1, inferredDuration / 60)).toFixed(1)
  );

  usage.totalTokens = usage.promptTokens + usage.completionTokens + usage.embeddingTokens;

  if (usage.llmRequests > 0 || usage.embeddingRequests > 0 || usage.totalTokens > 0) {
    recordAiUsageEntry({
      module: 'cleaner',
      title: `${title} ${episode}`.trim(),
      model: usage.modelName || aiConfig.model,
      requests: Math.max(1, usage.llmRequests + usage.embeddingRequests),
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cachedTokens: usage.cachedTokens,
      embeddingTokens: usage.embeddingTokens,
      estimatedCostYuan: usage.estimatedCostYuan,
      note: `成片 ${outputItems.length} 条（LLM ${usage.llmRequests} 次 / 向量 ${usage.embeddingRequests} 次）`,
    });
  }

  const stepStats: Cleaning14StepStats = {
    s01Normalized: stage0InputCount,
    s01PreCleanedSymbols,
    s01LikeStripped,
    s01RepeatStripped,
    s01StickerStripped,
    s02NoiseFiltered: stage1NoiseRemoved,
    s02LikeStripped,
    s02PlatformRemoved,
    s02IptvNonCompliantRemoved,
    s02SpamRemoved,
    s03AfterExactDedup,
    s04AfterNearDedup: stage1DedupedCount,
    s05LockedEntityCount: lockedEntities.length,
    s06EncodedCount: unitEmbeddings ? cleanUnits.length : s08TimeMoments,
    s07SemanticGroups,
    s08TimeMoments,
    s09MergedEvents,
    s095AiPreScreenDropped,
    s10IntentEvents: moments.filter((m) => Boolean(m.eventCard)).length,
    s11AiRawGenerated: s11AiRawGenerated || sourceBreakdown.ai + sourceBreakdown.template,
    s12MachinePassed: gateStats.passed,
    s12MachineRejected: totalRejectedGates,
    s13ReplenishedGroups,
    s13ReplenishedCount,
    s135LlmAuditChecked,
    s135LlmAuditRemoved,
    s135LlmAuditFixed,
    s136EditorialPolished,
    s136EditorialDeduped,
    s14FinalOnScreen: outputItems.length,
  };

  reportProgress(
    5,
    '清洗完成',
    100,
    `已输出 ${outputItems.length} 条符合 iptv-danmu-raw/v1 规范的成片弹幕（总消耗 ${usage.totalTokens.toLocaleString()} Tokens）`
  );

  return {
    runId: `clean-${Date.now()}`,
    createdAt: Date.now(),
    mediaCode: mediaCode?.trim() || undefined,
    title,
    episode,
    elapsedMs: Date.now() - startedAt,
    episodeDurationSec: inferredDuration,
    actualPerMinute,
    strategyAnalysis,
    stepStats,
    entityStats,
    complianceAuditLogs,
    stage0InputCount,
    stage1NoiseRemoved,
    stage1DedupedCount,
    stage2ClusterCount: clusters.length,
    tierACount: tierAMoments.length,
    tierBCount,
    tierCCount,
    lockedEntities,
    moments,
    finalComments,
    sourceBreakdown,
    gateStats,
    usage,
    outputItems,
    outputIptvJson: iptvSerialized.json,
  };
}

// ============================================================
// Event Mapping Table CSV Exporter (for Content / QA Audit)
// ============================================================

function escapeCsvCell(val: string | number): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportEventMappingCsv(report: CleaningRunReport): string {
  const header = [
    '时间点(p[1])',
    '时间格式',
    '成片弹幕(m)',
    '来源类型',
    '瞬间ID',
    '事件卡摘要',
    '情绪',
    '断言类型',
  ];
  const rows = report.finalComments.map((rec) => [
    rec.time.toFixed(3),
    formatSeconds(rec.time),
    rec.text,
    rec.source === 'ai'
      ? 'AI原创'
      : rec.source === 'meme'
        ? '热梗直留'
        : rec.source === 'template'
          ? '原创模板池'
          : '原句保底',
    rec.momentId,
    rec.eventSummary,
    rec.emotion,
    rec.assertion,
  ]);
  return (
    '\uFEFF' +
    [header, ...rows]
      .map((row) => row.map(escapeCsvCell).join(','))
      .join('\r\n')
  );
}
