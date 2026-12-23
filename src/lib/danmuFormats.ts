import type {
  AssExportConfig,
  DanmuFormatId,
  DanmuFormatOption,
  IptvExportConfig,
  IptvRawMeta,
  ParsedDanmuItem,
} from '../types/danmu';

export const IPTV_DANMU_RAW_FORMAT = 'iptv-danmu-raw/v1';

export const DANMU_FORMATS: DanmuFormatOption[] = [
  {
    id: 'iptv-raw-v1',
    label: 'IPTV 统一 JSON（iptv-danmu-raw/v1）',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description:
      '基于 dan-any 转换并清洗的统一 JSON 规范：4 个文件级必填字段 + B站兼容 8 段 p 与 ≤100 字 m，自动升序与均匀采样',
    apiFormatParam: 'danuni.json',
    clientConverted: true,
  },
  {
    id: 'xml',
    label: 'XML（Bilibili 标准）',
    extension: 'xml',
    mimeType: 'application/xml;charset=utf-8',
    description: '标准 8 字段 Bilibili XML，兼容 IINA、PotPlayer、弹弹play 等主流播放器',
    apiFormatParam: 'xml',
  },
  {
    id: 'json',
    label: 'JSON（弹弹play 默认）',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: 'danmu_api 默认输出结构，包含 comments 数组与可选 videoDuration',
    apiFormatParam: 'json',
  },
  {
    id: 'ass',
    label: 'ASS 字幕（Mac / Win 通用）',
    extension: 'ass',
    mimeType: 'text/plain;charset=utf-8',
    description: '自动排轨防重叠的 ASS 特效字幕，可直接拖入 IINA、PotPlayer、MPV、VLC',
    apiFormatParam: 'json',
    clientConverted: true,
  },
  {
    id: 'bili.xml',
    label: 'bili.xml（dan-any）',
    extension: 'xml',
    mimeType: 'application/xml;charset=utf-8',
    description: '由 @dan-uni/dan-any 生成的 Bilibili 兼容 XML 格式',
    apiFormatParam: 'bili.xml',
  },
  {
    id: 'ddplay.json',
    label: 'ddplay.json',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: '弹弹play 规范 JSON 格式（dan-any 转换输出）',
    apiFormatParam: 'ddplay.json',
  },
  {
    id: 'dplayer.json',
    label: 'dplayer.json',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: 'DPlayer Web 播放器专用二维数组弹幕格式',
    apiFormatParam: 'dplayer.json',
  },
  {
    id: 'artplayer.json',
    label: 'artplayer.json',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: 'ArtPlayer 弹幕插件原生数组格式',
    apiFormatParam: 'artplayer.json',
  },
  {
    id: 'baha.json',
    label: 'baha.json（巴哈姆特）',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: '巴哈姆特动画疯标准 JSON 弹幕格式',
    apiFormatParam: 'baha.json',
  },
  {
    id: 'danuni.json',
    label: 'danuni.json',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: 'DanUni 通用中间态 JSON 弹幕结构',
    apiFormatParam: 'danuni.json',
  },
  {
    id: 'danuni.binpb',
    label: 'danuni.binpb（Protobuf）',
    extension: 'binpb',
    mimeType: 'application/octet-stream',
    description: 'DanUni 高压缩二进制 Protobuf 弹幕包',
    apiFormatParam: 'danuni.binpb',
    isBinary: true,
  },
  {
    id: 'vod.json',
    label: 'vod.json',
    extension: 'json',
    mimeType: 'application/json;charset=utf-8',
    description: 'VOD 影视站点播放器兼容 JSON 格式',
    apiFormatParam: 'vod.json',
  },
];

export const PLATFORM_TAGS: Array<{
  id: string;
  label: string;
  tag: string;
  shortCap: string;
  poolNote: string;
}> = [
  {
    id: 'tencent',
    label: '腾讯视频',
    tag: '@tencent',
    shortCap: '全量可达10万+',
    poolNote: '腾讯视频按 30 秒分段全量拉取：短番单集约 6,000+ 条，常规剧集 3～5 万条，热门电影可达 7～10 万+ 条（需全量弹幕优先选此源）',
  },
  {
    id: 'iqiyi',
    label: '爱奇艺',
    tag: '@iqiyi',
    shortCap: '全量1k～2万+',
    poolNote: '爱奇艺按 1 分钟分段全量拉取：短番单集约 1,100 条，剧集与热门电影可达 1～2 万+ 条',
  },
  {
    id: 'youku',
    label: '优酷',
    tag: '@youku',
    shortCap: '全量分段拉取',
    poolNote: '优酷按分钟分段拉取全量弹幕，常规剧集约 3,000～20,000+ 条（受剧集热度与并发限流影响）',
  },
  {
    id: 'imgo',
    label: '芒果TV',
    tag: '@imgo',
    shortCap: '全量分段拉取',
    poolNote: '芒果TV 按分钟分段拉取全量弹幕，热门综艺与独播剧可达 5,000～30,000+ 条',
  },
  {
    id: 'bilibili',
    label: '哔哩哔哩',
    tag: '@bilibili',
    shortCap: '短番~1400/长片~9600',
    poolNote: 'B站公开弹幕池按视频时长设上限：5分钟短番约 1,200～1,400 条，24分钟番剧约 3,000 条，长片/电影约 6,000～9,600+ 条（需更多弹幕可改选腾讯/爱奇艺源）',
  },
  {
    id: 'migu',
    label: '咪咕视频',
    tag: '@migu',
    shortCap: '约500～3000',
    poolNote: '咪咕视频按分段拉取，体育/热门剧集约 500～3,000 条',
  },
  {
    id: 'renren',
    label: '人人视频',
    tag: '@renren',
    shortCap: '约500～3000',
    poolNote: '人人视频侧重美剧/日剧/韩剧，单集常见约 500～3,000 条',
  },
  {
    id: 'hanjutv',
    label: '韩剧TV',
    tag: '@hanjutv',
    shortCap: '约500～2500',
    poolNote: '韩剧TV 侧重热门韩剧/韩综，单集常见约 500～2,500 条',
  },
  {
    id: 'bahamut',
    label: '巴哈姆特',
    tag: '@bahamut',
    shortCap: '约1000～3000',
    poolNote: '巴哈姆特动画疯侧重繁中正版番剧，单集常见约 1,000～3,000 条',
  },
  {
    id: 'dandan',
    label: '弹弹play',
    tag: '@dandan',
    shortCap: '约1000～3000',
    poolNote: '弹弹play 聚合第三方弹幕库，单次常规返回约 1,000～3,000 条（如《罗小黑战记》第1话约 1,410 条）',
  },
];

export function getFormatMeta(formatId: DanmuFormatId): DanmuFormatOption {
  return (
    DANMU_FORMATS.find((f) => f.id === formatId) || DANMU_FORMATS[0]
  );
}

export function decimalColorToHex(dec: number): string {
  const clamped = Math.max(0, Math.min(0xffffff, Number.isFinite(dec) ? Math.floor(dec) : 0xffffff));
  return `#${clamped.toString(16).padStart(6, '0').toUpperCase()}`;
}

export function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function getDanmuModeLabel(mode: number): string {
  switch (mode) {
    case 1:
    case 2:
    case 3:
      return '滚动';
    case 4:
      return '底部';
    case 5:
      return '顶部';
    case 6:
      return '逆向';
    case 7:
      return '高级';
    default:
      return '滚动';
  }
}

export function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) || 'danmu';
}

export function buildExportFileName(
  template: string,
  vars: {
    anime?: string;
    episode?: string;
    index?: number | string;
    videoName?: string;
  },
  formatId: DanmuFormatId
): string {
  const meta = getFormatMeta(formatId);
  if (vars.videoName) {
    const stem = vars.videoName.replace(/\.[^/.]+$/, '');
    return `${sanitizeFileName(stem)}.${meta.extension}`;
  }
  const base = template
    .replace(/\{anime\}/g, vars.anime || '未命名')
    .replace(/\{episode\}/g, vars.episode || '')
    .replace(/\{index\}/g, vars.index !== undefined ? String(vars.index).padStart(2, '0') : '')
    .replace(/\s*-\s*$/g, '')
    .replace(/^\s*-\s*/g, '')
    .trim();
  return `${sanitizeFileName(base || 'danmu')}.${meta.extension}`;
}

export interface ParseDanmuResult {
  items: ParsedDanmuItem[];
  videoDuration?: number;
  iptvMeta?: IptvRawMeta;
  validationError?: string;
}

/**
 * Parse XML or JSON danmaku text from danmu_api / @dan-uni/dan-any / iptv-danmu-raw/v1 into normalized ParsedDanmuItem[].
 * Strictly rejects iptv-danmu-raw/* payloads whose format version !== 'iptv-danmu-raw/v1' or missing required fields.
 */
export function parseDanmuText(rawText: string): ParseDanmuResult {
  const trimmed = rawText.trim();
  if (!trimmed) return { items: [] };

  // XML detection
  if (trimmed.startsWith('<')) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(trimmed, 'application/xml');
    const nodes = Array.from(doc.querySelectorAll('d'));
    const items: ParsedDanmuItem[] = [];
    nodes.forEach((node, idx) => {
      const pAttr = node.getAttribute('p') || '';
      const parts = pAttr.split(',');
      const time = parseFloat(parts[0]) || 0;
      const mode = parseInt(parts[1], 10) || 1;
      // Bilibili XML format: time,mode,fontSize,color,timestamp,pool,uidHash,rowId
      // DDPlay 4-field format: time,mode,color,uid
      const isEightField = parts.length >= 6;
      const color = parseInt(isEightField ? parts[3] : parts[2], 10) || 16777215;
      const uid = (isEightField ? parts[6] : parts[3]) || '0';
      const text = node.textContent || '';
      if (text.trim()) {
        items.push({
          id: `xml-${idx}`,
          time,
          mode,
          color,
          colorHex: decimalColorToHex(color),
          uid,
          text,
        });
      }
    });
    items.sort((a, b) => a.time - b.time);
    return { items };
  }

  // JSON parsing
  try {
    const data = JSON.parse(trimmed);
    const items: ParsedDanmuItem[] = [];
    const videoDuration =
      typeof data?.videoDuration === 'number' ? data.videoDuration : undefined;

    let iptvMeta: IptvRawMeta | undefined;

    // 0. Strict iptv-danmu-raw/v1 validation (reject version mismatch or missing required 4 fields)
    if (
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      typeof data.format === 'string' &&
      data.format.startsWith('iptv-danmu-raw/')
    ) {
      if (data.format !== IPTV_DANMU_RAW_FORMAT) {
        return {
          items: [],
          validationError: `版本不匹配，整包拒绝导入：要求 format 为 "${IPTV_DANMU_RAW_FORMAT}"，当前文件为 "${data.format}"`,
        };
      }
      if (typeof data.title !== 'string' || !data.title.trim()) {
        return {
          items: [],
          validationError: 'iptv-danmu-raw/v1 校验失败：缺少必填文件级字段 title',
        };
      }
      if (typeof data.episode !== 'string' || !data.episode.trim()) {
        return {
          items: [],
          validationError: 'iptv-danmu-raw/v1 校验失败：缺少必填文件级字段 episode',
        };
      }
      if (!Array.isArray(data.comments)) {
        return {
          items: [],
          validationError: 'iptv-danmu-raw/v1 校验失败：缺少必填文件级字段 comments 数组',
        };
      }
      iptvMeta = {
        format: data.format,
        code: typeof data.code === 'string' ? data.code : undefined,
        review_status: typeof data.review_status === 'string' ? data.review_status : undefined,
        reviewed: typeof data.reviewed === 'boolean' ? data.reviewed : undefined,
        reviewed_at: typeof data.reviewed_at === 'string' ? data.reviewed_at : undefined,
        title: data.title,
        episode: data.episode,
        stem: typeof data.stem === 'string' ? data.stem : undefined,
        source: typeof data.source === 'string' ? data.source : undefined,
        episode_id: typeof data.episode_id === 'number' ? data.episode_id : undefined,
        anime_id: typeof data.anime_id === 'number' ? data.anime_id : undefined,
        keyword: typeof data.keyword === 'string' ? data.keyword : undefined,
        fetched_at: typeof data.fetched_at === 'string' ? data.fetched_at : undefined,
        downloaded: typeof data.downloaded === 'number' ? data.downloaded : undefined,
        saved: typeof data.saved === 'number' ? data.saved : undefined,
        sampled: typeof data.sampled === 'boolean' ? data.sampled : undefined,
      };
    }

    // 1. iptv-danmu-raw/v1 & DDPlay / danmu_api default: { comments: [{ cid?, p, m }] }
    if (Array.isArray(data?.comments)) {
      data.comments.forEach(
        (c: { cid?: string | number; p?: string; m?: string }, idx: number) => {
          const parts = String(c?.p || '0,1,16777215,0').split(',');
          const time = parseFloat(parts[0]);
          if (!Number.isFinite(time) || time < 0) return;
          const mode = parseInt(parts[1], 10) || 1;
          // Support BOTH Bilibili/IPTV 8-field p (time,mode,fontSize,color,ts,pool,uidHash,danmuId)
          // and DDPlay 4-field p (time,mode,color,uid)
          const isEightField = parts.length >= 6;
          const rawColor = parseInt(isEightField ? parts[3] : parts[2], 10);
          const color =
            Number.isFinite(rawColor) && rawColor >= 0 && rawColor <= 0xffffff
              ? rawColor
              : 16777215;
          const uid = (isEightField ? parts[6] : parts[3]) || '0';
          const text = String(c?.m ?? '');
          if (text.trim()) {
            const rawRowId = isEightField ? parts[7] : c.cid;
            const uniqueId =
              rawRowId !== undefined &&
              String(rawRowId).trim() !== '' &&
              String(rawRowId).trim() !== '0'
                ? `${rawRowId}-${idx}`
                : `${isEightField ? 'iptv' : 'dd'}-${idx}`;
            items.push({
              id: uniqueId,
              time,
              mode,
              color,
              colorHex: decimalColorToHex(color),
              uid,
              text,
            });
          }
        }
      );
    }
    // 2. DPlayer: { data: [[time, type, color, author, text]] }
    else if (Array.isArray(data?.data)) {
      data.data.forEach((row: unknown, idx: number) => {
        if (Array.isArray(row) && row.length >= 5) {
          const time = Number(row[0]) || 0;
          const dpType = Number(row[1]) || 0;
          const mode = dpType === 1 ? 5 : dpType === 2 ? 4 : 1;
          const color = Number(row[2]) || 16777215;
          const uid = String(row[3] || '0');
          const text = String(row[4] || '');
          if (text.trim()) {
            items.push({
              id: `dp-${idx}`,
              time,
              mode,
              color,
              colorHex: decimalColorToHex(color),
              uid,
              text,
            });
          }
        }
      });
    }
    // 3. @dan-uni/dan-any danuni.json / ArtPlayer / Baha arrays
    else if (Array.isArray(data) || Array.isArray(data?.danmaku) || Array.isArray(data?.items)) {
      const arr = Array.isArray(data)
        ? data
        : Array.isArray(data.danmaku)
          ? data.danmaku
          : data.items;
      arr.forEach((row: Record<string, unknown>, idx: number) => {
        // Detect @dan-uni/dan-any danuni.json item: has numeric `progress` (in ms) & `content`
        const isDanuniItem =
          typeof row.progress === 'number' &&
          ('SOID' in row || 'DMID' in row || 'senderID' in row || 'content' in row);

        let time = 0;
        let mode = 1;
        if (isDanuniItem) {
          time = Number(row.progress) / 1000;
          // DanUni mode enum: 0=scroll (Bili 1), 1=bottom (Bili 4), 2=top (Bili 5)
          const rawDuMode = Number(row.mode ?? 0);
          mode = rawDuMode === 1 ? 4 : rawDuMode === 2 ? 5 : 1;
        } else {
          time = Number(row.time ?? row.timepoint ?? row.t ?? 0) || 0;
          const rawMode = Number(row.mode ?? row.position ?? 1);
          mode = rawMode === 1 || rawMode === 4 || rawMode === 5 ? rawMode : 1;
        }

        if (!Number.isFinite(time) || time < 0) return;

        let color = 16777215;
        if (typeof row.color === 'number') {
          color = row.color;
        } else if (typeof row.color === 'string') {
          color = parseInt(row.color.replace('#', ''), 16) || 16777215;
        }
        const text = String(row.content ?? row.text ?? row.m ?? '');
        const uid = String(row.senderID ?? row.uid ?? row.userid ?? row.author ?? '0');
        if (text.trim()) {
          items.push({
            id: String(row.DMID ?? `arr-${idx}`),
            time,
            mode,
            color,
            colorHex: decimalColorToHex(color),
            uid,
            text,
          });
        }
      });
    }

    items.sort((a, b) => a.time - b.time);
    return { items, videoDuration, iptvMeta };
  } catch {
    return { items: [] };
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function serializeToBiliXml(items: ParsedDanmuItem[]): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<i>',
    '  <chatserver>danmubox</chatserver>',
    '  <chatid>0</chatid>',
    '  <mission>0</mission>',
    `  <maxlimit>${items.length}</maxlimit>`,
    '  <state>0</state>',
    '  <real_name>0</real_name>',
    '  <source>k-v</source>',
  ];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const p = `${item.time.toFixed(2)},${item.mode},25,${item.color},${nowSec},0,${item.uid || '0'},${i + 1}`;
    lines.push(`  <d p="${p}">${escapeXml(item.text)}</d>`);
  }
  lines.push('</i>');
  return lines.join('\n');
}

export function serializeToDdplayJson(items: ParsedDanmuItem[]): string {
  return JSON.stringify(
    {
      count: items.length,
      comments: items.map((item, idx) => ({
        cid: idx + 1,
        p: `${item.time.toFixed(2)},${item.mode},${item.color},${item.uid || '0'}`,
        m: item.text,
      })),
    },
    null,
    2
  );
}

export function serializeToDplayerJson(items: ParsedDanmuItem[]): string {
  return JSON.stringify(
    {
      code: 0,
      data: items.map((item) => [
        Number(item.time.toFixed(2)),
        item.mode === 5 ? 1 : item.mode === 4 ? 2 : 0,
        item.color,
        item.uid || '0',
        item.text,
      ]),
    },
    null,
    2
  );
}

export function serializeToArtplayerJson(items: ParsedDanmuItem[]): string {
  return JSON.stringify(
    items.map((item) => ({
      text: item.text,
      time: Number(item.time.toFixed(2)),
      color: item.colorHex,
      mode: item.mode === 5 ? 1 : item.mode === 4 ? 2 : 0,
    })),
    null,
    2
  );
}

export function formatLocalDateTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function cleanIptvCommentText(raw: string, maxLen: number): string {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(maxLen || 100)));
  // Collapse control characters, newlines, and excessive whitespace into clean single spaces
  const cleaned = raw
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return chars.length > safeLimit ? chars.slice(0, safeLimit).join('') : cleaned;
}

/**
 * Deterministic uniform sampling across sorted danmaku so time distribution stays balanced.
 */
export function uniformSampleSorted<T>(sorted: T[], targetCount: number): T[] {
  if (targetCount <= 0 || sorted.length <= targetCount) return sorted;
  const result: T[] = [];
  const step = sorted.length / targetCount;
  for (let i = 0; i < targetCount; i++) {
    const idx = Math.min(sorted.length - 1, Math.floor(i * step));
    result.push(sorted[idx]);
  }
  return result;
}

export function sampleDanmuItems(
  items: ParsedDanmuItem[],
  maxComments: number
): { items: ParsedDanmuItem[]; downloaded: number; saved: number; sampled: boolean } {
  const sorted = [...items].sort((a, b) => a.time - b.time);
  const downloaded = sorted.length;
  if (!maxComments || maxComments <= 0 || downloaded <= maxComments) {
    return { items: sorted, downloaded, saved: downloaded, sampled: false };
  }
  const selected = uniformSampleSorted(sorted, maxComments);
  return { items: selected, downloaded, saved: selected.length, sampled: true };
}

export interface IptvSerializeMetaInput {
  code?: string;
  title: string;
  episode: string;
  stem?: string;
  source?: string;
  episodeId?: number;
  animeId?: number;
  keyword?: string;
  videoDuration?: number;
  fetchedAt?: string;
}

export interface IptvSerializeResult {
  json: string;
  downloaded: number;
  saved: number;
  sampled: boolean;
  meta: IptvRawMeta;
}

/**
 * Serialize normalized danmaku items into strict `iptv-danmu-raw/v1` unified JSON:
 * - Required file-level fields (4): format ("iptv-danmu-raw/v1"), title, episode, comments (sorted asc by p[1])
 * - Optional provenance fields: stem, source, episode_id, anime_id, keyword, fetched_at, downloaded, saved, sampled
 * - Required comment-level fields (strictly 2): { p, m }
 *   - p: 8-segment Bilibili-compatible comma string "time,mode,fontSize,color,timestamp,pool,userHash,danmuId"
 *        (p[1] >= 0 and <= videoDuration when known; p[2..8] cleaned to 1,25,16777215,0,0,0,0 by default)
 *   - m: cleaned text, <= 100 chars
 */
export function serializeToIptvRawV1(
  items: ParsedDanmuItem[],
  metaInput: IptvSerializeMetaInput,
  config: IptvExportConfig
): IptvSerializeResult {
  const decimals = config.timeDecimals === 2 ? 2 : 3;
  const maxTextLen = Math.max(1, Math.min(100, config.maxTextLength || 100));
  const durationLimit =
    typeof metaInput.videoDuration === 'number' &&
    Number.isFinite(metaInput.videoDuration) &&
    metaInput.videoDuration > 0
      ? metaInput.videoDuration
      : undefined;

  // 1. Clean text, validate p[1] >= 0 (and <= videoDuration when known)
  const cleaned: Array<{
    time: number;
    mode: number;
    color: number;
    text: string;
  }> = [];

  for (const item of items) {
    if (!Number.isFinite(item.time) || item.time < 0) continue;
    if (durationLimit !== undefined && item.time > durationLimit) continue;
    const text = cleanIptvCommentText(item.text, maxTextLen);
    if (!text) continue;
    cleaned.push({
      time: item.time,
      mode: item.mode === 4 || item.mode === 5 ? item.mode : 1,
      color:
        Number.isFinite(item.color) && item.color >= 0 && item.color <= 0xffffff
          ? Math.floor(item.color)
          : 16777215,
      text,
    });
  }

  // 2. Sort strictly ascending by p[1]
  cleaned.sort((a, b) => a.time - b.time);

  const downloaded = cleaned.length;
  const shouldSample = config.maxComments > 0 && downloaded > config.maxComments;
  const selected = shouldSample
    ? uniformSampleSorted(cleaned, config.maxComments)
    : cleaned;
  const sampled = selected.length < downloaded;

  // 3. Emit strictly { p, m } comments with 8-segment Bilibili-compatible p string
  const comments = selected.map((c) => {
    const timeStr = c.time.toFixed(decimals);
    const p = config.normalizePlaceholderFields
      ? `${timeStr},1,25,16777215,0,0,0,0`
      : `${timeStr},${c.mode},25,${c.color},0,0,0,0`;
    return { p, m: c.text };
  });

  // 3.5 Optionally prepend IPTV close-hint danmu on final export (avoid duplicate insertion)
  if (
    config.prependCloseHint === true &&
    comments.length > 0 &&
    !comments.slice(0, 3).some((c) => c.m.includes('弹幕已装填'))
  ) {
    const featureCount = comments.length;
    const firstTime = selected[0]?.time ?? 0;
    const hintTime =
      firstTime >= 1.0 && (durationLimit === undefined || durationLimit >= 1.0)
        ? 1.0
        : 0.0;
    comments.unshift({
      p: `${hintTime.toFixed(decimals)},1,25,16777215,0,0,0,0`,
      m: `【${featureCount} 条弹幕已装填，按菜单键或下键可关闭】`,
    });
  }

  const saved = comments.length;

  const safeCode = typeof metaInput.code === 'string' ? metaInput.code.trim() : '';
  const safeTitle = (metaInput.title || '未命名作品').trim();
  const safeEpisode = (metaInput.episode || '第1集').trim();
  const fetchedAt = metaInput.fetchedAt || formatLocalDateTime();

  const payload: Record<string, unknown> = {
    format: IPTV_DANMU_RAW_FORMAT,
    code: safeCode,
  };

  if (config.includeProvenance && metaInput.stem) {
    payload.stem = metaInput.stem;
  }

  payload.title = safeTitle;
  payload.episode = safeEpisode;

  if (config.includeProvenance) {
    if (
      typeof metaInput.episodeId === 'number' &&
      Number.isFinite(metaInput.episodeId)
    ) {
      payload.episode_id = metaInput.episodeId;
    }
    if (
      typeof metaInput.animeId === 'number' &&
      Number.isFinite(metaInput.animeId)
    ) {
      payload.anime_id = metaInput.animeId;
    }
    if (metaInput.keyword && metaInput.keyword.trim()) {
      payload.keyword = metaInput.keyword.trim();
    }
    if (metaInput.source && metaInput.source.trim()) {
      payload.source = metaInput.source.trim();
    }
    payload.fetched_at = fetchedAt;
    payload.downloaded = downloaded;
    payload.saved = saved;
    payload.sampled = sampled;
  }

  payload.comments = comments;

  const meta: IptvRawMeta = {
    format: IPTV_DANMU_RAW_FORMAT,
    code: safeCode,
    title: safeTitle,
    episode: safeEpisode,
    stem: config.includeProvenance ? metaInput.stem : undefined,
    source: config.includeProvenance ? metaInput.source : undefined,
    episode_id: config.includeProvenance ? metaInput.episodeId : undefined,
    anime_id: config.includeProvenance ? metaInput.animeId : undefined,
    keyword: config.includeProvenance ? metaInput.keyword : undefined,
    fetched_at: config.includeProvenance ? fetchedAt : undefined,
    downloaded: config.includeProvenance ? downloaded : undefined,
    saved: config.includeProvenance ? saved : undefined,
    sampled: config.includeProvenance ? sampled : undefined,
  };

  return {
    json: JSON.stringify(payload, null, 2),
    downloaded,
    saved,
    sampled,
    meta,
  };
}

function formatAssTime(sec: number): string {
  const safe = Math.max(0, sec);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function decColorToAssBgr(dec: number): string {
  const r = (dec >> 16) & 255;
  const g = (dec >> 8) & 255;
  const b = dec & 255;
  return (
    b.toString(16).padStart(2, '0') +
    g.toString(16).padStart(2, '0') +
    r.toString(16).padStart(2, '0')
  ).toUpperCase();
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, ' ');
}

/**
 * Collision-avoiding ASS subtitle generator for IINA (macOS) / PotPlayer / MPV (Windows)
 */
export function convertToAss(
  items: ParsedDanmuItem[],
  config: AssExportConfig,
  title = 'DanmuBox Export'
): string {
  const {
    resolutionX,
    resolutionY,
    fontName,
    fontSize,
    opacity,
    scrollDuration,
    staticDuration,
    outline,
    displayAreaRatio,
  } = config;

  const alphaHex = Math.round((1 - Math.max(0.1, Math.min(1, opacity))) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();

  const lineHeight = Math.round(fontSize * 1.25);
  const maxY = Math.max(lineHeight, Math.floor(resolutionY * displayAreaRatio));
  const trackCount = Math.max(1, Math.floor(maxY / lineHeight));

  const scrollTracks: { endTime: number; width: number; startTime: number }[] =
    Array.from({ length: trackCount }, () => ({
      endTime: -999,
      width: 0,
      startTime: -999,
    }));
  const topTracks: number[] = Array.from({ length: trackCount }, () => -999);
  const bottomTracks: number[] = Array.from({ length: trackCount }, () => -999);

  const header = `[Script Info]
Title: ${title}
ScriptType: v4.00+
Collisions: Normal
PlayResX: ${resolutionX}
PlayResY: ${resolutionY}
Timer: 100.0000

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Danmu,${fontName},${fontSize},&H${alphaHex}FFFFFF,&H${alphaHex}FFFFFF,&H${alphaHex}000000,&H80000000,1,0,0,0,100,100,0,0,1,${outline},0,2,20,20,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const sorted = [...items].sort((a, b) => a.time - b.time);
  const lines: string[] = [header];

  for (const item of sorted) {
    const cleanText = escapeAssText(item.text.trim());
    if (!cleanText) continue;

    // Estimate pixel width (CJK ~ 1.0em, ASCII ~ 0.55em)
    let estWidth = 0;
    for (const ch of cleanText) {
      estWidth += ch.charCodeAt(0) > 127 ? fontSize : fontSize * 0.56;
    }

    const colorTag =
      item.color !== 16777215 ? `\\c&H${decColorToAssBgr(item.color)}&` : '';

    if (item.mode === 5) {
      // Top fixed
      let chosen = 0;
      for (let i = 0; i < topTracks.length; i++) {
        if (topTracks[i] <= item.time) {
          chosen = i;
          break;
        }
        if (topTracks[i] < topTracks[chosen]) chosen = i;
      }
      topTracks[chosen] = item.time + staticDuration;
      const y = Math.round(chosen * lineHeight + lineHeight * 0.85);
      const start = formatAssTime(item.time);
      const end = formatAssTime(item.time + staticDuration);
      lines.push(
        `Dialogue: 1,${start},${end},Danmu,,0,0,0,,{\\an8\\pos(${Math.round(resolutionX / 2)},${y})${colorTag}}${cleanText}`
      );
    } else if (item.mode === 4) {
      // Bottom fixed
      let chosen = 0;
      for (let i = 0; i < bottomTracks.length; i++) {
        if (bottomTracks[i] <= item.time) {
          chosen = i;
          break;
        }
        if (bottomTracks[i] < bottomTracks[chosen]) chosen = i;
      }
      bottomTracks[chosen] = item.time + staticDuration;
      const y = Math.round(resolutionY - chosen * lineHeight - 16);
      const start = formatAssTime(item.time);
      const end = formatAssTime(item.time + staticDuration);
      lines.push(
        `Dialogue: 1,${start},${end},Danmu,,0,0,0,,{\\an2\\pos(${Math.round(resolutionX / 2)},${y})${colorTag}}${cleanText}`
      );
    } else {
      // Rolling right-to-left
      const startX = Math.round(resolutionX + estWidth / 2);
      const endX = Math.round(-estWidth / 2);
      const speed = (resolutionX + estWidth) / scrollDuration;

      let chosen = 0;
      let foundClean = false;
      for (let i = 0; i < scrollTracks.length; i++) {
        const prev = scrollTracks[i];
        const elapsed = item.time - prev.startTime;
        const prevSpeed = (resolutionX + prev.width) / scrollDuration;
        const prevTailX = resolutionX + prev.width - prevSpeed * elapsed;
        if (prevTailX < resolutionX - 24 && item.time + resolutionX / speed >= prev.endTime) {
          chosen = i;
          foundClean = true;
          break;
        }
      }
      if (!foundClean) {
        for (let i = 1; i < scrollTracks.length; i++) {
          if (scrollTracks[i].endTime < scrollTracks[chosen].endTime) {
            chosen = i;
          }
        }
      }

      scrollTracks[chosen] = {
        startTime: item.time,
        endTime: item.time + scrollDuration,
        width: estWidth,
      };

      const y = Math.round(chosen * lineHeight + lineHeight * 0.85);
      const start = formatAssTime(item.time);
      const end = formatAssTime(item.time + scrollDuration);
      lines.push(
        `Dialogue: 0,${start},${end},Danmu,,0,0,0,,{\\move(${startX},${y},${endX},${y})${colorTag}}${cleanText}`
      );
    }
  }

  return lines.join('\r\n');
}

export type OriginalDanmuFileFormat =
  | 'iptv-raw-v1'
  | 'ddplay-json'
  | 'dplayer-json'
  | 'artplayer-json'
  | 'danuni-json'
  | 'generic-json'
  | 'bili-xml';

export interface DetectedDanmuFileInfo {
  originalFormat: OriginalDanmuFileFormat;
  formatLabel: string;
  items: ParsedDanmuItem[];
  iptvMeta?: IptvRawMeta;
  videoDuration?: number;
  alreadyReviewed: boolean;
  reviewDetectedBy?: string;
  reviewedAt?: string;
  validationError?: string;
}

const REVIEWED_FILENAME_RE = /(?:^|[\s_\-[【(])已审核(?:$|[\s_\-\]】).])|已审核(?=\.[^.]+$|$)/;

/**
 * Append "_已审核" to a file name stem (before extension) if not already annotated.
 */
export function buildReviewedFileName(originalFileName: string): string {
  const trimmed = originalFileName.trim() || 'danmu.json';
  const dotIdx = trimmed.lastIndexOf('.');
  const stem = dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed;
  const ext = dotIdx > 0 ? trimmed.slice(dotIdx) : '.json';
  if (REVIEWED_FILENAME_RE.test(trimmed) || stem.includes('已审核')) {
    return `${stem}${ext}`;
  }
  return `${stem}_已审核${ext}`;
}

/**
 * Detect original danmaku file format, parse every comment, and determine whether the file
 * has already been reviewed (via JSON/XML header flags or file title marker).
 */
export function detectDanmuFileFormatAndReview(
  fileName: string,
  rawText: string
): DetectedDanmuFileInfo {
  const parsed = parseDanmuText(rawText);
  const trimmed = rawText.trim();
  const hasReviewedFileName =
    REVIEWED_FILENAME_RE.test(fileName) || fileName.includes('已审核');

  if (parsed.validationError) {
    return {
      originalFormat: 'iptv-raw-v1',
      formatLabel: 'IPTV JSON',
      items: [],
      alreadyReviewed: hasReviewedFileName,
      reviewDetectedBy: hasReviewedFileName ? '文件名含“已审核”' : undefined,
      validationError: parsed.validationError,
    };
  }

  // XML format
  if (trimmed.startsWith('<')) {
    const xmlStatusMatch = trimmed.match(/<review_status>\s*([^<]+?)\s*<\/review_status>/i);
    const xmlTimeMatch = trimmed.match(/<reviewed_at>\s*([^<]+?)\s*<\/reviewed_at>/i);
    const xmlCommentReviewed = /<!--\s*已审核/.test(trimmed);
    const headerReviewed =
      (xmlStatusMatch && xmlStatusMatch[1].includes('已审核')) || xmlCommentReviewed;
    const alreadyReviewed = Boolean(headerReviewed || hasReviewedFileName);
    return {
      originalFormat: 'bili-xml',
      formatLabel: 'B站标准 XML',
      items: parsed.items,
      alreadyReviewed,
      reviewDetectedBy: headerReviewed
        ? 'XML 抬头标注已审核'
        : hasReviewedFileName
          ? '文件名含“已审核”'
          : undefined,
      reviewedAt: xmlTimeMatch ? xmlTimeMatch[1].trim() : undefined,
    };
  }

  // JSON formats
  try {
    const data = JSON.parse(trimmed);
    let originalFormat: OriginalDanmuFileFormat = 'generic-json';
    let formatLabel = 'JSON 弹幕';

    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (data.format === IPTV_DANMU_RAW_FORMAT) {
        originalFormat = 'iptv-raw-v1';
        formatLabel = 'IPTV JSON (v1)';
      } else if (Array.isArray(data.comments)) {
        originalFormat = 'ddplay-json';
        formatLabel = '弹弹play JSON';
      } else if (Array.isArray(data.data)) {
        originalFormat = 'dplayer-json';
        formatLabel = 'DPlayer JSON';
      }
    } else if (Array.isArray(data)) {
      const sample = data[0] as Record<string, unknown> | undefined;
      if (sample && typeof sample.progress === 'number' && 'content' in sample) {
        originalFormat = 'danuni-json';
        formatLabel = 'DanUni JSON';
      } else {
        originalFormat = 'artplayer-json';
        formatLabel = 'ArtPlayer JSON';
      }
    }

    const headerReviewed = Boolean(
      data &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        (data.reviewed === true ||
          (typeof data.review_status === 'string' && data.review_status.includes('已审核')) ||
          (typeof data.title === 'string' && data.title.includes('已审核')))
    );
    const reviewedAt =
      data && typeof data === 'object' && !Array.isArray(data) && typeof data.reviewed_at === 'string'
        ? data.reviewed_at
        : undefined;

    const alreadyReviewed = Boolean(headerReviewed || hasReviewedFileName);

    return {
      originalFormat,
      formatLabel,
      items: parsed.items,
      iptvMeta: parsed.iptvMeta,
      videoDuration: parsed.videoDuration,
      alreadyReviewed,
      reviewDetectedBy: headerReviewed
        ? 'JSON 抬头标注已审核'
        : hasReviewedFileName
          ? '文件名含“已审核”'
          : undefined,
      reviewedAt,
    };
  } catch {
    return {
      originalFormat: 'generic-json',
      formatLabel: '未知格式',
      items: parsed.items,
      alreadyReviewed: hasReviewedFileName,
      reviewDetectedBy: hasReviewedFileName ? '文件名含“已审核”' : undefined,
    };
  }
}

/**
 * Serialize reviewed danmaku items back into the EXACT original file format,
 * stamping the JSON/XML header with "已审核" metadata and annotating the saved filename.
 */
export function serializeReviewedDanmuInOriginalFormat(params: {
  originalFileName: string;
  originalRawText: string;
  originalFormat: OriginalDanmuFileFormat;
  items: ParsedDanmuItem[];
  iptvConfig: IptvExportConfig;
}): {
  content: string;
  fileName: string;
  mimeType: string;
  reviewedAt: string;
} {
  const { originalFileName, originalRawText, originalFormat, items, iptvConfig } = params;
  const reviewedAt = formatLocalDateTime();
  const fileName = buildReviewedFileName(originalFileName);
  const sorted = [...items].sort((a, b) => a.time - b.time);

  // 1. Bilibili XML
  if (originalFormat === 'bili-xml') {
    const nowSec = Math.floor(Date.now() / 1000);
    // Preserve original non-<d> header tags where possible
    const chatserverMatch = originalRawText.match(/<chatserver>([\s\S]*?)<\/chatserver>/i);
    const chatidMatch = originalRawText.match(/<chatid>([\s\S]*?)<\/chatid>/i);
    const sourceMatch = originalRawText.match(/<source>([\s\S]*?)<\/source>/i);
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<!-- 已审核 reviewed_at=${reviewedAt} -->`,
      '<i>',
      `  <chatserver>${chatserverMatch ? chatserverMatch[1] : 'danmubox'}</chatserver>`,
      `  <chatid>${chatidMatch ? chatidMatch[1] : '0'}</chatid>`,
      '  <mission>0</mission>',
      `  <maxlimit>${sorted.length}</maxlimit>`,
      '  <state>0</state>',
      '  <real_name>0</real_name>',
      `  <source>${sourceMatch ? sourceMatch[1] : 'k-v'}</source>`,
      '  <review_status>已审核</review_status>',
      `  <reviewed_at>${reviewedAt}</reviewed_at>`,
    ];
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      const p = `${item.time.toFixed(2)},${item.mode},25,${item.color},${nowSec},0,${item.uid || '0'},${i + 1}`;
      lines.push(`  <d p="${p}">${escapeXml(item.text)}</d>`);
    }
    lines.push('</i>');
    return {
      content: lines.join('\n'),
      fileName,
      mimeType: 'application/xml;charset=utf-8',
      reviewedAt,
    };
  }

  // 2. JSON formats — parse original object to preserve all original header keys & structure
  let origObj: Record<string, unknown> | null = null;
  try {
    const parsedOrig = JSON.parse(originalRawText.trim());
    if (parsedOrig && typeof parsedOrig === 'object' && !Array.isArray(parsedOrig)) {
      origObj = parsedOrig as Record<string, unknown>;
    }
  } catch {
    origObj = null;
  }

  if (originalFormat === 'iptv-raw-v1') {
    const decimals = iptvConfig.timeDecimals === 2 ? 2 : 3;
    const maxTextLen = Math.max(1, Math.min(100, iptvConfig.maxTextLength || 100));
    const comments = sorted
      .map((item) => {
        const text = cleanIptvCommentText(item.text, maxTextLen);
        if (!text) return null;
        const timeStr = Math.max(0, item.time).toFixed(decimals);
        const mode = item.mode === 4 || item.mode === 5 ? item.mode : 1;
        const color =
          Number.isFinite(item.color) && item.color >= 0 && item.color <= 0xffffff
            ? Math.floor(item.color)
            : 16777215;
        const p = iptvConfig.normalizePlaceholderFields
          ? `${timeStr},1,25,16777215,0,0,0,0`
          : `${timeStr},${mode},25,${color},0,0,0,0`;
        return { p, m: text };
      })
      .filter((x): x is { p: string; m: string } => x !== null);

    const nextPayload: Record<string, unknown> = {
      format: IPTV_DANMU_RAW_FORMAT,
      code: typeof origObj?.code === 'string' ? origObj.code : '',
      review_status: '已审核',
      reviewed: true,
      reviewed_at: reviewedAt,
    };

    // Preserve all original header fields in order except comments & already written keys
    if (origObj) {
      for (const [k, v] of Object.entries(origObj)) {
        if (
          k === 'format' ||
          k === 'code' ||
          k === 'review_status' ||
          k === 'reviewed' ||
          k === 'reviewed_at' ||
          k === 'comments' ||
          k === 'saved'
        ) {
          continue;
        }
        nextPayload[k] = v;
      }
    } else {
      nextPayload.title = originalFileName.replace(/\.[^/.]+$/, '');
      nextPayload.episode = '第1集';
    }

    if (origObj && 'saved' in origObj) {
      nextPayload.saved = comments.length;
    } else if (iptvConfig.includeProvenance) {
      nextPayload.saved = comments.length;
    }

    nextPayload.comments = comments;
    return {
      content: JSON.stringify(nextPayload, null, 2),
      fileName,
      mimeType: 'application/json;charset=utf-8',
      reviewedAt,
    };
  }

  if (originalFormat === 'ddplay-json') {
    const nextObj: Record<string, unknown> = {
      review_status: '已审核',
      reviewed: true,
      reviewed_at: reviewedAt,
      ...(origObj || {}),
      count: sorted.length,
      comments: sorted.map((item, idx) => ({
        cid: idx + 1,
        p: `${item.time.toFixed(2)},${item.mode},${item.color},${item.uid || '0'}`,
        m: item.text,
      })),
    };
    return {
      content: JSON.stringify(nextObj, null, 2),
      fileName,
      mimeType: 'application/json;charset=utf-8',
      reviewedAt,
    };
  }

  if (originalFormat === 'dplayer-json') {
    const nextObj: Record<string, unknown> = {
      review_status: '已审核',
      reviewed: true,
      reviewed_at: reviewedAt,
      ...(origObj || {}),
      code: typeof origObj?.code === 'number' ? origObj.code : 0,
      data: sorted.map((item) => [
        Number(item.time.toFixed(2)),
        item.mode === 5 ? 1 : item.mode === 4 ? 2 : 0,
        item.color,
        item.uid || '0',
        item.text,
      ]),
    };
    return {
      content: JSON.stringify(nextObj, null, 2),
      fileName,
      mimeType: 'application/json;charset=utf-8',
      reviewedAt,
    };
  }

  if (originalFormat === 'danuni-json') {
    const arr = sorted.map((item, idx) => ({
      progress: Math.round(item.time * 1000),
      mode: item.mode === 4 ? 1 : item.mode === 5 ? 2 : 0,
      color: item.color,
      senderID: item.uid || '0',
      DMID: item.id || String(idx + 1),
      content: item.text,
    }));
    return {
      content: JSON.stringify(arr, null, 2),
      fileName,
      mimeType: 'application/json;charset=utf-8',
      reviewedAt,
    };
  }

  if (originalFormat === 'artplayer-json') {
    return {
      content: serializeToArtplayerJson(sorted),
      fileName,
      mimeType: 'application/json;charset=utf-8',
      reviewedAt,
    };
  }

  // Generic JSON fallback (object with items/danmaku or ddplay structure)
  const fallbackObj: Record<string, unknown> = {
    review_status: '已审核',
    reviewed: true,
    reviewed_at: reviewedAt,
    ...(origObj || {}),
    count: sorted.length,
    comments: sorted.map((item, idx) => ({
      cid: idx + 1,
      p: `${item.time.toFixed(2)},${item.mode},${item.color},${item.uid || '0'}`,
      m: item.text,
    })),
  };
  return {
    content: JSON.stringify(fallbackObj, null, 2),
    fileName,
    mimeType: 'application/json;charset=utf-8',
    reviewedAt,
  };
}

export function triggerBrowserDownload(
  content: string | Blob,
  fileName: string,
  mimeType = 'application/octet-stream'
) {
  const blob =
    content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Pure TypeScript MD5 implementation for computing DanDanPlay fileHash (first 16MB of video)
 */
export async function computeFirst16MbMd5(file: File): Promise<string> {
  const slice = file.slice(0, Math.min(file.size, 16 * 1024 * 1024));
  const buffer = await slice.arrayBuffer();
  return md5ArrayBuffer(buffer);
}

function md5ArrayBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 8) >> 6) + 1;
  const words = new Uint32Array(padLen * 16);

  for (let i = 0; i < bytes.length; i++) {
    words[i >> 2] |= bytes[i] << ((i % 4) * 8);
  }
  words[bytes.length >> 2] |= 0x80 << ((bytes.length % 4) * 8);
  words[words.length - 2] = bitLen & 0xffffffff;
  words[words.length - 1] = Math.floor(bitLen / 0x100000000);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000);
  }

  for (let i = 0; i < words.length; i += 16) {
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let j = 0; j < 64; j++) {
      let F = 0;
      let g = 0;
      if (j < 16) {
        F = (B & C) | (~B & D);
        g = j;
      } else if (j < 32) {
        F = (D & B) | (~D & C);
        g = (5 * j + 1) % 16;
      } else if (j < 48) {
        F = B ^ C ^ D;
        g = (3 * j + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * j) % 16;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + K[j] + words[i + g]) >>> 0;
      B = (B + ((sum << s[j]) | (sum >>> (32 - s[j])))) >>> 0;
      A = tmp;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = [a0, b0, c0, d0];
  return out
    .map((n) =>
      [0, 8, 16, 24]
        .map((shift) => ((n >>> shift) & 0xff).toString(16).padStart(2, '0'))
        .join('')
    )
    .join('');
}

/**
 * Compute lowercase 32-char MD5 hex digest for binary data (ArrayBuffer / Uint8Array).
 */
export function computeBytesMd5(data: ArrayBuffer | Uint8Array): string {
  if (data instanceof Uint8Array) {
    const copy = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength
    );
    return md5ArrayBuffer(copy as ArrayBuffer);
  }
  return md5ArrayBuffer(data);
}

/**
 * Compute lowercase 32-char MD5 hex digest for a UTF-8 string.
 */
export function computeTextMd5(text: string): string {
  const encoded = new TextEncoder().encode(text);
  return computeBytesMd5(encoded);
}

/**
 * Format standard md5sums.txt manifest (`<md5>  <filename>` per line).
 */
export function buildMd5SumsText(
  entries: Array<{ path: string; md5: string }>
): string {
  if (entries.length === 0) return '';
  return entries.map((e) => `${e.md5}  ${e.path}`).join('\n') + '\n';
}

export interface IptvValidationResult {
  ok: boolean;
  errors: string[];
  commentCount: number;
}

/**
 * Strict pre-export validator for `iptv-danmu-raw/v1` JSON files.
 * Checks:
 * 1. Valid JSON object with 4 required fields (`format`, `title`, `episode`, `comments`).
 * 2. Every comment has `p` with strictly 8 comma-separated segments.
 * 3. `p[1]` is finite, `>= 0`, and does not exceed `videoDuration` (when provided).
 * 4. `m` is non-empty and `<= 100` characters.
 * 5. `p[1]` is strictly non-decreasing (ascending order).
 */
export function validateIptvRawV1Json(
  jsonText: string,
  options?: { videoDuration?: number; fileName?: string }
): IptvValidationResult {
  const errors: string[] = [];
  const prefix = options?.fileName ? `[${options.fileName}] ` : '';

  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      errors: [
        `${prefix}JSON 语法解析失败：${err instanceof Error ? err.message : String(err)}`,
      ],
      commentCount: 0,
    };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      errors: [`${prefix}根节点必须是 JSON 对象`],
      commentCount: 0,
    };
  }

  const obj = data as Record<string, unknown>;

  if (obj.format !== IPTV_DANMU_RAW_FORMAT) {
    errors.push(
      `${prefix}format 字段无效（期望 "${IPTV_DANMU_RAW_FORMAT}"，实际 "${String(obj.format ?? '')}"）`
    );
  }
  if (typeof obj.title !== 'string' || !obj.title.trim()) {
    errors.push(`${prefix}缺少必填字段 title 或内容为空`);
  }
  if (typeof obj.episode !== 'string' || !obj.episode.trim()) {
    errors.push(`${prefix}缺少必填字段 episode 或内容为空`);
  }
  if (!Array.isArray(obj.comments)) {
    errors.push(`${prefix}缺少必填数组字段 comments`);
    return { ok: false, errors, commentCount: 0 };
  }

  const durationLimit =
    typeof options?.videoDuration === 'number' &&
    Number.isFinite(options.videoDuration) &&
    options.videoDuration > 0
      ? options.videoDuration
      : undefined;

  let prevTime = -Infinity;
  const MAX_ERRORS = 12;

  for (let i = 0; i < obj.comments.length; i++) {
    if (errors.length >= MAX_ERRORS) {
      errors.push(`${prefix}错误过多，已截断其余条目校验`);
      break;
    }
    const c = obj.comments[i] as Record<string, unknown> | null;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errors.push(`${prefix}第 ${i + 1} 条弹幕不是有效对象`);
      continue;
    }

    if (typeof c.p !== 'string' || !c.p.trim()) {
      errors.push(`${prefix}第 ${i + 1} 条缺少 p 字段`);
      continue;
    }
    const parts = c.p.split(',');
    if (parts.length !== 8) {
      errors.push(
        `${prefix}第 ${i + 1} 条 p 字段必须严格为 8 段（当前 ${parts.length} 段：${c.p}）`
      );
      continue;
    }
    const t = Number(parts[0]);
    if (!Number.isFinite(t) || t < 0) {
      errors.push(
        `${prefix}第 ${i + 1} 条时间轴 p[1] 非法（必须 >= 0，当前 "${parts[0]}"）`
      );
    } else {
      if (durationLimit !== undefined && t > durationLimit + 0.05) {
        errors.push(
          `${prefix}第 ${i + 1} 条时间轴 p[1]=${t.toFixed(3)}s 超过片长 ${durationLimit.toFixed(2)}s`
        );
      }
      if (t < prevTime) {
        errors.push(
          `${prefix}第 ${i + 1} 条时间轴未按升序排列（${t.toFixed(3)}s < 上一条 ${prevTime.toFixed(3)}s）`
        );
      }
      prevTime = t;
    }

    if (typeof c.m !== 'string' || !c.m.trim()) {
      errors.push(`${prefix}第 ${i + 1} 条弹幕文案 m 为空`);
    } else {
      const charLen = Array.from(c.m).length;
      if (charLen > 100) {
        errors.push(
          `${prefix}第 ${i + 1} 条弹幕文案 m 超过 100 字上限（当前 ${charLen} 字）`
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    commentCount: obj.comments.length,
  };
}

