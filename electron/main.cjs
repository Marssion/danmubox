const {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  session,
  shell,
} = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

let mainWindow = null;
let snifferWindow = null;
let serverProc = null;
let activePort = Number(process.env.DANMUBOX_PORT || 38123);

const appRoot = path.resolve(__dirname, '..');
const SNIFFER_PARTITION = 'persist:danmubox-web';
const DESKTOP_CHROME_UA =
  process.platform === 'darwin'
    ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
    : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// In-memory sniffed stream store & throttle state
let snifferSessionAttached = false;
let sniffedStreamMap = new Map();
let requestHeaderCache = new Map();
let snifferEmitTimer = null;
let pendingAutoCaptureDeadline = 0;

function resolveBundledFfmpegPath() {
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    path.join(process.resourcesPath || '', 'ffmpeg-bin', exeName),
    path.join(appRoot, 'node_modules', 'ffmpeg-static', exeName),
    path.join(process.resourcesPath || '', 'app', 'node_modules', 'ffmpeg-static', exeName),
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', exeName),
    path.join(process.resourcesPath || '', exeName),
  ];
  try {
    const ffmpegStatic = require('ffmpeg-static');
    if (typeof ffmpegStatic === 'string' && ffmpegStatic.trim()) {
      candidates.unshift(ffmpegStatic.replace('app.asar', 'app.asar.unpacked'));
      candidates.push(ffmpegStatic);
    }
  } catch {
    // optional fallback
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(p, 0o755);
        } catch {
          // ignore
        }
      }
      return p;
    }
  }
  return '';
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

async function pickAvailablePort(startPort) {
  for (let p = startPort; p < startPort + 40; p++) {
    if (await isPortFree(p)) return p;
  }
  return startPort + 41;
}

function waitForServerReady(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() >= deadline) {
          resolve(false);
        } else {
          setTimeout(attempt, 300);
        }
      });
      req.setTimeout(1500, () => {
        req.destroy();
      });
    };
    attempt();
  });
}

function stopEmbeddedServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
}

async function startEmbeddedServer() {
  activePort = await pickAvailablePort(activePort);
  const userDataDir = path.join(app.getPath('userData'), 'data');
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
  } catch {
    // ignore
  }

  const compiledEntry = path.join(appRoot, 'server.mjs');
  const devEntry = path.join(appRoot, 'server.ts');
  const bundledFfmpeg = resolveBundledFfmpegPath();

  const extraMacPath =
    process.platform === 'darwin'
      ? `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`
      : process.env.PATH || '';

  const env = {
    ...process.env,
    PATH: extraMacPath,
    NODE_ENV: 'production',
    PORT: String(activePort),
    DANMUBOX_DATA_DIR: process.env.DANMUBOX_DATA_DIR || userDataDir,
    ...(bundledFfmpeg ? { DANMUBOX_FFMPEG_PATH: bundledFfmpeg } : {}),
  };

  if (fs.existsSync(compiledEntry)) {
    // Run compiled server.mjs directly inside Electron's built-in Node.js runtime
    // (zero external Node.js installation required on end-user Mac/Windows machines)
    serverProc = spawn(process.execPath, [compiledEntry], {
      cwd: appRoot,
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: '1',
      },
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    // Local development fallback before running build:server
    serverProc = spawn(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['tsx', devEntry],
      {
        cwd: appRoot,
        env,
        stdio: 'ignore',
        windowsHide: true,
      }
    );
  }

  serverProc.on('exit', () => {
    serverProc = null;
  });

  await waitForServerReady(activePort);
}

// ============================================================
// Built-in Web Sniffer Window (Zero external tools / Python!)
// Captures real .m3u8 / .mp4 / .m4s / audio streams + Cookie/Referer
// and supports automated multi-point seek & audio capture for DRM pages.
// ============================================================

const AD_OR_NOISE_URL_RE =
  /(?:doubleclick|googlesyndication|google-analytics|t\.l\.qq\.com|lives\.l\.qq\.com|cupid\.iqiyi\.com|msg\.71\.am|valf\.atm\.youku\.com|log\.mgtv\.com|data\.bilibili\.com|\/ad\/|\/ads\/|advert|beacon|report|telemetry|poster|thumb|\.(?:png|jpe?g|gif|webp|svg|ico|css|js|woff2?|ttf|vtt|srt|ass|xml)(?:\?|$))/i;

const SUSPECTED_AD_OR_SHORT_RE =
  /(?:ugchsy\.gtimg\.com|vmind\.qqvideo\.tc\.qq\.com|\/gzc_\d+_|preview|trailer|ad_|opening_ad|short_video|ugcvlive)/i;

function classifyMediaStream(url, contentType) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (AD_OR_NOISE_URL_RE.test(url)) return null;

  const lowerUrl = url.toLowerCase();
  const lowerCt = String(contentType || '').toLowerCase();
  const isSuspectedShort = SUSPECTED_AD_OR_SHORT_RE.test(lowerUrl);

  // 1. HLS playlists (.m3u8 extension OR m3u8 anywhere in path/query OR mpegurl content-type)
  const isM3u8 =
    /\.m3u8(?:\?|$|#)/i.test(lowerUrl) ||
    /[/?&=]m3u8(?:[/?&=]|$)/i.test(lowerUrl) ||
    lowerCt.includes('mpegurl') ||
    lowerCt.includes('vnd.apple.mpegurl') ||
    (/hls|playlist|manifest/i.test(lowerUrl) && (lowerCt.includes('text/plain') || lowerCt.includes('mpegurl')));
  if (isM3u8) {
    return {
      kind: 'hls',
      label: isSuspectedShort ? 'HLS（疑似短片/广告）' : 'HLS (.m3u8 正片流)',
      score: isSuspectedShort ? 58 : 112,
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
    return { kind: 'audio', label: '纯音轨流（极速）', score: 108 };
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
      score: isSuspectedShort ? 38 : 88,
    };
  }

  // 5. FLV streams
  const isFlv = /\.flv(?:\?|$|#)/i.test(lowerUrl) || lowerCt.includes('video/x-flv');
  if (isFlv) {
    return { kind: 'flv', label: isSuspectedShort ? '疑似短片 FLV' : 'FLV 流', score: isSuspectedShort ? 40 : 82 };
  }

  // 6. Generic video/* streams (exclude individual tiny .ts segments)
  if (lowerCt.startsWith('video/') && !lowerCt.includes('mp2t')) {
    return { kind: 'video', label: isSuspectedShort ? '疑似短片流' : '视频流', score: isSuspectedShort ? 36 : 74 };
  }

  return null;
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const target = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v.join('; ') : String(v || '');
    }
  }
  return '';
}

function getSortedSniffedStreams() {
  return Array.from(sniffedStreamMap.values())
    .sort((a, b) => b.score - a.score || b.detectedAt - a.detectedAt)
    .slice(0, 24);
}

function scheduleEmitSniffedStreams() {
  if (snifferEmitTimer) return;
  snifferEmitTimer = setTimeout(() => {
    snifferEmitTimer = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('danmubox:sniffed-streams', getSortedSniffedStreams());
    }
  }, 220);
}

function emitSnifferState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const open = Boolean(snifferWindow && !snifferWindow.isDestroyed());
  const pageUrl = open ? snifferWindow.webContents.getURL() || '' : '';
  const pageTitle = open ? snifferWindow.webContents.getTitle() || '' : '';
  mainWindow.webContents.send('danmubox:sniffer-state', { open, pageUrl, pageTitle });
}

function attachSnifferWebRequestListeners(snifferSession) {
  if (snifferSessionAttached) return;
  snifferSessionAttached = true;

  snifferSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const headers = details.requestHeaders || {};
      const referer = getHeaderCaseInsensitive(headers, 'referer');
      const origin = getHeaderCaseInsensitive(headers, 'origin');
      const cookie = getHeaderCaseInsensitive(headers, 'cookie');
      const userAgent = getHeaderCaseInsensitive(headers, 'user-agent') || DESKTOP_CHROME_UA;

      if (requestHeaderCache.size > 400) {
        const firstKey = requestHeaderCache.keys().next().value;
        if (firstKey !== undefined) requestHeaderCache.delete(firstKey);
      }
      requestHeaderCache.set(details.id, {
        url: details.url,
        referer,
        origin,
        cookie,
        userAgent,
      });

      const match = classifyMediaStream(details.url, '');
      if (match) {
        const pageUrl =
          snifferWindow && !snifferWindow.isDestroyed()
            ? snifferWindow.webContents.getURL() || ''
            : '';
        const pageTitle =
          snifferWindow && !snifferWindow.isDestroyed()
            ? snifferWindow.webContents.getTitle() || ''
            : '';
        const normalizedKey = details.url.split('#')[0];
        const prev = sniffedStreamMap.get(normalizedKey);
        sniffedStreamMap.set(normalizedKey, {
          id: normalizedKey,
          url: details.url,
          kind: match.kind,
          label: match.label,
          score: match.score + (cookie ? 3 : 0) + (referer ? 2 : 0),
          contentType: prev?.contentType || '',
          referer: referer || pageUrl || prev?.referer || '',
          origin: origin || prev?.origin || '',
          cookie: cookie || prev?.cookie || '',
          userAgent,
          pageUrl,
          pageTitle,
          detectedAt: Date.now(),
        });
        if (sniffedStreamMap.size > 60) {
          const oldest = Array.from(sniffedStreamMap.entries()).sort(
            (a, b) => a[1].detectedAt - b[1].detectedAt
          )[0];
          if (oldest) sniffedStreamMap.delete(oldest[0]);
        }
        scheduleEmitSniffedStreams();
      }

      callback({ requestHeaders: headers });
    }
  );

  snifferSession.webRequest.onHeadersReceived(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const respHeaders = details.responseHeaders || {};
      const contentType = getHeaderCaseInsensitive(respHeaders, 'content-type');
      const contentLength = Number(getHeaderCaseInsensitive(respHeaders, 'content-length') || '0');
      const reqMeta = requestHeaderCache.get(details.id);
      requestHeaderCache.delete(details.id);

      const match = classifyMediaStream(details.url, contentType);
      if (match) {
        // Ignore tiny (< 100KB) non-playlist files which are usually trackers/init segments
        const isSmallNonManifest =
          match.kind !== 'hls' &&
          match.kind !== 'dash' &&
          contentLength > 0 &&
          contentLength < 100 * 1024;
        if (!isSmallNonManifest) {
          const pageUrl =
            snifferWindow && !snifferWindow.isDestroyed()
              ? snifferWindow.webContents.getURL() || ''
              : '';
          const pageTitle =
            snifferWindow && !snifferWindow.isDestroyed()
              ? snifferWindow.webContents.getTitle() || ''
              : '';
          const normalizedKey = details.url.split('#')[0];
          const prev = sniffedStreamMap.get(normalizedKey);
          const isSmallMp4Clip =
            (match.kind === 'mp4' || match.kind === 'video') &&
            contentLength > 0 &&
            contentLength < 12 * 1024 * 1024;
          const sizeBonus =
            contentLength >= 30 * 1024 * 1024
              ? 14
              : contentLength >= 12 * 1024 * 1024
                ? 6
                : isSmallMp4Clip
                  ? -24
                  : 0;
          const sizeMbText =
            contentLength >= 1024 * 1024
              ? ` · ${(contentLength / (1024 * 1024)).toFixed(1)}MB`
              : '';
          const computedLabel =
            isSmallMp4Clip && !match.label.includes('疑似')
              ? `疑似短片/广告 MP4${sizeMbText}`
              : `${match.label}${sizeMbText}`;

          sniffedStreamMap.set(normalizedKey, {
            id: normalizedKey,
            url: details.url,
            kind: match.kind,
            label: computedLabel,
            score: Math.max(10, (prev?.score || match.score) + sizeBonus),
            contentType: contentType || prev?.contentType || '',
            referer: reqMeta?.referer || prev?.referer || pageUrl || '',
            origin: reqMeta?.origin || prev?.origin || '',
            cookie: reqMeta?.cookie || prev?.cookie || '',
            userAgent: reqMeta?.userAgent || prev?.userAgent || DESKTOP_CHROME_UA,
            pageUrl,
            pageTitle,
            contentLength: contentLength || prev?.contentLength || undefined,
            detectedAt: Date.now(),
          });

          // If request cookie header wasn't populated, enrich from sniffer session cookie jar
          if (!reqMeta?.cookie && !prev?.cookie) {
            snifferSession.cookies
              .get({ url: details.url })
              .then((cookies) => {
                if (cookies && cookies.length > 0) {
                  const item = sniffedStreamMap.get(normalizedKey);
                  if (item) {
                    item.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
                    scheduleEmitSniffedStreams();
                  }
                }
              })
              .catch(() => {});
          }

          scheduleEmitSniffedStreams();
        }
      }

      callback({ responseHeaders: respHeaders });
    }
  );
}

async function openOrNavigateWebSniffer(targetUrl, windowTitle) {
  const snifferSession = session.fromPartition(SNIFFER_PARTITION);
  attachSnifferWebRequestListeners(snifferSession);

  const safeUrl =
    targetUrl && /^https?:\/\//i.test(String(targetUrl).trim())
      ? String(targetUrl).trim()
      : 'https://v.qq.com/';

  if (!snifferWindow || snifferWindow.isDestroyed()) {
    const appIconPath = resolveAppIconPath();
    snifferWindow = new BrowserWindow({
      width: 1120,
      height: 740,
      minWidth: 760,
      minHeight: 500,
      title: windowTitle || 'DanmuBox 内置网播嗅探窗口（支持登录 VIP）',
      ...(appIconPath ? { icon: appIconPath } : {}),
      backgroundColor: '#0F172A',
      webPreferences: {
        partition: SNIFFER_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    snifferWindow.webContents.setUserAgent(DESKTOP_CHROME_UA);

    // Keep popups inside the same sniffer window (e.g., clicking an episode on Tencent/iQIYI)
    snifferWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url) && snifferWindow && !snifferWindow.isDestroyed()) {
        void snifferWindow.loadURL(url);
      }
      return { action: 'deny' };
    });

    snifferWindow.webContents.on('did-navigate', () => emitSnifferState());
    snifferWindow.webContents.on('did-navigate-in-page', () => emitSnifferState());
    snifferWindow.webContents.on('page-title-updated', () => emitSnifferState());
    snifferWindow.on('closed', () => {
      snifferWindow = null;
      emitSnifferState();
    });
  } else {
    snifferWindow.show();
    snifferWindow.focus();
  }

  if (targetUrl && /^https?:\/\//i.test(String(targetUrl).trim())) {
    sniffedStreamMap.clear();
    scheduleEmitSniffedStreams();
    await snifferWindow.loadURL(safeUrl).catch(() => {});
  } else if (!snifferWindow.webContents.getURL()) {
    await snifferWindow.loadURL(safeUrl).catch(() => {});
  }

  emitSnifferState();
  return {
    ok: true,
    pageUrl: snifferWindow.webContents.getURL() || safeUrl,
    pageTitle: snifferWindow.webContents.getTitle() || '',
  };
}

function registerIpcHandlers() {
  ipcMain.handle('danmubox:open-web-sniffer', async (_event, opts) => {
    try {
      return await openOrNavigateWebSniffer(opts?.url, opts?.title);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '无法打开内置网播嗅探窗口',
      };
    }
  });

  ipcMain.handle('danmubox:close-web-sniffer', async () => {
    if (snifferWindow && !snifferWindow.isDestroyed()) {
      snifferWindow.close();
    }
    snifferWindow = null;
    emitSnifferState();
    return { ok: true };
  });

  ipcMain.handle('danmubox:get-sniffed-streams', async () => {
    return getSortedSniffedStreams();
  });

  ipcMain.handle('danmubox:clear-sniffed-streams', async () => {
    sniffedStreamMap.clear();
    scheduleEmitSniffedStreams();
    return { ok: true };
  });

  ipcMain.handle('danmubox:get-web-player-status', async () => {
    if (!snifferWindow || snifferWindow.isDestroyed()) {
      return {
        open: false,
        found: false,
        currentTime: 0,
        duration: 0,
        paused: true,
        readyState: 0,
        muted: false,
        volume: 1,
        pageUrl: '',
        pageTitle: '',
      };
    }
    try {
      const status = await snifferWindow.webContents.executeJavaScript(`(() => {
        const pickBestVideo = () => {
          const videos = Array.from(document.querySelectorAll('video'));
          if (videos.length === 0) return null;
          return videos.sort((a, b) => {
            const durA = Number.isFinite(a.duration) ? a.duration : 0;
            const durB = Number.isFinite(b.duration) ? b.duration : 0;
            const areaA = (a.clientWidth || 0) * (a.clientHeight || 0);
            const areaB = (b.clientWidth || 0) * (b.clientHeight || 0);
            return (durB > 60 ? 1e9 : 0) + areaB - ((durA > 60 ? 1e9 : 0) + areaA);
          })[0];
        };
        const v = pickBestVideo();
        if (!v) return { found: false, currentTime: 0, duration: 0, paused: true, readyState: 0, muted: false, volume: 1 };
        return {
          found: true,
          currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          paused: Boolean(v.paused),
          readyState: Number.isFinite(v.readyState) ? v.readyState : 0,
          muted: Boolean(v.muted),
          volume: Number.isFinite(v.volume) ? v.volume : 1,
        };
      })()`);
      return {
        open: true,
        found: Boolean(status?.found),
        currentTime: Number(status?.currentTime || 0),
        duration: Number(status?.duration || 0),
        paused: Boolean(status?.paused),
        readyState: Number(status?.readyState || 0),
        muted: Boolean(status?.muted),
        volume: Number(status?.volume ?? 1),
        pageUrl: snifferWindow.webContents.getURL() || '',
        pageTitle: snifferWindow.webContents.getTitle() || '',
      };
    } catch {
      return {
        open: true,
        found: false,
        currentTime: 0,
        duration: 0,
        paused: true,
        readyState: 0,
        muted: false,
        volume: 1,
        pageUrl: snifferWindow.webContents.getURL() || '',
        pageTitle: snifferWindow.webContents.getTitle() || '',
      };
    }
  });

  ipcMain.handle('danmubox:control-web-player', async (_event, action) => {
    if (!snifferWindow || snifferWindow.isDestroyed()) {
      return { ok: false, error: '内置网播窗口未打开' };
    }
    const type = String(action?.type || '');
    const timeSec = Number(action?.timeSec);
    try {
      const res = await snifferWindow.webContents.executeJavaScript(`(() => {
        const videos = Array.from(document.querySelectorAll('video'));
        if (videos.length === 0) return { ok: false, error: '未检测到网页播放器 video 元素' };
        const v = videos.sort((a, b) => {
          const durA = Number.isFinite(a.duration) ? a.duration : 0;
          const durB = Number.isFinite(b.duration) ? b.duration : 0;
          const areaA = (a.clientWidth || 0) * (a.clientHeight || 0);
          const areaB = (b.clientWidth || 0) * (b.clientHeight || 0);
          return (durB > 60 ? 1e9 : 0) + areaB - ((durA > 60 ? 1e9 : 0) + areaA);
        })[0];
        if (!v) return { ok: false, error: '未找到主视频播放器' };
        const act = ${JSON.stringify(type)};
        const target = ${Number.isFinite(timeSec) ? timeSec : 'null'};
        if (act === 'seek' && typeof target === 'number' && Number.isFinite(target)) {
          const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : target + 5;
          v.currentTime = Math.max(0, Math.min(dur - 1, target));
          v.muted = false;
          if (v.volume < 0.35) v.volume = 0.85;
          if (v.paused) {
            try { v.play().catch(() => {}); } catch {}
          }
        } else if (act === 'play') {
          v.muted = false;
          if (v.volume < 0.35) v.volume = 0.85;
          try { v.play().catch(() => {}); } catch {}
        } else if (act === 'pause') {
          try { v.pause(); } catch {}
        }
        return {
          ok: true,
          currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          paused: Boolean(v.paused),
          readyState: Number.isFinite(v.readyState) ? v.readyState : 0,
        };
      })()`);
      return res || { ok: false, error: '控制播放器失败' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '无法控制内置播放器',
      };
    }
  });

  ipcMain.handle('danmubox:prepare-auto-audio-capture', async () => {
    if (!snifferWindow || snifferWindow.isDestroyed()) {
      return { ok: false, error: '请先打开内置网播嗅探窗口并开始播放剧集' };
    }
    pendingAutoCaptureDeadline = Date.now() + 20000;
    return {
      ok: true,
      sourceName: snifferWindow.getTitle() || 'DanmuBox 内置网播嗅探窗口',
    };
  });
}

function resolveAppIconPath() {
  const candidates = [
    path.join(app.getAppPath(), 'build', 'icon.png'),
    path.join(__dirname, '..', 'build', 'icon.png'),
    path.join(process.resourcesPath || '', 'app', 'build', 'icon.png'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

function createWindow() {
  const appIconPath = resolveAppIconPath();
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 980,
    minHeight: 640,
    title: 'DanmuBox',
    ...(appIconPath ? { icon: appIconPath } : {}),
    backgroundColor: '#0B0F17',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Zero-popup display media handler for automated built-in sniffer window audio capture
  mainWindow.webContents.session.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        if (
          Date.now() <= pendingAutoCaptureDeadline &&
          snifferWindow &&
          !snifferWindow.isDestroyed()
        ) {
          pendingAutoCaptureDeadline = 0;
          const sources = await desktopCapturer.getSources({
            types: ['window', 'screen'],
            thumbnailSize: { width: 1, height: 1 },
          });
          const mediaSourceId = snifferWindow.getMediaSourceId();
          const snifferTitle = snifferWindow.getTitle() || '';
          const matched =
            sources.find((s) => s.id === mediaSourceId) ||
            sources.find((s) => snifferTitle && s.name.includes(snifferTitle)) ||
            sources[0];
          if (matched) {
            callback({ video: matched, audio: 'loopback' });
            return;
          }
        }
        // Fallback: pick primary screen with loopback audio if user triggered web-tab capture inside Electron
        const fallbackSources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1, height: 1 },
        });
        if (fallbackSources[0]) {
          callback({ video: fallbackSources[0], audio: 'loopback' });
          return;
        }
        callback({});
      } catch {
        callback({});
      }
    },
    { useSystemPicker: false }
  );

  // Open external http(s) links in the user's system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${activePort}`)) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  const targetUrl = `http://127.0.0.1:${activePort}`;
  const loadWithRetry = (attempts = 0) => {
    if (!mainWindow) return;
    mainWindow.loadURL(targetUrl).catch(() => {
      if (attempts < 40) {
        setTimeout(() => loadWithRetry(attempts + 1), 350);
      }
    });
  };
  loadWithRetry();

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (snifferWindow && !snifferWindow.isDestroyed()) {
      snifferWindow.close();
      snifferWindow = null;
    }
  });
}

app.whenReady().then(async () => {
  const dockIcon = resolveAppIconPath();
  if (process.platform === 'darwin' && dockIcon && app.dock && typeof app.dock.setIcon === 'function') {
    try {
      app.dock.setIcon(dockIcon);
    } catch {
      // ignore
    }
  }
  registerIpcHandlers();
  await startEmbeddedServer();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  stopEmbeddedServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopEmbeddedServer();
    app.quit();
  }
});
