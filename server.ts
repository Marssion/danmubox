import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import net from 'net';
import dns from 'dns/promises';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import type { ChildProcess } from 'child_process';
import type { Request, Response } from 'express';

const nodeRequire = createRequire(import.meta.url);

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
    endpointSuffix: '/chat/completions' | '/embeddings' | '/models' | '/audio/transcriptions'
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
    // Strip trailing /chat/completions, /embeddings, /models or /audio/transcriptions if accidentally pasted
    const normalizedPath = parsed.pathname
      .replace(/\/(chat\/completions|embeddings|models|audio\/transcriptions)\/?$/i, '')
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
          messages?: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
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
  // OpenAI-compatible Audio Transcription Proxy (/api/ai-proxy/transcribe)
  // Used by Multi-Anchor Auto-Alignment (Whisper / SenseVoice / Groq / local ASR)
  // ============================================================
  app.post('/api/ai-proxy/transcribe', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const {
        baseUrl,
        apiKey,
        model,
        audioBase64,
        fileName,
        mimeType,
        language,
        prompt,
        responseFormat,
      } = (req.body || {}) as {
        baseUrl?: string;
        apiKey?: string;
        model?: string;
        audioBase64?: string;
        fileName?: string;
        mimeType?: string;
        language?: string;
        prompt?: string;
        responseFormat?: string;
      };

      const effectiveBase = (
        baseUrl ||
        process.env.AI_ASR_BASE_URL ||
        process.env.AI_LLM_BASE_URL ||
        ''
      ).trim();
      const effectiveModel = (
        model ||
        process.env.AI_ASR_MODEL ||
        'whisper-1'
      ).trim();

      if (!effectiveBase) {
        res.status(400).json({ error: '缺少语音识别（ASR）API Base URL，请在设置或对齐面板中配置' });
        return;
      }
      if (!audioBase64 || typeof audioBase64 !== 'string') {
        res.status(400).json({ error: '缺少音频数据 audioBase64' });
        return;
      }

      const rawB64 = audioBase64.includes(',') ? audioBase64.split(',').pop() || '' : audioBase64;
      const audioBuf = Buffer.from(rawB64, 'base64');
      if (audioBuf.length === 0 || audioBuf.length > 25 * 1024 * 1024) {
        res.status(400).json({ error: '音频切片为空或超过 25MB 限制' });
        return;
      }

      const target = validateAiTargetUrl(effectiveBase, '/audio/transcriptions');
      const auth = resolveAiAuthHeader(apiKey, 'llm');
      const safeMime =
        typeof mimeType === 'string' && /^(?:audio|video)\/[a-zA-Z0-9.+-]+$/.test(mimeType)
          ? mimeType
          : 'audio/wav';
      const safeFileName =
        String(fileName || 'clip.wav')
          .replace(/[^a-zA-Z0-9._-]/g, '_')
          .slice(0, 64) || 'clip.wav';

      const buildForm = (fmt: string) => {
        const fd = new FormData();
        fd.append('file', new Blob([audioBuf], { type: safeMime }), safeFileName);
        fd.append('model', effectiveModel);
        if (language && typeof language === 'string') {
          fd.append('language', language.trim().slice(0, 16));
        }
        if (prompt && typeof prompt === 'string') {
          fd.append('prompt', prompt.trim().slice(0, 300));
        }
        if (fmt) {
          fd.append('response_format', fmt);
        }
        return fd;
      };

      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'DanmuBox-ASR/1.0',
      };
      if (auth) headers.Authorization = auth;

      const desiredFmt = responseFormat || 'verbose_json';
      let upstream = await fetch(target.toString(), {
        method: 'POST',
        headers,
        body: buildForm(desiredFmt),
        signal: AbortSignal.timeout(90000),
      });
      let text = await upstream.text();

      // Fallback to standard json if provider (e.g. SenseVoice) does not support verbose_json
      if (!upstream.ok && desiredFmt === 'verbose_json' && (upstream.status === 400 || upstream.status === 422)) {
        upstream = await fetch(target.toString(), {
          method: 'POST',
          headers,
          body: buildForm('json'),
          signal: AbortSignal.timeout(90000),
        });
        text = await upstream.text();
      }

      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `语音识别接口失败 (HTTP ${upstream.status}): ${text.slice(0, 240)}`,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      let parsed: {
        text?: string;
        segments?: Array<{ start?: number; end?: number; text?: string }>;
      } = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { text: text.trim() };
      }

      const segments = Array.isArray(parsed.segments)
        ? parsed.segments
            .map((s) => ({
              start: Number(s.start) || 0,
              end: Number(s.end) || Number(s.start) || 0,
              text: String(s.text || '').trim(),
            }))
            .filter((s) => s.text.length > 0)
        : [];

      res.json({
        text: String(parsed.text || '').trim(),
        segments,
        latencyMs: Date.now() - startedAt,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '语音识别代理失败';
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
  // Online Season & Alias Lookup (/api/media/resolve-season-alias)
  // Resolves IPTV subtitle/alias titles like "哈小浪上学记之童趣时光" -> season number & aliases
  // ============================================================
  interface SeasonAliasResolution {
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
  const seasonAliasCache = new Map<string, { expiresAt: number; data: SeasonAliasResolution }>();

  async function lookupBingRssSnippets(query: string): Promise<string[]> {
    try {
      const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&format=rss`;
      const r = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!r.ok) return [];
      const xml = await r.text();
      const snippets: string[] = [];
      const itemRe = /<item>([\s\S]*?)<\/item>/gi;
      let m: RegExpExecArray | null;
      while ((m = itemRe.exec(xml)) !== null && snippets.length < 8) {
        const block = m[1];
        const titleM = block.match(/<title>([\s\S]*?)<\/title>/i);
        const descM = block.match(/<description>([\s\S]*?)<\/description>/i);
        const stripXml = (s: string) =>
          s
            .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&#\d+;/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const combined = `${titleM ? stripXml(titleM[1]) : ''} ${descM ? stripXml(descM[1]) : ''}`.trim();
        if (combined) snippets.push(combined);
      }
      return snippets;
    } catch {
      return [];
    }
  }

  function parseChineseSmallInt(raw: string): number | undefined {
    const s = (raw || '').trim();
    if (/^\d{1,2}$/.test(s)) {
      const n = Number(s);
      return n >= 1 && n <= 30 ? n : undefined;
    }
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
      十一: 11,
      十二: 12,
      十三: 13,
      十四: 14,
      十五: 15,
    };
    return map[s];
  }

  app.post('/api/media/resolve-season-alias', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    try {
      const { title, baseTitle } = (req.body || {}) as {
        title?: string;
        baseTitle?: string;
      };
      const cleanTitle = String(title || '').trim().slice(0, 120);
      const cleanBase = String(baseTitle || '').trim().slice(0, 80);
      if (!cleanTitle) {
        res.status(400).json({ error: '缺少 title 参数' });
        return;
      }

      const cacheKey = `${cleanTitle}|${cleanBase}`;
      const cached = seasonAliasCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json({ result: cached.data, cached: true, latencyMs: Date.now() - startedAt });
        return;
      }

      // Query Baidu Baike, Douban, Wikipedia ZH, and Bing RSS in parallel
      const [baikeExact, baikeBase, doubanExact, wikiExact, bingSnippets] = await Promise.all([
        lookupFromBaiduBaike(cleanTitle),
        cleanBase && cleanBase !== cleanTitle ? lookupFromBaiduBaike(cleanBase) : Promise.resolve(null),
        lookupFromDouban(cleanTitle),
        lookupFromWikipediaZh(cleanTitle),
        lookupBingRssSnippets(`"${cleanTitle}" 第几季 OR 又名 OR 别名`),
      ]);

      // Extract subtitle part if title contains "之" / ":" / "："
      const subtitlePart = (() => {
        const idx = cleanTitle.indexOf('之');
        if (idx >= 2 && cleanTitle.length - idx >= 3) return cleanTitle.slice(idx + 1).trim();
        const parts = cleanTitle.split(/[:：\-—]/).map((p) => p.trim()).filter(Boolean);
        return parts.length > 1 ? parts[parts.length - 1] : '';
      })();
      const escapedSubForBase = subtitlePart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const derivedBase =
        cleanBase ||
        (subtitlePart
          ? cleanTitle.replace(new RegExp(`[之:：\\-—]?${escapedSubForBase}$`), '').trim()
          : cleanTitle);

      const sources: string[] = [];
      const corpusParts: string[] = [];

      if (baikeExact) {
        sources.push('百度百科');
        corpusParts.push(`${baikeExact.title || ''} ${baikeExact.desc || ''} ${baikeExact.abstract || ''}`);
      }
      if (doubanExact) {
        sources.push('豆瓣影视');
        corpusParts.push(
          `${doubanExact.matchedTitle || ''} ${doubanExact.originalTitle || ''} ${doubanExact.cardSubtitle || ''} ${doubanExact.synopsis || ''}`
        );
      }
      if (wikiExact) {
        sources.push('维基百科');
        corpusParts.push(`${wikiExact.title || ''} ${wikiExact.extract || ''}`);
      }
      if (bingSnippets.length > 0) {
        sources.push('全网检索');
        corpusParts.push(...bingSnippets);
      }
      if (baikeBase && baikeBase.abstract && subtitlePart && baikeBase.abstract.includes(subtitlePart)) {
        if (!sources.includes('百度百科')) sources.push('百度百科');
        corpusParts.push(baikeBase.abstract);
      }

      const fullCorpus = corpusParts.join('\n');

      // Vote for season number using weighted context patterns
      const seasonVotes = new Map<number, number>();
      const addVote = (num: number | undefined, weight: number) => {
        if (!num || num < 1 || num > 30) return;
        seasonVotes.set(num, (seasonVotes.get(num) || 0) + weight);
      };

      const checkSeasonInText = (text: string, baseWeight: number) => {
        if (!text) return;
        // High-confidence pattern: subtitle/title directly linked to "第X季/部"
        if (subtitlePart) {
          const escapedSub = subtitlePart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const nearRe = new RegExp(
            `(?:${escapedSub}[^\\n。；;]{0,28}第\\s*([一二两三四五六七八九十\\d]{1,2})\\s*[季部篇])|(?:第\\s*([一二两三四五六七八九十\\d]{1,2})\\s*[季部篇][^\\n。；;]{0,24}${escapedSub})`,
            'g'
          );
          let nm: RegExpExecArray | null;
          while ((nm = nearRe.exec(text)) !== null) {
            addVote(parseChineseSmallInt(nm[1] || nm[2]), baseWeight * 4);
          }
        }
        // Standard "第X季/第X部" inside matched baike/douban/snippet
        const genRe = /第\s*([一二两三四五六七八九十\d]{1,2})\s*[季部]/g;
        let gm: RegExpExecArray | null;
        while ((gm = genRe.exec(text)) !== null) {
          addVote(parseChineseSmallInt(gm[1]), baseWeight);
        }
        // "baseTitle + digit" e.g. "哈小浪上学记5"
        if (derivedBase && derivedBase.length >= 2) {
          const escapedBase = derivedBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const numRe = new RegExp(`${escapedBase}\\s*([2-9]|1\\d)(?!\\d)`, 'g');
          let bm: RegExpExecArray | null;
          while ((bm = numRe.exec(text)) !== null) {
            addVote(parseChineseSmallInt(bm[1]), baseWeight * 2);
          }
        }
      };

      if (baikeExact) {
        checkSeasonInText(`${baikeExact.title || ''} ${baikeExact.desc || ''} ${baikeExact.abstract || ''}`, 5);
      }
      if (doubanExact) {
        checkSeasonInText(`${doubanExact.matchedTitle || ''} ${doubanExact.originalTitle || ''} ${doubanExact.synopsis || ''}`, 4);
      }
      if (wikiExact) {
        checkSeasonInText(`${wikiExact.title || ''} ${wikiExact.extract || ''}`, 3);
      }
      for (const snip of bingSnippets) {
        // Only trust snippets that actually mention the title or subtitle
        if (snip.includes(cleanTitle) || (subtitlePart && snip.includes(subtitlePart))) {
          checkSeasonInText(snip, 2);
        }
      }

      let bestSeason: number | undefined;
      let bestVote = 0;
      for (const [season, vote] of seasonVotes.entries()) {
        if (vote > bestVote) {
          bestVote = vote;
          bestSeason = season;
        }
      }

      // Extract aliases
      const aliasSet = new Set<string>();
      const pushAlias = (raw?: string) => {
        if (!raw) return;
        const cleaned = raw
          .replace(/[《》「」【】"'()（）]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned.length >= 2 && cleaned.length <= 40 && cleaned !== cleanTitle) {
          aliasSet.add(cleaned);
        }
      };

      if (doubanExact?.matchedTitle) pushAlias(doubanExact.matchedTitle);
      if (doubanExact?.originalTitle) {
        for (const p of doubanExact.originalTitle.split(/[\/、,，|]/)) pushAlias(p);
      }
      if (baikeExact?.title) pushAlias(baikeExact.title);
      if (wikiExact?.title) pushAlias(wikiExact.title);

      // Parse explicit "又名 / 别名 / 又称" patterns
      const aliasRe = /(?:又名|别名|又称|亦称|原名)[：:\s]*([^。；;\n]{2,60})/g;
      let am: RegExpExecArray | null;
      while ((am = aliasRe.exec(fullCorpus)) !== null) {
        for (const part of am[1].split(/[、\/,，|]/)) {
          pushAlias(part);
        }
      }

      // If we resolved a season number and have a base title, synthesize exact platform search aliases!
      if (bestSeason && derivedBase) {
        pushAlias(`${derivedBase}第${bestSeason}季`);
        pushAlias(`${derivedBase}${bestSeason}`);
      }

      // Extract episode count and per-episode duration if mentioned
      let episodeCount = doubanExact?.episodesCount;
      if (!episodeCount) {
        const epM = fullCorpus.match(/(?:共|全|集数[：:\s]*)\s*(\d{1,3})\s*集/);
        if (epM) {
          const n = Number(epM[1]);
          if (n > 0 && n <= 500) episodeCount = n;
        }
      }

      let avgEpisodeDurationSec: number | undefined;
      const durM = fullCorpus.match(/(?:每集长度|单集片长|片长)[：:\s]*(\d{1,3})\s*分钟/);
      if (durM) {
        const mins = Number(durM[1]);
        if (mins >= 1 && mins <= 180) avgEpisodeDurationSec = mins * 60;
      }

      const summary =
        (baikeExact?.abstract || doubanExact?.synopsis || wikiExact?.extract || bingSnippets[0] || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 220) || undefined;

      const result: SeasonAliasResolution = {
        matched: Boolean(bestSeason || aliasSet.size > 0 || summary),
        queryTitle: cleanTitle,
        seasonNumber: bestSeason,
        aliases: Array.from(aliasSet).slice(0, 8),
        matchedTitle: doubanExact?.matchedTitle || baikeExact?.title || wikiExact?.title,
        episodeCount,
        avgEpisodeDurationSec,
        summary,
        sources,
      };

      if (seasonAliasCache.size >= 500) {
        const oldestKey = seasonAliasCache.keys().next().value;
        if (oldestKey) seasonAliasCache.delete(oldestKey);
      }
      seasonAliasCache.set(cacheKey, {
        expiresAt: Date.now() + 30 * 60 * 1000,
        data: result,
      });

      res.json({ result, cached: false, latencyMs: Date.now() - startedAt });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '联网查证别名/季数失败';
      res.status(500).json({ error: message, latencyMs: Date.now() - startedAt });
    }
  });

  // ============================================================
  // Local FFmpeg Video Capabilities & Sample Extraction (Loopback-only)
  // Supports Electron/local desktop: extracts embedded subtitle or 3x35s 16kHz audio windows
  // ============================================================
  const ALLOWED_LOCAL_VIDEO_EXTS = new Set([
    '.mp4',
    '.mkv',
    '.mov',
    '.ts',
    '.m4v',
    '.avi',
    '.flv',
    '.webm',
    '.mpg',
    '.mpeg',
    '.wmv',
    '.m2ts',
  ]);

  function isLoopbackRequest(req: Request): boolean {
    const ip = String(req.ip || req.socket?.remoteAddress || '').trim();
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  }

  interface FfmpegCandidate {
    bin: string;
    bundled: boolean;
    label: string;
  }

  function getFfmpegCandidates(): FfmpegCandidate[] {
    const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const seen = new Set<string>();
    const list: FfmpegCandidate[] = [];
    const push = (bin: string | null | undefined, bundled: boolean, label: string, requireExists = true) => {
      const cleaned = String(bin || '').trim();
      if (!cleaned || seen.has(cleaned)) return;
      if (requireExists && !fs.existsSync(cleaned)) return;
      seen.add(cleaned);
      list.push({ bin: cleaned, bundled, label });
    };

    // 1. Explicit env path passed by Electron main process
    push(process.env.DANMUBOX_FFMPEG_PATH, true, 'env:DANMUBOX_FFMPEG_PATH', true);

    // 2. Direct filesystem lookup relative to __dirname / cwd / resourcesPath (works even in bundled server.mjs)
    const resourcesDir = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || '';
    const directPaths = [
      resourcesDir ? path.join(resourcesDir, 'ffmpeg-bin', exeName) : '',
      path.join(__dirname, '..', 'ffmpeg-bin', exeName),
      path.join(__dirname, 'node_modules', 'ffmpeg-static', exeName),
      path.join(process.cwd(), 'node_modules', 'ffmpeg-static', exeName),
      resourcesDir ? path.join(resourcesDir, 'app', 'node_modules', 'ffmpeg-static', exeName) : '',
      resourcesDir ? path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', exeName) : '',
      resourcesDir ? path.join(resourcesDir, exeName) : '',
    ];
    for (const p of directPaths) {
      push(p, true, `bundled:${p}`, true);
    }

    // 3. Node require('ffmpeg-static')
    try {
      const staticPath = nodeRequire('ffmpeg-static') as string | null;
      if (typeof staticPath === 'string' && staticPath.trim()) {
        push(staticPath.replace('app.asar', 'app.asar.unpacked'), true, 'ffmpeg-static:unpacked', true);
        push(staticPath, true, 'ffmpeg-static', true);
      }
    } catch {
      // optional
    }

    // 4. Common macOS / Linux system locations (macOS GUI apps often omit /opt/homebrew/bin from PATH)
    if (process.platform === 'darwin') {
      push('/opt/homebrew/bin/ffmpeg', false, 'homebrew-arm64', true);
      push('/usr/local/bin/ffmpeg', false, 'homebrew-x64', true);
      push('/usr/bin/ffmpeg', false, 'system-usr-bin', true);
    } else if (process.platform === 'linux') {
      push('/usr/bin/ffmpeg', false, 'system-usr-bin', true);
      push('/usr/local/bin/ffmpeg', false, 'system-usr-local', true);
    }

    // 5. System PATH fallback
    push(exeName, false, 'PATH', false);
    return list;
  }

  let activeFfmpeg: FfmpegCandidate | null = null;
  let lastFfmpegProbeErrors: string[] = [];

  function runFfmpegWithBin(
    binPath: string,
    args: string[],
    timeoutMs = 25000,
    maxBytes = 12 * 1024 * 1024
  ): Promise<{ ok: boolean; stdout: Buffer; stderr: string }> {
    return new Promise((resolve) => {
      let finished = false;
      let totalBytes = 0;
      const outChunks: Buffer[] = [];
      let errText = '';

      let child: ChildProcess;
      try {
        child = spawn(binPath, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: err instanceof Error ? err.message : 'spawn failed' });
        return;
      }

      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve({ ok: false, stdout: Buffer.alloc(0), stderr: 'ffmpeg timeout' });
        }
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (finished) return;
        totalBytes += chunk.length;
        if (totalBytes <= maxBytes) {
          outChunks.push(chunk);
        } else {
          finished = true;
          clearTimeout(timer);
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve({ ok: false, stdout: Buffer.alloc(0), stderr: 'output exceeded limit' });
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (errText.length < 1200) errText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: err.message });
      });

      child.on('close', (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({
          ok: code === 0,
          stdout: Buffer.concat(outChunks),
          stderr: errText,
        });
      });
    });
  }

  async function resolveWorkingFfmpeg(): Promise<FfmpegCandidate | null> {
    if (activeFfmpeg) return activeFfmpeg;
    const candidates = getFfmpegCandidates();
    const errors: string[] = [];
    for (const cand of candidates) {
      // Ensure executable permission bit on macOS/Linux for bundled binaries
      if (process.platform !== 'win32' && cand.bin.includes(path.sep)) {
        try {
          fs.chmodSync(cand.bin, 0o755);
        } catch {
          // ignore read-only or permission errors
        }
      }
      // Generous 12s timeout so cold Windows Defender / macOS Gatekeeper scan does not falsely fail
      const probe = await runFfmpegWithBin(cand.bin, ['-version'], 12000, 64 * 1024);
      if (probe.ok) {
        activeFfmpeg = cand;
        lastFfmpegProbeErrors = [];
        return cand;
      }
      errors.push(`${cand.label}: ${(probe.stderr || 'failed').slice(0, 120)}`);
    }
    lastFfmpegProbeErrors = errors;
    return null;
  }

  async function runFfmpegCapture(
    args: string[],
    timeoutMs = 25000,
    maxBytes = 12 * 1024 * 1024
  ): Promise<{ ok: boolean; stdout: Buffer; stderr: string }> {
    const working = await resolveWorkingFfmpeg();
    if (!working) {
      return {
        ok: false,
        stdout: Buffer.alloc(0),
        stderr: lastFfmpegProbeErrors.join(' | ') || 'ffmpeg not available',
      };
    }
    return runFfmpegWithBin(working.bin, args, timeoutMs, maxBytes);
  }

  async function checkFfmpegAvailable(): Promise<boolean> {
    const working = await resolveWorkingFfmpeg();
    return Boolean(working);
  }

  app.get('/api/video/align-capabilities', async (req: Request, res: Response) => {
    const isLocal = isLoopbackRequest(req);
    const working = isLocal ? await resolveWorkingFfmpeg() : null;
    res.json({
      isLocalhost: isLocal,
      ffmpegAvailable: Boolean(working),
      ffmpegBundled: Boolean(working?.bundled),
      asrConfigured: Boolean(process.env.AI_ASR_BASE_URL || process.env.AI_LLM_BASE_URL),
    });
  });

  app.post('/api/video/extract-local-samples', async (req: Request, res: Response) => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: '仅允许本机回环请求访问本地视频提取能力' });
      return;
    }

    try {
      const { filePath, durationSec, mode } = (req.body || {}) as {
        filePath?: string;
        durationSec?: number;
        mode?: 'subtitle' | 'audio';
      };

      const rawPath = String(filePath || '').trim();
      if (!rawPath || rawPath.includes('\0') || rawPath.length > 512) {
        res.status(400).json({ error: '无效的本地视频路径' });
        return;
      }

      const resolved = path.resolve(rawPath);
      const ext = path.extname(resolved).toLowerCase();
      if (!ALLOWED_LOCAL_VIDEO_EXTS.has(ext)) {
        res.status(400).json({ error: `不支持的视频扩展名: ${ext || '(无)'}` });
        return;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        res.status(404).json({ error: '未找到该本地视频文件' });
        return;
      }
      if (!stat.isFile()) {
        res.status(400).json({ error: '目标路径不是有效文件' });
        return;
      }

      const hasFfmpeg = await checkFfmpegAvailable();
      if (!hasFfmpeg) {
        res.status(501).json({ error: '本机未检测到 ffmpeg，请安装 ffmpeg 或改用外挂字幕/浏览器语音提取' });
        return;
      }

      if (mode === 'subtitle') {
        const subRes = await runFfmpegCapture(
          ['-v', 'error', '-i', resolved, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
          20000,
          4 * 1024 * 1024
        );
        if (!subRes.ok || subRes.stdout.length === 0) {
          res.json({ ok: false, hasSubtitle: false, error: '该视频文件未包含可提取的软字幕轨' });
          return;
        }
        res.json({
          ok: true,
          hasSubtitle: true,
          srtText: subRes.stdout.toString('utf8'),
        });
        return;
      }

      // Extract 3 lightweight 16kHz mono WAV windows (Head, Mid, Tail) for Whisper ASR
      const totalDur = Number.isFinite(durationSec) && (durationSec as number) > 30
        ? Math.round(durationSec as number)
        : 1200;
      const clipLen = totalDur < 300 ? 25 : 35;
      const windows: Array<{ id: 'head' | 'mid' | 'tail'; startSec: number; durationSec: number }> = [
        {
          id: 'head',
          startSec: Math.min(Math.max(15, Math.round(totalDur * 0.08)), Math.max(0, totalDur - clipLen - 5)),
          durationSec: clipLen,
        },
        {
          id: 'mid',
          startSec: Math.max(0, Math.round(totalDur * 0.48) - Math.round(clipLen / 2)),
          durationSec: clipLen,
        },
        {
          id: 'tail',
          startSec: Math.max(0, Math.round(totalDur * 0.82) - Math.round(clipLen / 2)),
          durationSec: clipLen,
        },
      ];

      const clips: Array<{
        id: 'head' | 'mid' | 'tail';
        startSec: number;
        durationSec: number;
        audioBase64: string;
        mimeType: string;
      }> = [];

      for (const win of windows) {
        const out = await runFfmpegCapture(
          [
            '-v',
            'error',
            '-ss',
            String(win.startSec),
            '-t',
            String(win.durationSec),
            '-i',
            resolved,
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-f',
            'wav',
            'pipe:1',
          ],
          25000,
          4 * 1024 * 1024
        );
        if (out.ok && out.stdout.length > 1000) {
          clips.push({
            id: win.id,
            startSec: win.startSec,
            durationSec: win.durationSec,
            audioBase64: out.stdout.toString('base64'),
            mimeType: 'audio/wav',
          });
        }
      }

      if (clips.length === 0) {
        res.status(422).json({ error: 'ffmpeg 未能从该视频提取到有效音频轨' });
        return;
      }

      res.json({ ok: true, clips });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '本地视频抽样失败';
      res.status(500).json({ error: message });
    }
  });

  // ============================================================
  // Local FFmpeg Dual-Video Diff Extractor (Loopback-only)
  // Computes 64-bit dHash + 12-dim quadrant RGB color + 2Hz RMS/ZCR audio envelope,
  // plus on-demand JPEG thumbnails and targeted WAV clips for Whisper ASR.
  // ============================================================
  function computeRgb16x9Fingerprint(frameBuf: Buffer, offset: number): {
    hashHi: number;
    hashLo: number;
    color: number[];
    lumaVar: number;
    meanLuma: number;
    darkRatio: number;
    brightRatio: number;
  } {
    const W = 16;
    const H = 9;
    const gray = new Float32Array(W * H);
    let lumaSum = 0;
    let darkCount = 0;
    let brightCount = 0;
    const quadR = [0, 0, 0, 0];
    const quadG = [0, 0, 0, 0];
    const quadB = [0, 0, 0, 0];
    const quadN = [0, 0, 0, 0];

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const p = offset + (y * W + x) * 3;
        const r = (frameBuf[p] || 0) / 255;
        const g = (frameBuf[p + 1] || 0) / 255;
        const b = (frameBuf[p + 2] || 0) / 255;
        const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
        gray[y * W + x] = yLuma;
        lumaSum += yLuma;
        if (yLuma < 0.12) darkCount += 1;
        if (yLuma > 0.62) brightCount += 1;

        const qIdx = (y < 4 ? 0 : 2) + (x < 8 ? 0 : 1);
        quadR[qIdx] += r;
        quadG[qIdx] += g;
        quadB[qIdx] += b;
        quadN[qIdx] += 1;
      }
    }

    const totalPx = W * H;
    const lumaMean = lumaSum / totalPx;
    let lumaVarSum = 0;
    for (let i = 0; i < totalPx; i++) {
      const d = gray[i] - lumaMean;
      lumaVarSum += d * d;
    }
    const lumaVar = Math.round((lumaVarSum / totalPx) * 100000) / 100000;

    let hashHi = 0;
    let hashLo = 0;
    const sampleX = [0, 2, 4, 6, 8, 10, 12, 14, 15];
    for (let r = 0; r < 8; r++) {
      const sy = r;
      for (let c = 0; c < 8; c++) {
        const left = gray[sy * W + sampleX[c]];
        const right = gray[sy * W + sampleX[c + 1]];
        if (left > right) {
          const bitIdx = r * 8 + c;
          if (bitIdx < 32) {
            hashHi = (hashHi | (1 << bitIdx)) >>> 0;
          } else {
            hashLo = (hashLo | (1 << (bitIdx - 32))) >>> 0;
          }
        }
      }
    }

    const color: number[] = [];
    for (let q = 0; q < 4; q++) {
      const n = quadN[q] || 1;
      color.push(
        Math.round((quadR[q] / n) * 1000) / 1000,
        Math.round((quadG[q] / n) * 1000) / 1000,
        Math.round((quadB[q] / n) * 1000) / 1000
      );
    }

    return {
      hashHi,
      hashLo,
      color,
      lumaVar,
      meanLuma: Math.round(lumaMean * 1000) / 1000,
      darkRatio: Math.round((darkCount / totalPx) * 1000) / 1000,
      brightRatio: Math.round((brightCount / totalPx) * 1000) / 1000,
    };
  }

  function computeServerSpectralBinsFromS16le(
    pcmBuf: Buffer,
    sampleRate = 8000
  ): Array<{ t: number; rms: number; flux: number; bands: number[] }> {
    const N = 512;
    const hann = new Float32Array(N);
    for (let i = 0; i < N; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));

    const totalSamples = Math.floor(pcmBuf.length / 2);
    const samplesPerBin = Math.round(sampleRate * 0.25); // 4Hz => 2000 samples at 8kHz
    const binCount = Math.floor(totalSamples / samplesPerBin);
    if (binCount === 0) return [];

    // 8 log-frequency band edges matched 1:1 with browser computeSpectralBinsFromPcm
    const edges = [80, 170, 310, 520, 860, 1380, 2100, 3000, 3950];
    const hzPerBin = sampleRate / N;
    const bStart = edges.slice(0, 8).map((hz) => Math.max(1, Math.floor(hz / hzPerBin)));
    const bEnd = edges
      .slice(1)
      .map((hz, idx) => Math.min(N / 2 - 1, Math.max(bStart[idx] + 1, Math.ceil(hz / hzPerBin))));

    const real = new Float32Array(N);
    const imag = new Float32Array(N);
    const fft512 = () => {
      for (let i = 1, j = 0; i < N; i++) {
        let bit = N >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
          const tr = real[i];
          real[i] = real[j];
          real[j] = tr;
          const ti = imag[i];
          imag[i] = imag[j];
          imag[j] = ti;
        }
      }
      for (let len = 2; len <= N; len <<= 1) {
        const ang = (-2 * Math.PI) / len;
        const wlenR = Math.cos(ang);
        const wlenI = Math.sin(ang);
        for (let i = 0; i < N; i += len) {
          let wR = 1;
          let wI = 0;
          const half = len >> 1;
          for (let j = 0; j < half; j++) {
            const uR = real[i + j];
            const uI = imag[i + j];
            const vR = real[i + j + half] * wR - imag[i + j + half] * wI;
            const vI = real[i + j + half] * wI + imag[i + j + half] * wR;
            real[i + j] = uR + vR;
            imag[i + j] = uI + vI;
            real[i + j + half] = uR - vR;
            imag[i + j + half] = uI - vI;
            const nWR = wR * wlenR - wI * wlenI;
            wI = wR * wlenI + wI * wlenR;
            wR = nWR;
          }
        }
      }
    };

    const out: Array<{ t: number; rms: number; flux: number; bands: number[] }> = [];
    let prevBands: number[] | null = null;

    for (let b = 0; b < binCount; b++) {
      const sStart = b * samplesPerBin;
      let sqSum = 0;
      for (let s = 0; s < samplesPerBin; s += 2) {
        const val = pcmBuf.readInt16LE((sStart + s) * 2) / 32768;
        sqSum += val * val;
      }
      const rms = Math.sqrt(sqSum / Math.max(1, samplesPerBin / 2));

      const bandSum = new Float64Array(8);
      const starts = [sStart, sStart + Math.floor(samplesPerBin * 0.45)];
      for (const ws of starts) {
        for (let k = 0; k < N; k++) {
          const idx = ws + k;
          real[k] = idx < totalSamples ? (pcmBuf.readInt16LE(idx * 2) / 32768) * hann[k] : 0;
          imag[k] = 0;
        }
        fft512();
        for (let band = 0; band < 8; band++) {
          let mSum = 0;
          for (let f = bStart[band]; f < bEnd[band]; f++) {
            mSum += Math.sqrt(real[f] * real[f] + imag[f] * imag[f]);
          }
          bandSum[band] += mSum / Math.max(1, bEnd[band] - bStart[band]);
        }
      }

      const bands: number[] = [];
      for (let band = 0; band < 8; band++) {
        bands.push(Math.round(Math.log1p((bandSum[band] / starts.length) * 4) * 1000) / 1000);
      }

      let flux = 0;
      if (prevBands) {
        for (let band = 0; band < 8; band++) {
          const d = bands[band] - prevBands[band];
          if (d > 0) flux += d;
        }
      }
      prevBands = bands;

      out.push({
        t: Math.round(b * 0.25 * 100) / 100,
        rms: Math.round(rms * 10000) / 10000,
        flux: Math.round(flux * 1000) / 1000,
        bands,
      });
    }
    return out;
  }

  function parseFfmpegDurationSec(stderr: string): number | undefined {
    const m = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
    if (!m) return undefined;
    const h = Number(m[1]);
    const min = Number(m[2]);
    const sec = Number(m[3]);
    const frac = m[4] ? Number(`0.${m[4]}`) : 0;
    const total = h * 3600 + min * 60 + sec + frac;
    return Number.isFinite(total) && total > 0 ? Math.round(total * 10) / 10 : undefined;
  }

  app.post('/api/video/diff-extract-local', async (req: Request, res: Response) => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: '仅允许本机回环请求访问本地视频比对提取能力' });
      return;
    }

    try {
      const { filePath, action, stepSec, startSec, durationSec, timeSec } = (req.body || {}) as {
        filePath?: string;
        action?: 'fingerprints' | 'clip_audio' | 'frame_jpeg';
        stepSec?: number;
        startSec?: number;
        durationSec?: number;
        timeSec?: number;
      };

      const rawPath = String(filePath || '').trim();
      if (!rawPath || rawPath.includes('\0') || rawPath.length > 512) {
        res.status(400).json({ error: '无效的本地视频路径' });
        return;
      }

      const resolved = path.resolve(rawPath);
      const ext = path.extname(resolved).toLowerCase();
      if (!ALLOWED_LOCAL_VIDEO_EXTS.has(ext)) {
        res.status(400).json({ error: `不支持的视频扩展名: ${ext || '(无)'}` });
        return;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        res.status(404).json({ error: '未找到该本地视频文件' });
        return;
      }
      if (!stat.isFile()) {
        res.status(400).json({ error: '目标路径不是有效文件' });
        return;
      }

      const hasFfmpeg = await checkFfmpegAvailable();
      if (!hasFfmpeg) {
        res.status(501).json({ error: '本机未检测到 ffmpeg，请使用浏览器端比对或先安装 ffmpeg' });
        return;
      }

      if (action === 'frame_jpeg') {
        const ts = Math.max(0, Number.isFinite(timeSec) ? Number(timeSec) : 0);
        const out = await runFfmpegCapture(
          [
            '-v',
            'error',
            '-ss',
            String(Math.round(ts * 100) / 100),
            '-i',
            resolved,
            '-frames:v',
            '1',
            '-vf',
            'scale=320:-2',
            '-q:v',
            '6',
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            'pipe:1',
          ],
          15000,
          1 * 1024 * 1024
        );
        if (!out.ok || out.stdout.length === 0) {
          res.status(422).json({ error: '未能截取该时间点的画面帧' });
          return;
        }
        res.json({
          ok: true,
          dataUrl: `data:image/jpeg;base64,${out.stdout.toString('base64')}`,
        });
        return;
      }

      if (action === 'clip_audio') {
        const st = Math.max(0, Number.isFinite(startSec) ? Number(startSec) : 0);
        const dur = Math.min(45, Math.max(5, Number.isFinite(durationSec) ? Number(durationSec) : 25));
        const out = await runFfmpegCapture(
          [
            '-v',
            'error',
            '-ss',
            String(Math.round(st * 100) / 100),
            '-t',
            String(Math.round(dur * 100) / 100),
            '-i',
            resolved,
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-f',
            'wav',
            'pipe:1',
          ],
          25000,
          4 * 1024 * 1024
        );
        if (!out.ok || out.stdout.length < 1000) {
          res.status(422).json({ error: '未能从该区间提取有效音频轨' });
          return;
        }
        res.json({
          ok: true,
          startSec: st,
          durationSec: dur,
          audioBase64: out.stdout.toString('base64'),
          mimeType: 'audio/wav',
        });
        return;
      }

      // Default action: 'fingerprints' (center-cropped 16x9 visual dHash+color + 4Hz 8-band spectral audio)
      const safeStep = Math.min(10, Math.max(1, Number.isFinite(stepSec) ? Number(stepSec) : 3));
      const fpsExpr = `fps=1/${safeStep},crop=iw*0.80:ih*0.80:iw*0.10:ih*0.10,scale=16:9:flags=fast_bilinear`;

      const [videoRes, audioRes] = await Promise.all([
        runFfmpegCapture(
          [
            '-v',
            'info',
            '-i',
            resolved,
            '-an',
            '-sn',
            '-vf',
            fpsExpr,
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            'pipe:1',
          ],
          90000,
          16 * 1024 * 1024
        ),
        runFfmpegCapture(
          [
            '-v',
            'error',
            '-i',
            resolved,
            '-vn',
            '-sn',
            '-ac',
            '1',
            '-ar',
            '8000',
            '-f',
            's16le',
            'pipe:1',
          ],
          90000,
          96 * 1024 * 1024
        ),
      ]);

      const probedDur = parseFfmpegDurationSec(videoRes.stderr);
      const frameBytes = 16 * 9 * 3; // 432 bytes per frame
      const frames: Array<{
        t: number;
        hashHi: number;
        hashLo: number;
        color: number[];
        lumaVar: number;
        meanLuma: number;
        darkRatio: number;
        brightRatio: number;
      }> = [];

      if (videoRes.ok && videoRes.stdout.length >= frameBytes) {
        const count = Math.floor(videoRes.stdout.length / frameBytes);
        for (let i = 0; i < count; i++) {
          const fp = computeRgb16x9Fingerprint(videoRes.stdout, i * frameBytes);
          frames.push({
            t: Math.round(i * safeStep * 10) / 10,
            ...fp,
          });
        }
      }

      const spectralBins =
        audioRes.ok && audioRes.stdout.length >= 4000
          ? computeServerSpectralBinsFromS16le(audioRes.stdout, 8000)
          : [];

      if (frames.length === 0 && spectralBins.length === 0) {
        res.status(422).json({ error: 'ffmpeg 未能从该本地视频提取有效画面或音频指纹' });
        return;
      }

      const inferredDur =
        probedDur ??
        (Number.isFinite(durationSec) && (durationSec as number) > 0
          ? Number(durationSec)
          : Math.max(
              frames.length > 0 ? frames[frames.length - 1].t + safeStep : 0,
              spectralBins.length > 0 ? spectralBins[spectralBins.length - 1].t + 0.25 : 0
            ));

      res.json({
        ok: true,
        durationSec: Math.round(inferredDur * 10) / 10,
        stepSec: safeStep,
        frames,
        spectralBins,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '本地视频指纹提取失败';
      res.status(500).json({ error: message });
    }
  });

  // ============================================================
  // Online Stream URL Audio Fingerprint Extractor (/api/video/diff-extract-url)
  // SSRF-hardened: allows public http/https URLs only (blocks private/loopback/metadata IPs).
  // Supports direct .m3u8/.mp4/.flv/.ts streams via ffmpeg, and optional yt-dlp resolution.
  // ============================================================
  function isPrivateOrReservedIp(ip: string): boolean {
    const clean = ip.replace(/^::ffff:/i, '');
    if (net.isIPv4(clean)) {
      const parts = clean.split('.').map(Number);
      if (parts.length !== 4) return true;
      const [a, b] = parts;
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
      if (a >= 224) return true;
      return false;
    }
    if (net.isIPv6(ip)) {
      const lower = ip.toLowerCase();
      if (
        lower === '::1' ||
        lower === '::' ||
        lower.startsWith('fc') ||
        lower.startsWith('fd') ||
        lower.startsWith('fe80') ||
        lower.startsWith('ff')
      ) {
        return true;
      }
      return false;
    }
    return true;
  }

  async function validatePublicMediaUrl(rawUrl: string): Promise<URL> {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
      throw new Error('无效的视频网址');
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('网址格式不正确，请以 http:// 或 https:// 开头');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅支持 http:// 或 https:// 协议网址');
    }
    if (parsed.username || parsed.password) {
      throw new Error('不允许包含认证凭据的网址');
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || BLOCKED_HOSTS.has(host)) {
      throw new Error('禁止访问内网或本机元数据地址');
    }
    if (net.isIP(host)) {
      if (isPrivateOrReservedIp(host)) {
        throw new Error('禁止访问私有或回环 IP 地址');
      }
    } else {
      const records = await dns.lookup(host, { all: true }).catch(() => []);
      if (records.length === 0) {
        throw new Error(`无法解析域名：${host}`);
      }
      for (const r of records) {
        if (isPrivateOrReservedIp(r.address)) {
          throw new Error('目标域名解析至受限内网地址，已拦截');
        }
      }
    }
    return parsed;
  }

  function runBinaryCapture(
    bin: string,
    args: string[],
    timeoutMs = 15000,
    maxBytes = 256 * 1024
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      let finished = false;
      let totalBytes = 0;
      const chunks: Buffer[] = [];
      let errText = '';
      let child: ChildProcess;
      try {
        child = spawn(bin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({ ok: false, stdout: '', stderr: err instanceof Error ? err.message : 'spawn failed' });
        return;
      }
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve({ ok: false, stdout: '', stderr: 'timeout' });
        }
      }, timeoutMs);
      child.stdout?.on('data', (c: Buffer) => {
        if (finished) return;
        totalBytes += c.length;
        if (totalBytes <= maxBytes) chunks.push(c);
      });
      child.stderr?.on('data', (c: Buffer) => {
        if (errText.length < 800) errText += c.toString('utf8');
      });
      child.on('error', (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout: '', stderr: err.message });
      });
      child.on('close', (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({
          ok: code === 0,
          stdout: Buffer.concat(chunks).toString('utf8').trim(),
          stderr: errText.trim(),
        });
      });
    });
  }

  function sanitizeHeaderValue(val?: string, maxLen = 4096): string {
    return String(val || '')
      .replace(/[\r\n\0]+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  /**
   * Built-in zero-dependency Bilibili public/cookie DASH audio-only stream resolver.
   * Extracts the smallest audio-only .m4s stream (~2-5MB for 45min) without Python/yt-dlp!
   */
  async function resolveBilibiliAudioStream(
    parsedUrl: URL,
    cookieHeader?: string
  ): Promise<{ streamUrl: string; referer: string; userAgent: string; title?: string } | null> {
    const host = parsedUrl.hostname.toLowerCase();
    if (!/(?:^|\.)bilibili\.com$/i.test(host)) return null;

    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const referer = 'https://www.bilibili.com/';
    const reqHeaders: Record<string, string> = {
      'User-Agent': ua,
      Referer: referer,
    };
    if (cookieHeader) reqHeaders.Cookie = cookieHeader;

    const pathname = parsedUrl.pathname;
    const bvMatch = pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
    const avMatch = pathname.match(/\/video\/av(\d+)/i);
    const epMatch = pathname.match(/\/bangumi\/play\/ep(\d+)/i);
    const pParam = Number(parsedUrl.searchParams.get('p') || '1');
    const pageIndex = Number.isFinite(pParam) && pParam >= 1 ? Math.floor(pParam) - 1 : 0;

    let bvid = bvMatch?.[1] || '';
    let aid = avMatch?.[1] || '';
    let cid = '';
    let epId = epMatch?.[1] || '';
    let title = '';

    if (bvid || aid) {
      const viewQuery = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(aid)}`;
      const viewRes = await fetch(`https://api.bilibili.com/x/web-interface/view?${viewQuery}`, {
        headers: reqHeaders,
        signal: AbortSignal.timeout(10000),
      });
      if (!viewRes.ok) return null;
      const viewData = (await viewRes.json()) as {
        code?: number;
        data?: { bvid?: string; aid?: number; cid?: number; title?: string; pages?: Array<{ cid?: number }> };
      };
      if (viewData.code !== 0 || !viewData.data) return null;
      bvid = viewData.data.bvid || bvid;
      aid = viewData.data.aid ? String(viewData.data.aid) : aid;
      title = viewData.data.title || '';
      const pageCid = viewData.data.pages?.[pageIndex]?.cid || viewData.data.cid;
      if (!pageCid) return null;
      cid = String(pageCid);

      const playRes = await fetch(
        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=32&fnval=16&fourk=0`,
        {
          headers: reqHeaders,
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!playRes.ok) return null;
      const playData = (await playRes.json()) as {
        code?: number;
        data?: {
          dash?: { audio?: Array<{ baseUrl?: string; base_url?: string; bandwidth?: number }> };
          durl?: Array<{ url?: string }>;
        };
      };
      if (playData.code !== 0 || !playData.data) return null;
      const audios = (playData.data.dash?.audio || [])
        .map((a) => ({
          url: a.baseUrl || a.base_url || '',
          bw: Number(a.bandwidth || 0),
        }))
        .filter((a) => /^https?:\/\//i.test(a.url))
        .sort((a, b) => a.bw - b.bw);
      const chosen = audios[0]?.url || playData.data.durl?.[0]?.url || '';
      if (!chosen) return null;
      return { streamUrl: chosen, referer, userAgent: ua, title };
    }

    if (epId) {
      const pgcRes = await fetch(
        `https://api.bilibili.com/pgc/player/web/playurl?ep_id=${encodeURIComponent(epId)}&qn=32&fnval=16`,
        {
          headers: reqHeaders,
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!pgcRes.ok) return null;
      const pgcData = (await pgcRes.json()) as {
        code?: number;
        result?: {
          dash?: { audio?: Array<{ baseUrl?: string; base_url?: string; bandwidth?: number }> };
          durl?: Array<{ url?: string }>;
        };
      };
      if (pgcData.code !== 0 || !pgcData.result) return null;
      const audios = (pgcData.result.dash?.audio || [])
        .map((a) => ({
          url: a.baseUrl || a.base_url || '',
          bw: Number(a.bandwidth || 0),
        }))
        .filter((a) => /^https?:\/\//i.test(a.url))
        .sort((a, b) => a.bw - b.bw);
      const chosen = audios[0]?.url || pgcData.result.durl?.[0]?.url || '';
      if (!chosen) return null;
      return { streamUrl: chosen, referer, userAgent: ua };
    }

    return null;
  }

  // Loopback-only in-memory cache for inline `#EXTM3U` playlists extracted from JSON APIs
  // (e.g., iQIYI `/dash` or Tencent `proxyhttp` where the player never fetches a `.m3u8` URL directly).
  const INLINE_PLAYLIST_TTL_MS = 30 * 60 * 1000;
  const SAFE_PLAYLIST_ID_RE = /^pl_[a-z0-9]{8,32}$/;
  const inlinePlaylistStore = new Map<string, { content: string; createdAt: number }>();

  function pruneInlinePlaylists() {
    const now = Date.now();
    for (const [k, v] of inlinePlaylistStore.entries()) {
      if (now - v.createdAt > INLINE_PLAYLIST_TTL_MS) {
        inlinePlaylistStore.delete(k);
      }
    }
    if (inlinePlaylistStore.size > 40) {
      const oldest = Array.from(inlinePlaylistStore.entries()).sort(
        (a, b) => a[1].createdAt - b[1].createdAt
      );
      for (let i = 0; i < oldest.length - 40; i++) {
        inlinePlaylistStore.delete(oldest[i][0]);
      }
    }
  }

  function sanitizeInlineM3u8Content(rawContent: string): string {
    const lines = rawContent.split(/\r?\n/);
    const out: string[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#')) {
        // Reject file:// or local URIs inside EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA
        const uriMatch = trimmed.match(/URI="([^"]+)"/i);
        if (uriMatch?.[1]) {
          const u = uriMatch[1].trim();
          if (!/^https?:\/\//i.test(u)) {
            throw new Error('内嵌 M3U8 清单包含非法非 HTTP(S) URI');
          }
          const host = new URL(u).hostname.toLowerCase();
          if (host === 'localhost' || host.endsWith('.local') || BLOCKED_HOSTS.has(host) || (net.isIP(host) && isPrivateOrReservedIp(host))) {
            throw new Error('内嵌 M3U8 清单包含受限内网 URI');
          }
        }
        out.push(trimmed);
      } else {
        // Segment URI must be public http(s)://
        if (!/^https?:\/\//i.test(trimmed)) {
          throw new Error('内嵌 M3U8 分片必须为完整 http(s) 绝对地址');
        }
        const parsedSeg = new URL(trimmed);
        const host = parsedSeg.hostname.toLowerCase();
        if (host === 'localhost' || host.endsWith('.local') || BLOCKED_HOSTS.has(host) || (net.isIP(host) && isPrivateOrReservedIp(host))) {
          throw new Error('内嵌 M3U8 分片包含受限内网地址');
        }
        out.push(trimmed);
      }
    }
    if (!out[0]?.startsWith('#EXTM3U')) {
      throw new Error('无效的 #EXTM3U 清单内容');
    }
    return `${out.join('\n')}\n`;
  }

  app.post('/api/video/inline-playlist', (req: Request, res: Response) => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: '仅允许本机桌面端写入内嵌播放清单' });
      return;
    }
    try {
      const content = String((req.body as { content?: string })?.content || '');
      if (!content || content.length > 2 * 1024 * 1024) {
        res.status(400).json({ error: '无效或过大的内嵌 M3U8 清单' });
        return;
      }
      const safeContent = sanitizeInlineM3u8Content(content);
      pruneInlinePlaylists();
      const id = `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      inlinePlaylistStore.set(id, { content: safeContent, createdAt: Date.now() });
      res.json({
        ok: true,
        id,
        url: `http://127.0.0.1:${PORT}/api/video/inline-playlist/${id}.m3u8`,
      });
    } catch (err: unknown) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : '内嵌 M3U8 校验失败',
      });
    }
  });

  app.get('/api/video/inline-playlist/:id.m3u8', (req: Request, res: Response) => {
    if (!isLoopbackRequest(req)) {
      res.status(403).send('Forbidden');
      return;
    }
    const id = String(req.params.id || '').trim();
    if (!SAFE_PLAYLIST_ID_RE.test(id)) {
      res.status(400).send('Invalid playlist ID');
      return;
    }
    const entry = inlinePlaylistStore.get(id);
    if (!entry) {
      res.status(404).send('Playlist expired');
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(entry.content);
  });

  app.post('/api/video/diff-extract-url', async (req: Request, res: Response) => {
    try {
      const { url, headers, isSniffedStream } = (req.body || {}) as {
        url?: string;
        isSniffedStream?: boolean;
        headers?: {
          referer?: string;
          userAgent?: string;
          origin?: string;
          cookie?: string;
        };
      };

      // Allow our own verified loopback inline-playlist URL (every segment URI inside was already SSRF-validated!)
      const rawUrlStr = String(url || '').trim();
      const inlineMatch = rawUrlStr.match(
        /^http:\/\/127\.0\.0\.1:(\d+)\/api\/video\/inline-playlist\/(pl_[a-z0-9]{8,32})\.m3u8$/
      );
      let parsed: URL;
      let isLocalInlinePlaylist = false;
      if (inlineMatch && Number(inlineMatch[1]) === PORT && inlinePlaylistStore.has(inlineMatch[2])) {
        parsed = new URL(rawUrlStr);
        isLocalInlinePlaylist = true;
      } else {
        parsed = await validatePublicMediaUrl(rawUrlStr);
      }

      const workingFfmpeg = await resolveWorkingFfmpeg();
      if (!workingFfmpeg) {
        const diag = lastFfmpegProbeErrors.slice(0, 2).join('; ');
        res.status(501).json({
          ok: false,
          error: `内置 FFmpeg 未就绪（${diag || '未检测到可执行文件'}），无法直接拉取在线流；可使用下方「网页听音定位」直接比对。`,
        });
        return;
      }

      const lowerUrl = parsed.toString().toLowerCase();
      const lowerHost = parsed.hostname.toLowerCase();
      const isDirectMediaExt = /\.(m3u8|mp4|m4v|m4s|flv|mov|ts|webm|mp3|m4a|aac|mpd)(\?|$|#)/i.test(
        lowerUrl
      );
      const isKnownDrmPlatform =
        /(?:^|\.)(?:v\.qq\.com|iqiyi\.com|youku\.com|mgtv\.com|tv\.sohu\.com|le\.com|miguvideo\.com)$/i.test(
          lowerHost
        );

      let streamUrl = parsed.toString();
      let resolvedVia: 'ffmpeg' | 'bundled-ffmpeg' | 'bilibili-builtin' | 'sniffed-ffmpeg' | 'yt-dlp+ffmpeg' =
        isSniffedStream ? 'sniffed-ffmpeg' : workingFfmpeg.bundled ? 'bundled-ffmpeg' : 'ffmpeg';
      let resolvedTitle: string | undefined;

      let reqReferer = sanitizeHeaderValue(headers?.referer, 1024);
      let reqOrigin = sanitizeHeaderValue(headers?.origin, 512);
      let reqCookie = sanitizeHeaderValue(headers?.cookie, 8192);
      let reqUserAgent =
        sanitizeHeaderValue(headers?.userAgent, 512) ||
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

      if (!isDirectMediaExt && !isSniffedStream) {
        // 1) Built-in zero-dependency Bilibili DASH audio-only resolver
        const biliResolved = await resolveBilibiliAudioStream(parsed, reqCookie).catch(() => null);
        if (biliResolved?.streamUrl) {
          const safeStream = await validatePublicMediaUrl(biliResolved.streamUrl);
          streamUrl = safeStream.toString();
          reqReferer = biliResolved.referer;
          reqUserAgent = biliResolved.userAgent;
          resolvedTitle = biliResolved.title;
          resolvedVia = 'bilibili-builtin';
        } else {
          // 2) Optional yt-dlp bonus only if user happens to have it installed (never required)
          const ytdlpCheck = await runBinaryCapture('yt-dlp', ['--version'], 2500);
          if (ytdlpCheck.ok) {
            const resolved = await runBinaryCapture(
              'yt-dlp',
              ['--no-playlist', '-f', 'bestaudio/best', '-g', '--', parsed.toString()],
              18000
            );
            const candidateLine = resolved.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => /^https?:\/\//i.test(l));
            if (resolved.ok && candidateLine) {
              const safeStream = await validatePublicMediaUrl(candidateLine);
              streamUrl = safeStream.toString();
              resolvedVia = 'yt-dlp+ffmpeg';
            } else {
              res.status(422).json({
                ok: false,
                code: 'DRM_OR_WEBPAGE_UNSUPPORTED',
                error: isKnownDrmPlatform
                  ? '该播放页需要登录态或平台动态鉴权。请使用「内置网播嗅探窗口」打开该页播放（自动拦截真实音轨与 Cookie），加密流可直接一键「自动多点听音对齐」！'
                  : '未能从该网页直接解析出音频流地址。请使用「内置网播嗅探窗口」自动捕获流，或改贴 .m3u8/.mp4 直链。',
              });
              return;
            }
          } else {
            res.status(422).json({
              ok: false,
              code: 'DRM_OR_WEBPAGE_UNSUPPORTED',
              error: isKnownDrmPlatform
                ? '腾讯/爱奇艺/优酷/芒果播放页带有动态鉴权或版权加密。请直接点上方「打开内置网播嗅探窗口」播该集（自动嗅探音轨直链与 Cookie），若为 DRM 加密流可一键「自动多点听音对齐」！'
                : '该链接是网页地址而非媒体直链（.m3u8/.mp4/.m4s）。请使用「内置网播嗅探窗口」捕获播放流，或使用「网页听音定位」实时比对！',
            });
            return;
          }
        }
      }

      // Smart HLS pre-inspector: for master .m3u8 playlists, automatically select pure-audio or LOWEST-bandwidth
      // variant so we pull minimal bytes (~5x–10x faster than default 1080p!) and fast-detect DRM playlists.
      if (!isLocalInlinePlaylist && (/\.m3u8(\?|$|#)/i.test(streamUrl) || /m3u8/i.test(streamUrl))) {
        try {
          const probeHeaders: Record<string, string> = {};
          if (reqUserAgent) probeHeaders['User-Agent'] = reqUserAgent;
          if (reqReferer) probeHeaders['Referer'] = reqReferer;
          if (reqOrigin) probeHeaders['Origin'] = reqOrigin;
          if (reqCookie) probeHeaders['Cookie'] = reqCookie;
          const m3u8Res = await fetch(streamUrl, {
            headers: probeHeaders,
            signal: AbortSignal.timeout(8000),
          });
          if (m3u8Res.ok) {
            const text = await m3u8Res.text();
            if (text.includes('#EXTM3U')) {
              if (
                /METHOD=SAMPLE-AES|FAIRPLAY|WIDEVINE|PLAYREADY|skd:\/\//i.test(text)
              ) {
                res.status(422).json({
                  ok: false,
                  code: 'DRM_OR_WEBPAGE_UNSUPPORTED',
                  error:
                    '该 .m3u8 流带有硬件 DRM（SAMPLE-AES / Widevine / FairPlay）加密，无法直接下载解码。请直接使用「DRM 流一键 5 点自动对齐」！',
                });
                return;
              }
              const lines = text.split(/\r?\n/).map((l) => l.trim());
              // 1) Prefer dedicated pure-audio HLS playlist if advertised
              let chosenSubUri = '';
              for (const line of lines) {
                if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line)) {
                  const uriMatch = line.match(/URI="([^"]+)"/i);
                  if (uriMatch?.[1]) {
                    chosenSubUri = uriMatch[1];
                    break;
                  }
                }
              }
              // 2) Otherwise pick the LOWEST BANDWIDTH video+audio variant (270p/360p/480p)
              if (!chosenSubUri) {
                let bestBw = Infinity;
                for (let i = 0; i < lines.length; i++) {
                  if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
                    const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/i);
                    const bw = bwMatch ? Number(bwMatch[1]) : 999_999_999;
                    const nextUri = lines
                      .slice(i + 1)
                      .find((l) => l && !l.startsWith('#'));
                    if (nextUri && bw < bestBw) {
                      bestBw = bw;
                      chosenSubUri = nextUri;
                    }
                  }
                }
              }
              if (chosenSubUri) {
                const resolvedSub = new URL(chosenSubUri, streamUrl).toString();
                const safeSub = await validatePublicMediaUrl(resolvedSub);
                streamUrl = safeSub.toString();
              }
            }
          }
        } catch {
          // Non-fatal: let FFmpeg open original streamUrl directly
        }
      }

      // Build sanitized HTTP headers for FFmpeg (crucial for anti-hotlink .m3u8/.m4s/.mp4 CDNs!)
      const ffmpegHeaderLines: string[] = [];
      if (reqReferer) ffmpegHeaderLines.push(`Referer: ${reqReferer}`);
      if (reqOrigin) ffmpegHeaderLines.push(`Origin: ${reqOrigin}`);
      if (reqCookie) ffmpegHeaderLines.push(`Cookie: ${reqCookie}`);

      const ffmpegArgs: string[] = ['-v', 'info'];
      if (reqUserAgent) {
        ffmpegArgs.push('-user_agent', reqUserAgent);
      }
      if (ffmpegHeaderLines.length > 0) {
        ffmpegArgs.push('-headers', `${ffmpegHeaderLines.join('\r\n')}\r\n`);
      }
      ffmpegArgs.push(
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '3',
        '-t',
        '5400',
        '-i',
        streamUrl,
        '-map',
        '0:a:0?',
        '-vn',
        '-sn',
        '-ac',
        '1',
        '-ar',
        '8000',
        '-f',
        's16le',
        'pipe:1'
      );

      // Stream ONLY mono 8kHz audio via bundled ffmpeg directly into 4Hz 8-band spectral bins (max 90 min cap)
      const audioRes = await runFfmpegCapture(ffmpegArgs, 110000, 96 * 1024 * 1024);

      const spectralBins =
        audioRes.ok && audioRes.stdout.length >= 4000
          ? computeServerSpectralBinsFromS16le(audioRes.stdout, 8000)
          : [];

      if (spectralBins.length < 24) {
        const isEncryptedHint =
          /drm|decrypt|invalid data|forbidden|403|401|key/i.test(audioRes.stderr || '');
        res.status(422).json({
          ok: false,
          code: isEncryptedHint ? 'DRM_OR_WEBPAGE_UNSUPPORTED' : 'STREAM_EXTRACT_FAILED',
          error: isEncryptedHint
            ? '该音频流受平台私有加密/DRM 或防盗链保护，无法直接解码。请直接点击「自动多点听音对齐」在内置窗口里自动跳转采音比对！'
            : '未能从该直链提取到有效音频流（可能链接已过期、缺少 Referer/Cookie 或受防盗链限制）。可尝试重新嗅探最新流或直接「自动多点听音对齐」。',
        });
        return;
      }

      const probedDur = parseFfmpegDurationSec(audioRes.stderr);
      const inferredDur =
        probedDur ?? Math.round((spectralBins[spectralBins.length - 1].t + 0.25) * 10) / 10;

      res.json({
        ok: true,
        durationSec: Math.round(inferredDur * 10) / 10,
        spectralBins,
        resolvedVia,
        title: resolvedTitle,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '在线视频流提取失败';
      res.status(400).json({ ok: false, error: message });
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
