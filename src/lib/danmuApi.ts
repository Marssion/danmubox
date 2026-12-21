import type {
  AnimeSearchItem,
  AssExportConfig,
  BangumiDetail,
  DanmuFormatId,
  EpisodeSearchAnime,
  FavoriteItem,
  IptvExportConfig,
  IptvRawMeta,
  LocalDanmuResource,
  MatchResponse,
  SegmentItem,
  ServerProfile,
} from '../types/danmu';
import {
  convertToAss,
  getFormatMeta,
  parseDanmuText,
  sampleDanmuItems,
  serializeToBiliXml,
  serializeToDdplayJson,
  serializeToIptvRawV1,
} from './danmuFormats';
import type { IptvSerializeMetaInput } from './danmuFormats';
import { DEFAULT_SETTINGS } from './storage';

interface ProxyRequestOptions {
  profile: ServerProfile;
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  useAdminToken?: boolean;
  responseType?: 'auto' | 'text' | 'binary';
}

export interface ProxyTextResult {
  text: string;
  contentType: string;
  latencyMs: number;
  status: number;
}

export interface ProxyBinaryResult {
  blob: Blob;
  contentType: string;
  latencyMs: number;
  status: number;
}

export function buildDirectApiUrl(
  profile: ServerProfile,
  apiPath: string,
  query?: Record<string, string | number | boolean | undefined>
): string {
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const cleanToken = profile.token.trim().replace(/^\/+|\/+$/g, '');

  let full: string;
  try {
    const parsedBase = new URL(profile.baseUrl.trim());
    const cleanPathname = parsedBase.pathname
      .replace(/\/api(\/v2(\/.*)?)?$/i, '')
      .replace(/\/+$/, '');
    const basePathSegments = cleanPathname.split('/').filter(Boolean);
    let prefixPath = cleanPathname;
    if (cleanToken) {
      if (basePathSegments.length === 0) {
        prefixPath = `/${encodeURIComponent(cleanToken)}`;
      } else if (
        basePathSegments[basePathSegments.length - 1] !== cleanToken &&
        cleanToken !== '87654321'
      ) {
        prefixPath = `${cleanPathname}/${encodeURIComponent(cleanToken)}`;
      }
    }
    full = `${parsedBase.origin}${prefixPath}${cleanPath}`;
  } catch {
    const cleanBase = profile.baseUrl.trim().replace(/\/+$/, '');
    full = cleanToken
      ? `${cleanBase}/${encodeURIComponent(cleanToken)}${cleanPath}`
      : `${cleanBase}${cleanPath}`;
  }

  if (!query) return full;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && String(v) !== '') {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `${full}?${qs}` : full;
}

async function proxyFetchRaw(options: ProxyRequestOptions): Promise<Response> {
  const res = await fetch('/api/danmu-proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: options.profile.baseUrl,
      token: options.profile.token,
      adminToken: options.profile.adminToken,
      useAdminToken: options.useAdminToken,
      path: options.path,
      method: options.method || 'GET',
      query: options.query,
      body: options.body,
      responseType: options.responseType || 'auto',
    }),
  });

  if (!res.ok) {
    const upstreamUrl = res.headers.get('X-Upstream-Url') || '';
    let errText = `请求失败 (HTTP ${res.status})`;
    try {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const json = await res.json();
        errText = json.error || json.errorMessage || json.message || errText;
      } else {
        const txt = await res.text();
        if (txt.trim().startsWith('<')) {
          errText = `接口返回了 HTML 页面 (HTTP ${res.status})，请检查服务器地址和 Token 是否正确${upstreamUrl ? `（请求地址：${upstreamUrl}）` : ''}`;
        } else if (txt) {
          errText = txt.slice(0, 240);
        }
      }
    } catch {
      // ignore parse failure
    }
    throw new Error(errText);
  }

  return res;
}

async function proxyFetchJson<T>(options: ProxyRequestOptions): Promise<{
  data: T;
  latencyMs: number;
}> {
  const res = await proxyFetchRaw(options);
  const latencyMs = Number(res.headers.get('X-Proxy-Latency-Ms') || 0);
  const upstreamUrl = res.headers.get('X-Upstream-Url') || '';
  const text = await res.text();
  try {
    const data = JSON.parse(text) as T;
    return { data, latencyMs };
  } catch {
    const trimmed = text.trim();
    if (/^<!doctype\s+html|^<html/i.test(trimmed)) {
      throw new Error(
        `目标服务器返回了 HTML 网页而非 API JSON。请检查 Token 是否与服务端 TOKEN 环境变量一致，或服务器地址是否多填/漏填了路径（实际请求：${upstreamUrl || buildDirectApiUrl(options.profile, options.path, options.query)}）`
      );
    }
    throw new Error(
      `服务器返回了非 JSON 内容：${trimmed.slice(0, 140) || '空响应'}`
    );
  }
}

async function proxyFetchText(
  options: ProxyRequestOptions
): Promise<ProxyTextResult> {
  const res = await proxyFetchRaw({ ...options, responseType: 'text' });
  const latencyMs = Number(res.headers.get('X-Proxy-Latency-Ms') || 0);
  const upstreamUrl = res.headers.get('X-Upstream-Url') || '';
  const contentType =
    res.headers.get('X-Upstream-Content-Type') ||
    res.headers.get('content-type') ||
    'text/plain';
  const text = await res.text();
  if (/^<!doctype\s+html|^<html/i.test(text.trim())) {
    throw new Error(
      `目标服务器返回了 HTML 网页而非弹幕数据。请核对服务器地址和 Token（实际请求：${upstreamUrl || buildDirectApiUrl(options.profile, options.path, options.query)}）`
    );
  }
  return { text, contentType, latencyMs, status: res.status };
}

async function proxyFetchBinary(
  options: ProxyRequestOptions
): Promise<ProxyBinaryResult> {
  const res = await proxyFetchRaw({ ...options, responseType: 'binary' });
  const latencyMs = Number(res.headers.get('X-Proxy-Latency-Ms') || 0);
  const contentType =
    res.headers.get('X-Upstream-Content-Type') || 'application/octet-stream';
  const blob = await res.blob();
  return { blob, contentType, latencyMs, status: res.status };
}

export interface EmbeddedApiStatus {
  ready: boolean;
  starting: boolean;
  baseUrl: string;
  token: string;
  adminToken: string;
  port: number;
  mode: 'embedded' | 'existing-local' | 'unavailable';
  latencyMs: number | null;
  sourceOrder: string;
  error: string | null;
  logsTail?: string[];
}

export async function getEmbeddedApiStatus(): Promise<EmbeddedApiStatus> {
  const res = await fetch('/api/embedded-status');
  if (!res.ok) {
    throw new Error(`无法获取内置 API 状态 (HTTP ${res.status})`);
  }
  return (await res.json()) as EmbeddedApiStatus;
}

export async function ensureEmbeddedApi(options?: {
  sourceOrder?: string;
  forceRestart?: boolean;
}): Promise<EmbeddedApiStatus> {
  const res = await fetch('/api/embedded-ensure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options || {}),
  });
  if (!res.ok) {
    throw new Error(`启动内置 Danmu API 失败 (HTTP ${res.status})`);
  }
  return (await res.json()) as EmbeddedApiStatus;
}

// --- Connection Check ---
export async function testServerConnection(profile: ServerProfile): Promise<{
  ok: boolean;
  latencyMs: number;
  message: string;
  suggestedToken?: string;
}> {
  const started = Date.now();
  // Always test core /api/v2/search/anime first (supported by every version of huangxd-/danmu_api)
  try {
    const { latencyMs } = await proxyFetchJson<unknown>({
      profile,
      path: '/api/v2/search/anime',
      method: 'GET',
      query: { keyword: 'test' },
    });
    return {
      ok: true,
      latencyMs: latencyMs || Date.now() - started,
      message: '连接成功，danmu_api v2 接口响应正常',
    };
  } catch (primaryErr) {
    // If token was set, check whether the server works WITHOUT a path token (e.g. token disabled or already embedded)
    if (profile.token.trim()) {
      try {
        const { latencyMs } = await proxyFetchJson<unknown>({
          profile: { ...profile, token: '' },
          path: '/api/v2/search/anime',
          method: 'GET',
          query: { keyword: 'test' },
        });
        return {
          ok: true,
          latencyMs: latencyMs || Date.now() - started,
          message:
            '检测到该服务器无需额外拼接 Token（或地址中已含 Token），建议将访问 Token 留空',
          suggestedToken: '',
        };
      } catch {
        // throw original diagnostic error
      }
    }
    throw primaryErr;
  }
}

// --- 1. Search & Bangumi ---
export async function searchAnime(
  profile: ServerProfile,
  keyword: string
): Promise<{ animes: AnimeSearchItem[]; latencyMs: number }> {
  const { data, latencyMs } = await proxyFetchJson<{
    animes?: AnimeSearchItem[];
    errorMessage?: string;
    success?: boolean;
  }>({
    profile,
    path: '/api/v2/search/anime',
    method: 'GET',
    query: { keyword },
  });
  return { animes: Array.isArray(data.animes) ? data.animes : [], latencyMs };
}

export async function searchEpisodes(
  profile: ServerProfile,
  anime: string,
  episode?: string
): Promise<{ animes: EpisodeSearchAnime[]; latencyMs: number }> {
  const { data, latencyMs } = await proxyFetchJson<{
    animes?: EpisodeSearchAnime[];
    errorMessage?: string;
  }>({
    profile,
    path: '/api/v2/search/episodes',
    method: 'GET',
    query: {
      anime,
      episode: episode || undefined,
    },
  });
  return { animes: Array.isArray(data.animes) ? data.animes : [], latencyMs };
}

export async function getBangumiDetail(
  profile: ServerProfile,
  animeId: number
): Promise<{ bangumi: BangumiDetail; latencyMs: number }> {
  const { data, latencyMs } = await proxyFetchJson<{
    bangumi?: BangumiDetail;
  } & Partial<BangumiDetail>>({
    profile,
    path: `/api/v2/bangumi/${animeId}`,
    method: 'GET',
  });
  const bangumi: BangumiDetail = data.bangumi
    ? data.bangumi
    : {
        animeId: data.animeId ?? animeId,
        animeTitle: data.animeTitle || `番剧 #${animeId}`,
        type: data.type,
        typeDescription: data.typeDescription,
        imageUrl: data.imageUrl,
        summary: data.summary,
        airDate: data.airDate,
        rating: data.rating,
        episodes: Array.isArray(data.episodes) ? data.episodes : [],
      };
  return { bangumi, latencyMs };
}

// --- 2. Auto Match ---
export async function matchVideoFile(
  profile: ServerProfile,
  payload: {
    fileName: string;
    fileHash?: string;
    fileSize?: number;
    videoDuration?: number;
    matchMode?: string;
  }
): Promise<{ result: MatchResponse; latencyMs: number }> {
  const { data, latencyMs } = await proxyFetchJson<MatchResponse>({
    profile,
    path: '/api/v2/match',
    method: 'POST',
    body: payload,
  });
  return {
    result: {
      ...data,
      matches: Array.isArray(data.matches) ? data.matches : [],
    },
    latencyMs,
  };
}

export function formatProvenanceSource(
  profile: ServerProfile,
  platformLabel?: string
): string {
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(
    profile.baseUrl.trim()
  );
  const enginePart = isLocal
    ? 'danmu_api(本机部署)'
    : `danmu_api(${profile.name || profile.baseUrl})`;
  return platformLabel && platformLabel.trim()
    ? `${enginePart} + ${platformLabel.trim()}`
    : enginePart;
}

// --- 3. Comment / ExtComment / SegmentComment ---
export async function fetchCommentById(
  profile: ServerProfile,
  commentId: number,
  options: {
    format: DanmuFormatId;
    duration?: boolean;
    assConfig?: AssExportConfig;
    iptvConfig?: IptvExportConfig;
    iptvMeta?: Partial<IptvSerializeMetaInput>;
    title?: string;
  }
): Promise<{
  content: string | Blob;
  rawText?: string;
  count?: number;
  downloadedCount?: number;
  sampled?: boolean;
  iptvMeta?: IptvRawMeta;
  videoDuration?: number;
  latencyMs: number;
  mimeType: string;
}> {
  const meta = getFormatMeta(options.format);

  if (meta.isBinary) {
    const res = await proxyFetchBinary({
      profile,
      path: `/api/v2/comment/${commentId}`,
      method: 'GET',
      query: {
        format: meta.apiFormatParam,
        duration: options.duration ? 'true' : undefined,
      },
    });
    return {
      content: res.blob,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  const requestFormat = options.format === 'iptv-raw-v1' ? 'json' : meta.apiFormatParam;

  const fetchOnce = async (epId: number, fmt: string): Promise<ProxyTextResult> =>
    proxyFetchText({
      profile,
      path: `/api/v2/comment/${epId}`,
      method: 'GET',
      query: {
        format: fmt,
        duration: options.duration ? 'true' : undefined,
      },
    });

  let activeCommentId = commentId;
  let res: ProxyTextResult | null = null;
  let parsed: ReturnType<typeof parseDanmuText> = { items: [] };
  let lastErr: unknown = null;

  try {
    res = await fetchOnce(activeCommentId, requestFormat);
    parsed = parseDanmuText(res.text);
  } catch (err) {
    lastErr = err;
  }

  // Auto-recovery if upstream returned 0 comments (transient platform hiccup) or 404 (ephemeral episodeId expired/restarted)
  if (!res || parsed.items.length === 0) {
    await new Promise((r) => setTimeout(r, 1000));

    // If we have keyword/title metadata, try refreshing the ephemeral episodeId from danmu_api first
    const lookupKeyword = (
      options.iptvMeta?.keyword ||
      options.iptvMeta?.title ||
      options.title ||
      ''
    )
      .replace(/\(20\d{2}\).*$/, '')
      .replace(/【[^】]*】/g, '')
      .replace(/from\s+\w+/gi, '')
      .trim();
    const targetEpTitle = (options.iptvMeta?.episode || '').trim();
    const targetAnimeTitle = (options.iptvMeta?.title || '').trim();

    if (lookupKeyword) {
      try {
        const refreshed = await searchEpisodes(profile, lookupKeyword);
        const matchedAnime =
          refreshed.animes.find((a) => targetAnimeTitle && a.animeTitle === targetAnimeTitle) ||
          refreshed.animes.find((a) => options.iptvMeta?.animeId && a.animeId === options.iptvMeta.animeId) ||
          refreshed.animes[0];
        const matchedEp =
          matchedAnime?.episodes?.find((e) => targetEpTitle && e.episodeTitle === targetEpTitle) ||
          matchedAnime?.episodes?.find((e) => e.episodeId === commentId);
        if (matchedEp && matchedEp.episodeId) {
          activeCommentId = matchedEp.episodeId;
        }
      } catch {
        // fall through to direct retry with original commentId
      }
    }

    try {
      const retryRes = await fetchOnce(activeCommentId, requestFormat);
      const retryParsed = parseDanmuText(retryRes.text);
      if (retryParsed.items.length > 0) {
        res = retryRes;
        parsed = retryParsed;
        lastErr = null;
      }
    } catch (retryErr) {
      lastErr = retryErr;
    }
  }

  if (!res) {
    throw lastErr instanceof Error ? lastErr : new Error('弹幕拉取失败，请重新搜索后重试');
  }

  if (parsed.items.length === 0) {
    throw new Error(
      '上游平台本轮返回 0 条弹幕（可能是平台临时限流、该集暂无公开弹幕，或搜索缓存已过期），已阻止保存空白文件，请稍后重试或切换其他平台源'
    );
  }

  if (options.format === 'iptv-raw-v1') {
    const iptvRes = serializeToIptvRawV1(
      parsed.items,
      {
        code: options.iptvMeta?.code,
        title: options.iptvMeta?.title || options.title || `作品 #${activeCommentId}`,
        episode: options.iptvMeta?.episode || `第${activeCommentId}集`,
        stem: options.iptvMeta?.stem,
        source: options.iptvMeta?.source || formatProvenanceSource(profile),
        episodeId: options.iptvMeta?.episodeId ?? activeCommentId,
        animeId: options.iptvMeta?.animeId,
        keyword: options.iptvMeta?.keyword,
        videoDuration: options.iptvMeta?.videoDuration ?? parsed.videoDuration,
      },
      options.iptvConfig || DEFAULT_SETTINGS.iptvConfig
    );
    return {
      content: iptvRes.json,
      rawText: iptvRes.json,
      count: iptvRes.saved,
      downloadedCount: iptvRes.downloaded,
      sampled: iptvRes.sampled,
      iptvMeta: iptvRes.meta,
      videoDuration: parsed.videoDuration,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  const maxComments = options.iptvConfig?.maxComments ?? 0;

  if (options.format === 'ass' && options.assConfig) {
    const sampledRes = sampleDanmuItems(parsed.items, maxComments);
    const assText = convertToAss(sampledRes.items, options.assConfig, options.title);
    return {
      content: assText,
      rawText: sampledRes.sampled ? serializeToDdplayJson(sampledRes.items) : res.text,
      count: sampledRes.saved,
      downloadedCount: sampledRes.downloaded,
      sampled: sampledRes.sampled,
      videoDuration: parsed.videoDuration,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  if (maxComments > 0 && parsed.items.length > maxComments) {
    const sampledRes = sampleDanmuItems(parsed.items, maxComments);
    const serialized =
      options.format === 'xml' || meta.extension === 'xml'
        ? serializeToBiliXml(sampledRes.items)
        : serializeToDdplayJson(sampledRes.items);
    return {
      content: serialized,
      rawText: serialized,
      count: sampledRes.saved,
      downloadedCount: sampledRes.downloaded,
      sampled: true,
      videoDuration: parsed.videoDuration,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  return {
    content: res.text,
    rawText: res.text,
    count: parsed.items.length,
    downloadedCount: parsed.items.length,
    sampled: false,
    videoDuration: parsed.videoDuration,
    latencyMs: res.latencyMs,
    mimeType: meta.mimeType,
  };
}

export async function fetchCommentByUrl(
  profile: ServerProfile,
  params: {
    endpoint: 'comment' | 'extcomment';
    url: string;
    format: DanmuFormatId;
    source?: string;
    duration?: boolean;
    segmentflag?: boolean;
    assConfig?: AssExportConfig;
    iptvConfig?: IptvExportConfig;
    iptvMeta?: Partial<IptvSerializeMetaInput>;
  }
): Promise<{
  content: string | Blob;
  rawText?: string;
  segments?: SegmentItem[];
  count?: number;
  downloadedCount?: number;
  sampled?: boolean;
  iptvMeta?: IptvRawMeta;
  videoDuration?: number;
  latencyMs: number;
  mimeType: string;
}> {
  const meta = getFormatMeta(params.format);
  const apiPath =
    params.endpoint === 'extcomment' ? '/api/v2/extcomment' : '/api/v2/comment';

  if (params.segmentflag) {
    const { data, latencyMs } = await proxyFetchJson<
      SegmentItem[] | { segmentList?: SegmentItem[]; segments?: SegmentItem[]; data?: SegmentItem[] }
    >({
      profile,
      path: apiPath,
      method: 'GET',
      query: {
        url: params.url,
        source: params.source || undefined,
        segmentflag: 'true',
        duration: params.duration ? 'true' : undefined,
        format: 'json',
      },
    });
    const segments = Array.isArray(data)
      ? data
      : Array.isArray(data.segmentList)
        ? data.segmentList
        : Array.isArray(data.segments)
          ? data.segments
          : Array.isArray(data.data)
            ? data.data
            : [];
    const rawText = JSON.stringify(data, null, 2);
    return {
      content: rawText,
      rawText,
      segments,
      latencyMs,
      mimeType: 'application/json;charset=utf-8',
    };
  }

  if (meta.isBinary) {
    const res = await proxyFetchBinary({
      profile,
      path: apiPath,
      method: 'GET',
      query: {
        url: params.url,
        source: params.source || undefined,
        duration: params.duration ? 'true' : undefined,
        format: meta.apiFormatParam,
      },
    });
    return {
      content: res.blob,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  let res: ProxyTextResult;
  if (params.format === 'iptv-raw-v1') {
    try {
      res = await proxyFetchText({
        profile,
        path: apiPath,
        method: 'GET',
        query: {
          url: params.url,
          source: params.source || undefined,
          duration: params.duration ? 'true' : undefined,
          format: 'danuni.json',
        },
      });
    } catch {
      res = await proxyFetchText({
        profile,
        path: apiPath,
        method: 'GET',
        query: {
          url: params.url,
          source: params.source || undefined,
          duration: params.duration ? 'true' : undefined,
          format: 'json',
        },
      });
    }
  } else {
    res = await proxyFetchText({
      profile,
      path: apiPath,
      method: 'GET',
      query: {
        url: params.url,
        source: params.source || undefined,
        duration: params.duration ? 'true' : undefined,
        format: meta.apiFormatParam,
      },
    });
  }

  const parsed = parseDanmuText(res.text);

  if (params.format === 'iptv-raw-v1') {
    const iptvRes = serializeToIptvRawV1(
      parsed.items,
      {
        code: params.iptvMeta?.code,
        title: params.iptvMeta?.title || params.url,
        episode: params.iptvMeta?.episode || '直链抓取剧集',
        stem: params.iptvMeta?.stem,
        source:
          params.iptvMeta?.source ||
          formatProvenanceSource(profile, params.source || params.endpoint),
        keyword: params.iptvMeta?.keyword,
        videoDuration: params.iptvMeta?.videoDuration ?? parsed.videoDuration,
      },
      params.iptvConfig || DEFAULT_SETTINGS.iptvConfig
    );
    return {
      content: iptvRes.json,
      rawText: iptvRes.json,
      count: iptvRes.saved,
      downloadedCount: iptvRes.downloaded,
      sampled: iptvRes.sampled,
      iptvMeta: iptvRes.meta,
      videoDuration: parsed.videoDuration,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  const maxComments = params.iptvConfig?.maxComments ?? 0;

  if (params.format === 'ass' && params.assConfig) {
    const sampledRes = sampleDanmuItems(parsed.items, maxComments);
    const assText = convertToAss(sampledRes.items, params.assConfig, params.url);
    return {
      content: assText,
      rawText: sampledRes.sampled ? serializeToDdplayJson(sampledRes.items) : res.text,
      count: sampledRes.saved,
      downloadedCount: sampledRes.downloaded,
      sampled: sampledRes.sampled,
      videoDuration: parsed.videoDuration,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  if (maxComments > 0 && parsed.items.length > maxComments) {
    const sampledRes = sampleDanmuItems(parsed.items, maxComments);
    const serialized =
      params.format === 'xml' || meta.extension === 'xml'
        ? serializeToBiliXml(sampledRes.items)
        : serializeToDdplayJson(sampledRes.items);
    return {
      content: serialized,
      rawText: serialized,
      count: sampledRes.saved,
      downloadedCount: sampledRes.downloaded,
      sampled: true,
      videoDuration: parsed.videoDuration,
      latencyMs: res.latencyMs,
      mimeType: meta.mimeType,
    };
  }

  return {
    content: res.text,
    rawText: res.text,
    count: parsed.items.length,
    downloadedCount: parsed.items.length,
    sampled: false,
    videoDuration: parsed.videoDuration,
    latencyMs: res.latencyMs,
    mimeType: meta.mimeType,
  };
}

export async function fetchSegmentComment(
  profile: ServerProfile,
  segment: SegmentItem,
  format: 'json' | 'xml' = 'json'
): Promise<ProxyTextResult> {
  return proxyFetchText({
    profile,
    path: '/api/v2/segmentcomment',
    method: 'POST',
    query: { format },
    body: segment,
  });
}

// --- 4. Favorites (/api/v2/favorite/*) ---
export async function listFavorites(
  profile: ServerProfile
): Promise<{ items: FavoriteItem[]; latencyMs: number }> {
  const { data, latencyMs } = await proxyFetchJson<
    FavoriteItem[] | { favorites?: FavoriteItem[]; items?: FavoriteItem[]; list?: FavoriteItem[]; data?: FavoriteItem[] }
  >({
    profile,
    path: '/api/v2/favorite/list',
    method: 'GET',
  });
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data.favorites)
      ? data.favorites
      : Array.isArray(data.list)
        ? data.list
        : Array.isArray(data.items)
          ? data.items
          : Array.isArray(data.data)
            ? data.data
            : [];
  return { items, latencyMs };
}

export async function addFavorite(
  profile: ServerProfile,
  keyword: string
): Promise<{ data: unknown; latencyMs: number }> {
  return proxyFetchJson({
    profile,
    path: '/api/v2/favorite/add',
    method: 'POST',
    useAdminToken: true,
    body: { keyword },
  });
}

export async function refreshFavorite(
  profile: ServerProfile,
  keyword: string
): Promise<{ data: unknown; latencyMs: number }> {
  return proxyFetchJson({
    profile,
    path: '/api/v2/favorite/refresh',
    method: 'POST',
    useAdminToken: true,
    body: { keyword },
  });
}

export async function removeFavorite(
  profile: ServerProfile,
  keyword: string
): Promise<{ data: unknown; latencyMs: number }> {
  return proxyFetchJson({
    profile,
    path: '/api/v2/favorite/remove',
    method: 'POST',
    useAdminToken: true,
    body: { keyword },
  });
}

// --- 5. Local Danmu Management (/api/v2/local-danmu/*) ---
export async function listLocalDanmu(profile: ServerProfile): Promise<{
  resources: LocalDanmuResource[];
  raw: unknown;
  latencyMs: number;
}> {
  const { data, latencyMs } = await proxyFetchJson<
    | LocalDanmuResource[]
    | {
        resources?: LocalDanmuResource[];
        items?: LocalDanmuResource[];
        list?: LocalDanmuResource[];
        groups?: Array<{ resources?: LocalDanmuResource[]; items?: LocalDanmuResource[] }>;
        data?: LocalDanmuResource[] | { resources?: LocalDanmuResource[] };
      }
  >({
    profile,
    path: '/api/v2/local-danmu/list',
    method: 'GET',
    useAdminToken: true,
  });

  let resources: LocalDanmuResource[] = [];
  if (Array.isArray(data)) {
    resources = data;
  } else if (Array.isArray(data.resources)) {
    resources = data.resources;
  } else if (Array.isArray(data.items)) {
    resources = data.items;
  } else if (Array.isArray(data.list)) {
    resources = data.list;
  } else if (Array.isArray(data.data)) {
    resources = data.data;
  } else if (data.data && !Array.isArray(data.data) && Array.isArray(data.data.resources)) {
    resources = data.data.resources;
  } else if (Array.isArray(data.groups)) {
    for (const g of data.groups) {
      if (Array.isArray(g.resources)) resources.push(...g.resources);
      else if (Array.isArray(g.items)) resources.push(...g.items);
    }
  }

  return { resources, raw: data, latencyMs };
}

export async function getLocalDanmuDetail(
  profile: ServerProfile,
  resourceKey: string
): Promise<{ data: LocalDanmuResource; latencyMs: number }> {
  return proxyFetchJson<LocalDanmuResource>({
    profile,
    path: `/api/v2/local-danmu/${encodeURIComponent(resourceKey)}`,
    method: 'GET',
    useAdminToken: true,
  });
}

export async function patchLocalDanmu(
  profile: ServerProfile,
  resourceKey: string,
  payload: {
    scope: 'resource' | 'group';
    title?: string;
    year?: string | number;
    type?: string;
    season?: string | number;
    episode?: string | number;
  }
): Promise<{ data: unknown; latencyMs: number }> {
  return proxyFetchJson({
    profile,
    path: `/api/v2/local-danmu/${encodeURIComponent(resourceKey)}`,
    method: 'PATCH',
    useAdminToken: true,
    body: payload,
  });
}

export async function deleteLocalDanmu(
  profile: ServerProfile,
  resourceKey: string
): Promise<{ data: unknown; latencyMs: number }> {
  return proxyFetchJson({
    profile,
    path: `/api/v2/local-danmu/${encodeURIComponent(resourceKey)}`,
    method: 'DELETE',
    useAdminToken: true,
  });
}

export async function uploadLocalDanmuFile(
  profile: ServerProfile,
  params: {
    file: File;
    title: string;
    year?: string;
    type: 'tv' | 'movie';
    season?: string;
    episode?: string;
  }
): Promise<{ data: unknown; latencyMs: number }> {
  const form = new FormData();
  form.append('baseUrl', profile.baseUrl);
  form.append('token', profile.token);
  if (profile.adminToken) form.append('adminToken', profile.adminToken);
  form.append('file', params.file);
  form.append('title', params.title);
  if (params.year) form.append('year', params.year);
  form.append('type', params.type);
  if (params.season) form.append('season', params.season);
  if (params.episode) form.append('episode', params.episode);

  const res = await fetch('/api/danmu-upload', {
    method: 'POST',
    body: form,
  });

  const latencyMs = Number(res.headers.get('X-Proxy-Latency-Ms') || 0);
  const text = await res.text();
  if (!res.ok) {
    let msg = `上传失败 (HTTP ${res.status})`;
    try {
      const json = JSON.parse(text);
      msg = json.error || json.errorMessage || json.message || msg;
    } catch {
      if (text) msg = text.slice(0, 200);
    }
    throw new Error(msg);
  }

  try {
    return { data: JSON.parse(text), latencyMs };
  } catch {
    return { data: { raw: text }, latencyMs };
  }
}
