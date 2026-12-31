/**
 * Pure media-stream classification & API manifest extractor for DanmuBox Electron Sniffer.
 *
 * Handles:
 *  1. Direct HTTP .m3u8 / #EXTM3U responses (even when URL lacks .m3u8 or Content-Type is octet-stream)
 *  2. Tencent Video (v.qq.com) `proxyhttp` / `getvinfo` nested `vinfo` JSON (assembling `ui.url + ui.hls.pt`
 *     or extracting inline `#EXTM3U` playlists + exact episode duration `td`)
 *  3. iQIYI (`cache.video.iqiyi.com/dash`) inline `#EXTM3U` & `.m3u8` URLs
 *  4. Youku (`mtop.youku.play.ups`) JSON/JSONP `m3u8_url` + duration
 *  5. MangoTV (`vod.do` / `getSource`) `.m3u8` URLs
 *  6. Bilibili (`playurl`) DASH pure-audio `.m4s` streams
 *  7. Generic JSON API responses containing `.m3u8` URLs or inline `#EXTM3U` playlists
 *  8. Ad / pre-roll / short preview filtering (Tencent `ugchsy.gtimg.com`, `vmind.qqvideo.tc.qq.com`, `<45s` clips)
 */

const AD_OR_NOISE_URL_RE =
  /(?:doubleclick|googlesyndication|google-analytics|t\.l\.qq\.com|lives\.l\.qq\.com|ad\.l\.qq\.com|cupid\.iqiyi\.com|msg\.71\.am|valf\.atm\.youku\.com|log\.mgtv\.com|data\.bilibili\.com|\/ad\/|\/ads\/|advert|beacon|report|telemetry|poster|thumb|\.(?:png|jpe?g|gif|webp|svg|ico|css|js|woff2?|ttf|vtt|srt|ass|xml)(?:\?|$))/i;

const SUSPECTED_AD_OR_SHORT_RE =
  /(?:ugchsy\.gtimg\.com|vmind\.qqvideo\.tc\.qq\.com|\/gzc_\d+_|preview|trailer|ad_|opening_ad|short_video|ugcvlive)/i;

const API_BODY_INSPECT_URL_RE =
  /(?:proxyhttp|getvinfo|getinfo|playurl|\/dash\b|getSource|vod\.do|ups\.appinfo|videoinfo|playinfo|m3u8|playlist|manifest|hls)/i;

function formatDurationBadge(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function classifyMediaStream(url, contentType) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (AD_OR_NOISE_URL_RE.test(url)) return null;

  const lowerUrl = url.toLowerCase();
  const lowerCt = String(contentType || '').toLowerCase();
  const isSuspectedShort = SUSPECTED_AD_OR_SHORT_RE.test(lowerUrl);

  // 1. HLS playlists (.m3u8 extension OR m3u8 token in path/query OR mpegurl content-type)
  const isM3u8 =
    /\.m3u8(?:\?|$|#)/i.test(lowerUrl) ||
    /[/?&=]m3u8(?:[/?&=]|$)/i.test(lowerUrl) ||
    lowerCt.includes('mpegurl') ||
    lowerCt.includes('vnd.apple.mpegurl') ||
    (/hls|playlist|manifest/i.test(lowerUrl) &&
      (lowerCt.includes('text/plain') || lowerCt.includes('mpegurl')));
  if (isM3u8) {
    return {
      kind: 'hls',
      label: isSuspectedShort ? 'HLS（疑似短片/广告）' : 'HLS (.m3u8 正片流)',
      score: isSuspectedShort ? 58 : 115,
    };
  }

  // 2. DASH manifests (.mpd)
  const isDashMpd = /\.mpd(?:\?|$|#)/i.test(lowerUrl) || lowerCt.includes('dash+xml');
  if (isDashMpd) {
    return { kind: 'dash', label: 'DASH (.mpd)', score: 86 };
  }

  // 3. Pure audio tracks (Bilibili DASH 302xx.m4s, audio/*, m4a/aac/mp3)
  const isAudioStream =
    lowerCt.startsWith('audio/') ||
    /\.(?:m4a|aac|mp3|ogg|opus)(?:\?|$|#)/i.test(lowerUrl) ||
    (/\.m4s(?:\?|$|#)/i.test(lowerUrl) && /(?:302\d\d|audio)/i.test(lowerUrl));
  if (isAudioStream) {
    return { kind: 'audio', label: '纯音轨流（极速）', score: 110 };
  }

  // 4. MP4 / fMP4 streams (deprioritize known Tencent/platform pre-roll ads & tiny trailers)
  const isMp4 =
    /\.mp4(?:\?|$|#)/i.test(lowerUrl) ||
    lowerCt.includes('video/mp4') ||
    lowerCt.includes('video/quicktime');
  if (isMp4) {
    return {
      kind: 'mp4',
      label: isSuspectedShort ? '疑似广告/短片 MP4' : 'MP4 直链',
      score: isSuspectedShort ? 34 : 84,
    };
  }

  // 5. FLV streams
  const isFlv = /\.flv(?:\?|$|#)/i.test(lowerUrl) || lowerCt.includes('video/x-flv');
  if (isFlv) {
    return {
      kind: 'flv',
      label: isSuspectedShort ? '疑似短片 FLV' : 'FLV 流',
      score: isSuspectedShort ? 36 : 80,
    };
  }

  // 6. Generic video/* streams (exclude individual tiny .ts segments)
  if (lowerCt.startsWith('video/') && !lowerCt.includes('mp2t')) {
    return {
      kind: 'video',
      label: isSuspectedShort ? '疑似短片流' : '视频流',
      score: isSuspectedShort ? 32 : 70,
    };
  }

  return null;
}

function shouldInspectResponseBody(url, contentType, contentLength) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (AD_OR_NOISE_URL_RE.test(url)) return false;
  // Never buffer huge binary files (> 3MB)
  if (Number.isFinite(contentLength) && contentLength > 3 * 1024 * 1024) return false;

  const lowerCt = String(contentType || '').toLowerCase();
  if (
    lowerCt.startsWith('image/') ||
    lowerCt.startsWith('font/') ||
    lowerCt.startsWith('video/') ||
    lowerCt.startsWith('audio/')
  ) {
    return false;
  }

  if (
    lowerCt.includes('mpegurl') ||
    lowerCt.includes('vnd.apple.mpegurl') ||
    /\.m3u8(?:\?|$|#)/i.test(url)
  ) {
    return true;
  }

  if (API_BODY_INSPECT_URL_RE.test(url)) {
    return true;
  }

  // Also catch non-extension HLS playlists served as text/plain or small octet-stream
  if (
    (lowerCt.includes('text/plain') || lowerCt.includes('octet-stream')) &&
    (!contentLength || contentLength <= 512 * 1024) &&
    /(?:video|vod|live|cdn|stream|tc\.qq|iqiyi|youku|mgtv|bilivideo|alicdn|qcloud)/i.test(url)
  ) {
    return true;
  }

  return false;
}

/**
 * Parse `#EXTM3U` content to extract total duration, master/media type, encryption/DRM status,
 * and segment count.
 */
function parseHlsManifestMeta(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('#EXTM3U')) return null;

  const lines = trimmed.split(/\r?\n/);
  let durationSec = 0;
  let segmentCount = 0;
  let variantCount = 0;
  let hasAudioOnlyMedia = false;
  let drmType = 'none'; // 'none' | 'aes128' | 'drm'

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/^#EXTINF:\s*([\d.]+)/);
      if (m) {
        const d = Number(m[1]);
        if (Number.isFinite(d) && d > 0) {
          durationSec += d;
          segmentCount += 1;
        }
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      variantCount += 1;
    } else if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line)) {
      hasAudioOnlyMedia = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      if (/METHOD=SAMPLE-AES|FAIRPLAY|WIDEVINE|PLAYREADY|skd:\/\/|CHACHA/i.test(line)) {
        drmType = 'drm';
      } else if (/METHOD=AES-128/i.test(line) && drmType !== 'drm') {
        drmType = 'aes128';
      }
    }
  }

  const isMaster = variantCount > 0 && segmentCount === 0;
  return {
    isMaster,
    durationSec: Math.round(durationSec * 10) / 10,
    segmentCount,
    variantCount,
    hasAudioOnlyMedia,
    drmType,
  };
}

function tryParseJsonOrJsonp(bodyText) {
  if (typeof bodyText !== 'string') return null;
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  // JSONP wrapper: callbackName({...});
  const jsonpMatch = trimmed.match(/^[a-zA-Z0-9_$.]+\s*\(\s*([\s\S]+?)\s*\)\s*;?$/);
  if (jsonpMatch && jsonpMatch[1]) {
    try {
      return JSON.parse(jsonpMatch[1]);
    } catch {
      return null;
    }
  }
  return null;
}

function resolveMaybeRelativeUrl(candidate, baseUrl) {
  if (!candidate || typeof candidate !== 'string') return '';
  const clean = candidate.trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  if (clean.startsWith('//')) return `https:${clean}`;
  if (baseUrl) {
    try {
      return new URL(clean, baseUrl).toString();
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Extract real feature streams (direct `.m3u8`, assembled Tencent `vinfo` `.m3u8`,
 * inline `#EXTM3U` playlists, Bilibili pure-audio `.m4s`, etc.) from an HTTP response body.
 *
 * Returns an array of candidate descriptors:
 * {
 *   url?: string,           // Direct HTTP(S) media URL (when available)
 *   inlineM3u8?: string,    // Raw `#EXTM3U` playlist text (when embedded inline in JSON)
 *   kind: 'hls' | 'audio' | 'mp4' | 'dash' | 'flv' | 'video',
 *   label: string,
 *   score: number,
 *   durationSec?: number,
 *   drmType?: 'none' | 'aes128' | 'drm',
 *   sourceTag?: string,
 * }
 */
function extractStreamsFromNetworkBody({ url, contentType, body }) {
  const results = [];
  if (typeof body !== 'string' || body.length < 12) return results;

  const trimmed = body.trimStart();

  // ------------------------------------------------------------
  // Case 1: The HTTP response body ITSELF is an `#EXTM3U` playlist!
  // (Works even if URL has NO `.m3u8` extension or Content-Type is `application/octet-stream`!)
  // ------------------------------------------------------------
  if (trimmed.startsWith('#EXTM3U')) {
    const meta = parseHlsManifestMeta(trimmed);
    if (meta) {
      const isShortAd = !meta.isMaster && meta.durationSec > 0 && meta.durationSec < 48;
      const durBadge = meta.durationSec > 0 ? ` · ${formatDurationBadge(meta.durationSec)}` : '';
      const drmBadge =
        meta.drmType === 'drm'
          ? ' · DRM加密'
          : meta.drmType === 'aes128'
            ? ' · AES'
            : '';
      const kindLabel = isShortAd
        ? `HLS 疑似广告/短片${durBadge}`
        : meta.isMaster
          ? `HLS 主清单 (.m3u8${meta.hasAudioOnlyMedia ? '·含纯音轨' : ''})${drmBadge}`
          : `HLS 正片 (.m3u8 已验真${durBadge}${drmBadge})`;

      const baseScore = isShortAd
        ? 42
        : meta.drmType === 'drm'
          ? 96
          : meta.isMaster
            ? 145
            : meta.durationSec >= 180
              ? 150
              : 132;

      results.push({
        url,
        kind: 'hls',
        label: kindLabel,
        score: baseScore,
        durationSec: meta.durationSec || undefined,
        drmType: meta.drmType,
        sourceTag: 'direct-m3u8-body',
      });
      return results;
    }
  }

  // ------------------------------------------------------------
  // Case 2: JSON / JSONP playback API response
  // ------------------------------------------------------------
  const parsed = tryParseJsonOrJsonp(body);
  if (!parsed || typeof parsed !== 'object') return results;

  const seenUrls = new Set();
  const pushCandidate = (item) => {
    const key = item.url ? item.url.split('#')[0] : `inline:${(item.inlineM3u8 || '').slice(0, 160)}`;
    if (!key || seenUrls.has(key)) return;
    seenUrls.add(key);
    results.push(item);
  };

  // 2A. Tencent Video `proxyhttp` / `getvinfo` (`vinfo` nested JSON string!)
  let tencentVinfo = null;
  if (typeof parsed.vinfo === 'string' && parsed.vinfo.trim().startsWith('{')) {
    try {
      tencentVinfo = JSON.parse(parsed.vinfo);
    } catch {
      tencentVinfo = null;
    }
  } else if (parsed.vl && Array.isArray(parsed.vl.vi)) {
    tencentVinfo = parsed;
  }

  if (tencentVinfo && tencentVinfo.vl && Array.isArray(tencentVinfo.vl.vi)) {
    for (const vi of tencentVinfo.vl.vi) {
      if (!vi || typeof vi !== 'object') continue;
      const td = Number(vi.td || 0);
      const isShortAd = td > 0 && td < 48;
      const durBadge = td > 0 ? ` · ${formatDurationBadge(td)}` : '';
      const isDrmFlag = Number(vi.drm || 0) > 0 || Number(vi.enc || 0) > 0;
      const drmBadge = isDrmFlag ? ' · 平台加密' : '';
      const uiList = vi.ul && Array.isArray(vi.ul.ui) ? vi.ul.ui : [];

      // Inline m3u8 directly on vi.ul.m3u8 or vi.m3u8
      const inlineText =
        typeof vi.m3u8 === 'string' && vi.m3u8.trimStart().startsWith('#EXTM3U')
          ? vi.m3u8
          : typeof vi.ul?.m3u8 === 'string' && vi.ul.m3u8.trimStart().startsWith('#EXTM3U')
            ? vi.ul.m3u8
            : '';
      if (inlineText) {
        const meta = parseHlsManifestMeta(inlineText);
        const effDur = td || meta?.durationSec || 0;
        const effBadge = effDur > 0 ? ` · ${formatDurationBadge(effDur)}` : '';
        const effDrm = meta?.drmType === 'drm' || isDrmFlag ? 'drm' : meta?.drmType || 'none';
        pushCandidate({
          inlineM3u8: inlineText,
          kind: 'hls',
          label: isShortAd
            ? `腾讯内嵌 HLS 短片${effBadge}`
            : `腾讯视频正片 (.m3u8 内嵌清单${effBadge}${drmBadge})`,
          score: isShortAd ? 40 : effDrm === 'drm' ? 105 : 148,
          durationSec: effDur || undefined,
          drmType: effDrm,
          sourceTag: 'tencent-vinfo-inline',
        });
      }

      // Direct / assembled HLS URLs inside `vl.vi[].ul.ui[]`
      for (let idx = 0; idx < uiList.length; idx++) {
        const ui = uiList[idx];
        if (!ui || typeof ui !== 'object') continue;
        const base = typeof ui.url === 'string' ? ui.url.trim() : '';
        const hlsPt = ui.hls && typeof ui.hls.pt === 'string' ? ui.hls.pt.trim() : '';

        let finalUrl = '';
        if (hlsPt) {
          finalUrl = resolveMaybeRelativeUrl(hlsPt, base);
        } else if (base && /\.m3u8(?:\?|$)/i.test(base)) {
          finalUrl = base;
        } else if (base && typeof vi.fn === 'string' && vi.fvkey) {
          // MP4 fallback assembled from ui.url + fn + fvkey
          const sep = base.endsWith('/') ? '' : '/';
          finalUrl = `${base}${sep}${vi.fn}?vkey=${encodeURIComponent(String(vi.fvkey))}`;
        }

        if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) continue;
        if (AD_OR_NOISE_URL_RE.test(finalUrl)) continue;

        const isHls = /\.m3u8(?:\?|$)/i.test(finalUrl) || Boolean(hlsPt);
        const isCdnPrimary = idx === 0;
        const suspectedShort = isShortAd || SUSPECTED_AD_OR_SHORT_RE.test(finalUrl);

        pushCandidate({
          url: finalUrl,
          kind: isHls ? 'hls' : 'mp4',
          label: suspectedShort
            ? `腾讯疑似短片/广告${durBadge}`
            : isHls
              ? `腾讯视频正片 (.m3u8 源${idx + 1}${durBadge}${drmBadge})`
              : `腾讯视频 MP4${durBadge}${drmBadge}`,
          score: suspectedShort
            ? 35
            : isHls
              ? (isDrmFlag ? 104 : 146) - Math.min(idx * 2, 8) + (isCdnPrimary ? 2 : 0)
              : 94 - Math.min(idx * 2, 6),
          durationSec: td || undefined,
          drmType: isDrmFlag ? 'drm' : 'none',
          sourceTag: 'tencent-vinfo-url',
        });
      }
    }
  }

  // 2B. iQIYI `/dash` (`data.program.video[]` containing inline `m3u8` OR `mu` URL)
  const iqiyiVideos = parsed?.data?.program?.video;
  if (Array.isArray(iqiyiVideos)) {
    // Sort so selected or lowest-bitrate non-empty stream gets priority
    const ordered = [...iqiyiVideos].sort((a, b) => {
      const selDiff = (b?._selected ? 1 : 0) - (a?._selected ? 1 : 0);
      if (selDiff !== 0) return selDiff;
      return (Number(a?.scrsz ? a?.bid : 999) || 999) - (Number(b?.scrsz ? b?.bid : 999) || 999);
    });
    for (const v of ordered) {
      if (!v || typeof v !== 'object') continue;
      const durSec = Number(v.duration || parsed?.data?.dd || 0);
      const isShort = durSec > 0 && durSec < 48;
      const durBadge = durSec > 0 ? ` · ${formatDurationBadge(durSec)}` : '';
      const qBadge = v.scrsz ? ` ${v.scrsz}` : '';

      if (typeof v.m3u8 === 'string' && v.m3u8.trimStart().startsWith('#EXTM3U')) {
        const meta = parseHlsManifestMeta(v.m3u8);
        const effDur = durSec || meta?.durationSec || 0;
        const effBadge = effDur > 0 ? ` · ${formatDurationBadge(effDur)}` : '';
        pushCandidate({
          inlineM3u8: v.m3u8,
          kind: 'hls',
          label: isShort
            ? `爱奇艺短片 (.m3u8${effBadge})`
            : `爱奇艺正片 (.m3u8${qBadge}${effBadge})`,
          score: isShort ? 40 : meta?.drmType === 'drm' ? 102 : v._selected ? 148 : 138,
          durationSec: effDur || undefined,
          drmType: meta?.drmType || 'none',
          sourceTag: 'iqiyi-dash-inline',
        });
      } else if (typeof v.mu === 'string' && /^https?:\/\//i.test(v.mu)) {
        pushCandidate({
          url: v.mu,
          kind: 'hls',
          label: `爱奇艺正片 (.m3u8${qBadge}${durBadge})`,
          score: isShort ? 40 : v._selected ? 146 : 136,
          durationSec: durSec || undefined,
          drmType: 'none',
          sourceTag: 'iqiyi-dash-url',
        });
      }
    }
  }

  // 2C. Youku `ups` (`data.stream[]` with `m3u8_url`)
  const youkuStreams = parsed?.data?.stream;
  if (Array.isArray(youkuStreams)) {
    for (const s of youkuStreams) {
      if (!s || typeof s !== 'object') continue;
      if (typeof s.m3u8_url === 'string' && /^https?:\/\//i.test(s.m3u8_url)) {
        const durSec = Number(s.milliseconds_video || 0) / 1000;
        const isShort = durSec > 0 && durSec < 48;
        const durBadge = durSec > 0 ? ` · ${formatDurationBadge(durSec)}` : '';
        const stType = s.stream_type ? ` ${s.stream_type}` : '';
        const isDrm = Boolean(s.drm_type && s.drm_type !== 'default' && s.drm_type !== 'copyrightDRM');
        pushCandidate({
          url: s.m3u8_url,
          kind: 'hls',
          label: isShort
            ? `优酷短片 (.m3u8${durBadge})`
            : `优酷正片 (.m3u8${stType}${durBadge})`,
          score: isShort ? 40 : isDrm ? 100 : 144,
          durationSec: durSec || undefined,
          drmType: isDrm ? 'drm' : 'none',
          sourceTag: 'youku-ups',
        });
      }
    }
  }

  // 2D. Bilibili `playurl` DASH pure-audio tracks (`data.dash.audio` or `result.dash.audio`)
  const biliAudios = parsed?.data?.dash?.audio || parsed?.result?.dash?.audio;
  if (Array.isArray(biliAudios) && biliAudios.length > 0) {
    const sortedAud = [...biliAudios]
      .map((a) => ({
        url: a?.baseUrl || a?.base_url || '',
        bw: Number(a?.bandwidth || 0),
      }))
      .filter((a) => /^https?:\/\//i.test(a.url))
      .sort((a, b) => a.bw - b.bw);
    if (sortedAud[0]) {
      pushCandidate({
        url: sortedAud[0].url,
        kind: 'audio',
        label: `B站 DASH 纯音轨（最低码率 ${Math.round(sortedAud[0].bw / 1000)}kbps · 极速）`,
        score: 152,
        drmType: 'none',
        sourceTag: 'bilibili-dash-audio',
      });
    }
  }

  // 2E. Generic recursive walker for any `.m3u8` URL or inline `#EXTM3U` inside JSON
  // (Catches MangoTV `vod.do` `{ info: "https://...m3u8..." }`, SoHu, Migu, and any other site!)
  const walkQueue = [{ val: parsed, depth: 0 }];
  let visitedNodes = 0;
  const MAX_NODES = 600;

  while (walkQueue.length > 0 && visitedNodes < MAX_NODES) {
    const { val, depth } = walkQueue.shift();
    if (depth > 8 || val == null) continue;
    visitedNodes++;

    if (typeof val === 'string') {
      const s = val.trim();
      if (s.length < 12) continue;

      if (s.startsWith('#EXTM3U')) {
        const meta = parseHlsManifestMeta(s);
        if (meta && (meta.isMaster || meta.durationSec >= 45 || meta.segmentCount >= 5)) {
          const durBadge = meta.durationSec > 0 ? ` · ${formatDurationBadge(meta.durationSec)}` : '';
          pushCandidate({
            inlineM3u8: s,
            kind: 'hls',
            label: `内嵌 HLS 清单 (.m3u8${durBadge})`,
            score: meta.drmType === 'drm' ? 100 : 140,
            durationSec: meta.durationSec || undefined,
            drmType: meta.drmType,
            sourceTag: 'generic-json-inline-m3u8',
          });
        }
      } else if (/^https?:\/\/[^\s"'<>]+\.m3u8(?:\?[^\s"'<>]*)?$/i.test(s)) {
        if (!AD_OR_NOISE_URL_RE.test(s)) {
          const suspectedShort = SUSPECTED_AD_OR_SHORT_RE.test(s);
          pushCandidate({
            url: s,
            kind: 'hls',
            label: suspectedShort ? '接口捕获 HLS（疑似短片）' : '接口捕获正片 (.m3u8)',
            score: suspectedShort ? 52 : 138,
            drmType: 'none',
            sourceTag: 'generic-json-m3u8-url',
          });
        }
      }
      continue;
    }

    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 40); i++) {
        walkQueue.push({ val: val[i], depth: depth + 1 });
      }
    } else if (typeof val === 'object') {
      const keys = Object.keys(val);
      for (let i = 0; i < Math.min(keys.length, 60); i++) {
        walkQueue.push({ val: val[keys[i]], depth: depth + 1 });
      }
    }
  }

  return results;
}

module.exports = {
  AD_OR_NOISE_URL_RE,
  SUSPECTED_AD_OR_SHORT_RE,
  formatDurationBadge,
  classifyMediaStream,
  shouldInspectResponseBody,
  parseHlsManifestMeta,
  extractStreamsFromNetworkBody,
};
