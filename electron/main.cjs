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
const {
  classifyMediaStream,
  shouldInspectResponseBody,
  extractStreamsFromNetworkBody,
} = require('./snifferParser.cjs');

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
// Captures real .m3u8 / inline #EXTM3U / .mp4 / .m4s / audio streams + Cookie/Referer
// via BOTH webRequest AND Chrome DevTools Protocol (CDP Network response body inspection
// for Tencent proxyhttp/vinfo, iQIYI dash, Youku ups, MangoTV vod.do, Bilibili playurl),
// plus direct in-page <video>.captureStream() digital PCM capture for spot audio matching!
// ============================================================

function postInlinePlaylistToLocalServer(m3u8Content) {
  return new Promise((resolve) => {
    try {
      const payload = Buffer.from(JSON.stringify({ content: m3u8Content }), 'utf8');
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: activePort,
          path: '/api/video/inline-playlist',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
          },
          timeout: 4000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              resolve(data && data.ok && data.url ? String(data.url) : null);
            } catch {
              resolve(null);
            }
          });
        }
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.write(payload);
      req.end();
    } catch {
      resolve(null);
    }
  });
}

function attachSnifferCdpInspector(win, snifferSession) {
  if (!win || win.isDestroyed()) return;
  const dbg = win.webContents.debugger;
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
    }
  } catch {
    return;
  }

  const cdpMetaMap = new Map();

  dbg
    .sendCommand('Network.enable', {
      maxResourceBufferSize: 8 * 1024 * 1024,
      maxTotalBufferSize: 32 * 1024 * 1024,
    })
    .catch(() => {});

  const onMessage = async (_event, method, params) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        const reqId = params?.requestId;
        const reqUrl = params?.request?.url || '';
        const reqHeaders = params?.request?.headers || {};
        if (reqId && /^https?:\/\//i.test(reqUrl)) {
          if (cdpMetaMap.size > 500) {
            const firstKey = cdpMetaMap.keys().next().value;
            if (firstKey !== undefined) cdpMetaMap.delete(firstKey);
          }
          cdpMetaMap.set(reqId, {
            url: reqUrl,
            referer: getHeaderCaseInsensitive(reqHeaders, 'referer'),
            origin: getHeaderCaseInsensitive(reqHeaders, 'origin'),
            cookie: getHeaderCaseInsensitive(reqHeaders, 'cookie'),
            userAgent: getHeaderCaseInsensitive(reqHeaders, 'user-agent') || DESKTOP_CHROME_UA,
            contentType: '',
            contentLength: 0,
            status: 0,
          });
        }
        return;
      }

      if (method === 'Network.responseReceived') {
        const reqId = params?.requestId;
        const resp = params?.response;
        if (!reqId || !resp) return;
        const prev = cdpMetaMap.get(reqId) || {
          url: resp.url || '',
          referer: '',
          origin: '',
          cookie: '',
          userAgent: DESKTOP_CHROME_UA,
        };
        const respHeaders = resp.headers || {};
        const contentType =
          getHeaderCaseInsensitive(respHeaders, 'content-type') || resp.mimeType || '';
        const contentLength = Number(getHeaderCaseInsensitive(respHeaders, 'content-length') || '0');
        cdpMetaMap.set(reqId, {
          ...prev,
          url: resp.url || prev.url,
          contentType,
          contentLength,
          status: Number(resp.status || 0),
        });
        return;
      }

      if (method === 'Network.loadingFailed') {
        if (params?.requestId) cdpMetaMap.delete(params.requestId);
        return;
      }

      if (method === 'Network.loadingFinished') {
        const reqId = params?.requestId;
        if (!reqId) return;
        const meta = cdpMetaMap.get(reqId);
        cdpMetaMap.delete(reqId);
        if (!meta || (meta.status && meta.status >= 400)) return;
        const encodedLen = Number(params?.encodedDataLength || meta.contentLength || 0);
        if (!shouldInspectResponseBody(meta.url, meta.contentType, encodedLen)) return;
        if (!win || win.isDestroyed() || !dbg.isAttached()) return;

        let bodyObj;
        try {
          bodyObj = await dbg.sendCommand('Network.getResponseBody', { requestId: reqId });
        } catch {
          return;
        }
        if (!bodyObj || typeof bodyObj.body !== 'string') return;
        const bodyText = bodyObj.base64Encoded
          ? Buffer.from(bodyObj.body, 'base64').toString('utf8')
          : bodyObj.body;

        const candidates = extractStreamsFromNetworkBody({
          url: meta.url,
          contentType: meta.contentType,
          body: bodyText,
        });
        if (!candidates || candidates.length === 0) return;

        const pageUrl = win && !win.isDestroyed() ? win.webContents.getURL() || '' : '';
        const pageTitle = win && !win.isDestroyed() ? win.webContents.getTitle() || '' : '';

        // Fetch session cookies for the page/stream once so FFmpeg gets full VIP/login auth
        let sessionCookie = meta.cookie || '';
        if (!sessionCookie && (pageUrl || meta.url)) {
          try {
            const cList = await snifferSession.cookies.get({ url: pageUrl || meta.url });
            if (Array.isArray(cList) && cList.length > 0) {
              sessionCookie = cList.map((c) => `${c.name}=${c.value}`).join('; ');
            }
          } catch {
            // ignore
          }
        }

        for (const cand of candidates) {
          let streamUrl = cand.url || '';
          if (!streamUrl && cand.inlineM3u8) {
            const hostedUrl = await postInlinePlaylistToLocalServer(cand.inlineM3u8);
            if (!hostedUrl) continue;
            streamUrl = hostedUrl;
          }
          if (!streamUrl) continue;

          const normalizedKey = streamUrl.split('#')[0];
          const prev = sniffedStreamMap.get(normalizedKey);
          const nextScore = Math.max(prev?.score || 0, cand.score + (sessionCookie ? 3 : 0));

          sniffedStreamMap.set(normalizedKey, {
            id: normalizedKey,
            url: streamUrl,
            kind: cand.kind,
            label: cand.label,
            score: nextScore,
            contentType:
              cand.kind === 'hls'
                ? 'application/vnd.apple.mpegurl'
                : meta.contentType || prev?.contentType || '',
            referer: meta.referer || pageUrl || prev?.referer || '',
            origin:
              meta.origin ||
              (pageUrl ? (() => { try { return new URL(pageUrl).origin; } catch { return ''; } })() : '') ||
              prev?.origin ||
              '',
            cookie: sessionCookie || prev?.cookie || '',
            userAgent: meta.userAgent || prev?.userAgent || DESKTOP_CHROME_UA,
            pageUrl,
            pageTitle,
            durationSec: cand.durationSec || prev?.durationSec || undefined,
            drmType: cand.drmType || prev?.drmType || undefined,
            sourceTag: cand.sourceTag || prev?.sourceTag || undefined,
            detectedAt: Date.now(),
          });
        }

        if (sniffedStreamMap.size > 60) {
          const entries = Array.from(sniffedStreamMap.entries()).sort(
            (a, b) => b[1].score - a[1].score || b[1].detectedAt - a[1].detectedAt
          );
          sniffedStreamMap = new Map(entries.slice(0, 60));
        }
        scheduleEmitSniffedStreams();
      }
    } catch {
      // Never let CDP inspection errors disrupt playback
    }
  };

  dbg.on('message', onMessage);
  win.once('closed', () => {
    try {
      dbg.removeListener('message', onMessage);
      if (dbg.isAttached()) dbg.detach();
    } catch {
      // ignore
    }
  });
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
    attachSnifferCdpInspector(snifferWindow, snifferSession);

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

  // Direct in-page digital PCM audio capture from <video>.captureStream() inside snifferWindow!
  // Zero macOS Screen Recording permission needed, immune to speaker mute & loopback silence bugs,
  // and captures exact `video.currentTime` at the exact millisecond non-silent audio starts!
  ipcMain.handle('danmubox:capture-web-video-audio', async (_event, opts) => {
    if (!snifferWindow || snifferWindow.isDestroyed()) {
      return { ok: false, reason: 'window_closed', error: '内置网播窗口未打开' };
    }
    const durationSec = Math.max(5, Math.min(18, Math.round(Number(opts?.durationSec) || 8)));
    const waitForSoundMaxSec = Math.max(2, Math.min(16, Math.round(Number(opts?.waitForSoundMaxSec) || 8)));

    try {
      const result = await snifferWindow.webContents.executeJavaScript(`(async () => {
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
        if (!v) return { ok: false, reason: 'no_video', error: '未检测到网页 video 播放器' };

        const capFn = v.captureStream || v.mozCaptureStream;
        if (typeof capFn !== 'function') {
          return { ok: false, reason: 'unsupported', error: '当前页面播放器不支持 captureStream' };
        }

        if (v.paused) {
          try { await v.play(); } catch {}
        }

        let stream;
        try {
          stream = capFn.call(v);
        } catch (err) {
          return { ok: false, reason: 'capture_error', error: String(err && err.message || err) };
        }

        const audioTracks = stream ? stream.getAudioTracks() : [];
        if (!audioTracks || audioTracks.length === 0) {
          return { ok: false, reason: 'no_audio_track', error: 'captureStream 未包含音轨' };
        }

        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return { ok: false, reason: 'no_webaudio', error: '不支持 Web Audio' };

        const audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') {
          try { await audioCtx.resume(); } catch {}
        }
        const sampleRate = audioCtx.sampleRate || 48000;
        const audioOnlyStream = new MediaStream([audioTracks[0]]);
        const source = audioCtx.createMediaStreamSource(audioOnlyStream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;

        const durationSec = ${durationSec};
        const waitForSoundMaxSec = ${waitForSoundMaxSec};
        const targetSamples = Math.round(sampleRate * durationSec);
        const pcmChunks = [];
        let totalSamples = 0;
        let recordingStarted = false;
        let startVideoTimeSec = Number.isFinite(v.currentTime) ? v.currentTime : 0;
        let initialVideoTimeSec = startVideoTimeSec;
        let maxRmsSeen = 0;
        let failReason = '';

        await new Promise((resolve) => {
          let finished = false;
          let waitTimer = null;
          let recTimer = null;
          const finish = (reason) => {
            if (finished) return;
            finished = true;
            if (reason) failReason = reason;
            if (waitTimer) clearTimeout(waitTimer);
            if (recTimer) clearTimeout(recTimer);
            resolve();
          };

          waitTimer = setTimeout(() => {
            if (!recordingStarted) finish(maxRmsSeen < 0.0004 ? 'drm_or_silent' : 'timeout_sound');
          }, waitForSoundMaxSec * 1000);

          processor.onaudioprocess = (ev) => {
            if (finished) return;
            const input = ev.inputBuffer.getChannelData(0);
            let sumSq = 0;
            for (let i = 0; i < input.length; i += 4) sumSq += input[i] * input[i];
            const rms = Math.sqrt(sumSq / Math.max(1, Math.ceil(input.length / 4)));
            if (rms > maxRmsSeen) maxRmsSeen = rms;

            if (!recordingStarted) {
              // Fast DRM detection: if video clock has genuinely advanced >= 1.8s while playing unmuted
              // yet captureStream yields pure digital zero (maxRms < 0.0002), it's EME/DRM-protected!
              const curT = Number.isFinite(v.currentTime) ? v.currentTime : initialVideoTimeSec;
              if (!v.paused && v.readyState >= 3 && (curT - initialVideoTimeSec) >= 1.8 && maxRmsSeen < 0.0002) {
                finish('drm_or_silent');
                return;
              }
              if (rms < 0.0018) return;
              recordingStarted = true;
              startVideoTimeSec = Number.isFinite(v.currentTime) ? v.currentTime : initialVideoTimeSec;
              if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
              recTimer = setTimeout(() => finish(''), (durationSec + 2) * 1000);
            }

            const copy = new Float32Array(input.length);
            copy.set(input);
            pcmChunks.push(copy);
            totalSamples += copy.length;
            if (totalSamples >= targetSamples) finish('');
          };

          source.connect(processor);
          processor.connect(silentGain);
          silentGain.connect(audioCtx.destination);
        });

        const endVideoTimeSec = Number.isFinite(v.currentTime) ? v.currentTime : startVideoTimeSec;
        try {
          source.disconnect();
          processor.disconnect();
          silentGain.disconnect();
          await audioCtx.close();
        } catch {}

        if (failReason) {
          return { ok: false, reason: failReason, maxRms: maxRmsSeen };
        }
        if (totalSamples < sampleRate * 3) {
          return { ok: false, reason: 'too_short', maxRms: maxRmsSeen };
        }

        // Merge PCM & compute exact 4Hz 8-band spectral bins (1:1 identical to streamingAudioDemuxer.ts & server.ts!)
        const pcm = new Float32Array(totalSamples);
        let off = 0;
        for (const c of pcmChunks) { pcm.set(c, off); off += c.length; }

        const FFT_SIZE = 512;
        const HANN = new Float32Array(FFT_SIZE);
        for (let i = 0; i < FFT_SIZE; i++) HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
        const EDGES = [80, 170, 310, 520, 860, 1380, 2100, 3000, 3950];
        const fftStride = Math.max(1, Math.round(sampleRate / 8000));
        const effSr = sampleRate / fftStride;
        const hzPerBin = effSr / FFT_SIZE;
        const bStart = [], bEnd = [];
        for (let b = 0; b < 8; b++) {
          const s = Math.max(1, Math.floor(EDGES[b] / hzPerBin));
          const e = Math.min(FFT_SIZE / 2 - 1, Math.max(s + 1, Math.ceil(EDGES[b + 1] / hzPerBin)));
          bStart.push(s); bEnd.push(e);
        }

        const real = new Float32Array(FFT_SIZE);
        const imag = new Float32Array(FFT_SIZE);
        const fft512 = () => {
          for (let i = 1, j = 0; i < FFT_SIZE; i++) {
            let bit = FFT_SIZE >> 1;
            for (; j & bit; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) {
              const tr = real[i]; real[i] = real[j]; real[j] = tr;
              const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
            }
          }
          for (let len = 2; len <= FFT_SIZE; len <<= 1) {
            const ang = (-2 * Math.PI) / len;
            const wlenR = Math.cos(ang), wlenI = Math.sin(ang);
            for (let i = 0; i < FFT_SIZE; i += len) {
              let wR = 1, wI = 0;
              const half = len >> 1;
              for (let j = 0; j < half; j++) {
                const uR = real[i + j], uI = imag[i + j];
                const vR = real[i + j + half] * wR - imag[i + j + half] * wI;
                const vI = real[i + j + half] * wI + imag[i + j + half] * wR;
                real[i + j] = uR + vR; imag[i + j] = uI + vI;
                real[i + j + half] = uR - vR; imag[i + j + half] = uI - vI;
                const nWR = wR * wlenR - wI * wlenI;
                wI = wR * wlenI + wI * wlenR;
                wR = nWR;
              }
            }
          }
        };

        const samplesPerBin = Math.max(128, Math.round(sampleRate * 0.25));
        const binCount = Math.floor(pcm.length / samplesPerBin);
        const bins = [];
        let prevBands = null;
        for (let b = 0; b < binCount; b++) {
          const start = b * samplesPerBin;
          let sqSum = 0, rmsN = 0;
          const rmsStride = Math.max(1, Math.floor(samplesPerBin / 600));
          for (let i = start; i < start + samplesPerBin; i += rmsStride) {
            const x = pcm[i]; sqSum += x * x; rmsN++;
          }
          const rms = rmsN > 0 ? Math.sqrt(sqSum / rmsN) : 0;

          const bandEnergy = new Float64Array(8);
          const winStarts = [start, Math.max(start, start + Math.floor(samplesPerBin * 0.45))];
          for (const ws of winStarts) {
            for (let k = 0; k < FFT_SIZE; k++) {
              const baseIdx = ws + k * fftStride;
              let val = 0;
              if (baseIdx < pcm.length) {
                if (fftStride === 1) {
                  val = pcm[baseIdx];
                } else {
                  const endIdx = Math.min(pcm.length, baseIdx + fftStride);
                  let acc = 0;
                  for (let m = baseIdx; m < endIdx; m++) acc += pcm[m];
                  val = acc / (endIdx - baseIdx);
                }
              }
              real[k] = val * HANN[k];
              imag[k] = 0;
            }
            fft512();
            for (let band = 0; band < 8; band++) {
              let sumMag = 0;
              for (let f = bStart[band]; f < bEnd[band]; f++) {
                sumMag += Math.sqrt(real[f] * real[f] + imag[f] * imag[f]);
              }
              bandEnergy[band] += sumMag / Math.max(1, bEnd[band] - bStart[band]);
            }
          }

          const bands = [];
          for (let band = 0; band < 8; band++) {
            bands.push(Math.round(Math.log1p((bandEnergy[band] / winStarts.length) * 4) * 1000) / 1000);
          }
          let flux = 0;
          if (prevBands) {
            for (let band = 0; band < 8; band++) {
              const d = bands[band] - prevBands[band];
              if (d > 0) flux += d;
            }
          }
          prevBands = bands;
          bins.push({
            t: Math.round(b * 0.25 * 100) / 100,
            rms: Math.round(rms * 10000) / 10000,
            flux: Math.round(flux * 1000) / 1000,
            bands,
          });
        }

        return {
          ok: true,
          method: 'in-page-captureStream',
          bins,
          actualDurSec: Math.round((totalSamples / sampleRate) * 10) / 10,
          startVideoTimeSec: Math.round(startVideoTimeSec * 10) / 10,
          endVideoTimeSec: Math.round(endVideoTimeSec * 10) / 10,
          maxRms: Math.round(maxRmsSeen * 10000) / 10000,
        };
      })()`);
      return result || { ok: false, reason: 'unknown', error: '网页直采失败' };
    } catch (err) {
      return {
        ok: false,
        reason: 'exec_error',
        error: err instanceof Error ? err.message : '执行网页直采音频失败',
      };
    }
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
