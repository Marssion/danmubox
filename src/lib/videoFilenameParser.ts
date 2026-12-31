/**
 * Smart Chinese / IPTV video filename parser & local video duration reader.
 * - Splits messy broadcast/IPTV filenames such as:
 *   - "哈小浪上学记之童趣时光(杜比)01.mp4"
 *   - "我的博士老公01.mp4"
 *   - "无常录01.ts"
 *   - "赴山海S01E28 @qiyi"
 *   - "葬送的芙莉莲.S01E01.1080p.mkv"
 *   into structured { cleanTitle, episodeNumber, seasonNumber, year, mediaTags, extension, explicitPlatform, searchCandidates }.
 * - Reads real local video duration in browser:
 *   1. HTML5 <video preload="metadata"> for standard MP4/WebM/MOV/MKV
 *   2. Pure-JS MP4 moov/mvhd box parser fallback (works even for HEVC/Dolby MP4s Chrome cannot decode)
 *   3. Pure-JS MPEG-TS (.ts / .m2ts) head+tail PCR/PTS duration parser (instant even on multi-GB broadcast TS files!)
 */

export interface ParsedVideoFilename {
  rawFileName: string;
  extension: string;
  explicitPlatform?: string;
  cleanTitle: string;
  episodeNumber?: number;
  seasonNumber?: number;
  year?: number;
  mediaTags: string[];
  /** Ordered search keywords to try against upstream search API (most specific -> broader fallback) */
  searchCandidates: string[];
}

const KNOWN_VIDEO_EXT_RE =
  /\.(mp4|mkv|ts|m2ts|mts|mov|avi|flv|webm|wmv|m4v|mpg|mpeg|rmvb|vob|f4v)$/i;

const MEDIA_TAG_PATTERNS: Array<{ re: RegExp; normalize?: (m: string) => string }> = [
  { re: /杜比全景声|Dolby[\s._-]*Atmos|Atmos/gi, normalize: () => '杜比全景声' },
  { re: /杜比视界|Dolby[\s._-]*Vision|DoVi|\bDV\b/gi, normalize: () => '杜比视界' },
  { re: /杜比|Dolby/gi, normalize: () => '杜比' },
  { re: /HDR[\s._-]*Vivid|菁彩HDR/gi, normalize: () => 'HDR Vivid' },
  { re: /HDR10\+|HDR10|HLG|\bHDR\b/gi, normalize: (m) => m.toUpperCase() },
  { re: /\b(?:4320p|8K)\b|超高清8K/gi, normalize: () => '8K' },
  { re: /\b(?:2160p|4K|UHD)\b|超高清4K/gi, normalize: () => '4K' },
  { re: /\b(?:1080p|1080i|FHD)\b|全高清/gi, normalize: () => '1080P' },
  { re: /\b(?:720p|HD)\b/gi, normalize: () => '720P' },
  { re: /\b(?:HEVC|H\.?265|x265)\b/gi, normalize: () => 'H.265' },
  { re: /\b(?:AVC|H\.?264|x264)\b/gi, normalize: () => 'H.264' },
  { re: /\b(?:AV1|AVS2|AVS3)\b/gi, normalize: (m) => m.toUpperCase() },
  { re: /\b(?:10bit|8bit|60fps|50fps|120fps|25fps|30fps)\b/gi, normalize: (m) => m },
  { re: /\b(?:WEB-DL|WEBRip|BluRay|BDRip|HDTV|DVDRip|REMUX)\b/gi, normalize: (m) => m.toUpperCase() },
  { re: /\b(?:AAC|AC3|EAC3|DDP|DD5\.1|DTS|FLAC|PCM)\b/gi, normalize: (m) => m.toUpperCase() },
  { re: /国语中字|粤语中字|国粤双语|中英双字|双语字幕|国语|粤语|原声|中字|简中|繁中|无字幕/g },
  { re: /高码率|高帧率|臻彩|蓝光|标清|高清|超清|未删减版|未删减|删减版|加长版|导演剪辑版|TV版|电视版|剧场版|完整版|重制版|修复版|测试版|正片|全集/g },
];

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseSmallInt(raw: string): number | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) {
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  if (s === '十') return 10;
  const tenIdx = s.indexOf('十');
  if (tenIdx !== -1) {
    const tensPart = s.slice(0, tenIdx);
    const onesPart = s.slice(tenIdx + 1);
    const tens = tensPart ? CN_DIGIT_MAP[tensPart] : 1;
    const ones = onesPart ? CN_DIGIT_MAP[onesPart] : 0;
    if (tens !== undefined && ones !== undefined) {
      return tens * 10 + ones;
    }
  }
  if (s.length === 1 && CN_DIGIT_MAP[s] !== undefined) {
    return CN_DIGIT_MAP[s];
  }
  return undefined;
}

function pushUnique(list: string[], value: string) {
  const clean = value.trim();
  if (!clean) return;
  if (!list.includes(clean)) {
    list.push(clean);
  }
}

/**
 * Clean a title string by collapsing redundant separators and dangling brackets.
 */
function tidyTitle(raw: string): string {
  return raw
    .replace(/[（(]\s*[)）]/g, ' ')
    .replace(/\[[\s._-]*\]/g, ' ')
    .replace(/【[\s._-]*】/g, ' ')
    .replace(/[_｜|]+/g, ' ')
    .replace(/(?<![A-Za-z0-9])\.(?![A-Za-z0-9])/g, ' ')
    .replace(/\.+/g, ' ')
    .replace(/\s*[-–—~·]+\s*$/g, '')
    .replace(/^\s*[-–—~·]+\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Intelligently parse a local video filename into title, episode, season, format tags, and fallback search terms.
 */
export function parseVideoFilename(rawFileName: string): ParsedVideoFilename {
  let working = rawFileName.trim();
  const mediaTags: string[] = [];

  // 1. Extract explicit @platform suffix if present
  let explicitPlatform: string | undefined;
  const platformMatch = working.match(/\s*@([a-zA-Z0-9_-]+)\s*$/);
  if (platformMatch) {
    explicitPlatform = platformMatch[1].trim();
    working = working.slice(0, platformMatch.index).trim();
  }

  // 2. Strip file extension
  let extension = '';
  const extMatch = working.match(KNOWN_VIDEO_EXT_RE);
  if (extMatch) {
    extension = extMatch[1].toLowerCase();
    working = working.slice(0, extMatch.index).trim();
  }

  // 3. Extract bracketed metadata tags first — e.g. "(杜比)", "[4K HDR]", "【国语】", "(2026)"
  let year: number | undefined;
  working = working.replace(/[（(\[【]([^）)\]】]{1,40})[）)\]】]/g, (full, inner: string) => {
    const trimmed = inner.trim();
    // Pure year like (2026) or (2024)
    if (/^(19\d{2}|20\d{2})$/.test(trimmed)) {
      year = parseInt(trimmed, 10);
      return ' ';
    }
    // Check if inner text is an explicit episode tag like (01) / (第01集) / (EP01)
    if (/^(?:第?\s*\d{1,4}\s*[集话話回期]|EP?\s*\d{1,4})$/i.test(trimmed)) {
      return ` ${trimmed} `;
    }
    // Check if inner text consists primarily of technical/version/audio/video tags
    let probe = trimmed;
    const foundHere: string[] = [];
    for (const { re, normalize } of MEDIA_TAG_PATTERNS) {
      re.lastIndex = 0;
      probe = probe.replace(re, (m) => {
        pushUnique(foundHere, normalize ? normalize(m) : m);
        return ' ';
      });
    }
    const leftover = probe.replace(/[\s,，、/+._-]+/g, '');
    if (foundHere.length > 0 && leftover.length <= 2) {
      for (const t of foundHere) pushUnique(mediaTags, t);
      return ' ';
    }
    // If bracket contains short IPTV provider/spec words like "高码" "单声道" "立体声" "配音"
    if (/^(?:高码|低码|立体声|单声道|环绕声|全景声|原画|无台标|去台标|台标|播出版|送审版|网播版|央视版|卫视版)$/i.test(trimmed)) {
      pushUnique(mediaTags, trimmed);
      return ' ';
    }
    return full;
  });

  // 4. Extract standalone technical/format tags outside brackets
  for (const { re, normalize } of MEDIA_TAG_PATTERNS) {
    re.lastIndex = 0;
    working = working.replace(re, (m) => {
      pushUnique(mediaTags, normalize ? normalize(m) : m);
      return ' ';
    });
  }

  // 5. Extract season & episode numbers (from most explicit patterns to trailing episode digits)
  let seasonNumber: number | undefined;
  let episodeNumber: number | undefined;

  // 5a. S01E28 / S1E1 / s02.e05 / S01EP08
  const sXeY = working.match(/(?:^|[\s._\-\u4e00-\u9fa5])S(\d{1,2})\s*[._-]?\s*E(?:P)?(\d{1,4})(?!\d)/i);
  if (sXeY && sXeY.index !== undefined) {
    seasonNumber = parseInt(sXeY[1], 10);
    episodeNumber = parseInt(sXeY[2], 10);
    const prefixKeep = /[\u4e00-\u9fa5]/.test(sXeY[0][0]) ? sXeY[0][0] : ' ';
    working =
      working.slice(0, sXeY.index) +
      prefixKeep +
      ' ' +
      working.slice(sXeY.index + sXeY[0].length);
  }

  // 5b. 第X集 / 第X话 / 第X回 / 第X期
  if (episodeNumber === undefined) {
    const cnEp = working.match(/第\s*(\d{1,4}|[一二两三四五六七八九十零〇]{1,4})\s*[集话話回期]/);
    if (cnEp && cnEp.index !== undefined) {
      episodeNumber = parseChineseSmallInt(cnEp[1]);
      working =
        working.slice(0, cnEp.index) +
        ' ' +
        working.slice(cnEp.index + cnEp[0].length);
    }
  }

  // 5c. EP01 / E01 / Ep.12
  if (episodeNumber === undefined) {
    const epRe = working.match(/(?:^|[\s._\-\u4e00-\u9fa5])E(?:P)?[._\-\s]?(\d{1,4})(?!\d)/i);
    if (epRe && epRe.index !== undefined) {
      episodeNumber = parseInt(epRe[1], 10);
      const prefixKeep = /[\u4e00-\u9fa5]/.test(epRe[0][0]) ? epRe[0][0] : ' ';
      working =
        working.slice(0, epRe.index) +
        prefixKeep +
        ' ' +
        working.slice(epRe.index + epRe[0].length);
    }
  }

  // 5d. Standalone season marker (keep season info; optionally keep in title if needed)
  if (seasonNumber === undefined) {
    const cnSeason = working.match(/第\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[季部]/);
    if (cnSeason) {
      seasonNumber = parseChineseSmallInt(cnSeason[1]);
    } else {
      const enSeason = working.match(/(?:^|[\s._-])S(\d{1,2})(?=$|[\s._-])/i);
      if (enSeason && enSeason.index !== undefined) {
        seasonNumber = parseInt(enSeason[1], 10);
        working =
          working.slice(0, enSeason.index) +
          ' ' +
          working.slice(enSeason.index + enSeason[0].length);
      }
    }
  }

  // 5e. Extract standalone year token if present (e.g. "无常录.2026.01")
  if (year === undefined) {
    working = working.replace(/(?:^|[\s._-])(19[5-9]\d|20[0-3]\d)(?=$|[\s._-])/g, (_full, yStr: string) => {
      year = parseInt(yStr, 10);
      return ' ';
    });
  }

  // 5f. Trailing episode number — CRITICAL for IPTV files like:
  // "无常录01", "我的博士老公01", "哈小浪上学记之童趣时光 01", "唐朝诡事录-12", "庆余年_003"
  working = working.trim();
  if (episodeNumber === undefined) {
    // Case 1: Separated trailing number like "无常录 01", "无常录_1", "无常录-12", "无常录.05"
    const sepTrailing = working.match(/^(.*?)[\s._\-–—]+(\d{1,4})$/);
    if (sepTrailing && sepTrailing[1].trim().length >= 1) {
      const num = parseInt(sepTrailing[2], 10);
      const isLikelyYear = sepTrailing[2].length === 4 && num >= 1950 && num <= 2039;
      if (!isLikelyYear && num > 0 && num <= 2000) {
        episodeNumber = num;
        working = sepTrailing[1].trim();
      }
    }
  }

  if (episodeNumber === undefined) {
    // Case 2: Directly attached 2~3 digit number at the end of Chinese/Latin title
    // e.g. "无常录01", "我的博士老公01", "庆余年12", "甄嬛传076"
    // Note: intentionally require >= 2 digits (e.g. "01".."999") when directly glued without separator
    // so sequel titles like "流浪地球2" or "庆余年2" are NOT wrongly stripped into episode 2!
    const gluedTrailing = working.match(/^(.*?[\u4e00-\u9fa5A-Za-z])(\d{2,3})$/);
    if (gluedTrailing && gluedTrailing[1].trim().length >= 2) {
      const num = parseInt(gluedTrailing[2], 10);
      if (num > 0 && num <= 999) {
        episodeNumber = num;
        working = gluedTrailing[1].trim();
      }
    }
  }

  // Also clean any trailing "全X集" / "共X集"
  working = working.replace(/[（(\[【]?\s*[全共]\s*\d{1,4}\s*[集话話]\s*[）)\]】]?/g, ' ');

  const cleanTitle = tidyTitle(working) || tidyTitle(rawFileName.replace(KNOWN_VIDEO_EXT_RE, ''));

  // 6. Build ordered searchCandidates (from full cleanTitle to helpful shorter stems if needed)
  const searchCandidates: string[] = [];
  pushUnique(searchCandidates, cleanTitle);

  // If title has subtitle connector like "哈小浪上学记之童趣时光" -> also add "哈小浪上学记"
  const zhiIdx = cleanTitle.indexOf('之');
  if (zhiIdx >= 2 && cleanTitle.length - zhiIdx >= 3) {
    pushUnique(searchCandidates, cleanTitle.slice(0, zhiIdx).trim());
  }
  const colonSplit = cleanTitle.split(/[:：\-—]/).map((s) => s.trim()).filter(Boolean);
  if (colonSplit.length > 1 && colonSplit[0].length >= 2) {
    pushUnique(searchCandidates, colonSplit[0]);
  }
  // Strip trailing "第X季/第X部" as a broader fallback if the exact season title doesn't match
  const withoutSeason = cleanTitle
    .replace(/\s*第\s*(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[季部]\s*$/g, '')
    .trim();
  if (withoutSeason.length >= 2 && withoutSeason !== cleanTitle) {
    pushUnique(searchCandidates, withoutSeason);
  }
  // Strip trailing remaining brackets if any
  const withoutBrackets = cleanTitle.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '').trim();
  if (withoutBrackets.length >= 2 && withoutBrackets !== cleanTitle) {
    pushUnique(searchCandidates, withoutBrackets);
  }

  return {
    rawFileName,
    extension,
    explicitPlatform,
    cleanTitle,
    episodeNumber,
    seasonNumber,
    year,
    mediaTags,
    searchCandidates,
  };
}

/**
 * Extract numeric episode index from an upstream EpisodeItem title like:
 * "【imgo】第1集 红轿惊梦", "第03集", "EP12", "01", etc.
 */
export function extractEpisodeNumberFromTitle(
  episodeTitle: string,
  fallbackIndex: number
): number {
  const s = (episodeTitle || '').trim();
  const mCn = s.match(/第\s*(\d{1,4})\s*[集话話回期]/);
  if (mCn) return parseInt(mCn[1], 10);

  const mEp = s.match(/(?:^|[^A-Za-z])E(?:P)?[._\-\s]?(\d{1,4})(?!\d)/i);
  if (mEp) return parseInt(mEp[1], 10);

  // Leading pure number like "01 红轿惊梦" or "1. xxx"
  const mLead = s.match(/^(?:【[^】]*】\s*)?(\d{1,4})(?=\s|[.\-_:：]|$)/);
  if (mLead) return parseInt(mLead[1], 10);

  return fallbackIndex;
}

/**
 * Normalize a title for fuzzy comparison between local filename and API search results.
 */
export function normalizeTitleForCompare(title: string): string {
  return (title || '')
    .replace(/from\s+[a-z0-9_-]+$/i, '')
    .replace(/[【\[（(][^】\]）)]*[】\]）)]/g, '')
    .replace(/[\s·•:：\-–—_.,，。!！?？'"“”‘’]/g, '')
    .toLowerCase();
}

function extractCandidateSeasonNumber(animeTitle: string): number | undefined {
  const s = (animeTitle || '').replace(/from\s+[a-z0-9_-]+$/i, '');
  const mDigit = s.match(/第\s*(\d{1,2})\s*[季部期]/);
  if (mDigit) return parseInt(mDigit[1], 10);
  const mCn = s.match(/第\s*([一二两三四五六七八九十]{1,2})\s*[季部期]/);
  if (mCn) {
    const map: Record<string, number> = {
      一: 1,
      二: 2,
      两: 2,
      三: 3,
      四: 4,
      五: 5,
      六: 6,
      七: 7,
      八: 8,
      九: 9,
      十: 10,
    };
    if (map[mCn[1]]) return map[mCn[1]];
  }
  const mS = s.match(/\bS0?([1-9]\d?)\b/i);
  if (mS) return parseInt(mS[1], 10);
  return undefined;
}

/**
 * Score how well an upstream anime title matches the parsed local filename
 * (optionally boosted by online-resolved aliases & season number).
 */
export function scoreAnimeTitleMatch(
  animeTitle: string,
  parsed: ParsedVideoFilename,
  extra?: { aliases?: string[]; resolvedSeasonNumber?: number }
): number {
  const normAnime = normalizeTitleForCompare(animeTitle);
  const targets = [parsed.cleanTitle, ...(extra?.aliases || [])]
    .map((t) => normalizeTitleForCompare(t))
    .filter(Boolean);
  if (!normAnime || targets.length === 0) return 0;

  let score = 0;
  for (const normTarget of targets) {
    let s = 0;
    if (normAnime === normTarget) {
      s = 100;
    } else if (normAnime.startsWith(normTarget) || normTarget.startsWith(normAnime)) {
      const ratio =
        Math.min(normAnime.length, normTarget.length) /
        Math.max(normAnime.length, normTarget.length);
      s = 65 + Math.round(ratio * 25);
    } else if (normAnime.includes(normTarget) || normTarget.includes(normAnime)) {
      const ratio =
        Math.min(normAnime.length, normTarget.length) /
        Math.max(normAnime.length, normTarget.length);
      s = 45 + Math.round(ratio * 25);
    } else {
      const targetChars = new Set(Array.from(normTarget));
      let hit = 0;
      for (const ch of Array.from(normAnime)) {
        if (targetChars.has(ch)) hit++;
      }
      s = Math.round((hit / Math.max(normTarget.length, normAnime.length)) * 40);
    }
    if (s > score) score = s;
  }

  // Year bonus
  if (parsed.year && animeTitle.includes(String(parsed.year))) {
    score += 12;
  }

  // Season bonus / mismatch penalty (uses explicit filename season OR online-resolved season)
  const targetSeason = parsed.seasonNumber || extra?.resolvedSeasonNumber;
  const candSeason = extractCandidateSeasonNumber(animeTitle);
  if (targetSeason) {
    const sNum = String(targetSeason);
    const cnNums = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    const cn = cnNums[targetSeason] || '';
    const matchesSeason =
      candSeason === targetSeason ||
      (targetSeason === 1 && candSeason === undefined) ||
      animeTitle.includes(`第${sNum}季`) ||
      (cn && animeTitle.includes(`第${cn}季`)) ||
      animeTitle.includes(`第${sNum}部`) ||
      (cn && animeTitle.includes(`第${cn}部`)) ||
      new RegExp(`S0?${sNum}\\b`, 'i').test(animeTitle) ||
      (targetSeason > 1 && normAnime.endsWith(sNum));

    if (matchesSeason) {
      score += 32;
    } else if (candSeason !== undefined && candSeason !== targetSeason) {
      score -= 40;
    }
  }

  return score;
}

// ============================================================
// Local Video File Duration Readers (HTML5 + MP4 mvhd + MPEG-TS PCR/PTS)
// ============================================================

export interface LocalVideoDurationResult {
  durationSec?: number;
  method?: 'html5' | 'mp4-mvhd' | 'mpegts';
  note?: string;
}

function readDurationViaHtml5Video(file: File, timeoutMs = 4500): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    const objectUrl = URL.createObjectURL(file);
    let settled = false;

    const cleanup = (val: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(objectUrl);
      resolve(val);
    };

    const timer = window.setTimeout(() => cleanup(null), timeoutMs);

    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        cleanup(Math.round(video.duration));
      } else {
        cleanup(null);
      }
    };
    video.onerror = () => cleanup(null);
    video.src = objectUrl;
  });
}

/**
 * Pure-JS MP4/MOV `mvhd` atom scanner (reads head + tail slices so even multi-GB HEVC/Dolby MP4s work instantly).
 */
function scanBufferForMvhdDuration(buf: ArrayBuffer): number | null {
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const len = bytes.length;

  // Search for ASCII "mvhd" (0x6D 0x76 0x68 0x64)
  for (let i = 4; i + 28 < len; i++) {
    if (
      bytes[i] === 0x6d &&
      bytes[i + 1] === 0x76 &&
      bytes[i + 2] === 0x68 &&
      bytes[i + 3] === 0x64
    ) {
      const boxSize = view.getUint32(i - 4, false);
      if (boxSize < 100 || boxSize > 256) continue;
      const version = bytes[i + 4];
      if (version === 0 && i + 24 <= len) {
        const timescale = view.getUint32(i + 16, false);
        const duration = view.getUint32(i + 20, false);
        if (timescale > 0 && duration > 0) {
          const sec = duration / timescale;
          if (sec >= 1 && sec <= 86400) return Math.round(sec);
        }
      } else if (version === 1 && i + 36 <= len) {
        const timescale = view.getUint32(i + 24, false);
        const durHi = view.getUint32(i + 28, false);
        const durLo = view.getUint32(i + 32, false);
        const duration = durHi * 0x100000000 + durLo;
        if (timescale > 0 && duration > 0) {
          const sec = duration / timescale;
          if (sec >= 1 && sec <= 86400) return Math.round(sec);
        }
      }
    }
  }
  return null;
}

async function readDurationViaMp4Mvhd(file: File): Promise<number | null> {
  const CHUNK = 2 * 1024 * 1024; // 2 MB head + 2 MB tail
  try {
    const headBuf = await file.slice(0, Math.min(file.size, CHUNK)).arrayBuffer();
    const headDur = scanBufferForMvhdDuration(headBuf);
    if (headDur !== null) return headDur;

    if (file.size > CHUNK) {
      const tailStart = Math.max(0, file.size - CHUNK);
      const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
      const tailDur = scanBufferForMvhdDuration(tailBuf);
      if (tailDur !== null) return tailDur;
    }
  } catch {
    // ignore slice read error
  }
  return null;
}

/**
 * Extract 90kHz timestamps (PCR and/or PES PTS) from an MPEG-TS buffer chunk.
 */
function extractMpegTsTimestamps90k(
  bytes: Uint8Array
): { pcrs: number[]; ptss: number[] } {
  const pcrs: number[] = [];
  const ptss: number[] = [];
  const len = bytes.length;
  if (len < 188 * 4) return { pcrs, ptss };

  // Detect stride (188 for standard .ts, 192 for .m2ts) and initial sync offset
  let stride = 188;
  let startOffset = -1;

  for (const candidateStride of [188, 192]) {
    const maxProbe = Math.min(len - candidateStride * 4, candidateStride * 4);
    for (let off = 0; off < maxProbe; off++) {
      if (
        bytes[off] === 0x47 &&
        bytes[off + candidateStride] === 0x47 &&
        bytes[off + candidateStride * 2] === 0x47 &&
        bytes[off + candidateStride * 3] === 0x47
      ) {
        stride = candidateStride;
        startOffset = off;
        break;
      }
    }
    if (startOffset !== -1) break;
  }

  if (startOffset === -1) return { pcrs, ptss };

  for (let pos = startOffset; pos + 188 <= len; pos += stride) {
    if (bytes[pos] !== 0x47) continue;

    const pusi = (bytes[pos + 1] & 0x40) !== 0;
    const afc = (bytes[pos + 3] >> 4) & 0x03;
    let payloadOff = pos + 4;

    // Adaptation field present (afc === 2 or 3)
    if (afc === 2 || afc === 3) {
      const afLen = bytes[pos + 4];
      if (afLen >= 7 && pos + 12 <= len) {
        const flags = bytes[pos + 5];
        // PCR flag is bit 4 (0x10)
        if ((flags & 0x10) !== 0) {
          const b0 = bytes[pos + 6];
          const b1 = bytes[pos + 7];
          const b2 = bytes[pos + 8];
          const b3 = bytes[pos + 9];
          const b4 = bytes[pos + 10];
          // 33-bit PCR base in 90kHz ticks
          const pcrBase =
            b0 * 0x2000000 +
            ((b1 << 17) | (b2 << 9) | (b3 << 1) | (b4 >> 7));
          if (Number.isFinite(pcrBase) && pcrBase >= 0) {
            pcrs.push(pcrBase);
          }
        }
      }
      payloadOff = pos + 5 + afLen;
    }

    // Payload unit start -> inspect PES header for PTS
    if ((afc === 1 || afc === 3) && pusi && payloadOff + 14 <= pos + 188) {
      if (
        bytes[payloadOff] === 0x00 &&
        bytes[payloadOff + 1] === 0x00 &&
        bytes[payloadOff + 2] === 0x01
      ) {
        const streamId = bytes[payloadOff + 3];
        // Video (0xE0..0xEF) or Audio (0xC0..0xDF) streams
        if (
          (streamId >= 0xe0 && streamId <= 0xef) ||
          (streamId >= 0xc0 && streamId <= 0xdf)
        ) {
          const ptsDtsFlags = (bytes[payloadOff + 7] >> 6) & 0x03;
          if (ptsDtsFlags === 2 || ptsDtsFlags === 3) {
            const p = payloadOff + 9;
            if (p + 5 <= pos + 188) {
              const pts =
                ((bytes[p] & 0x0e) / 2) * 0x40000000 +
                ((bytes[p + 1] << 22) |
                  ((bytes[p + 2] & 0xfe) << 14) |
                  (bytes[p + 3] << 7) |
                  (bytes[p + 4] >> 1));
              if (Number.isFinite(pts) && pts >= 0) {
                ptss.push(pts);
              }
            }
          }
        }
      }
    }
  }

  return { pcrs, ptss };
}

function diffTs90kToSec(first90k: number, last90k: number): number | null {
  const WRAP_33BIT = 0x200000000; // 2^33
  let diff = last90k - first90k;
  if (diff < 0) {
    diff += WRAP_33BIT;
  }
  const sec = diff / 90000;
  if (!Number.isFinite(sec) || sec < 1 || sec > 43200) return null;
  return Math.round(sec);
}

async function readDurationViaMpegTs(file: File): Promise<number | null> {
  const SLICE_SIZE = 512 * 1024; // 512 KB head & tail -> < 30ms even for 4GB .ts!
  try {
    const headBuf = await file.slice(0, Math.min(file.size, SLICE_SIZE)).arrayBuffer();
    const tailStart = Math.max(0, file.size - SLICE_SIZE);
    const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();

    const head = extractMpegTsTimestamps90k(new Uint8Array(headBuf));
    const tail = extractMpegTsTimestamps90k(new Uint8Array(tailBuf));

    // Prefer PCR (broadcast clock reference), fallback to PES PTS
    if (head.pcrs.length > 0 && tail.pcrs.length > 0) {
      const firstPcr = head.pcrs[0];
      const lastPcr = tail.pcrs[tail.pcrs.length - 1];
      const dur = diffTs90kToSec(firstPcr, lastPcr);
      if (dur !== null) return dur;
    }

    if (head.ptss.length > 0 && tail.ptss.length > 0) {
      const firstPts = Math.min(...head.ptss.slice(0, 12));
      const lastPts = Math.max(...tail.ptss.slice(-12));
      const dur = diffTs90kToSec(firstPts, lastPts);
      if (dur !== null) return dur;
    }
  } catch {
    // ignore read failure
  }
  return null;
}

/**
 * Read local video file duration in seconds directly in browser without uploading the video.
 * Supports MP4/MOV/WebM/MKV (HTML5 + mvhd box fallback) AND broadcast IPTV MPEG-TS (.ts/.m2ts).
 */
export async function readLocalVideoDurationSec(
  file: File
): Promise<LocalVideoDurationResult> {
  const ext = (file.name.match(KNOWN_VIDEO_EXT_RE)?.[1] || '').toLowerCase();

  // MPEG-TS broadcast streams (.ts / .m2ts / .mts)
  if (ext === 'ts' || ext === 'm2ts' || ext === 'mts') {
    const tsDur = await readDurationViaMpegTs(file);
    if (tsDur !== null) {
      return { durationSec: tsDur, method: 'mpegts' };
    }
    return { note: 'TS 流未读取到 PCR/PTS 时长，请手动补录' };
  }

  // Standard MP4 / MOV / WebM / MKV: try HTML5 metadata first
  const html5Dur = await readDurationViaHtml5Video(file);
  if (html5Dur !== null) {
    return { durationSec: html5Dur, method: 'html5' };
  }

  // Fallback for HEVC / Dolby Vision MP4/MOV files whose codec browser cannot decode
  if (ext === 'mp4' || ext === 'm4v' || ext === 'mov' || !ext) {
    const mvhdDur = await readDurationViaMp4Mvhd(file);
    if (mvhdDur !== null) {
      return { durationSec: mvhdDur, method: 'mp4-mvhd' };
    }
  }

  return { note: '浏览器未能自动读取该封装格式时长，可手动补录' };
}
