export type DanmuFormatId =
  | 'iptv-raw-v1'
  | 'xml'
  | 'json'
  | 'ass'
  | 'bili.xml'
  | 'ddplay.json'
  | 'dplayer.json'
  | 'artplayer.json'
  | 'baha.json'
  | 'danuni.json'
  | 'danuni.binpb'
  | 'vod.json';

export interface DanmuFormatOption {
  id: DanmuFormatId;
  label: string;
  extension: string;
  mimeType: string;
  description: string;
  apiFormatParam: string; // format sent to danmu_api ?format=
  clientConverted?: boolean;
  isBinary?: boolean;
}

export interface ServerProfile {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  adminToken?: string;
}

export interface SourcePriorityItem {
  id: string; // e.g. 'tencent', 'iqiyi', 'bilibili', 'youku', ...
  label: string; // e.g. '腾讯视频'
  tag: string; // e.g. '@tencent'
  aliases: string[]; // keywords matched in source/title/typeDescription
  enabled: boolean;
}

export type SourcePriorityMode = 'rank' | 'sequential';

export interface AssExportConfig {
  resolutionX: number;
  resolutionY: number;
  fontName: string;
  fontSize: number;
  opacity: number; // 0.1 - 1.0
  scrollDuration: number; // seconds
  staticDuration: number; // seconds
  outline: number;
  displayAreaRatio: number; // 0.25 - 1.0 (top percentage of screen)
}

export interface IptvExportConfig {
  maxComments: number; // 0 = unlimited, e.g. 2000 or 3000 for uniform sampling
  timeDecimals: 2 | 3; // 3 = millisecond precision (12.500), 2 = centisecond (1395.60)
  normalizePlaceholderFields: boolean; // true => p[2..8] fixed to 1,25,16777215,0,0,0,0
  includeProvenance: boolean; // true => include stem, source, episode_id, anime_id, keyword, fetched_at, downloaded, saved, sampled
  maxTextLength: number; // strictly <= 100
  prependCloseHint?: boolean; // default true on final cleaned export: prepend close-hint comment if absent
}

export interface IptvRawMeta {
  format: string;
  code?: string;
  review_status?: string;
  reviewed?: boolean;
  reviewed_at?: string;
  title: string;
  episode: string;
  stem?: string;
  source?: string;
  episode_id?: number;
  anime_id?: number;
  keyword?: string;
  fetched_at?: string;
  downloaded?: number;
  saved?: number;
  sampled?: boolean;
}

export type AiProviderPreset =
  | 'teleai'
  | 'ollama'
  | 'lmstudio'
  | 'deepseek'
  | 'qwen'
  | 'doubao'
  | 'openai'
  | 'custom';

export interface AiModelConfig {
  mode: 'local' | 'api' | 'rules-only';
  preset: AiProviderPreset;
  baseUrl: string;
  apiKey: string; // Optional; leave empty for keyless local Ollama/LM Studio or server-side .env AI_LLM_API_KEY
  model: string;
  auditModel?: string; // Optional stronger model for episode dossier drafting, entity glossary & final LLM audit (empty = reuse main model)
  auditBaseUrl?: string; // Optional override Base URL for audit/dossier model (empty = reuse main baseUrl)
  auditApiKey?: string; // Optional override API Key for audit/dossier model (empty = reuse main apiKey)
  useEmbedding: boolean;
  embeddingBaseUrl: string;
  embeddingApiKey: string;
  embeddingModel: string;
  temperature: number;
  inputPricePer1M: number; // RMB per 1M input tokens
  outputPricePer1M: number; // RMB per 1M output tokens
  cachedInputPricePer1M: number; // RMB per 1M cached input tokens
  budgetLimitYuan: number; // Single-episode hard budget cap (default 3.0)
}

export type CleaningGenre = 'anime' | 'costume' | 'modern';
export type CleaningGenreSelection = 'auto' | CleaningGenre;

export interface CleaningConfig {
  autoDetectStrategy: boolean; // Default true: AI decides genre, entities & window
  genre: CleaningGenreSelection;
  targetPerMinute: number; // Default 70 comments/min (always user-specified)
  batchSize: number; // Default 8 events/request
  concurrency: number; // Adaptive initial concurrency (1-16)
  allowOriginalFallback: boolean; // Opt-in for IPTV copyright strictness
  allowMemeVerbatim?: boolean; // Default true: preserve 1 compliance-checked iconic meme/catchphrase verbatim
  enforceIptv3TrackSpacing: boolean; // Spread timestamps to match IPTV top 3 tracks
  enableFeedbackRewrite: boolean; // Gate 1/2/3 pitfall-list rewrite loop
  enableFinalLlmAudit?: boolean; // Default true: final LLM compliance & quality audit pass before timeline output
  deepAiQualityAudit?: boolean; // Default true: Stage 3.5 AI semantic cluster pre-screening + Stage 14 dual-pass audit (compliance + editorial polish)
  autoDraftEpisodeDossier?: boolean; // Default true: auto-run AI episode synopsis/keywords/genre extraction on import
  customGenreTags?: string[]; // Persisted custom & AI-discovered precise genre tags
  customEntitiesText: string; // Optional manual character/item whitelist additions
  // Intuitive user-tunable cleaning logic details
  stripLikeCounts: boolean; // Strip trailing/embedded like counters
  filterPlatformTerms: boolean; // Remove B站/腾/爱/优/芒 platform terms
  filterIptvNonCompliant: boolean; // Remove profanity/ads/non-TV controls
  customBlockwordsText: string; // Extra custom blockwords (comma/space separated)
  similarityMaxJaccard: number; // Gate 1 max bigram Jaccard (0.25 - 0.70, default 0.42)
  minTextLength: number; // Min characters per generated comment (2 - 10, default 3)
  maxTextLength: number; // Max characters per generated comment (12 - 60, default 26)
  windowSecOverride: number; // 0 = AI/genre auto; 10-40 = manual sliding window seconds
  customStylePrompt: string; // Optional extra style guidance appended to AI prompt
  // Event richness, per-event caps & stratified retention tuning
  perEventMaxA: number; // 0 = auto-scale with targetPerMinute; >0 = manual A-tier max per event
  perEventMaxB: number; // 0 = auto-scale with targetPerMinute; >0 = manual B-tier max per event
  perEventMaxC: number; // 0 = auto-scale with targetPerMinute; >0 = manual C-tier max per event
  eventCropPercent: number; // 0 = auto-adapt to target density; 10-85 = manual % of raw events to crop
  tierRatioA: number; // Stratified A-tier share weight (default 50)
  tierRatioB: number; // Stratified B-tier share weight (default 30)
  tierRatioC: number; // Stratified C-tier share weight (default 20)
  tierAMinCount: number; // 0 = auto (>=4); 2-12 = min raw comments to classify a cluster as A-tier
}

export interface AppSettings {
  defaultFormat: DanmuFormatId;
  filenameTemplate: string; // e.g. "{anime} - {episode}"
  includeDurationParam: boolean;
  batchAsZip: boolean;
  zipSubfolders: boolean;
  sourcePriority: SourcePriorityItem[];
  sourcePriorityMode: SourcePriorityMode;
  batchConcurrency: number;
  batchDownloadParallel: boolean;
  batchDownloadConcurrency: number;
  batchCleanParallel: boolean;
  batchCleanConcurrency: number;
  theme: 'light' | 'dark';
  /** Custom sidebar navigation item ordering */
  navOrder?: ActiveTab[];
  /** Sidebar navigation items hidden by user */
  hiddenNavIds?: ActiveTab[];
  assConfig: AssExportConfig;
  iptvConfig: IptvExportConfig;
  aiConfig: AiModelConfig;
  cleaningConfig: CleaningConfig;
}

// --- huangxd-/danmu_api Response Models ---

export interface AnimeSearchItem {
  animeId: number;
  animeTitle: string;
  type?: string;
  typeDescription?: string;
  imageUrl?: string;
  startDate?: string;
  airDate?: string;
  episodeCount?: number;
  rating?: number;
  isFavorited?: boolean;
  summary?: string;
  source?: string;
}

export interface EpisodeItem {
  episodeId: number;
  episodeTitle: string;
  episodeNumber?: string | number;
  airDate?: string;
}

export interface EpisodeSearchAnime extends AnimeSearchItem {
  episodes: EpisodeItem[];
}

export interface BangumiDetail {
  animeId: number;
  animeTitle: string;
  type?: string;
  typeDescription?: string;
  imageUrl?: string;
  summary?: string;
  airDate?: string;
  rating?: number;
  episodes: EpisodeItem[];
  source?: string;
}

export interface MatchResultItem {
  episodeId: number;
  animeId: number;
  animeTitle: string;
  episodeTitle: string;
  type?: string;
  typeDescription?: string;
  shift?: number;
}

export interface MatchResponse {
  isMatched?: boolean;
  matches: MatchResultItem[];
  errorCode?: number;
  success?: boolean;
  errorMessage?: string;
}

export interface RawDanmuComment {
  cid?: number | string;
  p?: string; // "time,mode,color,uid"
  m?: string;
}

export interface SegmentItem {
  type?: string;
  segment_start?: number;
  segment_end?: number;
  url?: string;
  [key: string]: unknown;
}

export interface ParsedDanmuItem {
  id: string;
  time: number; // seconds
  mode: number; // 1=scroll, 4=bottom, 5=top, others=special
  color: number; // decimal RGB
  colorHex: string;
  uid: string;
  text: string;
}

export type DurationMatchStatus = 'unknown' | 'ok' | 'diff' | 'version_mismatch';

export interface TimelineAlignSegment {
  id: string;
  type: 'cut' | 'insert';
  /** Start time in original net-broadcast timeline (seconds) */
  startSec: number;
  /** End time in original net-broadcast timeline (seconds); for insert, endSec - startSec is the inserted duration */
  endSec: number;
  note?: string;
}

export interface TimelineAlignConfig {
  enabled: boolean;
  /** IPTV baseline runtime (seconds) */
  iptvDurationSec?: number;
  /** Global head offset in seconds (+ shifts later, - shifts earlier) */
  headOffsetSec: number;
  /** Automatically trim comments past iptvDurationSec after alignment */
  tailTrimToIptv: boolean;
  /** Mid-episode cut or insert segments specified in original net-broadcast timeline */
  segments: TimelineAlignSegment[];
}

export interface TimelineAlignSummary {
  inputCount: number;
  outputCount: number;
  droppedHead: number;
  droppedCut: number;
  droppedTail: number;
  headOffsetSec: number;
  segmentCount: number;
  maxAlignedTime: number;
  effectiveDurationSec: number;
  iptvDurationSec?: number;
  netDurationSec?: number;
}

export interface DanmuInspectionPayload {
  title: string;
  subtitle?: string;
  sourceLabel?: string;
  animeId?: number;
  commentId?: number;
  keyword?: string;
  videoDuration?: number;
  /** IPTV baseline runtime (seconds) from Excel manifest or manual entry */
  iptvDurationSec?: number;
  /** Optional pre-cleaning timeline alignment config */
  alignConfig?: TimelineAlignConfig;
  /** Summary of applied pre-cleaning timeline alignment */
  alignSummary?: TimelineAlignSummary;
  rawText: string;
  rawFormat: DanmuFormatId;
  items: ParsedDanmuItem[];
  iptvMeta?: IptvRawMeta;
  /** Optional local video file carried from Version Diff / Match into Cleaner & Preview */
  localVideoFile?: File;
  localVideoFileName?: string;
}

export interface FavoriteItem {
  keyword: string;
  title?: string;
  animeCount?: number;
  episodeCount?: number;
  updatedAt?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface LocalDanmuResource {
  resourceKey: string;
  title?: string;
  year?: string | number;
  type?: string;
  season?: number | string;
  episode?: number | string;
  fileName?: string;
  format?: string;
  commentCount?: number;
  updatedAt?: string;
  createdAt?: string;
  groupKey?: string;
  [key: string]: unknown;
}

export interface DownloadTaskItem {
  id: string;
  title: string;
  fileName: string;
  format: DanmuFormatId;
  status: 'pending' | 'downloading' | 'done' | 'error';
  count?: number;
  sizeBytes?: number;
  error?: string;
  createdAt: number;
}

export interface BatchCandidateAnime {
  animeId: number;
  animeTitle: string;
  sourceHint: string;
  episodeCount: number;
  episodes?: EpisodeItem[];
}

export interface BatchEpisodeItem extends EpisodeItem {
  /** IPTV media asset code bound to this episode (populated from Excel manifest) */
  mediaCode?: string;
  /** IPTV baseline duration in seconds (from Excel manifest or manual input) */
  iptvDurationSec?: number;
  /** Net-broadcast duration in seconds (from API videoDuration or last danmaku timestamp) */
  netDurationSec?: number;
  /** Duration comparison status between IPTV baseline and net-broadcast runtime */
  durationStatus?: DurationMatchStatus;
  /** Duration difference in seconds: iptvDurationSec - netDurationSec */
  durationDeltaSec?: number;
  /** Optional per-episode source override: candidate animeId */
  overrideAnimeId?: number;
  /** Optional per-episode source override: candidate animeTitle */
  overrideAnimeTitle?: string;
  /** Optional per-episode source override: platform/source label */
  overrideSourceHint?: string;
  /** Optional per-episode source override: exact episodeId on overridden platform */
  overrideEpisodeId?: number;
  /** Optional per-episode source override: episodeTitle on overridden platform */
  overrideEpisodeTitle?: string;
  /** Per-episode download checkpoint state */
  downloadStatus?: 'pending' | 'downloading' | 'done' | 'error';
  downloadCount?: number;
  downloadFileName?: string;
  downloadError?: string;
}

export interface BatchMediaEntry {
  id: string;
  rawInput: string;
  queryTitle: string;
  /** Series-level or single-row IPTV code from Excel manifest */
  mediaCode?: string;
  /** Per-episode IPTV code map (1-based episode number -> code) for merged multi-row Excel manifests */
  episodeCodeMap?: Record<number, string>;
  /** Series-level or single-row IPTV baseline duration in seconds */
  iptvDurationSec?: number;
  /** Per-episode IPTV baseline duration map (1-based episode number -> seconds) */
  episodeDurationMap?: Record<number, number>;
  /** Expected episode count when merging multiple single-episode Excel rows by title */
  expectedEpisodeCount?: number;
  /** True when imported from an IPTV Excel manifest so exported IPTV JSON populates the code header */
  fromExcel?: boolean;
  mode: 'search' | 'match' | 'url';
  episodeFilter: string; // e.g. "" (all), "1-12", "1,3,5", "5"
  explicitSource?: string; // e.g. "tencent" if user wrote "@tencent"
  selected: boolean;
  status: 'idle' | 'resolving' | 'resolved' | 'downloading' | 'done' | 'error';
  matchedSource?: string;
  candidates: BatchCandidateAnime[];
  selectedCandidateId?: number;
  resolvedEpisodes: BatchEpisodeItem[];
  downloadedCount: number;
  totalToDownload: number;
  error?: string;
  /** Direct URL mode checkpoint */
  urlDownloadStatus?: 'pending' | 'downloading' | 'done' | 'error';
  urlDownloadFileName?: string;
}

export type EventEmotion =
  | '开心'
  | '惊讶'
  | '感动'
  | '愤怒'
  | '吐槽'
  | '紧张'
  | '期待'
  | '喜爱'
  | '疑惑'
  | '悲伤'
  | '平静';

export type EventTarget =
  | '剧情'
  | '角色'
  | '演员'
  | '画面'
  | '音乐'
  | '台词'
  | '其他';

export type EventAssertion =
  | 'fact'
  | 'question'
  | 'guess'
  | 'reaction'
  | 'opinion'
  | 'sarcasm'
  | 'emotion';

export interface EventCard {
  event: string; // 8-16 chars concrete object + action
  emotion: EventEmotion;
  emotion_strength: number; // 1-5
  target: EventTarget;
  assertion: EventAssertion;
  named_entities: string[];
}

export interface CleanedCommentRecord {
  id: string;
  time: number;
  text: string;
  source: 'ai' | 'template' | 'original' | 'meme';
  momentId: string;
  eventSummary: string;
  assertion: EventAssertion;
  emotion: EventEmotion;
}

export interface ReactionMoment {
  id: string;
  centerTime: number;
  minTime: number;
  maxTime: number;
  rawCount: number;
  tier: 'A' | 'B' | 'C';
  tierReason: string;
  representativeText: string;
  sampleTexts: string[];
  lockedEntities: string[];
  eventCard?: EventCard;
  pitfallReasons: string[];
  rewrittenRounds: number;
  generated: CleanedCommentRecord[];
}

export interface CleaningGateStats {
  passed: number;
  gate1Similarity: number;
  gate2Drift: number;
  gate3Assertion: number;
  gate4AiTone: number;
  gate5EntityOrLen: number;
  feedbackRewrites: number;
}

export interface MediaLookupProfile {
  matched: boolean;
  queryTitle: string;
  matchedTitle: string;
  originalTitle?: string;
  year?: string;
  mediaType?: 'tv' | 'movie' | 'anime' | 'unknown';
  countries: string[];
  genres: string[];
  directors: string[];
  actors: string[];
  episodesCount?: number;
  synopsis: string;
  wikiExtract?: string;
  cardSubtitle?: string;
  // Episode-level & editable verification fields
  episodeNumber?: number;
  episodeTitle?: string;
  episodeSynopsis?: string;
  settingNotes?: string;
  keywords?: string[];
  userVerified?: boolean;
  sources: string[];
  fetchedAt: number;
}

export interface EpisodePromptPlaybook {
  /** Tailored tone & style guidance for this show/episode */
  toneGuidance: string;
  /** Per-show homophone / typo correction pairs discovered by AI */
  typoPairs: Array<{ wrong: string; right: string }>;
  /** Plot-safe terms exempted from generic non-redline filters for this show */
  plotSafeExemptions: string[];
  /** Show-specific puns, memes, or shared-universe crossover notes */
  memeAndCrossoverNotes: string;
  /** Per-show non-plot spam/sponsor/activity/off-topic recurring terms auto-discovered by AI (applied only to this episode) */
  episodeNoiseTerms?: string[];
  /** Per-show character/entity equivalence alias groups (e.g. [["赵无极","赵老师","老赵"]]) */
  aliasGroups?: string[][];
}

export interface VerifiedMediaContext {
  profile: MediaLookupProfile;
  genreOverride: CleaningGenreSelection; // 'auto' | 'anime' | 'costume' | 'modern'
  settingNotes: string;
  synopsis: string;
  episodeTitle: string;
  episodeSynopsis: string;
  actors: string[];
  keywords: string[];
  promptPlaybook?: EpisodePromptPlaybook;
  userModified: boolean;
  aiDrafted?: boolean;
  aiAddedGenreTags?: string[];
  aiDraftUsage?: {
    model: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
    estimatedCostYuan: number;
  };
}

export interface AiStrategyAnalysis {
  resolvedGenre: CleaningGenre;
  preciseGenres?: string[];
  genreReason: string;
  recommendedDensity: number;
  windowSec: number;
  aiEntities: string[];
  showGlossaryEntities?: string[];
  rejectedCandidates?: string[];
  mediaProfile?: MediaLookupProfile;
  showBackgroundBrief?: string;
  episodeSynopsis?: string;
  verifiedKeywords?: string[];
  promptPlaybook?: EpisodePromptPlaybook;
  decidedBy: 'llm' | 'rules';
}

export interface CleaningUsageStats {
  modelName: string;
  llmRequests: number;
  embeddingRequests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  embeddingTokens: number;
  totalTokens: number;
  estimatedCostYuan: number;
  budgetTriggered: boolean;
  cacheHitRate: number;
  usedEmbeddingModel: boolean;
  clusteringMethod: 'embedding' | 'llm' | 'rules';
  degradedToRules: boolean;
}

export interface Cleaning14StepStats {
  s01Normalized: number;
  s01PreCleanedSymbols: number;
  s01LikeStripped: number;
  s01RepeatStripped: number;
  s01StickerStripped: number;
  s02NoiseFiltered: number;
  s02LikeStripped: number;
  s02PlatformRemoved: number;
  s02IptvNonCompliantRemoved: number;
  s02SpamRemoved: number;
  s03AfterExactDedup: number;
  s04AfterNearDedup: number;
  s05LockedEntityCount: number;
  s06EncodedCount: number;
  s07SemanticGroups: number;
  s08TimeMoments: number;
  s09MergedEvents: number;
  s095AiPreScreenDropped?: number;
  s10IntentEvents: number;
  s11AiRawGenerated: number;
  s12MachinePassed: number;
  s12MachineRejected: number;
  s13ReplenishedGroups: number;
  s13ReplenishedCount: number;
  s135LlmAuditChecked?: number;
  s135LlmAuditRemoved?: number;
  s135LlmAuditFixed?: number;
  s136EditorialPolished?: number;
  s136EditorialDeduped?: number;
  s14FinalOnScreen: number;
}

export interface CleaningEntityStat {
  name: string;
  count: number;
  source: 'show' | 'ai' | 'rule' | 'custom';
}

export interface ComplianceAuditEntry {
  id: string;
  time: number;
  stage: 'stage1_like_strip' | 'stage1_filter' | 'stage4_gate' | 'stage5_llm_audit';
  category:
    | 'like_stripped'
    | 'repeat_stripped'
    | 'sticker_stripped'
    | 'like_only'
    | 'platform_term'
    | 'iptv_noncompliant'
    | 'spam_noise'
    | 'gate1Similarity'
    | 'gate2Drift'
    | 'gate3Assertion'
    | 'gate4AiTone'
    | 'gate5EntityOrLen'
    | 'llm_audit_removed'
    | 'llm_audit_fixed';
  originalText: string;
  cleanedText?: string;
  reason: string;
  momentId?: string;
}

export interface CleaningRunReport {
  runId: string;
  createdAt?: number;
  mediaCode?: string;
  title: string;
  episode: string;
  elapsedMs: number;
  episodeDurationSec: number;
  actualPerMinute: number;
  strategyAnalysis: AiStrategyAnalysis;
  stepStats: Cleaning14StepStats;
  entityStats: CleaningEntityStat[];
  complianceAuditLogs: ComplianceAuditEntry[];
  stage0InputCount: number;
  stage1NoiseRemoved: number;
  stage1DedupedCount: number;
  stage2ClusterCount: number;
  tierACount: number;
  tierBCount: number;
  tierCCount: number;
  lockedEntities: string[];
  moments: ReactionMoment[];
  finalComments: CleanedCommentRecord[];
  sourceBreakdown: {
    ai: number;
    template: number;
    original: number;
    meme?: number;
  };
  gateStats: CleaningGateStats;
  usage: CleaningUsageStats;
  outputItems: ParsedDanmuItem[];
  outputIptvJson: string;
  /** Optional pre-cleaning timeline alignment config & summary actually applied during this run */
  alignConfig?: TimelineAlignConfig;
  alignSummary?: TimelineAlignSummary;
}

export interface CleaningHistoryRecord {
  id: string;
  runId: string;
  createdAt: number;
  title: string;
  episode: string;
  elapsedMs: number;
  episodeDurationSec: number;
  inputCount: number;
  outputCount: number;
  targetPerMinute: number;
  actualPerMinute: number;
  genre: CleaningGenre;
  genreReason: string;
  windowSec: number;
  momentCount: number;
  sourceBreakdown: {
    ai: number;
    template: number;
    original: number;
    meme?: number;
  };
  usage: CleaningUsageStats;
  stepStats: Cleaning14StepStats;
  gateStats: CleaningGateStats;
  topEntities: CleaningEntityStat[];
}

export type ActiveTab =
  | 'search'
  | 'batch'
  | 'match'
  | 'videodiff'
  | 'direct'
  | 'inspector'
  | 'cleaner'
  | 'history'
  | 'favorites'
  | 'local'
  | 'patch'
  | 'settings';
