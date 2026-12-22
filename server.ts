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

  // ============================================================
  // Live Media Metadata Lookup (/api/media-lookup)
  // Searches Douban, Wikipedia ZH, Baidu Baike & Bangumi to fetch real synopsis,
  // genres, country/region, cast & year BEFORE LLM cleaning (no blind guessing!)
  // ============================================================
  interface ServerMediaProfile {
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
    episodeNumber?: number;
    episodeTitle?: string;
    episodeSynopsis?: string;
    settingNotes?: string;
    keywords?: string[];
    sources: string[];
    fetchedAt: number;
  }

  const mediaLookupCache = new Map<string, { expiresAt: number; data: ServerMediaProfile }>();

  function parseEpisodeInfo(rawTitle: string, rawEpisode?: string): {
    episodeNumber?: number;
    episodeHeadline?: string;
  } {
    const epStr = String(rawEpisode || '').trim();
    const combined = `${epStr} ${rawTitle || ''}`;
    let episodeNumber: number | undefined;
    const numMatch =
      epStr.match(/第\s*(\d{1,4})\s*[集话期幕]/i) ||
      epStr.match(/[Ss]\d{1,2}[Ee](\d{1,4})/) ||
      epStr.match(/\b[Ee][Pp]?\.?\s*(\d{1,4})\b/) ||
      combined.match(/第\s*(\d{1,4})\s*[集话期幕]/i);
    if (numMatch) {
      const n = Number(numMatch[1]);
      if (Number.isFinite(n) && n > 0) episodeNumber = n;
    }

    // Extract descriptive episode headline after "第X集 ..." if present (e.g. "第1集 天降1428万拆迁款！蒋欣李光洁叔嫂斗心眼")
    let episodeHeadline = '';
    const cleanedEp = epStr
      .replace(/^【(?:qq|iqiyi|youku|bili|mgtv|tencent|imgo)】\s*/i, '')
      .replace(/\s*\(\d+\)\s*$/, '')
      .trim();
    const afterNum = cleanedEp.match(/第\s*\d{1,4}\s*[集话期幕]\s*[:：\-—·\s]*(.+)$/);
    if (afterNum && afterNum[1]) {
      const h = afterNum[1].trim();
      if (h.length >= 2 && !/^(正片|预告|花絮|彩蛋|纯享|加更|clean|cleaned)$/i.test(h)) {
        episodeHeadline = h;
      }
    }
    return { episodeNumber, episodeHeadline: episodeHeadline || undefined };
  }

  function extractInitialMediaKeywords(params: {
    matchedTitle: string;
    actors: string[];
    genres: string[];
    synopsis: string;
    episodeHeadline?: string;
    episodeSynopsis?: string;
  }): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (w: string) => {
      const s = w.trim();
      if (s.length < 2 || s.length > 14 || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };

    if (params.matchedTitle) push(params.matchedTitle);
    for (const a of params.actors.slice(0, 10)) push(a);

    // Extract quoted titles/terms from synopsis & episode synopsis
    const textBlob = `${params.synopsis || ''} ${params.episodeHeadline || ''} ${params.episodeSynopsis || ''}`;
    const quoted = textBlob.match(/[《“"「]([^《》“”"「」]{2,12})[》”"」]/g) || [];
    for (const q of quoted) {
      push(q.replace(/[《》“”"「」]/g, ''));
    }

    // Extract actor-character pairings like "XXX（YYY饰）" or "XXX饰演YYY"
    const roleMatches = textBlob.matchAll(/([\u4e00-\u9fa5]{2,5})\s*[（(][\u4e00-\u9fa5]{2,5}\s*饰[演]?[）)]/g);
    for (const m of roleMatches) {
      if (m[1]) push(m[1]);
    }
    const roleMatches2 = textBlob.matchAll(/饰[演]?\s*([\u4e00-\u9fa5]{2,5})/g);
    for (const m of roleMatches2) {
      if (m[1]) push(m[1]);
    }

    return out.slice(0, 24);
  }

  function buildSettingNotes(profile: {
    year?: string;
    countries: string[];
    genres: string[];
    mediaType?: 'tv' | 'movie' | 'anime' | 'unknown';
    cardSubtitle?: string;
  }): string {
    const parts: string[] = [];
    if (profile.year) parts.push(`${profile.year}年`);
    if (profile.countries.length > 0) parts.push(profile.countries.join('/'));
    if (profile.genres.length > 0) parts.push(profile.genres.join('/'));
    const typeLabel =
      profile.mediaType === 'anime'
        ? '动画/番剧'
        : profile.mediaType === 'movie'
          ? '电影'
          : profile.mediaType === 'tv'
            ? '剧集'
            : '';
    if (typeLabel && !profile.genres.some((g) => g.includes('动画'))) {
      parts.push(typeLabel);
    }
    const isKoreanOrWesternCostume =
      profile.countries.some((c) => /韩国|日本|美国|英国|法国|欧美/.test(c)) &&
      profile.genres.some((g) => /古装|宫廷|奇幻/.test(g));
    const base = parts.join(' · ');
    if (isKoreanOrWesternCostume) {
      return `${base}（非中式古装，注意贴合原剧地区与宫廷/奇幻语境）`;
    }
    return base || profile.cardSubtitle || '';
  }

  function extractChineseOrDigitSeason(text: string): number | undefined {
    const cnMap: Record<string, number> = {
      一: 1,
      二: 2,
      三: 3,
      四: 4,
      五: 5,
      六: 6,
      七: 7,
      八: 8,
      九: 9,
      十: 10,
    };
    const m1 = text.match(/第\s*([1-9]\d?|[一二三四五六七八九十])\s*[季期]/);
    if (m1) {
      return cnMap[m1[1]] ?? Number(m1[1]);
    }
    const m2 = text.match(/\b(?:season|s)\s*0?([1-9]\d?)(?:\b|[Ee]\d)/i);
    if (m2) {
      return Number(m2[1]);
    }
    const m3 = text.match(/(?:^|\s)(?:II|Ⅱ)\s*$/);
    if (m3) return 2;
    const m4 = text.match(/(?:^|\s)(?:III|Ⅲ)\s*$/);
    if (m4) return 3;
    return undefined;
  }

  function parseCleanMediaQuery(rawTitle: string, rawEpisode?: string): {
    query: string;
    baseQuery: string;
    year?: string;
    seasonNumber?: number;
    hintType?: 'tv' | 'movie' | 'anime';
  } {
    const combined = `${rawTitle || ''} ${rawEpisode || ''}`;
    const yearMatch = combined.match(/(?:^|[^\d])(19\d{2}|20[0-3]\d)(?:[^\d]|$)/);
    const year = yearMatch ? yearMatch[1] : undefined;
    const seasonNumber = extractChineseOrDigitSeason(rawTitle || '') ?? extractChineseOrDigitSeason(rawEpisode || '');

    let hintType: 'tv' | 'movie' | 'anime' | undefined;
    if (/(动漫|动画|国漫|日漫|番剧|2D动漫|3D动漫|OVA|第\d+话)/i.test(combined)) {
      hintType = 'anime';
    } else if (/(电影|大电影|剧场版|\bmovie\b)/i.test(combined)) {
      hintType = 'movie';
    } else if (/(电视剧|国产剧|韩剧|日剧|美剧|泰剧|网剧|短剧|第\d+集)/i.test(combined)) {
      hintType = 'tv';
    }

    let q = (rawTitle || '')
      .replace(/\.json$|\.xml$|\.ass$/i, '')
      .replace(/from\s+[a-z0-9_-]+.*$/i, '')
      .replace(/\s*[-–—]\s*【(?:qq|iqiyi|youku|bili|mgtv|tencent|imgo)】.*$/i, '')
      .replace(/[（(]\s*(?:19\d{2}|20[0-3]\d)\s*[）)]/g, ' ')
      .replace(/[【\[][^】\]]*[】\]]/g, ' ')
      .replace(/\s*第[一二三四五六七八九十百\d]+[集话期幕].*$/g, ' ')
      .replace(/\s*[Ss]\d{1,2}[Ee]\d{1,3}.*$/g, ' ')
      .replace(/\s*(?:clean|cleaned|raw|iptv|danmu|弹幕).*$/i, '')
      .replace(/[_\s]+/g, ' ')
      .trim();

    // If title still contains a separator with episode details (e.g. "多喜一家人 - 第1集 ..."), keep left side
    if (q.includes(' - ')) {
      q = q.split(' - ')[0].trim();
    }
    const baseQuery = q
      .replace(/\s*第\s*(?:[1-9]\d?|[一二三四五六七八九十])\s*[季期]\s*/g, ' ')
      .replace(/\s*\b(?:season|s)\s*0?[1-9]\d?\b\s*/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const resolvedQuery = q || (rawTitle || '').trim();
    // For Season 1 queries, stripping "第1季" avoids search engines ranking "第二季" above the base Season 1 title
    const searchQuery = seasonNumber === 1 && baseQuery.length >= 2 ? baseQuery : resolvedQuery;
    return {
      query: searchQuery,
      baseQuery: baseQuery || resolvedQuery,
      year,
      seasonNumber,
      hintType,
    };
  }

  async function lookupFromDouban(
    query: string,
    year?: string,
    hintType?: 'tv' | 'movie' | 'anime',
    seasonNumber?: number
  ): Promise<(Partial<ServerMediaProfile> & { doubanId?: string }) | null> {
    try {
      const suggestUrl = `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(query)}`;
      const sRes = await fetch(suggestUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Referer: 'https://movie.douban.com/',
        },
        signal: AbortSignal.timeout(5500),
      });
      if (!sRes.ok) return null;
      const items = (await sRes.json()) as Array<{
        id?: string;
        title?: string;
        sub_title?: string;
        year?: string;
        episode?: string;
        type?: string;
      }>;
      if (!Array.isArray(items) || items.length === 0) return null;

      const norm = (s: string) => s.toLowerCase().replace(/[\s·:：\-—《》()（）]/g, '');
      const nQuery = norm(query);

      const scored = items
        .filter((it) => it.id && it.title)
        .map((it) => {
          let score = 0;
          const nTitle = norm(it.title || '');
          if (nTitle === nQuery) score += 100;
          else if (nTitle.startsWith(nQuery) || nQuery.startsWith(nTitle)) score += 60;
          else if (nTitle.includes(nQuery) || nQuery.includes(nTitle)) score += 35;

          const candSeason = extractChineseOrDigitSeason(`${it.title || ''} ${it.sub_title || ''}`);
          if (seasonNumber !== undefined) {
            if (seasonNumber === 1) {
              if (candSeason && candSeason >= 2) score -= 120;
              else score += 35;
            } else {
              if (candSeason === seasonNumber) score += 85;
              else score -= 80;
            }
          } else if (candSeason && candSeason >= 2) {
            score -= 35;
          }

          if (year && it.year) {
            const diff = Math.abs(Number(it.year) - Number(year));
            if (diff === 0) score += 55;
            else if (diff === 1) score += 18;
            else if (diff >= 2) score -= 45;
          }

          const hasEp = Boolean(it.episode && Number(it.episode) > 0);
          if (hintType === 'tv' && hasEp) score += 20;
          if (hintType === 'movie' && !hasEp) score += 20;
          if (hintType === 'anime' && hasEp) score += 12;
          return { it, score, hasEp };
        })
        .sort((a, b) => b.score - a.score);

      interface DoubanDetailPayload {
        title?: string;
        original_title?: string;
        year?: string;
        type?: string;
        subtype?: string;
        genres?: string[];
        countries?: string[];
        episodes_count?: number;
        card_subtitle?: string;
        intro?: string;
        actors?: Array<{ name?: string }>;
        directors?: Array<{ name?: string }>;
      }

      const fetchDoubanDetail = async (
        id: string,
        hasEp: boolean
      ): Promise<DoubanDetailPayload | null> => {
        const endpoints = hasEp
          ? [
              `https://m.douban.com/rexxar/api/v2/tv/${id}`,
              `https://m.douban.com/rexxar/api/v2/movie/${id}`,
            ]
          : [
              `https://m.douban.com/rexxar/api/v2/movie/${id}`,
              `https://m.douban.com/rexxar/api/v2/tv/${id}`,
            ];

        for (const ep of endpoints) {
          try {
            const dRes = await fetch(ep, {
              headers: {
                'User-Agent':
                  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
                Referer: `https://m.douban.com/movie/subject/${id}/`,
              },
              signal: AbortSignal.timeout(5500),
            });
            if (!dRes.ok) continue;
            const json = (await dRes.json()) as DoubanDetailPayload;
            if (json && json.title) {
              return json;
            }
          } catch {
            // try fallback endpoint
          }
        }
        return null;
      };

      const candidates = scored.filter((c) => c.score >= 25).slice(0, hintType === 'anime' ? 4 : 1);
      if (candidates.length === 0) return null;

      let chosen = candidates[0];
      let detail: DoubanDetailPayload | null = null;

      if (hintType === 'anime' && candidates.length > 1) {
        const fetchedList = await Promise.all(
          candidates.map(async (c) => ({
            candidate: c,
            detail: await fetchDoubanDetail(c.it.id!, c.hasEp),
          }))
        );
        const animeMatch = fetchedList.find(
          (item) =>
            item.detail &&
            Array.isArray(item.detail.genres) &&
            item.detail.genres.some((g) => /动画|动漫/.test(g))
        );
        if (animeMatch) {
          chosen = animeMatch.candidate;
          detail = animeMatch.detail;
        } else {
          chosen = fetchedList[0].candidate;
          detail = fetchedList[0].detail;
        }
      } else {
        detail = await fetchDoubanDetail(chosen.it.id!, chosen.hasEp);
      }

      if (!detail) {
        return {
          doubanId: chosen.it.id,
          matchedTitle: chosen.it.title,
          originalTitle: chosen.it.sub_title,
          year: chosen.it.year,
          episodesCount: chosen.it.episode ? Number(chosen.it.episode) : undefined,
          sources: ['豆瓣影视'],
        };
      }

      const genres = Array.isArray(detail.genres) ? detail.genres.filter(Boolean) : [];
      const countries = Array.isArray(detail.countries) ? detail.countries.filter(Boolean) : [];
      const actors = Array.isArray(detail.actors)
        ? detail.actors.map((a) => String(a?.name || '').trim()).filter(Boolean).slice(0, 12)
        : [];
      const directors = Array.isArray(detail.directors)
        ? detail.directors.map((d) => String(d?.name || '').trim()).filter(Boolean).slice(0, 4)
        : [];
      const isAnime = genres.some((g) => /动画|动漫/.test(g));
      const mediaType: ServerMediaProfile['mediaType'] = isAnime
        ? 'anime'
        : detail.type === 'tv' || detail.subtype === 'tv' || (detail.episodes_count || 0) > 1
          ? 'tv'
          : detail.type === 'movie'
            ? 'movie'
            : 'unknown';

      return {
        doubanId: chosen.it.id,
        matchedTitle: detail.title || chosen.it.title,
        originalTitle: detail.original_title || chosen.it.sub_title || undefined,
        year: detail.year || chosen.it.year || undefined,
        mediaType,
        countries,
        genres,
        directors,
        actors,
        episodesCount: detail.episodes_count || (chosen.it.episode ? Number(chosen.it.episode) : undefined),
        synopsis: String(detail.intro || '').replace(/\s+/g, ' ').trim().slice(0, 800),
        cardSubtitle: detail.card_subtitle || undefined,
        sources: ['豆瓣影视'],
      };
    } catch {
      return null;
    }
  }

  async function lookupFromWikipediaZh(
    query: string,
    hintType?: ServerMediaProfile['mediaType']
  ): Promise<{ title?: string; extract?: string } | null> {
    try {
      const searchQuery = hintType === 'anime' ? `${query} 动画` : query;
      const searchUrl = `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchQuery)}&format=json&srlimit=4&variant=zh-cn`;
      const sRes = await fetch(searchUrl, {
        headers: { 'User-Agent': 'DanmuBoxMediaLookup/1.0 (https://danmubox.app)' },
        signal: AbortSignal.timeout(4500),
      });
      if (!sRes.ok) return null;
      const sJson = (await sRes.json()) as {
        query?: { search?: Array<{ pageid: number; title: string; snippet?: string }> };
      };
      const hits = sJson?.query?.search || [];
      if (hits.length === 0) return null;

      const norm = (s: string) => s.toLowerCase().replace(/[\s·:：\-—《》()（）]/g, '');
      const nq = norm(query);
      const titleMatches = (t: string) => {
        const nt = norm(t);
        return Boolean(nt && nq && (nt === nq || nt.includes(nq) || (nt.length >= 2 && nq.includes(nt))));
      };
      const best =
        (hintType === 'anime'
          ? hits.find(
              (h) =>
                titleMatches(h.title) &&
                /(动画|动漫|番剧)/.test(`${h.title} ${h.snippet || ''}`)
            )
          : undefined) ||
        hits.find((h) => norm(h.title) === nq) ||
        hits.find((h) => titleMatches(h.title));
      if (!best) return null;

      const extUrl = `https://zh.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&pageids=${best.pageid}&format=json&variant=zh-cn`;
      const eRes = await fetch(extUrl, {
        headers: { 'User-Agent': 'DanmuBoxMediaLookup/1.0 (https://danmubox.app)' },
        signal: AbortSignal.timeout(4500),
      });
      if (!eRes.ok) return null;
      const eJson = (await eRes.json()) as {
        query?: { pages?: Record<string, { title?: string; extract?: string }> };
      };
      const page = Object.values(eJson?.query?.pages || {})[0];
      const extract = String(page?.extract || '').replace(/\s+/g, ' ').trim();
      if (!extract || extract.length < 20) return null;
      return { title: page?.title || best.title, extract: extract.slice(0, 500) };
    } catch {
      return null;
    }
  }

  async function lookupFromBaiduBaike(query: string): Promise<{
    title?: string;
    desc?: string;
    abstract?: string;
  } | null> {
    try {
      const url = `https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key=${encodeURIComponent(query)}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DanmuBox/1.0)' },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        errno?: number;
        title?: string;
        desc?: string;
        abstract?: string;
      };
      if (data.errno || (!data.abstract && !data.desc)) return null;
      return {
        title: data.title,
        desc: data.desc,
        abstract: String(data.abstract || '').replace(/\s+/g, ' ').trim().slice(0, 550),
      };
    } catch {
      return null;
    }
  }

  async function lookupFromBangumi(
    query: string,
    episodeNumber?: number,
    year?: string,
    seasonNumber?: number,
    baseQuery?: string
  ): Promise<(Partial<ServerMediaProfile> & { bgmId?: number }) | null> {
    try {
      const searchTerm = baseQuery && seasonNumber === 1 ? baseQuery : query;
      const url = `https://api.bgm.tv/search/subject/${encodeURIComponent(searchTerm)}?type=2&responseGroup=large&max_results=10`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'DanmuBoxMediaLookup/1.0 (https://danmubox.app)' },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        list?: Array<{
          id?: number;
          name?: string;
          name_cn?: string;
          summary?: string;
          air_date?: string;
          eps_count?: number;
        }>;
      };
      const candidates = (data?.list || []).filter((it) => it && (it.name_cn || it.name));
      if (candidates.length === 0) return null;

      const norm = (s: string) => s.toLowerCase().replace(/[\s·:：\-—《》()（）「」]/g, '');
      const nTarget = norm(searchTerm);
      const nBase = norm(baseQuery || query);

      const scored = candidates
        .map((it) => {
          let score = 0;
          const cn = it.name_cn || '';
          const orig = it.name || '';
          const nCn = norm(cn);
          const nOrig = norm(orig);
          if (nCn === nTarget || nCn === nBase) score += 100;
          else if (nCn.startsWith(nBase) || nBase.startsWith(nCn)) score += 55;
          else if (nCn.includes(nBase) || nOrig.includes(nBase)) score += 25;

          const candSeason = extractChineseOrDigitSeason(`${cn} ${orig}`);
          const isSpecialOrSpinOff = /(?:剧场版|总集篇|特别篇|OVA|OAD|SP|ミニアニメ|短片|番外)/i.test(
            `${cn} ${orig}`
          );
          if (isSpecialOrSpinOff) score -= 50;

          if (seasonNumber !== undefined) {
            if (seasonNumber === 1) {
              if (candSeason && candSeason >= 2) score -= 140;
              else score += 45;
            } else {
              if (candSeason === seasonNumber) score += 95;
              else score -= 90;
            }
          } else if (candSeason && candSeason >= 2) {
            score -= 40;
          }

          const candYear = it.air_date ? it.air_date.slice(0, 4) : '';
          if (year && candYear) {
            const diff = Math.abs(Number(candYear) - Number(year));
            if (diff === 0) score += 70;
            else if (diff === 1) score += 22;
            else if (diff >= 2) score -= 55;
          }

          if (it.summary && it.summary.trim().length >= 15) score += 18;
          if (it.eps_count && it.eps_count >= 4) score += 15;
          if (episodeNumber && it.eps_count && it.eps_count >= episodeNumber) score += 12;

          return { it, score };
        })
        .sort((a, b) => b.score - a.score);

      const first = scored[0]?.it;
      if (!first || !first.summary) return null;

      let episodeTitle: string | undefined;
      let episodeSynopsis: string | undefined;
      if (first.id && episodeNumber && episodeNumber > 0) {
        try {
          const offset = Math.max(0, episodeNumber - 1);
          const epRes = await fetch(
            `https://api.bgm.tv/v0/episodes?subject_id=${first.id}&type=0&limit=5&offset=${offset}`,
            {
              headers: { 'User-Agent': 'DanmuBoxMediaLookup/1.0 (https://danmubox.app)' },
              signal: AbortSignal.timeout(3500),
            }
          );
          if (epRes.ok) {
            const epJson = (await epRes.json()) as {
              data?: Array<{ ep?: number; sort?: number; name?: string; name_cn?: string; desc?: string }>;
            };
            const matchedEp =
              epJson.data?.find((e) => e.ep === episodeNumber || e.sort === episodeNumber) ||
              epJson.data?.[0];
            if (matchedEp) {
              const t = (matchedEp.name_cn || matchedEp.name || '').trim();
              if (t) episodeTitle = t;
              const d = String(matchedEp.desc || '').replace(/\s+/g, ' ').trim();
              if (d.length >= 8) episodeSynopsis = d.slice(0, 450);
            }
          }
        } catch {
          // ignore episode lookup errors
        }
      }

      return {
        bgmId: first.id,
        matchedTitle: first.name_cn || first.name || query,
        originalTitle: first.name !== first.name_cn ? first.name : undefined,
        year: first.air_date ? first.air_date.slice(0, 4) : undefined,
        mediaType: 'anime',
        genres: ['动画'],
        countries: [],
        directors: [],
        actors: [],
        episodesCount: first.eps_count || undefined,
        synopsis: String(first.summary || '').replace(/\s+/g, ' ').trim().slice(0, 650),
        episodeTitle,
        episodeSynopsis,
        sources: ['Bangumi'],
      };
    } catch {
      return null;
    }
  }

  app.post('/api/media-lookup', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { title, episode, forceRefresh } = (req.body || {}) as {
        title?: string;
        episode?: string;
        forceRefresh?: boolean;
      };
      const rawTitle = String(title || '').trim();
      if (!rawTitle) {
        res.status(400).json({ error: '缺少影视名称 title 参数' });
        return;
      }

      const { query, baseQuery, year, seasonNumber, hintType } = parseCleanMediaQuery(rawTitle, episode);
      const { episodeNumber, episodeHeadline } = parseEpisodeInfo(rawTitle, episode);
      const cacheKey = `${query}|s${seasonNumber || ''}|${year || ''}|${hintType || ''}|${episodeNumber || ''}|${episodeHeadline || ''}`;
      if (!forceRefresh) {
        const cached = mediaLookupCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          res.json({ profile: cached.data, cached: true, latencyMs: Date.now() - startedAt });
          return;
        }
      }

      const [douban, wiki, baike, bgm] = await Promise.all([
        lookupFromDouban(query, year, hintType, seasonNumber),
        lookupFromWikipediaZh(baseQuery || query, hintType),
        lookupFromBaiduBaike(baseQuery || query),
        hintType === 'anime'
          ? lookupFromBangumi(query, episodeNumber, year, seasonNumber, baseQuery)
          : Promise.resolve(null),
      ]);

      // If anime wasn't hinted but Douban missed, try Bangumi as secondary fallback
      const bgmFallback =
        !douban && !baike && !bgm
          ? await lookupFromBangumi(query, episodeNumber, year, seasonNumber, baseQuery)
          : bgm;

      // Prevent a live-action remake from overwriting an anime title when hintType === 'anime'
      const doubanIsMismatchedLiveAction =
        hintType === 'anime' &&
        Boolean(douban) &&
        douban?.mediaType !== 'anime' &&
        !(douban?.genres || []).some((g) => /动画|动漫/.test(g)) &&
        Boolean(bgmFallback || wiki);
      const effectiveDouban = doubanIsMismatchedLiveAction ? null : douban;

      const sources: string[] = [];
      if (effectiveDouban) sources.push('豆瓣影视');
      if (baike) sources.push('百度百科');
      if (wiki) sources.push('维基百科');
      if (bgmFallback) sources.push('Bangumi');

      const bestSynopsis =
        (effectiveDouban?.synopsis && effectiveDouban.synopsis.length >= 25
          ? effectiveDouban.synopsis
          : '') ||
        (hintType === 'anime' && bgmFallback?.synopsis && bgmFallback.synopsis.length >= 25
          ? bgmFallback.synopsis
          : '') ||
        (baike?.abstract && baike.abstract.length >= 25 ? baike.abstract : '') ||
        (bgmFallback?.synopsis && bgmFallback.synopsis.length >= 25 ? bgmFallback.synopsis : '') ||
        (wiki?.extract || '');

      const secondaryExtract = [
        baike?.abstract && baike.abstract !== bestSynopsis ? baike.abstract : '',
        wiki?.extract && wiki.extract !== bestSynopsis ? wiki.extract : '',
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 480);

      const resolvedMatchedTitle =
        effectiveDouban?.matchedTitle ||
        (hintType === 'anime' ? bgmFallback?.matchedTitle : undefined) ||
        baike?.title ||
        bgmFallback?.matchedTitle ||
        wiki?.title ||
        query;
      const resolvedCountries = effectiveDouban?.countries || [];
      const resolvedGenres =
        effectiveDouban?.genres && effectiveDouban.genres.length > 0
          ? effectiveDouban.genres
          : bgmFallback?.genres || [];
      const resolvedActors = effectiveDouban?.actors || [];
      const resolvedMediaType =
        effectiveDouban?.mediaType || bgmFallback?.mediaType || hintType || 'unknown';
      const resolvedYear = effectiveDouban?.year || bgmFallback?.year || year;

      const resolvedEpisodeTitle =
        episodeHeadline ||
        bgmFallback?.episodeTitle ||
        (episodeNumber ? `第${episodeNumber}集` : String(episode || '').trim() || undefined);

      const resolvedEpisodeSynopsis =
        bgmFallback?.episodeSynopsis ||
        (episodeHeadline
          ? `本集主题：${episodeHeadline}`
          : '');

      const settingNotes = buildSettingNotes({
        year: resolvedYear,
        countries: resolvedCountries,
        genres: resolvedGenres,
        mediaType: resolvedMediaType,
        cardSubtitle: effectiveDouban?.cardSubtitle || baike?.desc,
      });

      const keywords = extractInitialMediaKeywords({
        matchedTitle: resolvedMatchedTitle,
        actors: resolvedActors,
        genres: resolvedGenres,
        synopsis: `${bestSynopsis} ${secondaryExtract}`,
        episodeHeadline,
        episodeSynopsis: resolvedEpisodeSynopsis,
      });

      const matched = Boolean(
        bestSynopsis ||
          (effectiveDouban && (effectiveDouban.genres?.length || effectiveDouban.actors?.length)) ||
          baike ||
          wiki ||
          bgmFallback
      );

      const profile: ServerMediaProfile = {
        matched,
        queryTitle: query,
        matchedTitle: resolvedMatchedTitle,
        originalTitle: effectiveDouban?.originalTitle || bgmFallback?.originalTitle,
        year: resolvedYear,
        mediaType: resolvedMediaType,
        countries: resolvedCountries,
        genres: resolvedGenres,
        directors: effectiveDouban?.directors || [],
        actors: resolvedActors,
        episodesCount: effectiveDouban?.episodesCount || bgmFallback?.episodesCount,
        synopsis: bestSynopsis,
        wikiExtract: secondaryExtract || undefined,
        cardSubtitle: effectiveDouban?.cardSubtitle || baike?.desc || undefined,
        episodeNumber,
        episodeTitle: resolvedEpisodeTitle,
        episodeSynopsis: resolvedEpisodeSynopsis || undefined,
        settingNotes: settingNotes || undefined,
        keywords,
        sources,
        fetchedAt: Date.now(),
      };

      mediaLookupCache.set(cacheKey, {
        expiresAt: Date.now() + 30 * 60 * 1000,
        data: profile,
      });

      res.json({ profile, cached: false, latencyMs: Date.now() - startedAt });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '影视信息检索失败';
      res.status(500).json({ error: message, latencyMs: Date.now() - startedAt });
    }
  });

  // ============================================================
  // Durable Local Disk Persistence for Processing History
  // Survives page refreshes, server restarts, and Electron packaging
  // ============================================================
  const DATA_DIR = path.resolve(
    (process.env.DANMUBOX_DATA_DIR || '').trim() || path.join(__dirname, 'data')
  );
  const HISTORY_DIR = path.join(DATA_DIR, 'history');
  const REPORTS_DIR = path.join(HISTORY_DIR, 'reports');
  const DOWNLOADS_FILE = path.join(HISTORY_DIR, 'downloads.json');
  const CLEANING_FILE = path.join(HISTORY_DIR, 'cleaning.json');
  const MAX_DOWNLOAD_HISTORY = 500;
  const MAX_CLEANING_HISTORY = 300;
  const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/;

  const ensureHistoryDirs = () => {
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
  };

  const resolveReportFilePath = (runId: unknown): string | null => {
    if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId)) {
      return null;
    }
    const baseDir = path.resolve(REPORTS_DIR);
    const resolved = path.resolve(baseDir, `${runId}.json`);
    if (!resolved.startsWith(baseDir + path.sep)) {
      return null;
    }
    return resolved;
  };

  const atomicWriteJson = (filePath: string, payload: unknown) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  };

  const readJsonFileSafe = <T,>(filePath: string, fallback: T): T => {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };

  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  const normalizeDownloadList = (
    raw: unknown,
    markInterruptedAsError: boolean
  ): Array<Record<string, unknown>> => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (const item of raw) {
      if (!isPlainObject(item)) continue;
      if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 160) {
        continue;
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const copy = { ...item };
      if (markInterruptedAsError && copy.status === 'downloading') {
        copy.status = 'error';
        copy.error =
          typeof copy.error === 'string' && copy.error.trim()
            ? copy.error
            : '上次会话中断';
      }
      out.push(copy);
      if (out.length >= MAX_DOWNLOAD_HISTORY) break;
    }
    return out;
  };

  const normalizeCleaningList = (raw: unknown): Array<Record<string, unknown>> => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (const item of raw) {
      if (!isPlainObject(item)) continue;
      if (typeof item.runId !== 'string' || !SAFE_RUN_ID_RE.test(item.runId)) {
        continue;
      }
      if (seen.has(item.runId)) continue;
      seen.add(item.runId);
      out.push(item);
      if (out.length >= MAX_CLEANING_HISTORY) break;
    }
    return out;
  };

  const listCachedReportIds = (): string[] => {
    try {
      ensureHistoryDirs();
      const files = fs.readdirSync(REPORTS_DIR);
      const ids: string[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const runId = file.slice(0, -5);
        if (SAFE_RUN_ID_RE.test(runId)) {
          ids.push(runId);
        }
      }
      return ids;
    } catch {
      return [];
    }
  };

  // Ensure data directories exist at boot
  try {
    ensureHistoryDirs();
  } catch (err) {
    console.warn('[history] Failed to initialize data directory:', err);
  }

  app.get('/api/history/state', (_req: Request, res: Response) => {
    try {
      ensureHistoryDirs();
      const downloadHistory = normalizeDownloadList(
        readJsonFileSafe(DOWNLOADS_FILE, []),
        true
      );
      const cleaningHistory = normalizeCleaningList(
        readJsonFileSafe(CLEANING_FILE, [])
      );
      const cachedReportIds = listCachedReportIds();
      res.json({
        ok: true,
        persistenceMode: 'disk',
        downloadHistory,
        cleaningHistory,
        cachedReportIds,
      });
    } catch {
      res.status(500).json({ error: '读取本地处理记录失败' });
    }
  });

  app.put('/api/history/downloads', (req: Request, res: Response) => {
    try {
      const items = (req.body as { items?: unknown })?.items;
      if (!Array.isArray(items)) {
        res.status(400).json({ error: '无效的下载记录列表' });
        return;
      }
      const normalized = normalizeDownloadList(items, false);
      atomicWriteJson(DOWNLOADS_FILE, normalized);
      res.json({ ok: true, count: normalized.length });
    } catch {
      res.status(500).json({ error: '保存下载记录失败' });
    }
  });

  app.delete('/api/history/downloads/:id', (req: Request, res: Response) => {
    try {
      const targetId = String(req.params.id || '').trim();
      if (!targetId || targetId.length > 160) {
        res.status(400).json({ error: '无效的下载记录 ID' });
        return;
      }
      const existing = normalizeDownloadList(
        readJsonFileSafe(DOWNLOADS_FILE, []),
        false
      );
      const next = existing.filter((item) => item.id !== targetId);
      atomicWriteJson(DOWNLOADS_FILE, next);
      res.json({ ok: true, count: next.length });
    } catch {
      res.status(500).json({ error: '删除下载记录失败' });
    }
  });

  app.delete('/api/history/downloads', (_req: Request, res: Response) => {
    try {
      atomicWriteJson(DOWNLOADS_FILE, []);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: '清空下载记录失败' });
    }
  });

  app.post('/api/history/cleaning', (req: Request, res: Response) => {
    try {
      const body = req.body as { summary?: unknown; report?: unknown };
      if (!isPlainObject(body?.summary)) {
        res.status(400).json({ error: '缺少清洗记录摘要' });
        return;
      }
      const runId = body.summary.runId;
      const reportPath = resolveReportFilePath(runId);
      if (!reportPath || typeof runId !== 'string') {
        res.status(400).json({ error: '无效的清洗任务 runId' });
        return;
      }

      ensureHistoryDirs();
      if (isPlainObject(body.report) && body.report.runId === runId) {
        atomicWriteJson(reportPath, body.report);
      }

      const existing = normalizeCleaningList(
        readJsonFileSafe(CLEANING_FILE, [])
      );
      const merged = [
        body.summary,
        ...existing.filter((item) => item.runId !== runId),
      ];
      const kept = merged.slice(0, MAX_CLEANING_HISTORY);
      const evicted = merged.slice(MAX_CLEANING_HISTORY);
      atomicWriteJson(CLEANING_FILE, kept);

      for (const oldRec of evicted) {
        const oldPath = resolveReportFilePath(oldRec.runId);
        if (oldPath && fs.existsSync(oldPath)) {
          try {
            fs.unlinkSync(oldPath);
          } catch {
            // ignore unlink error for evicted report
          }
        }
      }

      res.json({ ok: true, runId, count: kept.length });
    } catch {
      res.status(500).json({ error: '保存清洗记录失败' });
    }
  });

  app.post('/api/history/migrate', (req: Request, res: Response) => {
    try {
      ensureHistoryDirs();
      const body = req.body as {
        downloads?: unknown;
        cleaning?: unknown;
        reports?: unknown;
      };

      const diskDownloads = normalizeDownloadList(
        readJsonFileSafe(DOWNLOADS_FILE, []),
        true
      );
      const incomingDownloads = normalizeDownloadList(body?.downloads, true);
      const downloadMap = new Map<string, Record<string, unknown>>();
      for (const item of diskDownloads) {
        downloadMap.set(String(item.id), item);
      }
      let migratedDownloads = 0;
      for (const item of incomingDownloads) {
        const id = String(item.id);
        if (!downloadMap.has(id)) {
          downloadMap.set(id, item);
          migratedDownloads++;
        }
      }
      const mergedDownloads = Array.from(downloadMap.values())
        .sort(
          (a, b) =>
            (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
        )
        .slice(0, MAX_DOWNLOAD_HISTORY);
      if (migratedDownloads > 0 || !fs.existsSync(DOWNLOADS_FILE)) {
        atomicWriteJson(DOWNLOADS_FILE, mergedDownloads);
      }

      const diskCleaning = normalizeCleaningList(
        readJsonFileSafe(CLEANING_FILE, [])
      );
      const incomingCleaning = normalizeCleaningList(body?.cleaning);
      const cleaningMap = new Map<string, Record<string, unknown>>();
      for (const item of diskCleaning) {
        cleaningMap.set(String(item.runId), item);
      }
      let migratedCleaning = 0;
      for (const item of incomingCleaning) {
        const runId = String(item.runId);
        if (!cleaningMap.has(runId)) {
          cleaningMap.set(runId, item);
          migratedCleaning++;
        }
      }
      const mergedCleaning = Array.from(cleaningMap.values())
        .sort(
          (a, b) =>
            (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
        )
        .slice(0, MAX_CLEANING_HISTORY);
      if (migratedCleaning > 0 || !fs.existsSync(CLEANING_FILE)) {
        atomicWriteJson(CLEANING_FILE, mergedCleaning);
      }

      let migratedReports = 0;
      if (isPlainObject(body?.reports)) {
        for (const [runId, reportObj] of Object.entries(body.reports)) {
          if (!isPlainObject(reportObj)) continue;
          const reportPath = resolveReportFilePath(runId);
          if (!reportPath) continue;
          if (!fs.existsSync(reportPath)) {
            atomicWriteJson(reportPath, reportObj);
            migratedReports++;
          }
        }
      }

      res.json({
        ok: true,
        persistenceMode: 'disk',
        downloadHistory: mergedDownloads,
        cleaningHistory: mergedCleaning,
        cachedReportIds: listCachedReportIds(),
        migratedDownloads,
        migratedCleaning,
        migratedReports,
      });
    } catch {
      res.status(500).json({ error: '迁移历史记录到本机磁盘失败' });
    }
  });

  app.get('/api/history/reports/:runId', (req: Request, res: Response) => {
    try {
      const reportPath = resolveReportFilePath(req.params.runId);
      if (!reportPath) {
        res.status(400).json({ error: '无效的报告 ID' });
        return;
      }
      if (!fs.existsSync(reportPath)) {
        res.status(404).json({ error: '未找到该条完整清洗报告' });
        return;
      }
      const raw = fs.readFileSync(reportPath, 'utf8');
      const report = JSON.parse(raw);
      res.json({ ok: true, report });
    } catch {
      res.status(500).json({ error: '读取完整清洗报告失败' });
    }
  });

  app.delete('/api/history/cleaning/:runId', (req: Request, res: Response) => {
    try {
      const runId = String(req.params.runId || '');
      const reportPath = resolveReportFilePath(runId);
      if (!reportPath) {
        res.status(400).json({ error: '无效的清洗任务 runId' });
        return;
      }
      const existing = normalizeCleaningList(
        readJsonFileSafe(CLEANING_FILE, [])
      );
      const next = existing.filter((item) => item.runId !== runId);
      atomicWriteJson(CLEANING_FILE, next);
      if (fs.existsSync(reportPath)) {
        try {
          fs.unlinkSync(reportPath);
        } catch {
          // ignore unlink error
        }
      }
      res.json({ ok: true, count: next.length });
    } catch {
      res.status(500).json({ error: '删除清洗记录失败' });
    }
  });

  app.delete('/api/history/cleaning', (_req: Request, res: Response) => {
    try {
      ensureHistoryDirs();
      atomicWriteJson(CLEANING_FILE, []);
      const baseDir = path.resolve(REPORTS_DIR);
      const files = fs.readdirSync(baseDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const target = path.resolve(baseDir, file);
        if (target.startsWith(baseDir + path.sep)) {
          try {
            fs.unlinkSync(target);
          } catch {
            // ignore individual unlink error
          }
        }
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: '清空清洗记录失败' });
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
