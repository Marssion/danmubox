import type {
  AnimeSearchItem,
  AppSettings,
  DanmuInspectionPayload,
  EpisodeItem,
  ServerProfile,
} from '../types/danmu';
import {
  fetchCommentById,
  formatProvenanceSource,
  getBangumiDetail,
  matchVideoFile,
  searchAnime,
} from './danmuApi';
import { computeFirst16MbMd5, parseDanmuText } from './danmuFormats';
import { detectItemSource, sortAnimesBySourcePriority } from './storage';
import { analyzeOffsetPattern, diagnoseDurationMismatch, formatDeltaSec } from './timelineAlign';
import type { DurationDiagnosis, OffsetPatternAnalysis } from './timelineAlign';
import type { DurationMatchStatus } from '../types/danmu';
import {
  extractEpisodeNumberFromTitle,
  scoreAnimeTitleMatch,
} from './videoFilenameParser';
import type { ParsedVideoFilename } from './videoFilenameParser';

export interface OnlineSeasonAliasInfo {
  matched: boolean;
  queryTitle: string;
  seasonNumber?: number;
  aliases: string[];
  matchedTitle?: string;
  episodeCount?: number;
  avgEpisodeDurationSec?: number;
  summary?: string;
  sources: string[];
}

export interface SmartAnimeCandidate {
  animeId: number;
  animeTitle: string;
  sourceId: string;
  sourceLabel: string;
  typeDescription?: string;
  episodeCount?: number;
  score: number;
  episodes?: EpisodeItem[];
  probedNetDurationSec?: number;
  probedDeltaSec?: number;
  probedStatus?: DurationMatchStatus;
}

export interface SmartMatchResolution {
  matched: boolean;
  matchedVia: 'search+bangumi' | 'hash-match' | 'none';
  usedKeyword?: string;
  fileHash?: string;
  aliasInfo?: OnlineSeasonAliasInfo;
  aliasNote?: string;
  animeCandidates: SmartAnimeCandidate[];
  selectedAnimeId?: number;
  selectedEpisodeId?: number;
  selectedEpisodeTitle?: string;
  selectedSourceLabel?: string;
  episodes: EpisodeItem[];
  episodeMismatch?: boolean;
  episodeMismatchNote?: string;
  error?: string;
}

export interface DanmuDurationProbeResult {
  payload: DanmuInspectionPayload;
  rawContent: string;
  netDurationSec?: number;
  commentCount: number;
  diagnosis: DurationDiagnosis;
  offsetPattern?: OffsetPatternAnalysis | null;
}

export interface AutoRacePlatformResult {
  switched: boolean;
  probedCount: number;
  bestCandidate: SmartAnimeCandidate;
  bestEpisode: EpisodeItem;
  bestProbe: DanmuDurationProbeResult;
  updatedCandidates: SmartAnimeCandidate[];
  autoRaceNote?: string;
}

/**
 * Query backend /api/media/resolve-season-alias (Baidu Baike / Douban / Wiki / Bing)
 * to discover real season number & cross-platform aliases for IPTV subtitle titles
 * like "哈小浪上学记之童趣时光". Gracefully returns null if offline / file://.
 */
export async function resolveTitleSeasonAlias(
  title: string,
  baseTitle?: string
): Promise<OnlineSeasonAliasInfo | null> {
  if (!title.trim()) return null;
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return null;
  }
  try {
    const res = await fetch('/api/media/resolve-season-alias', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title.trim(), baseTitle: baseTitle?.trim() || undefined }),
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: OnlineSeasonAliasInfo };
    if (data.result && data.result.matched) {
      return data.result;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pick the best matching episode from a bangumi episode list for a target episode number.
 */
export function pickEpisodeByNumber(
  episodes: EpisodeItem[],
  targetEpisodeNumber?: number
): {
  episode: EpisodeItem | null;
  exactMatch: boolean;
  mismatchNote?: string;
} {
  if (!episodes || episodes.length === 0) {
    return {
      episode: null,
      exactMatch: false,
      mismatchNote: '该平台源未返回任何分集列表',
    };
  }

  // Movie or single-episode item with no explicit episode number
  if (targetEpisodeNumber === undefined) {
    return { episode: episodes[0], exactMatch: true };
  }

  // 1. Exact extracted episode number match
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    const num = extractEpisodeNumberFromTitle(ep.episodeTitle, i + 1);
    if (num === targetEpisodeNumber) {
      return { episode: ep, exactMatch: true };
    }
  }

  // 2. Fallback to 1-based positional index if within range
  if (targetEpisodeNumber >= 1 && targetEpisodeNumber <= episodes.length) {
    return {
      episode: episodes[targetEpisodeNumber - 1],
      exactMatch: true,
    };
  }

  return {
    episode: null,
    exactMatch: false,
    mismatchNote: `本地文件为第 ${targetEpisodeNumber} 集，但该平台源仅有 ${episodes.length} 集（集数对不上）`,
  };
}

/**
 * Rank searched anime candidates by title match score first, then user source priority.
 */
function rankAnimeCandidates(
  animes: AnimeSearchItem[],
  parsed: ParsedVideoFilename,
  settings: AppSettings,
  aliasInfo?: OnlineSeasonAliasInfo | null
): SmartAnimeCandidate[] {
  const prioritySorted = sortAnimesBySourcePriority(animes, settings.sourcePriority);
  const priorityRankMap = new Map<number, number>();
  prioritySorted.forEach((a, idx) => priorityRankMap.set(a.animeId, idx));

  const extra = aliasInfo
    ? {
        aliases: aliasInfo.aliases,
        resolvedSeasonNumber: aliasInfo.seasonNumber,
      }
    : undefined;

  const scored: SmartAnimeCandidate[] = animes.map((a) => {
    const detected = detectItemSource(a, settings.sourcePriority);
    const fromMatch = a.animeTitle.match(/from\s+([a-zA-Z0-9_-]+)/i);
    const fallbackLabel = fromMatch
      ? fromMatch[1]
      : a.typeDescription || '聚合源';
    const titleScore = scoreAnimeTitleMatch(a.animeTitle, parsed, extra);
    return {
      animeId: a.animeId,
      animeTitle: a.animeTitle,
      sourceId: detected?.id || (fromMatch ? fromMatch[1].toLowerCase() : 'other'),
      sourceLabel: detected?.label || fallbackLabel,
      typeDescription: a.typeDescription,
      episodeCount: a.episodeCount,
      score: titleScore,
    };
  });

  // Sort by title relevance bucket first (exact/strong match > weak match), then user source priority
  scored.sort((a, b) => {
    const bucketA = a.score >= 115 ? 4 : a.score >= 95 ? 3 : a.score >= 65 ? 2 : a.score >= 35 ? 1 : 0;
    const bucketB = b.score >= 115 ? 4 : b.score >= 95 ? 3 : b.score >= 65 ? 2 : b.score >= 35 ? 1 : 0;
    if (bucketA !== bucketB) return bucketB - bucketA;
    if (Math.abs(a.score - b.score) >= 15) return b.score - a.score;
    return (priorityRankMap.get(a.animeId) ?? 999) - (priorityRankMap.get(b.animeId) ?? 999);
  });

  // Deduplicate by animeId
  const seen = new Set<number>();
  return scored.filter((c) => {
    if (seen.has(c.animeId)) return false;
    seen.add(c.animeId);
    return true;
  });
}

function buildAliasNote(info?: OnlineSeasonAliasInfo | null): string | undefined {
  if (!info || !info.matched) return undefined;
  const parts: string[] = [];
  if (info.seasonNumber) parts.push(`第${info.seasonNumber}季`);
  if (info.aliases.length > 0) parts.push(`又名：${info.aliases.slice(0, 2).join(' / ')}`);
  if (info.episodeCount) parts.push(`共${info.episodeCount}集`);
  if (parts.length === 0) return undefined;
  const src = info.sources.length > 0 ? `（${info.sources.slice(0, 2).join('·')}）` : '';
  return `联网查证：${parts.join(' · ')}${src}`;
}

/**
 * Smart multi-stage video matcher:
 * 1. Search exact cleanTitle first
 * 2. If exact title misses OR has subtitle connector ("之" / "：") without explicit season,
 *    automatically query online encyclopedias/search (/api/media/resolve-season-alias) to discover
 *    real season number & cross-platform aliases!
 * 3. Merge results across keywords + aliases, rank by title/season score + source priority
 * 4. Load episodes and match exact episode number (auto-try next source if episode count mismatches)
 * 5. Fall back to /api/v2/match if search returns nothing
 */
export async function resolveSmartVideoMatch(params: {
  profile: ServerProfile;
  settings: AppSettings;
  parsed: ParsedVideoFilename;
  platformOverride?: string;
  computeHash?: boolean;
  matchMode?: 'hashAndFileName' | 'fileNameOnly';
  file?: File;
  fileSize?: number;
  existingFileHash?: string;
  iptvDurationSec?: number;
  onStage?: (stage: 'hashing' | 'matching' | 'lookup') => void;
}): Promise<SmartMatchResolution> {
  const {
    profile,
    settings,
    parsed,
    platformOverride,
    computeHash,
    matchMode = 'hashAndFileName',
    file,
    fileSize,
    existingFileHash,
    iptvDurationSec,
    onStage,
  } = params;

  const effectivePlatform = platformOverride || parsed.explicitPlatform || undefined;
  let fileHash = existingFileHash;

  onStage?.('matching');

  let usedKeyword = parsed.cleanTitle;
  const collectedAnimes: AnimeSearchItem[] = [];
  const seenAnimeIds = new Set<number>();

  const pushAnimes = (list: AnimeSearchItem[] | undefined) => {
    if (!list) return;
    for (const a of list) {
      if (!seenAnimeIds.has(a.animeId)) {
        seenAnimeIds.add(a.animeId);
        collectedAnimes.push(a);
      }
    }
  };

  const runSearch = async (kw: string, usePlatform: boolean): Promise<AnimeSearchItem[]> => {
    if (!kw.trim()) return [];
    try {
      const queryStr = usePlatform && effectivePlatform ? `${kw} @${effectivePlatform}` : kw;
      const searchRes = await searchAnime(profile, queryStr);
      return searchRes.animes || [];
    } catch {
      return [];
    }
  };

  // Stage 1a: Try exact cleanTitle first
  const exactHits = await runSearch(parsed.cleanTitle, true);
  if (exactHits.length > 0) {
    pushAnimes(exactHits);
    usedKeyword = parsed.cleanTitle;
  }

  // Stage 1b: If exact cleanTitle had 0 hits OR title contains subtitle connector ("之" / "：" / ":") without season,
  // query online alias & season resolver (e.g. "哈小浪上学记之童趣时光" -> season number & aliases!)
  let aliasInfo: OnlineSeasonAliasInfo | null = null;
  const hasSubtitleConnector =
    (parsed.cleanTitle.includes('之') && parsed.cleanTitle.indexOf('之') >= 2) ||
    /[:：\-—]/.test(parsed.cleanTitle);
  const shouldLookupAlias =
    exactHits.length === 0 || (hasSubtitleConnector && !parsed.seasonNumber);

  if (shouldLookupAlias) {
    onStage?.('lookup');
    const baseHint = parsed.searchCandidates.length > 1 ? parsed.searchCandidates[1] : undefined;
    aliasInfo = await resolveTitleSeasonAlias(parsed.cleanTitle, baseHint);
    onStage?.('matching');
  }

  // Build ordered fallback keywords: resolved aliases FIRST, then parsed fallback stems (e.g. "哈小浪上学记")
  const fallbackKeywords: string[] = [];
  const pushKw = (kw?: string) => {
    const clean = (kw || '').trim();
    if (!clean || clean === parsed.cleanTitle) return;
    if (!fallbackKeywords.includes(clean)) fallbackKeywords.push(clean);
  };

  if (aliasInfo?.aliases) {
    for (const alias of aliasInfo.aliases.slice(0, 4)) {
      pushKw(alias);
    }
  }
  for (const cand of parsed.searchCandidates) {
    pushKw(cand);
  }

  // Search fallback keywords if exact missed OR if online lookup revealed a different season/alias
  if (collectedAnimes.length === 0 || (aliasInfo?.seasonNumber && !parsed.seasonNumber)) {
    for (const kw of fallbackKeywords) {
      const hits = await runSearch(kw, true);
      if (hits.length > 0) {
        pushAnimes(hits);
        if (exactHits.length === 0) usedKeyword = kw;
        // If we got season-specific hits from an alias, still gather base hits if < 3 candidates
        if (collectedAnimes.length >= 6) break;
      }
    }
  }

  // If explicit platform returned 0 results across all keywords, retry without platform filter
  if (collectedAnimes.length === 0 && effectivePlatform) {
    const allKws = [parsed.cleanTitle, ...fallbackKeywords];
    for (const kw of allKws) {
      const hits = await runSearch(kw, false);
      if (hits.length > 0) {
        pushAnimes(hits);
        usedKeyword = kw;
        break;
      }
    }
  }

  const rankedCandidates = rankAnimeCandidates(collectedAnimes, parsed, settings, aliasInfo);
  const aliasNote = buildAliasNote(aliasInfo);

  // Stage 2: Resolve bangumi episodes for the best candidate (auto-fallback if episode number out of range)
  if (rankedCandidates.length > 0) {
    let fallbackCandidate: {
      cand: SmartAnimeCandidate;
      episodes: EpisodeItem[];
      mismatchNote?: string;
    } | null = null;

    // Try up to 4 top candidates automatically if earlier candidate lacks the requested episode number
    const maxAutoProbe = Math.min(rankedCandidates.length, 4);
    for (let i = 0; i < maxAutoProbe; i++) {
      const cand = rankedCandidates[i];
      try {
        const { bangumi } = await getBangumiDetail(profile, cand.animeId);
        const episodes = bangumi.episodes || [];
        cand.episodes = episodes;
        cand.episodeCount = episodes.length || cand.episodeCount;

        const picked = pickEpisodeByNumber(episodes, parsed.episodeNumber);
        if (picked.episode && picked.exactMatch) {
          return {
            matched: true,
            matchedVia: 'search+bangumi',
            usedKeyword,
            fileHash,
            aliasInfo: aliasInfo || undefined,
            aliasNote,
            animeCandidates: rankedCandidates,
            selectedAnimeId: cand.animeId,
            selectedEpisodeId: picked.episode.episodeId,
            selectedEpisodeTitle: picked.episode.episodeTitle,
            selectedSourceLabel: cand.sourceLabel,
            episodes,
            episodeMismatch: false,
          };
        }

        if (!fallbackCandidate) {
          fallbackCandidate = {
            cand,
            episodes,
            mismatchNote: picked.mismatchNote,
          };
        }
      } catch {
        // Try next candidate
      }
    }

    // Found the show, but episode number didn't exist on probed sources -> flag version/episode mismatch!
    if (fallbackCandidate) {
      return {
        matched: false,
        matchedVia: 'search+bangumi',
        usedKeyword,
        fileHash,
        aliasInfo: aliasInfo || undefined,
        aliasNote,
        animeCandidates: rankedCandidates,
        selectedAnimeId: fallbackCandidate.cand.animeId,
        selectedSourceLabel: fallbackCandidate.cand.sourceLabel,
        episodes: fallbackCandidate.episodes,
        episodeMismatch: true,
        episodeMismatchNote:
          fallbackCandidate.mismatchNote ||
          `找到作品「${fallbackCandidate.cand.animeTitle}」，但未找到对应第 ${parsed.episodeNumber} 集`,
        error:
          fallbackCandidate.mismatchNote ||
          `找到作品「${fallbackCandidate.cand.animeTitle}」，但集数对不上`,
      };
    }
  }

  // Stage 3: Fallback to /api/v2/match with normalized filename (+ optional 16MB MD5)
  if (file && computeHash && !fileHash && matchMode === 'hashAndFileName') {
    onStage?.('hashing');
    try {
      fileHash = await computeFirst16MbMd5(file);
    } catch {
      // ignore hash failure
    }
    onStage?.('matching');
  }

  const normalizedQueryFile = parsed.episodeNumber
    ? `${parsed.cleanTitle} S${String(parsed.seasonNumber || aliasInfo?.seasonNumber || 1).padStart(2, '0')}E${String(parsed.episodeNumber).padStart(2, '0')}.${parsed.extension || 'mp4'}`
    : `${parsed.cleanTitle}.${parsed.extension || 'mp4'}`;

  const effectiveMatchName = effectivePlatform
    ? `${normalizedQueryFile} @${effectivePlatform}`
    : normalizedQueryFile;

  try {
    const { result } = await matchVideoFile(profile, {
      fileName: effectiveMatchName,
      fileHash: fileHash || undefined,
      fileSize,
      videoDuration: iptvDurationSec,
      matchMode,
    });
    if (result.matches.length > 0) {
      const m0 = result.matches[0];
      const candidates: SmartAnimeCandidate[] = result.matches.map((m) => ({
        animeId: m.animeId,
        animeTitle: m.animeTitle,
        sourceId: 'match',
        sourceLabel: m.typeDescription || '精确匹配',
        typeDescription: m.typeDescription,
        score: 90,
        episodes: [
          {
            episodeId: m.episodeId,
            episodeTitle: m.episodeTitle,
          },
        ],
      }));
      return {
        matched: true,
        matchedVia: 'hash-match',
        usedKeyword: normalizedQueryFile,
        fileHash,
        aliasInfo: aliasInfo || undefined,
        aliasNote,
        animeCandidates: candidates,
        selectedAnimeId: m0.animeId,
        selectedEpisodeId: m0.episodeId,
        selectedEpisodeTitle: m0.episodeTitle,
        selectedSourceLabel: m0.typeDescription || '精确匹配',
        episodes: result.matches.map((m) => ({
          episodeId: m.episodeId,
          episodeTitle: m.episodeTitle,
        })),
        episodeMismatch: false,
      };
    }
  } catch {
    // ignore fallback error
  }

  return {
    matched: false,
    matchedVia: 'none',
    usedKeyword,
    fileHash,
    aliasInfo: aliasInfo || undefined,
    aliasNote,
    animeCandidates: rankedCandidates,
    episodes: [],
    episodeMismatch: true,
    error: `未检索到「${parsed.cleanTitle}」对应的弹幕剧集，请检查片名或退回媒资运营核实`,
  };
}

/**
 * Fetch the matched episode's danmu, determine net broadcast duration, run duration diagnosis,
 * and analyze tail-only vs head-offset danmu patterns.
 */
export async function probeEpisodeDanmuAndDiagnose(params: {
  profile: ServerProfile;
  settings: AppSettings;
  animeId?: number;
  animeTitle: string;
  episodeId: number;
  episodeTitle: string;
  sourceLabel?: string;
  keyword: string;
  stem: string;
  iptvDurationSec?: number;
}): Promise<DanmuDurationProbeResult> {
  const {
    profile,
    settings,
    animeId,
    animeTitle,
    episodeId,
    episodeTitle,
    sourceLabel,
    keyword,
    stem,
    iptvDurationSec,
  } = params;

  const res = await fetchCommentById(profile, episodeId, {
    format: 'iptv-raw-v1',
    duration: true,
    assConfig: settings.assConfig,
    iptvConfig: { ...settings.iptvConfig, prependCloseHint: false },
    iptvMeta: {
      title: animeTitle,
      episode: episodeTitle,
      stem,
      animeId,
      episodeId,
      keyword,
      source: formatProvenanceSource(profile, sourceLabel),
    },
    title: animeTitle,
  });

  const rawText = res.rawText || (typeof res.content === 'string' ? res.content : '');
  const parsed = parseDanmuText(rawText);

  let maxDanmuTime: number | undefined;
  if (parsed.items.length > 0) {
    let maxT = 0;
    for (const it of parsed.items) {
      if (it.time > maxT) maxT = it.time;
    }
    if (maxT > 0) maxDanmuTime = Math.round(maxT);
  }

  const netDurationSec =
    typeof res.videoDuration === 'number' && res.videoDuration > 0
      ? Math.round(res.videoDuration)
      : typeof parsed.videoDuration === 'number' && parsed.videoDuration > 0
        ? Math.round(parsed.videoDuration)
        : maxDanmuTime;

  const diagnosis = diagnoseDurationMismatch({
    netDurationSec,
    iptvDurationSec,
  });

  const offsetPattern =
    diagnosis.status === 'diff'
      ? analyzeOffsetPattern({
          items: parsed.items,
          iptvDurationSec,
          netDurationSec,
        })
      : null;

  const payload: DanmuInspectionPayload = {
    title: animeTitle,
    subtitle: episodeTitle,
    sourceLabel: formatProvenanceSource(profile, sourceLabel),
    animeId,
    commentId: episodeId,
    keyword,
    videoDuration: netDurationSec,
    iptvDurationSec,
    rawText,
    rawFormat: 'iptv-raw-v1',
    items: parsed.items,
    iptvMeta: parsed.iptvMeta,
  };

  return {
    payload,
    rawContent: rawText,
    netDurationSec,
    commentCount: parsed.items.length,
    diagnosis,
    offsetPattern,
  };
}

/**
 * Multi-Platform Auto-Race:
 * When the first matched platform has |ΔT| > 5s and alternative platform sources exist,
 * automatically probe up to `maxExtraProbes` relevant sources and switch to the source
 * with the smallest |ΔT| (stopping early as soon as a source hits |ΔT| <= 5s!).
 */
export async function autoRaceBestPlatformSource(params: {
  profile: ServerProfile;
  settings: AppSettings;
  parsed: ParsedVideoFilename;
  stem: string;
  keyword: string;
  iptvDurationSec?: number;
  animeCandidates: SmartAnimeCandidate[];
  initialCandidate: SmartAnimeCandidate;
  initialEpisode: EpisodeItem;
  initialProbe: DanmuDurationProbeResult;
  maxExtraProbes?: number;
}): Promise<AutoRacePlatformResult> {
  const {
    profile,
    settings,
    parsed,
    stem,
    keyword,
    iptvDurationSec,
    animeCandidates,
    initialCandidate,
    initialEpisode,
    initialProbe,
    maxExtraProbes = 3,
  } = params;

  const updatedCandidates = animeCandidates.map((c) =>
    c.animeId === initialCandidate.animeId
      ? {
          ...c,
          probedNetDurationSec: initialProbe.netDurationSec,
          probedDeltaSec: initialProbe.diagnosis.deltaSec,
          probedStatus: initialProbe.diagnosis.status,
        }
      : { ...c }
  );

  const initialCandUpdated =
    updatedCandidates.find((c) => c.animeId === initialCandidate.animeId) || initialCandidate;

  // Already within 5s tolerance or missing IPTV duration -> no race needed
  if (
    !iptvDurationSec ||
    iptvDurationSec <= 0 ||
    initialProbe.diagnosis.status === 'ok' ||
    updatedCandidates.length <= 1
  ) {
    return {
      switched: false,
      probedCount: 1,
      bestCandidate: initialCandUpdated,
      bestEpisode: initialEpisode,
      bestProbe: initialProbe,
      updatedCandidates,
    };
  }

  let bestCandidate = initialCandUpdated;
  let bestEpisode = initialEpisode;
  let bestProbe = initialProbe;
  let bestAbsDelta = initialProbe.diagnosis.absDeltaSec ?? Number.POSITIVE_INFINITY;
  let probedCount = 1;

  // Pick up to maxExtraProbes other relevant candidates (score >= 30)
  const challengers = updatedCandidates
    .filter((c) => c.animeId !== initialCandidate.animeId && c.score >= 30)
    .slice(0, maxExtraProbes);

  for (const cand of challengers) {
    try {
      let eps = cand.episodes;
      if (!eps || eps.length === 0) {
        const { bangumi } = await getBangumiDetail(profile, cand.animeId);
        eps = bangumi.episodes || [];
        cand.episodes = eps;
        cand.episodeCount = eps.length || cand.episodeCount;
      }
      const picked = pickEpisodeByNumber(eps, parsed.episodeNumber);
      if (!picked.episode || !picked.exactMatch) continue;

      const probe = await probeEpisodeDanmuAndDiagnose({
        profile,
        settings,
        animeId: cand.animeId,
        animeTitle: cand.animeTitle,
        episodeId: picked.episode.episodeId,
        episodeTitle: picked.episode.episodeTitle,
        sourceLabel: cand.sourceLabel,
        keyword,
        stem,
        iptvDurationSec,
      });
      probedCount += 1;

      cand.probedNetDurationSec = probe.netDurationSec;
      cand.probedDeltaSec = probe.diagnosis.deltaSec;
      cand.probedStatus = probe.diagnosis.status;

      const candAbs = probe.diagnosis.absDeltaSec ?? Number.POSITIVE_INFINITY;
      // Require meaningful improvement (>= 3s closer, or reaching 'ok' when previous wasn't 'ok')
      const isClearlyBetter =
        (probe.diagnosis.status === 'ok' && bestProbe.diagnosis.status !== 'ok') ||
        (candAbs + 3 < bestAbsDelta && probe.commentCount > 0);

      if (isClearlyBetter) {
        bestCandidate = cand;
        bestEpisode = picked.episode;
        bestProbe = probe;
        bestAbsDelta = candAbs;
      }

      if (bestProbe.diagnosis.status === 'ok') {
        break;
      }
    } catch {
      // Skip failing platform source
    }
  }

  const switched = bestCandidate.animeId !== initialCandidate.animeId;
  let autoRaceNote: string | undefined;
  if (switched) {
    const oldDeltaStr =
      initialProbe.diagnosis.deltaSec !== undefined
        ? formatDeltaSec(initialProbe.diagnosis.deltaSec)
        : '未知';
    const newDeltaStr =
      bestProbe.diagnosis.deltaSec !== undefined
        ? formatDeltaSec(bestProbe.diagnosis.deltaSec)
        : '未知';
    autoRaceNote = `多源赛马已自动切换至「${bestCandidate.sourceLabel}」（ΔT 从 ${oldDeltaStr} 优化为 ${newDeltaStr}，共探测 ${probedCount} 个源）`;
  } else if (probedCount > 1) {
    autoRaceNote = `已自动探测 ${probedCount} 个平台源，当前「${bestCandidate.sourceLabel}」时长最接近`;
  }

  return {
    switched,
    probedCount,
    bestCandidate,
    bestEpisode,
    bestProbe,
    updatedCandidates,
    autoRaceNote,
  };
}
