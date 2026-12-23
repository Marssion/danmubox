import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Laptop,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Trash2,
  AlertCircle,
} from 'lucide-react';
import type {
  AiModelConfig,
  AppSettings,
  DanmuFormatId,
  ServerProfile,
} from '../types/danmu';
import {
  buildDirectApiUrl,
  ensureEmbeddedApi,
  testServerConnection,
} from '../lib/danmuApi';
import {
  buildExportFileName,
  DANMU_FORMATS,
} from '../lib/danmuFormats';
import {
  AI_PROVIDER_PRESETS,
  buildSourceOrderEnvString,
  DEFAULT_SOURCE_PRIORITY,
} from '../lib/storage';
import {
  fetchAiModels,
  getAiProxyStatus,
  testAiConnection,
} from '../lib/danmuCleaner';
import type { AiProxyStatus } from '../lib/danmuCleaner';

interface SettingsViewProps {
  profiles: ServerProfile[];
  activeProfileId: string;
  settings: AppSettings;
  onSelectProfile: (id: string) => void;
  onSaveProfile: (profile: ServerProfile) => void;
  onAddProfile: (profile: ServerProfile) => void;
  onDeleteProfile: (id: string) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  profiles,
  activeProfileId,
  settings,
  onSelectProfile,
  onSaveProfile,
  onAddProfile,
  onDeleteProfile,
  onUpdateSettings,
  onNotify,
}) => {
  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) || profiles[0];

  const [testing, setTesting] = useState(false);
  const [syncingEmbedded, setSyncingEmbedded] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);
  const [copiedEnv, setCopiedEnv] = useState(false);

  // AI Model API / Local Model state
  const [aiProxyStatus, setAiProxyStatus] = useState<AiProxyStatus | null>(null);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiFetchingModels, setAiFetchingModels] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [aiTestResult, setAiTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);
  const [auditTesting, setAuditTesting] = useState(false);
  const [auditTestResult, setAuditTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);

  useEffect(() => {
    void getAiProxyStatus()
      .then((st) => setAiProxyStatus(st))
      .catch(() => setAiProxyStatus(null));
  }, []);

  const updateAiConfig = (patch: Partial<AiModelConfig>) => {
    onUpdateSettings({
      aiConfig: {
        ...settings.aiConfig,
        ...patch,
      },
    });
  };

  const handleApplyAiPreset = (presetId: AiModelConfig['preset']) => {
    const preset = AI_PROVIDER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setAiTestResult(null);
    setDiscoveredModels([]);
    updateAiConfig({
      mode: preset.mode,
      preset: preset.id,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
      embeddingBaseUrl: preset.baseUrl,
      embeddingModel: preset.defaultEmbeddingModel || settings.aiConfig.embeddingModel,
      inputPricePer1M: preset.inputPricePer1M,
      outputPricePer1M: preset.outputPricePer1M,
      cachedInputPricePer1M: preset.cachedInputPricePer1M,
    });
    onNotify(`已切换模型预设：${preset.label}`, 'info');
  };

  const handleFetchAiModels = async () => {
    setAiFetchingModels(true);
    try {
      const res = await fetchAiModels(
        settings.aiConfig.baseUrl,
        settings.aiConfig.apiKey
      );
      setDiscoveredModels(res.models);
      if (res.models.length === 0) {
        onNotify('已连通接口，但未返回可用模型列表，可手动填写 Model ID', 'info');
      } else {
        if (!settings.aiConfig.model && res.models[0]) {
          updateAiConfig({ model: res.models[0] });
        }
        onNotify(`已拉取 ${res.models.length} 个可用模型（${res.latencyMs} ms）`, 'success');
      }
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : '拉取模型列表失败',
        'error'
      );
    } finally {
      setAiFetchingModels(false);
    }
  };

  const handleTestAiConnection = async () => {
    setAiTesting(true);
    setAiTestResult(null);
    try {
      const res = await testAiConnection(
        settings.aiConfig.baseUrl,
        settings.aiConfig.apiKey,
        settings.aiConfig.model
      );
      setAiTestResult({
        ok: true,
        message: `模型已联通（回复：${res.reply}）`,
        latencyMs: res.latencyMs,
      });
      onNotify(`模型连接成功（${res.latencyMs} ms）`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '连接模型失败';
      setAiTestResult({ ok: false, message: msg });
      onNotify(msg, 'error');
    } finally {
      setAiTesting(false);
    }
  };

  const handleTestAuditConnection = async () => {
    const targetModel = (settings.aiConfig.auditModel || '').trim() || settings.aiConfig.model;
    const targetBaseUrl = (settings.aiConfig.auditBaseUrl || '').trim() || settings.aiConfig.baseUrl;
    const targetApiKey = (settings.aiConfig.auditApiKey || '').trim() || settings.aiConfig.apiKey;
    setAuditTesting(true);
    setAuditTestResult(null);
    try {
      const res = await testAiConnection(targetBaseUrl, targetApiKey, targetModel);
      setAuditTestResult({
        ok: true,
        message: `终审模型已联通（${targetModel}）`,
        latencyMs: res.latencyMs,
      });
      onNotify(`终审模型连接成功（${res.latencyMs} ms）`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '终审模型连接失败';
      setAuditTestResult({ ok: false, message: msg });
      onNotify(msg, 'error');
    } finally {
      setAuditTesting(false);
    }
  };

  const handleSyncSourceOrderToEmbedded = async () => {
    setSyncingEmbedded(true);
    try {
      const orderStr = buildSourceOrderEnvString(settings.sourcePriority);
      const res = await ensureEmbeddedApi({
        sourceOrder: orderStr,
        forceRestart: true,
      });
      if (res.ready) {
        onNotify(
          `已将最新来源优先级同步至内置 Danmu API（${res.baseUrl}）`,
          'success'
        );
      } else {
        onNotify(res.error || '同步内置 API 失败', 'error');
      }
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : '同步内置 API 失败',
        'error'
      );
    } finally {
      setSyncingEmbedded(false);
    }
  };

  const handleBaseUrlChange = (rawVal: string) => {
    // If user pastes a full danmu_api URL like https://host/myToken/api/v2, split cleanly
    try {
      const parsed = new URL(rawVal.trim());
      const withoutApi = parsed.pathname
        .replace(/\/api(\/v2(\/.*)?)?$/i, '')
        .replace(/\/+$/, '');
      const segments = withoutApi.split('/').filter(Boolean);
      if (segments.length === 1 && /\/api(\/v2)?/i.test(parsed.pathname)) {
        onSaveProfile({
          ...activeProfile,
          baseUrl: parsed.origin,
          token: segments[0],
        });
        onNotify(`已自动识别地址与 Token（${segments[0]}）`, 'info');
        return;
      }
    } catch {
      // ignore incomplete URL while typing
    }
    onSaveProfile({ ...activeProfile, baseUrl: rawVal });
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testServerConnection(activeProfile);
      if (res.suggestedToken !== undefined) {
        onSaveProfile({ ...activeProfile, token: res.suggestedToken });
      }
      setTestResult(res);
      onNotify(`${res.message}（${res.latencyMs} ms）`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法连接到服务器';
      setTestResult({ ok: false, message: msg });
      onNotify(msg, 'error');
    } finally {
      setTesting(false);
    }
  };

  const handleCreateNewProfile = () => {
    const newProfile: ServerProfile = {
      id: `profile-${Date.now()}`,
      name: `自定义服务器 ${profiles.length + 1}`,
      baseUrl: 'https://your-danmu-api.example.com',
      token: '87654321',
      adminToken: '',
    };
    onAddProfile(newProfile);
    onSelectProfile(newProfile.id);
    setTestResult(null);
  };

  const moveSource = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= settings.sourcePriority.length) return;
    const next = [...settings.sourcePriority];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    onUpdateSettings({ sourcePriority: next });
  };

  const toggleSource = (id: string) => {
    onUpdateSettings({
      sourcePriority: settings.sourcePriority.map((s) =>
        s.id === id ? { ...s, enabled: !s.enabled } : s
      ),
    });
  };

  const sourceOrderEnv = `SOURCE_ORDER=${buildSourceOrderEnvString(
    settings.sourcePriority
  )}`;

  const sampleFileName = buildExportFileName(
    settings.filenameTemplate,
    { anime: '葬送的芙莉莲', episode: '第01话 冒险的终点', index: 1 },
    settings.defaultFormat
  );

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6 max-w-5xl">
      {/* 1. Default Download Format & Naming */}
      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            默认下载格式与导出规则
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            搜索下载、批量名单下载、智能匹配下载均自动采用此处设置的默认格式（通过查询参数 ?format= 覆盖服务器 DANMU_OUTPUT_FORMAT）。
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {DANMU_FORMATS.map((fmt) => {
            const active = settings.defaultFormat === fmt.id;
            return (
              <button
                key={fmt.id}
                type="button"
                onClick={() =>
                  onUpdateSettings({ defaultFormat: fmt.id as DanmuFormatId })
                }
                className={`text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                  active
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/30'
                    : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 bg-slate-50/40 dark:bg-slate-900/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`text-xs font-semibold ${
                      active
                        ? 'text-blue-700 dark:text-blue-300'
                        : 'text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {fmt.label}
                  </span>
                  <span className="text-[11px] font-mono text-slate-500">
                    .{fmt.extension}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  {fmt.description}
                </p>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-slate-100 dark:border-slate-800">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              文件命名模板（支持 {'{anime}'}、{'{episode}'}、{'{index}'}）
            </label>
            <input
              type="text"
              value={settings.filenameTemplate}
              onChange={(e) =>
                onUpdateSettings({ filenameTemplate: e.target.value })
              }
              className="w-full h-9 px-3 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            />
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
              预览：{sampleFileName}
            </p>
          </div>

          <div className="space-y-2.5 pt-1 text-xs text-slate-700 dark:text-slate-300">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.batchAsZip}
                onChange={(e) =>
                  onUpdateSettings({ batchAsZip: e.target.checked })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              批量下载多集时自动打包为单个 ZIP 文件
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.zipSubfolders}
                onChange={(e) =>
                  onUpdateSettings({ zipSubfolders: e.target.checked })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              批量名单 ZIP 内按影视名称自动创建子文件夹
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.includeDurationParam}
                onChange={(e) =>
                  onUpdateSettings({ includeDurationParam: e.target.checked })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              默认附带 duration=true 参数获取视频真实时长
            </label>
          </div>
        </div>

        {/* IPTV Unified JSON (iptv-danmu-raw/v1) Config */}
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
              IPTV 统一 JSON（iptv-danmu-raw/v1）清洗与采样规则
            </div>
            <span className="text-[11px] font-mono text-slate-500">
              必填：format / title / episode / comments[{'{p, m}'}]
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div>
              <label className="block text-slate-500 mb-1">
                下载弹幕总量上限（0 = 全量不限制，适用全部文本格式）
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                <input
                  type="number"
                  min={0}
                  max={200000}
                  step={500}
                  value={settings.iptvConfig.maxComments}
                  onChange={(e) =>
                    onUpdateSettings({
                      iptvConfig: {
                        ...settings.iptvConfig,
                        maxComments: Math.max(0, Math.min(200000, Number(e.target.value) || 0)),
                      },
                    })
                  }
                  className="w-24 h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                />
                {[0, 3000, 5000, 10000, 20000].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() =>
                      onUpdateSettings({
                        iptvConfig: {
                          ...settings.iptvConfig,
                          maxComments: preset,
                        },
                      })
                    }
                    className={`h-8 px-2 rounded-md border text-[11px] font-mono shrink-0 cursor-pointer ${
                      settings.iptvConfig.maxComments === preset
                        ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {preset === 0 ? '全量' : preset >= 10000 ? `${preset / 10000}万` : preset}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-slate-500 mb-1">
                p[1] 时间小数精度
              </label>
              <select
                value={settings.iptvConfig.timeDecimals}
                onChange={(e) =>
                  onUpdateSettings({
                    iptvConfig: {
                      ...settings.iptvConfig,
                      timeDecimals: Number(e.target.value) === 2 ? 2 : 3,
                    },
                  })
                }
                className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              >
                <option value={3}>3 位毫秒精度（如 12.500）</option>
                <option value={2}>2 位百分秒精度（如 1395.60）</option>
              </select>
            </div>

            <div>
              <label className="block text-slate-500 mb-1">
                单条文案 m 字数上限（规范 ≤ 100）
              </label>
              <input
                type="number"
                min={10}
                max={100}
                value={settings.iptvConfig.maxTextLength}
                onChange={(e) =>
                  onUpdateSettings({
                    iptvConfig: {
                      ...settings.iptvConfig,
                      maxTextLength: Math.max(
                        10,
                        Math.min(100, Number(e.target.value) || 100)
                      ),
                    },
                  })
                }
                className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-slate-700 dark:text-slate-300">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.iptvConfig.normalizePlaceholderFields}
                onChange={(e) =>
                  onUpdateSettings({
                    iptvConfig: {
                      ...settings.iptvConfig,
                      normalizePlaceholderFields: e.target.checked,
                    },
                  })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              清洗 p[2~8] 为标准占位值（1,25,16777215,0,0,0,0）
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.iptvConfig.includeProvenance}
                onChange={(e) =>
                  onUpdateSettings({
                    iptvConfig: {
                      ...settings.iptvConfig,
                      includeProvenance: e.target.checked,
                    },
                  })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              写入可选溯源审计字段（stem / source / episode_id / anime_id / fetched_at / downloaded / saved / sampled）
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.iptvConfig.prependCloseHint !== false}
                onChange={(e) =>
                  onUpdateSettings({
                    iptvConfig: {
                      ...settings.iptvConfig,
                      prependCloseHint: e.target.checked,
                    },
                  })
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              清洗成片导出时自动在首条插入关闭提示弹幕（防重复插入）
            </label>
          </div>
        </div>

        {/* ASS Subtitle Config */}
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
            ASS 字幕转换参数（选择 ASS 格式下载或转换时生效，适配 Mac IINA / Win PotPlayer）
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div>
              <label className="block text-slate-500 mb-1">字体名称</label>
              <input
                type="text"
                value={settings.assConfig.fontName}
                onChange={(e) =>
                  onUpdateSettings({
                    assConfig: {
                      ...settings.assConfig,
                      fontName: e.target.value,
                    },
                  })
                }
                className="w-full h-8 px-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">字号 (px)</label>
              <input
                type="number"
                min={20}
                max={72}
                value={settings.assConfig.fontSize}
                onChange={(e) =>
                  onUpdateSettings({
                    assConfig: {
                      ...settings.assConfig,
                      fontSize: Number(e.target.value) || 42,
                    },
                  })
                }
                className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">
                不透明度 ({Math.round(settings.assConfig.opacity * 100)}%)
              </label>
              <input
                type="range"
                min={0.2}
                max={1}
                step={0.05}
                value={settings.assConfig.opacity}
                onChange={(e) =>
                  onUpdateSettings({
                    assConfig: {
                      ...settings.assConfig,
                      opacity: Number(e.target.value),
                    },
                  })
                }
                className="w-full mt-2 accent-blue-600"
              />
            </div>
            <div>
              <label className="block text-slate-500 mb-1">
                滚动时长 (秒)
              </label>
              <input
                type="number"
                min={4}
                max={20}
                value={settings.assConfig.scrollDuration}
                onChange={(e) =>
                  onUpdateSettings({
                    assConfig: {
                      ...settings.assConfig,
                      scrollDuration: Number(e.target.value) || 12,
                    },
                  })
                }
                className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
              />
            </div>
          </div>
        </div>
      </section>

      {/* 1.5 AI Model API & Local Model Configuration (Danmaku Cleaning Engine) */}
      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-slate-500" />
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                弹幕清洗 AI 模型 API 与本地模型配置
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                支持本机 Ollama / LM Studio / vLLM 免 Key 离线推理、任意 OpenAI 兼容云端 API，或零成本纯规则模板模式；所有请求均经由本地服务端代理转发。
              </p>
            </div>
          </div>

          <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md text-xs shrink-0">
            {(
              [
                ['local', '本地模型'],
                ['api', '云端 API'],
                ['rules-only', '纯规则离线'],
              ] as const
            ).map(([mId, mLabel]) => (
              <button
                key={mId}
                type="button"
                onClick={() => {
                  setAiTestResult(null);
                  if (mId === 'local' && settings.aiConfig.mode !== 'local') {
                    handleApplyAiPreset('ollama');
                  } else if (mId === 'api' && settings.aiConfig.mode !== 'api') {
                    handleApplyAiPreset('deepseek');
                  } else {
                    updateAiConfig({ mode: mId });
                  }
                }}
                className={`px-2.5 py-1 rounded transition-colors cursor-pointer ${
                  settings.aiConfig.mode === mId
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-medium'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {mLabel}
              </button>
            ))}
          </div>
        </div>

        {settings.aiConfig.mode === 'rules-only' ? (
          <div className="p-3.5 bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            当前为<span className="font-medium text-slate-900 dark:text-slate-100">纯规则 + 原创模板池（零成本离线）</span>模式：完整执行段 0–5 去噪去重、滑窗聚类、实体锁定、纯规则 A/B/C 分流与 IPTV 顶部 3 轨道错峰排布，不产生任何模型调用费用。随时可切换到「本地模型」或「云端 API」启用 A 级 AI 深度原创改写。
          </div>
        ) : (
          <>
            {/* Quick Provider Presets */}
            <div className="space-y-1.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                快速预设（选择后自动填充默认地址、模型与计费单价）
              </div>
              <div className="flex flex-wrap gap-2">
                {AI_PROVIDER_PRESETS.filter(
                  (p) =>
                    settings.aiConfig.mode === 'local'
                      ? p.mode === 'local' || p.id === 'custom'
                      : p.mode === 'api'
                ).map((preset) => {
                  const active = settings.aiConfig.preset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleApplyAiPreset(preset.id)}
                      className={`px-3 py-1.5 text-xs rounded-md border transition-colors cursor-pointer ${
                        active
                          ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Connection Inputs */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">
                  接口地址（OpenAI 兼容 Base URL，如 http://127.0.0.1:11434/v1）
                </label>
                <input
                  type="url"
                  value={settings.aiConfig.baseUrl}
                  onChange={(e) => updateAiConfig({ baseUrl: e.target.value })}
                  placeholder="http://127.0.0.1:11434/v1 或 https://api.deepseek.com/v1"
                  className="w-full h-9 px-3 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-slate-600 dark:text-slate-400">
                    模型名称（Model ID）
                  </label>
                  <button
                    type="button"
                    disabled={aiFetchingModels}
                    onClick={() => void handleFetchAiModels()}
                    className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    {aiFetchingModels ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3 h-3" />
                    )}
                    拉取可用模型
                  </button>
                </div>
                <input
                  type="text"
                  list="danmubox-discovered-models"
                  value={settings.aiConfig.model}
                  onChange={(e) => updateAiConfig({ model: e.target.value })}
                  placeholder="如 qwen2.5:7b / deepseek-chat / qwen-plus"
                  className="w-full h-9 px-3 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                />
                {discoveredModels.length > 0 && (
                  <datalist id="danmubox-discovered-models">
                    {discoveredModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                )}
              </div>

              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">
                  API 密钥（本地 Ollama / LM Studio 可留空；若已在服务端 .env 配置 AI_LLM_API_KEY 也可留空）
                </label>
                <input
                  type="password"
                  value={settings.aiConfig.apiKey}
                  onChange={(e) => updateAiConfig({ apiKey: e.target.value })}
                  placeholder={
                    aiProxyStatus?.hasServerLlmKey
                      ? '已检测到服务端环境变量 AI_LLM_API_KEY（留空自动使用）'
                      : settings.aiConfig.mode === 'local'
                        ? '本地模型无需密钥，留空即可'
                        : 'sk-...'
                  }
                  className="w-full h-9 px-3 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                />
                {aiProxyStatus?.hasServerLlmKey && !settings.aiConfig.apiKey && (
                  <p className="mt-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                    服务端 .env 密钥已就绪（{aiProxyStatus.serverModel || '已配置'}），留空即可直接调用
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">
                    创意温度 ({settings.aiConfig.temperature.toFixed(2)})
                  </label>
                  <input
                    type="range"
                    min={0.2}
                    max={1.1}
                    step={0.05}
                    value={settings.aiConfig.temperature}
                    onChange={(e) =>
                      updateAiConfig({ temperature: Number(e.target.value) })
                    }
                    className="w-full mt-2 accent-blue-600"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">
                    单集费用熔断上限 (¥)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    step={0.5}
                    value={settings.aiConfig.budgetLimitYuan}
                    onChange={(e) =>
                      updateAiConfig({
                        budgetLimitYuan: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="w-full h-9 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>
            </div>

            {/* Independent Audit & Dossier Model (Optional Stronger Model) */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-medium text-slate-800 dark:text-slate-200">
                    终审 / 建档独立模型（可选 · 推荐配更强推理模型）
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    用于「当集档案与角色库构建」及「大模型终审清理（纠错 + 去 AI 腔）」；留空则自动沿用上方主写作模型。
                  </p>
                </div>
                {(settings.aiConfig.auditModel || '').trim() && (
                  <button
                    type="button"
                    disabled={auditTesting}
                    onClick={() => void handleTestAuditConnection()}
                    className="h-7 px-2.5 text-[11px] font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-900/50 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    {auditTesting && <Loader2 className="w-3 h-3 animate-spin" />}
                    测试终审模型
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-500 mb-1">
                    终审 / 建档模型 ID（留空沿用主模型）
                  </label>
                  <input
                    type="text"
                    list="danmubox-discovered-models"
                    value={settings.aiConfig.auditModel || ''}
                    onChange={(e) => {
                      setAuditTestResult(null);
                      updateAiConfig({ auditModel: e.target.value });
                    }}
                    placeholder={`默认沿用 ${settings.aiConfig.model || '主模型'}`}
                    className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">
                    独立 Base URL（可选，留空复用主地址）
                  </label>
                  <input
                    type="url"
                    value={settings.aiConfig.auditBaseUrl || ''}
                    onChange={(e) => {
                      setAuditTestResult(null);
                      updateAiConfig({ auditBaseUrl: e.target.value });
                    }}
                    placeholder="留空复用主模型 Base URL"
                    className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">
                    独立 API Key（可选，留空复用主密钥）
                  </label>
                  <input
                    type="password"
                    value={settings.aiConfig.auditApiKey || ''}
                    onChange={(e) => {
                      setAuditTestResult(null);
                      updateAiConfig({ auditApiKey: e.target.value });
                    }}
                    placeholder="留空复用主模型 API Key"
                    className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              {auditTestResult && (
                <div
                  className={`text-xs inline-flex items-center gap-1.5 ${
                    auditTestResult.ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {auditTestResult.ok ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  {auditTestResult.message}
                  {auditTestResult.latencyMs !== undefined && ` (${auditTestResult.latencyMs} ms)`}
                </div>
              )}
            </div>

            {/* Pricing & Optional Embedding Model */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3 text-xs">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-500 mb-1">
                    输入单价 (¥ / 百万 Token)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    value={settings.aiConfig.inputPricePer1M}
                    onChange={(e) =>
                      updateAiConfig({
                        inputPricePer1M: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">
                    缓存命中输入单价 (¥ / 百万)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    value={settings.aiConfig.cachedInputPricePer1M}
                    onChange={(e) =>
                      updateAiConfig({
                        cachedInputPricePer1M: Math.max(
                          0,
                          Number(e.target.value) || 0
                        ),
                      })
                    }
                    className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1">
                    输出单价 (¥ / 百万 Token)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    value={settings.aiConfig.outputPricePer1M}
                    onChange={(e) =>
                      updateAiConfig({
                        outputPricePer1M: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.aiConfig.useEmbedding}
                  onChange={(e) =>
                    updateAiConfig({ useEmbedding: e.target.checked })
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                段 2 启用向量语义模型聚类（可选；关闭或无向量模型时自动由当前 LLM 直接进行语义窗口聚类）
              </label>

              {settings.aiConfig.useEmbedding && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-500 mb-1">
                      向量模型 Base URL（留空复用主模型地址）
                    </label>
                    <input
                      type="url"
                      value={settings.aiConfig.embeddingBaseUrl}
                      onChange={(e) =>
                        updateAiConfig({ embeddingBaseUrl: e.target.value })
                      }
                      placeholder="http://127.0.0.1:11434/v1"
                      className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-500 mb-1">
                      向量模型名称（如 nomic-embed-text / text-embedding-v3）
                    </label>
                    <input
                      type="text"
                      value={settings.aiConfig.embeddingModel}
                      onChange={(e) =>
                        updateAiConfig({ embeddingModel: e.target.value })
                      }
                      placeholder="nomic-embed-text"
                      className="w-full h-8 px-2.5 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Test Model Connection Row */}
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                disabled={aiTesting}
                onClick={() => void handleTestAiConnection()}
                className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                {aiTesting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                测试模型连接
              </button>

              {aiTestResult && (
                <span
                  className={`text-xs inline-flex items-center gap-1.5 ${
                    aiTestResult.ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {aiTestResult.ok ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0" />
                  )}
                  {aiTestResult.message}
                  {aiTestResult.latencyMs !== undefined &&
                    ` (${aiTestResult.latencyMs} ms)`}
                </span>
              )}
            </div>
          </>
        )}
      </section>

      {/* 2. Danmaku Source Priority */}
      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              弹幕来源优先级配置
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              控制搜索排序与批量名单解析时的弹幕源先后顺序；支持一键复制服务端 SOURCE_ORDER 环境变量保持两端一致。
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              onUpdateSettings({ sourcePriority: DEFAULT_SOURCE_PRIORITY })
            }
            className="h-8 px-3 text-xs text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            恢复默认顺序
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-slate-500 dark:text-slate-400">
              批量匹配策略：
            </span>
            <select
              value={settings.sourcePriorityMode}
              onChange={(e) =>
                onUpdateSettings({
                  sourcePriorityMode: e.target.value as 'rank' | 'sequential',
                })
              }
              className="h-8 px-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
            >
              <option value="rank">
                全局搜索后按来源优先级排序选取（速度快）
              </option>
              <option value="sequential">
                严格按优先级顺序依次附加 @平台 尝试（命中即停）
              </option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="text-slate-500 dark:text-slate-400">
                批量解析并发数：
              </span>
              <input
                type="number"
                min={1}
                max={6}
                value={settings.batchConcurrency}
                onChange={(e) =>
                  onUpdateSettings({
                    batchConcurrency: Math.max(
                      1,
                      Math.min(6, Number(e.target.value) || 3)
                    ),
                  })
                }
                className="w-16 h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.batchDownloadParallel !== false}
                  onChange={(e) =>
                    onUpdateSettings({ batchDownloadParallel: e.target.checked })
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>多集并发下载</span>
              </label>
              {settings.batchDownloadParallel !== false && (
                <input
                  type="number"
                  min={2}
                  max={6}
                  value={settings.batchDownloadConcurrency || 3}
                  onChange={(e) =>
                    onUpdateSettings({
                      batchDownloadConcurrency: Math.max(
                        2,
                        Math.min(6, Number(e.target.value) || 3)
                      ),
                    })
                  }
                  className="w-14 h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  title="同时下载的剧集并发数（建议 3~4）"
                />
              )}
            </div>

            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings.batchCleanParallel)}
                  onChange={(e) =>
                    onUpdateSettings({ batchCleanParallel: e.target.checked })
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>多集并行清洗</span>
              </label>
              {settings.batchCleanParallel && (
                <select
                  value={Math.max(2, Math.min(3, settings.batchCleanConcurrency || 2))}
                  onChange={(e) =>
                    onUpdateSettings({
                      batchCleanConcurrency: Math.max(
                        2,
                        Math.min(3, Number(e.target.value) || 2)
                      ),
                    })
                  }
                  className="h-8 px-2 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                  title="同时清洗的剧集数（会自动按比例分摊单集模型并发，避免触发限流）"
                >
                  <option value={2}>2 集并行</option>
                  <option value={3}>3 集并行</option>
                </select>
              )}
            </div>
          </div>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800/80">
          {settings.sourcePriority.map((src, idx) => (
            <div
              key={src.id}
              className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
            >
              <div className="flex items-center gap-3 min-w-0">
                <span className="w-6 font-mono tabular-nums text-slate-400">
                  {String(idx + 1).padStart(2, '0')}
                </span>
                <input
                  type="checkbox"
                  checked={src.enabled}
                  onChange={() => toggleSource(src.id)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span
                  className={`font-medium ${
                    src.enabled
                      ? 'text-slate-900 dark:text-slate-100'
                      : 'text-slate-400 line-through'
                  }`}
                >
                  {src.label}
                </span>
                <span className="font-mono text-slate-400">{src.tag}</span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => moveSource(idx, -1)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded disabled:opacity-30 cursor-pointer"
                  title="提高优先级"
                >
                  <ArrowUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={idx === settings.sourcePriority.length - 1}
                  onClick={() => moveSource(idx, 1)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded disabled:opacity-30 cursor-pointer"
                  title="降低优先级"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>

        {/* Server SOURCE_ORDER sync snippet */}
        <div className="p-3 bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-lg flex flex-wrap items-center justify-between gap-3 text-xs">
          <code className="font-mono text-slate-700 dark:text-slate-300 truncate flex-1 min-w-[200px]">
            {sourceOrderEnv}
          </code>
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              disabled={syncingEmbedded}
              onClick={() => void handleSyncSourceOrderToEmbedded()}
              className="text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-blue-400 font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              {syncingEmbedded && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              应用到内置 API
            </button>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(sourceOrderEnv);
                setCopiedEnv(true);
                onNotify('已复制 SOURCE_ORDER 服务端环境变量', 'info');
                setTimeout(() => setCopiedEnv(false), 1800);
              }}
              className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {copiedEnv ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              复制环境变量
            </button>
          </div>
        </div>
      </section>

      {/* 3. Danmu API Server Profiles */}
      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-slate-500" />
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              huangxd-/danmu_api 服务器连接配置
            </h2>
          </div>
          <button
            type="button"
            onClick={handleCreateNewProfile}
            className="h-8 px-3 text-xs font-medium text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-900/60 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded-md inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            新增服务器配置
          </button>
        </div>

        {/* Profile Selector Tabs */}
        <div className="flex items-center gap-2 flex-wrap">
          {profiles.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                onSelectProfile(p.id);
                setTestResult(null);
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                p.id === activeProfile.id
                  ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {p.name}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div>
            <label className="block text-slate-600 dark:text-slate-400 mb-1">
              配置名称
            </label>
            <input
              type="text"
              value={activeProfile.name}
              onChange={(e) =>
                onSaveProfile({ ...activeProfile, name: e.target.value })
              }
              className="w-full h-9 px-3 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-600 dark:text-slate-400 mb-1">
              服务器地址（Base URL，支持 Docker / Vercel / Cloudflare）
            </label>
            <input
              type="url"
              value={activeProfile.baseUrl}
              onChange={(e) => handleBaseUrlChange(e.target.value)}
              placeholder="http://127.0.0.1:9321 或 https://danmu.example.com"
              className="w-full h-9 px-3 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-600 dark:text-slate-400 mb-1">
              访问 Token（danmu_api 默认为 87654321，留空则不拼接路径 Token）
            </label>
            <input
              type="text"
              value={activeProfile.token}
              onChange={(e) =>
                onSaveProfile({ ...activeProfile, token: e.target.value })
              }
              placeholder="87654321"
              className="w-full h-9 px-3 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-600 dark:text-slate-400 mb-1">
              管理 ADMIN_TOKEN（可选，用于上传/编辑/删除本地弹幕与收藏写入）
            </label>
            <input
              type="password"
              value={activeProfile.adminToken || ''}
              onChange={(e) =>
                onSaveProfile({ ...activeProfile, adminToken: e.target.value })
              }
              placeholder="若与访问 Token 相同可留空"
              className="w-full h-9 px-3 font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>

        <div className="p-2.5 bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-500 dark:text-slate-400 break-all font-mono">
          实际请求预览：GET{' '}
          <span className="text-slate-800 dark:text-slate-200">
            {buildDirectApiUrl(activeProfile, '/api/v2/search/anime', {
              keyword: 'test',
            })}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTest()}
              className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              测试 API 连接
            </button>

            {testResult && (
              <span
                className={`text-xs inline-flex items-center gap-1.5 ${
                  testResult.ok
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                {testResult.message}
                {testResult.latencyMs !== undefined &&
                  ` (${testResult.latencyMs} ms)`}
              </span>
            )}
          </div>

          {profiles.length > 1 && (
            <button
              type="button"
              onClick={() => onDeleteProfile(activeProfile.id)}
              className="text-xs text-slate-500 hover:text-red-600 inline-flex items-center gap-1 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              删除此配置
            </button>
          )}
        </div>
      </section>

      {/* 4. macOS & Windows Desktop Run / Package Guide */}
      <section className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Laptop className="w-4 h-4 text-slate-500" />
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            macOS 与 Windows 跨平台桌面运行说明
          </h2>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
          本应用内置 Node/Express 本地无跨域代理与 Electron 桌面入口文件（
          <code className="font-mono text-slate-800 dark:text-slate-200">
            electron/main.cjs
          </code>
          ），既可以直接在 macOS / Windows 浏览器中运行并安装为独立桌面窗口，也可以导出源码后本地打包成原生{' '}
          <code className="font-mono">.dmg</code>（macOS Apple Silicon / Intel）与{' '}
          <code className="font-mono">.exe</code>（Windows x64）安装包：
        </p>
        <pre className="p-3.5 rounded-lg bg-slate-900 text-slate-200 text-xs font-mono overflow-x-auto leading-relaxed">
{`# 1. 本地桌面直接启动（macOS / Windows 通用）
npm install && npm run build
npx electron electron/main.cjs

# 2. 打包为 macOS (.dmg) 或 Windows (.exe) 独立桌面程序
npm install -D electron electron-builder
npx electron-builder --mac --win`}
        </pre>
      </section>
    </div>
  );
};
