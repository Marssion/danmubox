import type { AiModelConfig } from '../types/danmu';

export type AiUsageModule =
  | 'cleaner'
  | 'dossier'
  | 'video-diff-summary'
  | 'video-diff-vision'
  | 'video-asr'
  | 'auto-anchor';

export const AI_USAGE_MODULE_LABELS: Record<AiUsageModule, string> = {
  cleaner: '弹幕清洗',
  dossier: '剧目档案建档',
  'video-diff-summary': '差异比对总结',
  'video-diff-vision': '差异视觉看图',
  'video-asr': '语音转文字 (ASR)',
  'auto-anchor': '智能锚点对齐',
};

export interface AiUsageLedgerEntry {
  id: string;
  createdAt: number;
  module: AiUsageModule;
  moduleLabel: string;
  title: string;
  model: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  embeddingTokens: number;
  totalTokens: number;
  estimatedCostYuan: number;
  audioDurationSec?: number;
  note?: string;
}

export interface AiUsageModuleSubtotal {
  module: AiUsageModule;
  moduleLabel: string;
  entries: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  embeddingTokens: number;
  totalTokens: number;
  estimatedCostYuan: number;
  audioDurationSec: number;
}

export interface AiUsageGrandSummary {
  entries: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  embeddingTokens: number;
  totalTokens: number;
  estimatedCostYuan: number;
  audioDurationSec: number;
  byModule: AiUsageModuleSubtotal[];
}

const LEDGER_STORAGE_KEY = 'danmubox_ai_usage_ledger_v1';
const LEDGER_EVENT_NAME = 'danmubox:ai-usage-updated';
const MAX_LEDGER_ENTRIES = 1000;

export function estimateAiCallCostYuan(
  usage: {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
    embeddingTokens?: number;
  },
  aiConfig?: Partial<AiModelConfig> | null
): number {
  const prompt = Math.max(0, Number(usage.promptTokens || 0));
  const completion = Math.max(0, Number(usage.completionTokens || 0));
  const cached = Math.min(prompt, Math.max(0, Number(usage.cachedTokens || 0)));
  const uncachedPrompt = Math.max(0, prompt - cached);

  const inputPrice = Math.max(0, Number(aiConfig?.inputPricePer1M ?? 2));
  const cachedPrice = Math.max(0, Number(aiConfig?.cachedInputPricePer1M ?? inputPrice * 0.25));
  const outputPrice = Math.max(0, Number(aiConfig?.outputPricePer1M ?? 8));

  const cost =
    (uncachedPrompt / 1_000_000) * inputPrice +
    (cached / 1_000_000) * cachedPrice +
    (completion / 1_000_000) * outputPrice;

  return Number(cost.toFixed(6));
}

export function loadAiUsageLedger(): AiUsageLedgerEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(LEDGER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x) => x && typeof x.id === 'string' && typeof x.module === 'string');
  } catch {
    return [];
  }
}

function saveAiUsageLedger(entries: AiUsageLedgerEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    const trimmed = entries.slice(0, MAX_LEDGER_ENTRIES);
    window.localStorage.setItem(LEDGER_STORAGE_KEY, JSON.stringify(trimmed));
    window.dispatchEvent(new CustomEvent(LEDGER_EVENT_NAME, { detail: trimmed }));
  } catch {
    // ignore quota errors
  }
}

export function recordAiUsageEntry(params: {
  module: AiUsageModule;
  title: string;
  model: string;
  requests?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  embeddingTokens?: number;
  estimatedCostYuan?: number;
  aiConfig?: Partial<AiModelConfig> | null;
  audioDurationSec?: number;
  note?: string;
}): AiUsageLedgerEntry {
  const promptTokens = Math.max(0, Math.round(Number(params.promptTokens || 0)));
  const completionTokens = Math.max(0, Math.round(Number(params.completionTokens || 0)));
  const cachedTokens = Math.min(promptTokens, Math.max(0, Math.round(Number(params.cachedTokens || 0))));
  const embeddingTokens = Math.max(0, Math.round(Number(params.embeddingTokens || 0)));
  const totalTokens = promptTokens + completionTokens + embeddingTokens;
  const estimatedCostYuan =
    params.estimatedCostYuan !== undefined && Number.isFinite(params.estimatedCostYuan)
      ? Number(Math.max(0, params.estimatedCostYuan).toFixed(6))
      : estimateAiCallCostYuan(
          { promptTokens, completionTokens, cachedTokens, embeddingTokens },
          params.aiConfig
        );

  const entry: AiUsageLedgerEntry = {
    id: `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    module: params.module,
    moduleLabel: AI_USAGE_MODULE_LABELS[params.module] || params.module,
    title: params.title || AI_USAGE_MODULE_LABELS[params.module],
    model: params.model || '未记录模型',
    requests: Math.max(1, Math.round(Number(params.requests || 1))),
    promptTokens,
    completionTokens,
    cachedTokens,
    embeddingTokens,
    totalTokens,
    estimatedCostYuan,
    audioDurationSec:
      params.audioDurationSec && params.audioDurationSec > 0
        ? Math.round(params.audioDurationSec * 10) / 10
        : undefined,
    note: params.note,
  };

  const current = loadAiUsageLedger();
  saveAiUsageLedger([entry, ...current]);
  return entry;
}

export function deleteAiUsageEntry(id: string): AiUsageLedgerEntry[] {
  const next = loadAiUsageLedger().filter((e) => e.id !== id);
  saveAiUsageLedger(next);
  return next;
}

export function clearAiUsageLedger(): void {
  saveAiUsageLedger([]);
}

export function subscribeAiUsageLedger(
  cb: (entries: AiUsageLedgerEntry[]) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const onEvent = (ev: Event) => {
    const custom = ev as CustomEvent<AiUsageLedgerEntry[]>;
    if (Array.isArray(custom.detail)) {
      cb(custom.detail);
    } else {
      cb(loadAiUsageLedger());
    }
  };
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === LEDGER_STORAGE_KEY) {
      cb(loadAiUsageLedger());
    }
  };
  window.addEventListener(LEDGER_EVENT_NAME, onEvent);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(LEDGER_EVENT_NAME, onEvent);
    window.removeEventListener('storage', onStorage);
  };
}

export function summarizeAiUsageLedger(entries: AiUsageLedgerEntry[]): AiUsageGrandSummary {
  const map = new Map<AiUsageModule, AiUsageModuleSubtotal>();
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let embeddingTokens = 0;
  let totalTokens = 0;
  let estimatedCostYuan = 0;
  let audioDurationSec = 0;

  for (const e of entries) {
    requests += e.requests || 0;
    promptTokens += e.promptTokens || 0;
    completionTokens += e.completionTokens || 0;
    cachedTokens += e.cachedTokens || 0;
    embeddingTokens += e.embeddingTokens || 0;
    totalTokens += e.totalTokens || 0;
    estimatedCostYuan += e.estimatedCostYuan || 0;
    audioDurationSec += e.audioDurationSec || 0;

    let sub = map.get(e.module);
    if (!sub) {
      sub = {
        module: e.module,
        moduleLabel: AI_USAGE_MODULE_LABELS[e.module] || e.moduleLabel || e.module,
        entries: 0,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        embeddingTokens: 0,
        totalTokens: 0,
        estimatedCostYuan: 0,
        audioDurationSec: 0,
      };
      map.set(e.module, sub);
    }
    sub.entries += 1;
    sub.requests += e.requests || 0;
    sub.promptTokens += e.promptTokens || 0;
    sub.completionTokens += e.completionTokens || 0;
    sub.cachedTokens += e.cachedTokens || 0;
    sub.embeddingTokens += e.embeddingTokens || 0;
    sub.totalTokens += e.totalTokens || 0;
    sub.estimatedCostYuan += e.estimatedCostYuan || 0;
    sub.audioDurationSec += e.audioDurationSec || 0;
  }

  return {
    entries: entries.length,
    requests,
    promptTokens,
    completionTokens,
    cachedTokens,
    embeddingTokens,
    totalTokens,
    estimatedCostYuan: Number(estimatedCostYuan.toFixed(6)),
    audioDurationSec: Math.round(audioDurationSec * 10) / 10,
    byModule: Array.from(map.values()).sort(
      (a, b) => b.estimatedCostYuan - a.estimatedCostYuan || b.totalTokens - a.totalTokens
    ),
  };
}

export function formatYuanCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return '¥0.0000';
  if (cost < 0.0001) return `¥${cost.toFixed(6)}`;
  return `¥${cost.toFixed(4)}`;
}
