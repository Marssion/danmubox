import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import type { ChildProcess } from 'child_process';
import type { Request, Response } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

const EMBEDDED_DEFAULT_PORT = Number(process.env.DANMU_API_PORT || 9321);
const EMBEDDED_TOKEN = process.env.DANMU_API_TOKEN || '87654321';
const EMBEDDED_ADMIN_TOKEN = process.env.DANMU_API_ADMIN_TOKEN || EMBEDDED_TOKEN;
const DEFAULT_SOURCE_ORDER =
  process.env.SOURCE_ORDER ||
  'tencent,iqiyi,bilibili,youku,imgo,dandan,bahamut,migu,renren,hanjutv,360,vod';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB max local danmu file
  },
});

const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
]);

// ============================================================
// Embedded huangxd-/danmu_api Auto-Boot & Health Manager
// Guarantees working API connectivity on any Mac / Win / Cloud startup
// ============================================================
interface EmbeddedStatus {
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
  lastCheckedAt: number;
}

let embeddedChild: ChildProcess | null = null;
let embeddedBootPromise: Promise<EmbeddedStatus> | null = null;
let recentEmbeddedLogs: string[] = [];

const embeddedStatus: EmbeddedStatus = {
  ready: false,
  starting: true,
  baseUrl: `http://127.0.0.1:${EMBEDDED_DEFAULT_PORT}`,
  token: EMBEDDED_TOKEN,
  adminToken: EMBEDDED_ADMIN_TOKEN,
  port: EMBEDDED_DEFAULT_PORT,
  mode: 'embedded',
  latencyMs: null,
  sourceOrder: DEFAULT_SOURCE_ORDER,
  error: null,
  lastCheckedAt: Date.now(),
};

function pushLog(line: string) {
  const clean = line.trim();
  if (!clean) return;
  recentEmbeddedLogs.push(clean);
  if (recentEmbeddedLogs.length > 40) {
    recentEmbeddedLogs = recentEmbeddedLogs.slice(-40);
  }
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

async function findAvailablePort(startPort: number): Promise<number> {
  for (let p = startPort; p < startPort + 30; p++) {
    if (p === PORT) continue;
    if (await isPortFree(p)) return p;
  }
  return startPort + 31;
}

async function probeDanmuJson(
  baseUrl: string,
  token: string,
  timeoutMs = 3500
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = Date.now();
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanToken = token.trim();
  // Use /api/v2/favorite/list or /api/v2/search/anime to confirm genuine JSON API
  const probeUrls = cleanToken
    ? [
        `${cleanBase}/${encodeURIComponent(cleanToken)}/api/v2/favorite/list`,
        `${cleanBase}/${encodeURIComponent(cleanToken)}/api/v2/search/anime?keyword=test`,
      ]
    : [
        `${cleanBase}/api/v2/favorite/list`,
        `${cleanBase}/api/v2/search/anime?keyword=test`,
      ];

  let lastErr = '未响应';
  for (const url of probeUrls) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'DanmuBox-HealthProbe/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok && text.trim() && !/^<!doctype\s+html|^<html/i.test(text.trim())) {
        JSON.parse(text);
        return { ok: true, latencyMs: Date.now() - started };
      }
      lastErr = `HTTP ${res.status} (${text.trim().slice(0, 60)})`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : '连接失败';
    }
  }
  return { ok: false, latencyMs: Date.now() - started, error: lastErr };
}

function stopEmbeddedChild(): Promise<void> {
  return new Promise((resolve) => {
    if (!embeddedChild || embeddedChild.killed) {
      embeddedChild = null;
      resolve();
      return;
    }
    const child = embeddedChild;
    embeddedChild = null;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 1500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function startOrVerifyEmbeddedDanmu(options?: {
  sourceOrder?: string;
  forceRestart?: boolean;
}): Promise<EmbeddedStatus> {
  if (embeddedBootPromise && !options?.forceRestart) {
    return embeddedBootPromise;
  }

  const run = async (): Promise<EmbeddedStatus> => {
    const nextSourceOrder = options?.sourceOrder?.trim() || embeddedStatus.sourceOrder;
    embeddedStatus.starting = true;
    embeddedStatus.error = null;
    embeddedStatus.sourceOrder = nextSourceOrder;

    // 1. If not forcing restart, check if a valid danmu_api is ALREADY responding on default port
    if (!options?.forceRestart) {
      const existingCheck = await probeDanmuJson(
        embeddedStatus.baseUrl,
        EMBEDDED_TOKEN,
        2500
      );
      if (existingCheck.ok) {
        embeddedStatus.ready = true;
        embeddedStatus.starting = false;
        embeddedStatus.latencyMs = existingCheck.latencyMs;
        embeddedStatus.mode = embeddedChild ? 'embedded' : 'existing-local';
        embeddedStatus.lastCheckedAt = Date.now();
        return { ...embeddedStatus };
      }
    }

    // 2. Locate bundled danmu_api/server.js
    const danmuServerEntry = path.join(__dirname, 'danmu_api', 'server.js');
    if (!fs.existsSync(danmuServerEntry)) {
      embeddedStatus.ready = false;
      embeddedStatus.starting = false;
      embeddedStatus.mode = 'unavailable';
      embeddedStatus.error = '未找到内置 danmu_api/server.js，请在设置中配置外部服务器';
      embeddedStatus.lastCheckedAt = Date.now();
      return { ...embeddedStatus };
    }

    // 3. Stop any previous embedded process before spawning fresh
    await stopEmbeddedChild();

    // 4. Pick an available port (preferring 9321, falling back cleanly if occupied on user's Mac/Win)
    const targetPort = await findAvailablePort(EMBEDDED_DEFAULT_PORT);
    const targetBaseUrl = `http://127.0.0.1:${targetPort}`;

    // Ensure config/.env exists so danmu_api doesn't log missing file warnings
    const configDir = path.join(__dirname, 'config');
    const configEnv = path.join(configDir, '.env');
    const configExample = path.join(configDir, '.env.example');
    if (fs.existsSync(configExample) && !fs.existsSync(configEnv)) {
      try {
        fs.copyFileSync(configExample, configEnv);
      } catch {
        // ignore
      }
    }

    recentEmbeddedLogs = [];
    const child = spawn(process.execPath, [danmuServerEntry], {
      cwd: __dirname,
      env: {
        ...process.env,
        DANMU_API_PORT: String(targetPort),
        TOKEN: EMBEDDED_TOKEN,
        ADMIN_TOKEN: EMBEDDED_ADMIN_TOKEN,
        SOURCE_ORDER: nextSourceOrder,
        RATE_LIMIT_MAX_REQUESTS: process.env.RATE_LIMIT_MAX_REQUESTS || '0',
        GROUP_MINUTE: process.env.GROUP_MINUTE || '0',
        DANMU_LIMIT: process.env.DANMU_LIMIT || '0',
        LIKE_SWITCH: process.env.LIKE_SWITCH || 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    embeddedChild = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      pushLog(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      pushLog(chunk.toString('utf8'));
    });

    let exitedEarly = false;
    let exitCode: number | null = null;
    child.once('exit', (code) => {
      exitedEarly = true;
      exitCode = code;
      if (embeddedChild === child) {
        embeddedChild = null;
        embeddedStatus.ready = false;
      }
    });

    // 5. Wait & verify real JSON API responsiveness before declaring ready
    const deadline = Date.now() + 25000;
    let lastProbeErr = '启动超时';
    while (Date.now() < deadline) {
      if (exitedEarly) {
        lastProbeErr = `内置 danmu_api 进程提前退出 (code=${exitCode ?? 'unknown'}): ${recentEmbeddedLogs.slice(-3).join(' | ')}`;
        break;
      }
      const check = await probeDanmuJson(targetBaseUrl, EMBEDDED_TOKEN, 2500);
      if (check.ok) {
        embeddedStatus.ready = true;
        embeddedStatus.starting = false;
        embeddedStatus.port = targetPort;
        embeddedStatus.baseUrl = targetBaseUrl;
        embeddedStatus.token = EMBEDDED_TOKEN;
        embeddedStatus.adminToken = EMBEDDED_ADMIN_TOKEN;
        embeddedStatus.mode = 'embedded';
        embeddedStatus.latencyMs = check.latencyMs;
        embeddedStatus.error = null;
        embeddedStatus.lastCheckedAt = Date.now();
        console.log(
          `[DanmuBox] Embedded danmu_api ready at ${targetBaseUrl}/${EMBEDDED_TOKEN} (${check.latencyMs}ms)`
        );
        return { ...embeddedStatus };
      }
      lastProbeErr = check.error || lastProbeErr;
      await new Promise((r) => setTimeout(r, 350));
    }

    embeddedStatus.ready = false;
    embeddedStatus.starting = false;
    embeddedStatus.port = targetPort;
    embeddedStatus.baseUrl = targetBaseUrl;
    embeddedStatus.error = lastProbeErr;
    embeddedStatus.lastCheckedAt = Date.now();
    return { ...embeddedStatus };
  };

  embeddedBootPromise = run().finally(() => {
    embeddedBootPromise = null;
  });

  return embeddedBootPromise;
}

// Clean up embedded danmu_api child process on exit (Mac / Windows / Linux)
const cleanupAndExit = () => {
  if (embeddedChild && !embeddedChild.killed) {
    try {
      embeddedChild.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
};
process.on('exit', cleanupAndExit);
process.on('SIGINT', () => {
  cleanupAndExit();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupAndExit();
  process.exit(0);
});

function validateAndBuildTargetUrl(
  baseUrlRaw: string,
  tokenRaw: string | undefined,
  apiPathRaw: string,
  queryParams?: Record<string, string | number | boolean | undefined>
): URL {
  if (!baseUrlRaw || typeof baseUrlRaw !== 'string') {
    throw new Error('缺少 Danmu API 服务器地址');
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrlRaw.trim());
  } catch {
    throw new Error('服务器地址格式无效，请包含 http:// 或 https://');
  }

  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error('仅支持 HTTP 或 HTTPS 协议的服务器地址');
  }

  if (BLOCKED_HOSTS.has(parsedBase.hostname.toLowerCase())) {
    throw new Error('目标主机地址不被允许');
  }

  // Strip any pasted /api/v2/... or /api suffix from baseUrl pathname
  const cleanPathname = parsedBase.pathname
    .replace(/\/api(\/v2(\/.*)?)?$/i, '')
    .replace(/\/+$/, '');

  const cleanToken = (tokenRaw || '').trim().replace(/^\/+|\/+$/g, '');
  const cleanApiPath = apiPathRaw.trim().startsWith('/')
    ? apiPathRaw.trim()
    : `/${apiPathRaw.trim()}`;

  if (!cleanApiPath.startsWith('/api/v2/')) {
    throw new Error('仅允许代理 /api/v2/ 接口路径');
  }

  // Avoid double-appending token if baseUrl already includes a token path segment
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

  const targetUrl = new URL(`${parsedBase.origin}${prefixPath}${cleanApiPath}`);

  if (queryParams && typeof queryParams === 'object') {
    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value !== null && String(value) !== '') {
        targetUrl.searchParams.set(key, String(value));
      }
    }
  }

  return targetUrl;
}

async function startServer() {
  const app = express();

  app.use(express.json({ limit: '80mb' }));
  app.use(express.urlencoded({ extended: true, limit: '80mb' }));

  // Priority #1 at startup: boot & verify embedded huangxd-/danmu_api immediately!
  void startOrVerifyEmbeddedDanmu();

  // Health endpoint
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'danmubox-proxy',
      embeddedReady: embeddedStatus.ready,
    });
  });

  // Embedded danmu_api live connection status
  app.get('/api/embedded-status', async (_req: Request, res: Response) => {
    if (embeddedBootPromise) {
      await Promise.race([
        embeddedBootPromise,
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
    res.json({
      ...embeddedStatus,
      logsTail: recentEmbeddedLogs.slice(-6),
    });
  });

  // Ensure / restart embedded danmu_api (also supports live SOURCE_ORDER sync!)
  app.post('/api/embedded-ensure', async (req: Request, res: Response) => {
    const { sourceOrder, forceRestart } = (req.body || {}) as {
      sourceOrder?: string;
      forceRestart?: boolean;
    };
    const status = await startOrVerifyEmbeddedDanmu({
      sourceOrder,
      forceRestart: Boolean(forceRestart),
    });
    res.json({
      ...status,
      logsTail: recentEmbeddedLogs.slice(-6),
    });
  });

  // Main CORS-free JSON/XML/Binary proxy for huangxd-/danmu_api
  app.post('/api/danmu-proxy', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const {
        baseUrl,
        token,
        adminToken,
        useAdminToken,
        path: apiPath,
        method = 'GET',
        query,
        body,
        responseType = 'auto',
      } = req.body as {
        baseUrl: string;
        token?: string;
        adminToken?: string;
        useAdminToken?: boolean;
        path: string;
        method?: string;
        query?: Record<string, string | number | boolean | undefined>;
        body?: unknown;
        responseType?: 'auto' | 'text' | 'binary';
      };

      const upperMethod = String(method).toUpperCase();
      if (!['GET', 'POST', 'PATCH', 'DELETE', 'PUT'].includes(upperMethod)) {
        res.status(400).json({ error: '不支持的 HTTP 方法' });
        return;
      }

      // If targeting local default danmu_api and embedded engine is still booting, wait briefly
      let effectiveBaseUrl = baseUrl;
      if (
        /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(
          (baseUrl || '').trim()
        )
      ) {
        if (!embeddedStatus.ready) {
          await startOrVerifyEmbeddedDanmu();
        }
        if (
          embeddedStatus.ready &&
          (baseUrl.includes(`:${EMBEDDED_DEFAULT_PORT}`) ||
            baseUrl.includes(`:${embeddedStatus.port}`))
        ) {
          effectiveBaseUrl = embeddedStatus.baseUrl;
        }
      }

      const activeToken =
        useAdminToken && adminToken && adminToken.trim()
          ? adminToken.trim()
          : token;

      const targetUrl = validateAndBuildTargetUrl(
        effectiveBaseUrl,
        activeToken,
        apiPath,
        query
      );

      const headers: Record<string, string> = {
        Accept:
          responseType === 'auto'
            ? 'application/json'
            : 'application/xml, text/xml, application/json, application/octet-stream, */*',
        'User-Agent': 'DanmuBox/1.0',
      };

      if (adminToken && adminToken.trim()) {
        headers['X-Admin-Token'] = adminToken.trim();
      }

      const fetchInit: RequestInit = {
        method: upperMethod,
        headers,
        signal: AbortSignal.timeout(180000),
      };

      if (body !== undefined && upperMethod !== 'GET') {
        headers['Content-Type'] = 'application/json';
        fetchInit.body = typeof body === 'string' ? body : JSON.stringify(body);
      }

      const upstream = await fetch(targetUrl.toString(), fetchInit);
      const latencyMs = Date.now() - startedAt;
      const contentType =
        upstream.headers.get('content-type') || 'application/octet-stream';

      res.setHeader('X-Proxy-Latency-Ms', String(latencyMs));
      res.setHeader('X-Upstream-Status', String(upstream.status));
      res.setHeader('X-Upstream-Content-Type', contentType);
      res.setHeader('X-Upstream-Url', targetUrl.toString());

      if (
        responseType === 'binary' ||
        contentType.includes('octet-stream') ||
        contentType.includes('protobuf')
      ) {
        const arrayBuf = await upstream.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        res.status(upstream.status);
        res.setHeader('Content-Type', contentType);
        res.send(buf);
        return;
      }

      const rawText = await upstream.text();
      res.status(upstream.status);
      res.setHeader('Content-Type', contentType);
      res.send(rawText);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : '代理请求失败，请检查服务器是否可达';
      res.status(502).json({
        error: message,
        latencyMs: Date.now() - startedAt,
      });
    }
  });

  // Multipart file upload proxy for POST /api/v2/local-danmu/upload
  app.post(
    '/api/danmu-upload',
    upload.single('file'),
    async (req: Request, res: Response) => {
      const startedAt = Date.now();
      try {
        const {
          baseUrl,
          token,
          adminToken,
          title,
          year,
          type,
          season,
          episode,
        } = req.body as Record<string, string | undefined>;

        const file = req.file;
        if (!file) {
          res.status(400).json({ error: '请选择要上传的本地弹幕文件' });
          return;
        }

        const activeToken =
          adminToken && adminToken.trim() ? adminToken.trim() : token;

        const targetUrl = validateAndBuildTargetUrl(
          baseUrl || embeddedStatus.baseUrl,
          activeToken,
          '/api/v2/local-danmu/upload'
        );

        const formData = new FormData();
        const blob = new Blob([new Uint8Array(file.buffer)], {
          type: file.mimetype || 'application/octet-stream',
        });
        formData.append('file', blob, file.originalname);
        if (title) formData.append('title', title);
        if (year) formData.append('year', year);
        if (type) formData.append('type', type);
        if (season) formData.append('season', season);
        if (episode) formData.append('episode', episode);

        const headers: Record<string, string> = {
          'User-Agent': 'DanmuBox/1.0',
        };
        if (adminToken && adminToken.trim()) {
          headers['X-Admin-Token'] = adminToken.trim();
        }

        const upstream = await fetch(targetUrl.toString(), {
          method: 'POST',
          headers,
          body: formData,
          signal: AbortSignal.timeout(120000),
        });

        const latencyMs = Date.now() - startedAt;
        const contentType =
          upstream.headers.get('content-type') || 'application/json';
        const rawText = await upstream.text();

        res.setHeader('X-Proxy-Latency-Ms', String(latencyMs));
        res.status(upstream.status);
        res.setHeader('Content-Type', contentType);
        res.send(rawText);
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : '上传本地弹幕失败';
        res.status(502).json({
          error: message,
          latencyMs: Date.now() - startedAt,
        });
      }
    }
  );

  // Direct @dan-uni/dan-any format conversion endpoint for local/merged danmaku
  app.post('/api/dan-any-convert', async (req: Request, res: Response) => {
    try {
      const { comments, targetFormat } = (req.body || {}) as {
        comments?: Array<{ cid?: number; p: string; m: string }>;
        targetFormat?: string;
      };
      if (!Array.isArray(comments) || !targetFormat) {
        res.status(400).json({ error: '缺少 comments 数组或 targetFormat 参数' });
        return;
      }
      const danAnyModule = await import('./danmu_api/utils/dan-any.js');
      const result = await danAnyModule.convertDanAny(
        { count: comments.length, comments },
        targetFormat
      );
      if (!result) {
        res.status(400).json({ error: `不支持的 dan-any 目标格式：${targetFormat}` });
        return;
      }
      if (result.type === 'binary') {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.send(Buffer.from(result.data as Uint8Array));
        return;
      }
      if (result.type === 'xml' || result.type === 'ass') {
        res.setHeader(
          'Content-Type',
          result.type === 'xml' ? 'application/xml;charset=utf-8' : 'text/plain;charset=utf-8'
        );
        res.send(String(result.data));
        return;
      }
      res.json(result.data);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'dan-any 转换失败';
      res.status(500).json({ error: message });
    }
  });

  // ============================================================
  // AI Model API & Local Model (Ollama / LM Studio / OpenAI-compatible) Proxy
  // Supports server-side .env credentials or local keyless Ollama/LM Studio
  // ============================================================
  function validateAiTargetUrl(
    baseUrlRaw: string,
    endpointSuffix: '/chat/completions' | '/embeddings' | '/models'
  ): URL {
    const cleaned = (baseUrlRaw || '').trim().replace(/\/+$/, '');
    if (!cleaned) {
      throw new Error('请先配置 AI 模型 API 或本地模型地址（Base URL）');
    }
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new Error('模型 API 地址格式无效，需包含 http:// 或 https://');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅支持 HTTP 或 HTTPS 协议的模型接口地址');
    }
    const host = parsed.hostname.toLowerCase();
    if (
      BLOCKED_HOSTS.has(host) ||
      /^169\.254\./.test(host) ||
      host === '0.0.0.0' ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      throw new Error('不允许访问云元数据或非本机内网保留地址（本地模型请使用 127.0.0.1 或 localhost）');
    }
    // Strip trailing /chat/completions or /embeddings if user accidentally pasted full endpoint
    const normalizedPath = parsed.pathname
      .replace(/\/(chat\/completions|embeddings|models)\/?$/i, '')
      .replace(/\/+$/, '');
    return new URL(`${parsed.origin}${normalizedPath}${endpointSuffix}`);
  }

  function resolveAiAuthHeader(
    clientKey: string | undefined,
    kind: 'llm' | 'embedding'
  ): string | undefined {
    const trimmedClient = (clientKey || '').trim();
    if (trimmedClient) return `Bearer ${trimmedClient}`;
    const envKey =
      kind === 'embedding'
        ? (process.env.AI_EMBEDDING_API_KEY || process.env.AI_LLM_API_KEY || '').trim()
        : (process.env.AI_LLM_API_KEY || '').trim();
    return envKey ? `Bearer ${envKey}` : undefined;
  }

  app.get('/api/ai-proxy/status', (_req: Request, res: Response) => {
    res.json({
      hasServerLlmKey: Boolean((process.env.AI_LLM_API_KEY || '').trim()),
      hasServerEmbeddingKey: Boolean(
        (process.env.AI_EMBEDDING_API_KEY || process.env.AI_LLM_API_KEY || '').trim()
      ),
      serverBaseUrl: (process.env.AI_LLM_BASE_URL || '').trim(),
      serverModel: (process.env.AI_LLM_MODEL || '').trim(),
      serverEmbeddingBaseUrl: (process.env.AI_EMBEDDING_BASE_URL || '').trim(),
      serverEmbeddingModel: (process.env.AI_EMBEDDING_MODEL || '').trim(),
    });
  });

  app.post('/api/ai-proxy/models', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { baseUrl, apiKey } = (req.body || {}) as {
        baseUrl?: string;
        apiKey?: string;
      };
      const effectiveBase = (baseUrl || process.env.AI_LLM_BASE_URL || '').trim();
      const target = validateAiTargetUrl(effectiveBase, '/models');
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'DanmuBox-AI/1.0',
      };
      const auth = resolveAiAuthHeader(apiKey, 'llm');
      if (auth) headers.Authorization = auth;

      const upstream = await fetch(target.toString(), {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(12000),
      });
      const text = await upstream.text();
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `获取模型列表失败 (HTTP ${upstream.status}): ${text.slice(0, 180)}`,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }
      const parsed = JSON.parse(text) as {
        data?: Array<{ id?: string; name?: string; protocols?: string[] }>;
        models?: Array<{ id?: string; name?: string; protocols?: string[] }>;
      };
      const rawList = Array.isArray(parsed.data)
        ? parsed.data
        : Array.isArray(parsed.models)
          ? parsed.models
          : [];
      const models = rawList
        .filter((m) => {
          if (Array.isArray(m.protocols) && m.protocols.length > 0) {
            return m.protocols.includes('openai');
          }
          return true;
        })
        .map((m) => String(m.id || m.name || '').trim())
        .filter(Boolean);
      res.json({ models, latencyMs: Date.now() - startedAt });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '无法获取模型列表';
      res.status(502).json({ error: message, latencyMs: Date.now() - startedAt });
    }
  });

  app.post('/api/ai-proxy/test', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { baseUrl, apiKey, model } = (req.body || {}) as {
        baseUrl?: string;
        apiKey?: string;
        model?: string;
      };
      const effectiveBase = (baseUrl || process.env.AI_LLM_BASE_URL || '').trim();
      const effectiveModel = (model || process.env.AI_LLM_MODEL || '').trim();
      if (!effectiveModel) {
        res.status(400).json({ error: '请填写模型名称（Model ID）后再测试' });
        return;
      }
      const target = validateAiTargetUrl(effectiveBase, '/chat/completions');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'DanmuBox-AI/1.0',
      };
      const auth = resolveAiAuthHeader(apiKey, 'llm');
      if (auth) headers.Authorization = auth;

      const upstream = await fetch(target.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: effectiveModel,
          messages: [{ role: 'user', content: '请只回复OK' }],
          max_tokens: 256,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(30000),
      });
      const text = await upstream.text();
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `模型接口返回 HTTP ${upstream.status}: ${text.slice(0, 220)}`,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }
      const data = JSON.parse(text) as {
        choices?: Array<{
          message?: { content?: string; reasoning_content?: string };
        }>;
      };
      const msgObj = data?.choices?.[0]?.message;
      const reply =
        msgObj?.content?.trim() ||
        (msgObj?.reasoning_content ? 'OK (reasoning)' : 'OK');
      res.json({
        ok: true,
        reply: reply.slice(0, 60),
        latencyMs: Date.now() - startedAt,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '连接模型服务失败';
      res.status(502).json({ error: message, latencyMs: Date.now() - startedAt });
    }
  });

  app.post('/api/ai-proxy/chat', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { baseUrl, apiKey, model, messages, temperature, maxTokens, responseFormat } =
        (req.body || {}) as {
          baseUrl?: string;
          apiKey?: string;
          model?: string;
          messages?: Array<{ role: string; content: string }>;
          temperature?: number;
          maxTokens?: number;
          responseFormat?: { type: string };
        };
      const effectiveBase = (baseUrl || process.env.AI_LLM_BASE_URL || '').trim();
      const effectiveModel = (model || process.env.AI_LLM_MODEL || '').trim();
      if (!effectiveModel || !Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({ error: '缺少 model 或 messages 参数' });
        return;
      }
      const target = validateAiTargetUrl(effectiveBase, '/chat/completions');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'DanmuBox-AI/1.0',
      };
      const auth = resolveAiAuthHeader(apiKey, 'llm');
      if (auth) headers.Authorization = auth;

      const payload: Record<string, unknown> = {
        model: effectiveModel,
        messages,
        temperature: typeof temperature === 'number' ? temperature : 0.7,
        max_tokens: typeof maxTokens === 'number' ? maxTokens : 8192,
      };
      if (responseFormat) {
        payload.response_format = responseFormat;
      }

      // Disable verbose chain-of-thought reasoning on structured JSON batch calls for known providers
      // (cuts latency from ~50s to ~2s and prevents reasoning_content from starving max_tokens).
      const hostLower = target.hostname.toLowerCase();
      let addedThinkingFlag = false;
      if (hostLower.includes('teleai.com.cn') || hostLower.includes('volces.com')) {
        payload.thinking = { type: 'disabled' };
        addedThinkingFlag = true;
      } else if (
        hostLower.includes('dashscope.aliyuncs.com') ||
        hostLower.includes('siliconflow.cn')
      ) {
        payload.enable_thinking = false;
        addedThinkingFlag = true;
      }

      let upstream = await fetch(target.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(120000),
      });
      let text = await upstream.text();

      // Transparent fallback if a model/endpoint does not accept the thinking-disable flag
      if (!upstream.ok && addedThinkingFlag && (upstream.status === 400 || upstream.status === 422)) {
        delete payload.thinking;
        delete payload.enable_thinking;
        upstream = await fetch(target.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(120000),
        });
        text = await upstream.text();
      }

      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `LLM 请求失败 (HTTP ${upstream.status}): ${text.slice(0, 240)}`,
          status: upstream.status,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }
      const data = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
          prompt_cache_hit_tokens?: number;
        };
      };
      const content = data?.choices?.[0]?.message?.content || '';
      const promptTokens = Number(data?.usage?.prompt_tokens || 0);
      const completionTokens = Number(data?.usage?.completion_tokens || 0);
      const cachedTokens = Number(
        data?.usage?.prompt_tokens_details?.cached_tokens ??
          data?.usage?.prompt_cache_hit_tokens ??
          0
      );
      res.json({
        content,
        usage: { promptTokens, completionTokens, cachedTokens },
        latencyMs: Date.now() - startedAt,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'LLM 代理请求失败';
      res.status(502).json({ error: message, latencyMs: Date.now() - startedAt });
    }
  });

  app.post('/api/ai-proxy/embeddings', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { baseUrl, apiKey, model, input } = (req.body || {}) as {
        baseUrl?: string;
        apiKey?: string;
        model?: string;
        input?: string[];
      };
      const effectiveBase = (
        baseUrl ||
        process.env.AI_EMBEDDING_BASE_URL ||
        process.env.AI_LLM_BASE_URL ||
        ''
      ).trim();
      const effectiveModel = (
        model ||
        process.env.AI_EMBEDDING_MODEL ||
        ''
      ).trim();
      if (!effectiveModel || !Array.isArray(input) || input.length === 0) {
        res.status(400).json({ error: '缺少向量模型名称或输入文本' });
        return;
      }
      const target = validateAiTargetUrl(effectiveBase, '/embeddings');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'DanmuBox-AI/1.0',
      };
      const auth = resolveAiAuthHeader(apiKey, 'embedding');
      if (auth) headers.Authorization = auth;

      const upstream = await fetch(target.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: effectiveModel,
          input,
        }),
        signal: AbortSignal.timeout(45000),
      });
      const text = await upstream.text();
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `向量模型请求失败 (HTTP ${upstream.status}): ${text.slice(0, 200)}`,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }
      const data = JSON.parse(text) as {
        data?: Array<{ embedding?: number[]; index?: number }>;
        usage?: { prompt_tokens?: number; total_tokens?: number };
      };
      const sorted = Array.isArray(data.data)
        ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        : [];
      res.json({
        embeddings: sorted.map((d) => d.embedding || []),
        tokens: Number(data?.usage?.total_tokens ?? data?.usage?.prompt_tokens ?? 0),
        latencyMs: Date.now() - startedAt,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '向量模型代理失败';
      res.status(502).json({ error: message, latencyMs: Date.now() - startedAt });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/{*path}', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DanmuBox server running on http://localhost:${PORT}`);
  });
}

startServer();
