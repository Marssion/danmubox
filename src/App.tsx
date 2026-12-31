import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Download,
  Eye,
  EyeOff,
  FileDiff,
  FileVideo,
  FolderArchive,
  GitCompareArrows,
  GripVertical,
  History,
  Link2,
  Loader2,
  Menu,
  Moon,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import type {
  ActiveTab,
  AppSettings,
  CleaningHistoryRecord,
  CleaningRunReport,
  DanmuFormatId,
  DanmuInspectionPayload,
  DownloadTaskItem,
  ServerProfile,
  TimelineAlignConfig,
} from './types/danmu';
import type { VideoDiffHandoff } from './lib/videoVersionDiff';
import {
  buildCleaningHistoryRecord,
  buildSourceOrderEnvString,
  loadActiveProfileId,
  loadCachedCleaningReports,
  loadCleaningHistory,
  loadDownloadHistory,
  loadProfiles,
  loadSettings,
  saveActiveProfileId,
  saveProfiles,
  saveSettings,
} from './lib/storage';
import {
  clearPersistentCleaningHistory,
  clearPersistentDownloadHistory,
  deletePersistentCleaningRecord,
  deletePersistentDownloadRecord,
  hydratePersistentHistory,
  loadFullCleaningReport,
  MAX_CLEANING_HISTORY_RECORDS,
  MAX_DOWNLOAD_HISTORY_RECORDS,
  persistCleaningRecordAndReport,
  persistDownloadHistory,
} from './lib/historyStore';
import type { HistoryPersistenceMode } from './lib/historyStore';
import { DANMU_FORMATS, parseDanmuText } from './lib/danmuFormats';
import {
  ensureEmbeddedApi,
  testServerConnection,
} from './lib/danmuApi';
import type { EmbeddedApiStatus } from './lib/danmuApi';
import { getAiProxyStatus } from './lib/danmuCleaner';
import { SearchView } from './components/SearchView';
import { BatchImportView } from './components/BatchImportView';
import { MatchView } from './components/MatchView';
import { VideoDiffView } from './components/VideoDiffView';
import { DirectFetchView } from './components/DirectFetchView';
import { InspectorView } from './components/InspectorView';
import { CleanerView } from './components/CleanerView';
import { HistoryView } from './components/HistoryView';
import { FavoritesView } from './components/FavoritesView';
import { DanmuReviewView } from './components/DanmuReviewView';
import { ReviewPatchView } from './components/ReviewPatchView';
import { SettingsView } from './components/SettingsView';
import { DownloadDrawer } from './components/DownloadDrawer';

interface ToastState {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

interface ConnectionState {
  status: 'booting' | 'connected' | 'error';
  message: string;
  latencyMs?: number | null;
  embeddedReady: boolean;
  embeddedStatus?: EmbeddedApiStatus | null;
}

const NAV_ITEMS: Array<{
  id: ActiveTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'search', label: '搜索与下载', icon: Search },
  { id: 'cleaner', label: '弹幕清洗', icon: Sparkles },
  { id: 'inspector', label: '预览与转换', icon: Eye },
  { id: 'history', label: '处理记录', icon: History },
  { id: 'batch', label: '批量名单', icon: FolderArchive },
  { id: 'match', label: '智能匹配', icon: FileVideo },
  { id: 'videodiff', label: '版本差异比对', icon: GitCompareArrows },
  { id: 'direct', label: '链接与分片', icon: Link2 },
  { id: 'favorites', label: '收藏缓存', icon: Bookmark },
  { id: 'local', label: '弹幕审核管理', icon: ClipboardCheck },
  { id: 'patch', label: '批注局部修订', icon: FileDiff },
  { id: 'settings', label: '设置与优先级', icon: Settings },
];

const PIPELINE_STEPS: Array<{ id: ActiveTab; step: string; label: string }> = [
  { id: 'search', step: '1', label: '搜索与下载' },
  { id: 'cleaner', step: '2', label: '弹幕清洗' },
  { id: 'inspector', step: '3', label: '预览与转换' },
];

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [profiles, setProfiles] = useState<ServerProfile[]>(() =>
    loadProfiles()
  );
  const [activeProfileId, setActiveProfileId] = useState<string>(() =>
    loadActiveProfileId(loadProfiles())
  );
  const [activeTab, setActiveTab] = useState<ActiveTab>('search');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [editingNav, setEditingNav] = useState(false);
  const [draggingNavId, setDraggingNavId] = useState<ActiveTab | null>(null);
  const [dragOverNavId, setDragOverNavId] = useState<ActiveTab | null>(null);

  const [inspectionPayload, setInspectionPayload] =
    useState<DanmuInspectionPayload | null>(null);
  const [cleanerPayload, setCleanerPayload] =
    useState<DanmuInspectionPayload | null>(null);
  const [autoStartCleanerNonce, setAutoStartCleanerNonce] = useState(0);
  const [viewReportNonce, setViewReportNonce] = useState(0);
  const [cleanerStatusBadge, setCleanerStatusBadge] = useState<{
    label: string;
    running: boolean;
  } | null>(null);
  const [batchStatusBadge, setBatchStatusBadge] = useState<{
    label: string;
    running: boolean;
  } | null>(null);
  const [reviewStatusBadge, setReviewStatusBadge] = useState<{
    label: string;
    running: boolean;
  } | null>(null);
  const [patchStatusBadge, setPatchStatusBadge] = useState<{
    label: string;
    running: boolean;
  } | null>(null);
  const [incomingBatchCleanTasks, setIncomingBatchCleanTasks] = useState<Array<{
    fileName: string;
    payload: DanmuInspectionPayload;
  }> | null>(null);
  const [incomingBatchCleanNonce, setIncomingBatchCleanNonce] = useState(0);
  const [videoDiffHandoff, setVideoDiffHandoff] = useState<VideoDiffHandoff | null>(null);
  const [activeLocalVideo, setActiveLocalVideo] = useState<{ file: File; name: string } | null>(null);
  const [incomingMatchAlign, setIncomingMatchAlign] = useState<{
    nonce: number;
    matchTaskId: string;
    alignConfig: TimelineAlignConfig;
    verdictTitle: string;
  } | null>(null);
  const [downloadLogs, setDownloadLogs] = useState<DownloadTaskItem[]>(() =>
    loadDownloadHistory()
  );
  const [cleaningHistory, setCleaningHistory] = useState<CleaningHistoryRecord[]>(
    () => loadCleaningHistory()
  );
  const reportCacheRef = useRef<Map<string, CleaningRunReport>>(
    new Map(Object.entries(loadCachedCleaningReports()))
  );
  const [availableReportIds, setAvailableReportIds] = useState<Set<string>>(
    () => new Set(reportCacheRef.current.keys())
  );
  const [historyPersistenceMode, setHistoryPersistenceMode] =
    useState<HistoryPersistenceMode>('disk');
  const historyHydratedRef = useRef(false);
  const cleaningHistoryRef = useRef<CleaningHistoryRecord[]>(cleaningHistory);
  const downloadLogsRef = useRef<DownloadTaskItem[]>(downloadLogs);
  const [viewedCleanerReport, setViewedCleanerReport] =
    useState<CleaningRunReport | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const [connState, setConnState] = useState<ConnectionState>({
    status: 'booting',
    message: '正在启动并校验内置 Danmu API…',
    embeddedReady: false,
  });

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) || profiles[0],
    [profiles, activeProfileId]
  );

  // Sync theme to document root
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    saveSettings(settings);
  }, [settings]);

  // Persist profiles
  useEffect(() => {
    saveProfiles(profiles);
  }, [profiles]);

  useEffect(() => {
    saveActiveProfileId(activeProfileId);
  }, [activeProfileId]);

  useEffect(() => {
    cleaningHistoryRef.current = cleaningHistory;
  }, [cleaningHistory]);

  useEffect(() => {
    downloadLogsRef.current = downloadLogs;
  }, [downloadLogs]);

  // Hydrate durable local disk / IndexedDB processing history on boot
  useEffect(() => {
    let cancelled = false;
    void hydratePersistentHistory().then((hydrated) => {
      if (cancelled) return;
      setHistoryPersistenceMode(hydrated.persistenceMode);
      setDownloadLogs((current) => {
        const merged = new Map<string, DownloadTaskItem>();
        for (const item of current) {
          if (item.status === 'downloading') merged.set(item.id, item);
        }
        for (const item of hydrated.downloadHistory) {
          if (!merged.has(item.id)) merged.set(item.id, item);
        }
        return Array.from(merged.values())
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          .slice(0, MAX_DOWNLOAD_HISTORY_RECORDS);
      });
      setCleaningHistory((current) => {
        const merged = new Map<string, CleaningHistoryRecord>();
        for (const item of hydrated.cleaningHistory) {
          merged.set(item.runId, item);
        }
        for (const item of current) {
          if (!merged.has(item.runId)) merged.set(item.runId, item);
        }
        return Array.from(merged.values())
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          .slice(0, MAX_CLEANING_HISTORY_RECORDS);
      });
      setAvailableReportIds(
        (prev) =>
          new Set([
            ...prev,
            ...hydrated.availableReportIds,
            ...reportCacheRef.current.keys(),
          ])
      );
      historyHydratedRef.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced durable persistence for download history changes
  useEffect(() => {
    if (!historyHydratedRef.current) return;
    const timer = window.setTimeout(() => {
      void persistDownloadHistory(downloadLogs);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [downloadLogs]);

  // Startup Priority #1: Guarantee API connectivity on any Mac/Win/Cloud launch!
  const bootstrapApiConnection = useCallback(
    async (targetProfile?: ServerProfile, forceRestartEmbedded = false) => {
      const profileToCheck = targetProfile || activeProfile;
      setConnState((prev) => ({
        ...prev,
        status: 'booting',
        message: forceRestartEmbedded
          ? '正在重启内置 Danmu API…'
          : '正在启动并校验 API 连通性…',
      }));

      let embedded: EmbeddedApiStatus | null = null;
      try {
        embedded = await ensureEmbeddedApi({
          sourceOrder: buildSourceOrderEnvString(settings.sourcePriority),
          forceRestart: forceRestartEmbedded,
        });

        // Always keep the built-in local-default profile synced to the live bound port & token
        if (embedded.ready) {
          setProfiles((prev) => {
            const hasLocal = prev.some((p) => p.id === 'local-default');
            if (!hasLocal) {
              return [
                {
                  id: 'local-default',
                  name: '内置 Danmu API（本机自动启动）',
                  baseUrl: embedded!.baseUrl,
                  token: embedded!.token,
                  adminToken: embedded!.adminToken,
                },
                ...prev,
              ];
            }
            return prev.map((p) =>
              p.id === 'local-default'
                ? {
                    ...p,
                    name: '内置 Danmu API（本机自动启动）',
                    baseUrl: embedded!.baseUrl,
                    token: embedded!.token,
                    adminToken: embedded!.adminToken,
                  }
                : p
            );
          });
        }
      } catch {
        // Embedded endpoint check failed; continue to test active profile directly
      }

      // If active profile is the built-in local profile and embedded is already verified ready:
      if (profileToCheck.id === 'local-default' && embedded?.ready) {
        setConnState({
          status: 'connected',
          message: `内置 API 已联通 (${embedded.baseUrl.replace(/^https?:\/\//, '')})`,
          latencyMs: embedded.latencyMs,
          embeddedReady: true,
          embeddedStatus: embedded,
        });
        return;
      }

      // Otherwise verify the selected external/custom profile
      const effectiveProfile =
        profileToCheck.id === 'local-default' && embedded?.ready
          ? {
              ...profileToCheck,
              baseUrl: embedded.baseUrl,
              token: embedded.token,
              adminToken: embedded.adminToken,
            }
          : profileToCheck;

      try {
        const res = await testServerConnection(effectiveProfile);
        if (res.suggestedToken !== undefined) {
          setProfiles((prev) =>
            prev.map((p) =>
              p.id === effectiveProfile.id
                ? { ...p, token: res.suggestedToken! }
                : p
            )
          );
        }
        setConnState({
          status: 'connected',
          message: `API 已联通 (${effectiveProfile.name})`,
          latencyMs: res.latencyMs,
          embeddedReady: Boolean(embedded?.ready),
          embeddedStatus: embedded,
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : embedded?.error || '无法连接到 Danmu API';
        setConnState({
          status: 'error',
          message: msg,
          embeddedReady: Boolean(embedded?.ready),
          embeddedStatus: embedded,
        });
      }
    },
    [activeProfile, settings.sourcePriority]
  );

  // Run connection guarantee automatically on first mount and when switching server profile
  useEffect(() => {
    void bootstrapApiConnection(activeProfile, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProfileId]);

  // Auto-bind server-configured AI model (.env) if client still uses default keyless local preset
  useEffect(() => {
    void getAiProxyStatus()
      .then((st) => {
        if (st.hasServerLlmKey && st.serverBaseUrl && st.serverModel) {
          setSettings((prev) => {
            if (prev.aiConfig.apiKey.trim()) return prev;
            const isDefaultLocal =
              prev.aiConfig.mode === 'local' &&
              prev.aiConfig.preset === 'ollama' &&
              prev.aiConfig.baseUrl === 'http://127.0.0.1:11434/v1';
            if (!isDefaultLocal) return prev;
            const isTeleAi = st.serverBaseUrl.includes('teleai.com.cn');
            return {
              ...prev,
              aiConfig: {
                ...prev.aiConfig,
                mode: 'api',
                preset: isTeleAi ? 'teleai' : 'custom',
                baseUrl: st.serverBaseUrl,
                model: st.serverModel,
                apiKey: '',
              },
            };
          });
        }
      })
      .catch(() => {
        // ignore if proxy unavailable
      });
  }, []);

  // Global Cmd+K / Ctrl+K shortcut to jump to Search
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setActiveTab('search');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const notify = useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
      const id = Date.now();
      setToast({ id, message, tone });
      setTimeout(() => {
        setToast((curr) => (curr?.id === id ? null : curr));
      }, 3600);
    },
    []
  );

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...patch,
      assConfig: patch.assConfig
        ? { ...prev.assConfig, ...patch.assConfig }
        : prev.assConfig,
      iptvConfig: patch.iptvConfig
        ? { ...prev.iptvConfig, ...patch.iptvConfig }
        : prev.iptvConfig,
      aiConfig: patch.aiConfig
        ? { ...prev.aiConfig, ...patch.aiConfig }
        : prev.aiConfig,
      cleaningConfig: patch.cleaningConfig
        ? { ...prev.cleaningConfig, ...patch.cleaningConfig }
        : prev.cleaningConfig,
    }));
  }, []);

  const handleSaveProfile = useCallback((updated: ServerProfile) => {
    setProfiles((prev) =>
      prev.map((p) => (p.id === updated.id ? updated : p))
    );
  }, []);

  const handleAddProfile = useCallback((profile: ServerProfile) => {
    setProfiles((prev) => [...prev, profile]);
  }, []);

  const handleDeleteProfile = useCallback((id: string) => {
    setProfiles((prev) => {
      const remaining = prev.filter((p) => p.id !== id);
      if (remaining.length > 0) {
        setActiveProfileId(remaining[0].id);
        return remaining;
      }
      return prev;
    });
  }, []);

  const addDownloadLog = useCallback(
    (entry: Omit<DownloadTaskItem, 'id' | 'createdAt'>): string => {
      const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setDownloadLogs((prev) => [
        { ...entry, id, createdAt: Date.now() },
        ...prev.slice(0, MAX_DOWNLOAD_HISTORY_RECORDS - 1),
      ]);
      return id;
    },
    []
  );

  const updateDownloadLog = useCallback(
    (id: string, patch: Partial<DownloadTaskItem>) => {
      setDownloadLogs((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
      );
    },
    []
  );

  const handleLocalVideoSelected = useCallback((file: File | null) => {
    setActiveLocalVideo(file ? { file, name: file.name } : null);
  }, []);

  const handleInspect = useCallback((payload: DanmuInspectionPayload) => {
    if (payload.localVideoFile) {
      setActiveLocalVideo({
        file: payload.localVideoFile,
        name: payload.localVideoFileName || payload.localVideoFile.name,
      });
    }
    setInspectionPayload(payload);
    setActiveTab('inspector');
  }, []);

  const handleSendToCleaner = useCallback(
    (payload: DanmuInspectionPayload, autoStart = false) => {
      if (payload.localVideoFile) {
        setActiveLocalVideo({
          file: payload.localVideoFile,
          name: payload.localVideoFileName || payload.localVideoFile.name,
        });
      }
      setViewedCleanerReport(null);
      setCleanerPayload(payload);
      if (autoStart) {
        setAutoStartCleanerNonce((n) => n + 1);
      }
      setActiveTab('cleaner');
    },
    []
  );

  const handleSendBatchToCleaner = useCallback(
    (items: Array<{ fileName: string; payload: DanmuInspectionPayload }>) => {
      if (items.length === 0) return;
      setIncomingBatchCleanTasks(items);
      setIncomingBatchCleanNonce((n) => n + 1);
      setActiveTab('cleaner');
    },
    []
  );

  const handleOpenVideoDiffFromMatch = useCallback(
    (handoff: Omit<VideoDiffHandoff, 'nonce'>) => {
      if (handoff.localVideoFile) {
        setActiveLocalVideo({
          file: handoff.localVideoFile,
          name: handoff.localVideoFileName || handoff.localVideoFile.name,
        });
      }
      setVideoDiffHandoff({
        ...handoff,
        nonce: Date.now(),
      });
      setActiveTab('videodiff');
    },
    []
  );

  const handleApplyDiffAlignToMatch = useCallback(
    (data: {
      matchTaskId: string;
      alignConfig: TimelineAlignConfig;
      verdictTitle: string;
    }) => {
      setIncomingMatchAlign({
        ...data,
        nonce: Date.now(),
      });
      setActiveTab('match');
    },
    []
  );

  const handleCleaningReportCompleted = useCallback(
    (report: CleaningRunReport, options?: { fromBatch?: boolean }) => {
      reportCacheRef.current.set(report.runId, report);
      setAvailableReportIds((prev) => {
        if (prev.has(report.runId)) return prev;
        const next = new Set(prev);
        next.add(report.runId);
        return next;
      });
      if (!options?.fromBatch) {
        setViewedCleanerReport(report);
      }
      const summary = buildCleaningHistoryRecord(report);
      const nextList = [
        summary,
        ...cleaningHistoryRef.current
          .filter((r) => r.runId !== report.runId)
          .slice(0, MAX_CLEANING_HISTORY_RECORDS - 1),
      ];
      cleaningHistoryRef.current = nextList;
      setCleaningHistory(nextList);
      void persistCleaningRecordAndReport(summary, report, nextList);
    },
    []
  );

  const hasCachedReport = useCallback(
    (runId: string): boolean => {
      return availableReportIds.has(runId) || reportCacheRef.current.has(runId);
    },
    [availableReportIds]
  );

  const loadCachedReport = useCallback(
    async (runId: string): Promise<CleaningRunReport | null> => {
      return loadFullCleaningReport(runId, reportCacheRef.current);
    },
    []
  );

  const handleOpenCleaningReportFromHistory = useCallback(
    (report: CleaningRunReport) => {
      setViewedCleanerReport(report);
      setViewReportNonce((n) => n + 1);
      setActiveTab('cleaner');
      notify(`已打开历史清洗报告：${report.title} · ${report.episode}`, 'info');
    },
    [notify]
  );

  const handleInspectCleanedReport = useCallback(
    (report: CleaningRunReport) => {
      const parsed = parseDanmuText(report.outputIptvJson);
      setInspectionPayload({
        title: report.title,
        subtitle: `${report.episode}（历史清洗成片）`,
        sourceLabel: parsed.iptvMeta?.source,
        animeId: parsed.iptvMeta?.anime_id,
        commentId: parsed.iptvMeta?.episode_id,
        videoDuration: report.episodeDurationSec,
        rawText: report.outputIptvJson,
        rawFormat: 'iptv-raw-v1',
        items: parsed.items,
        iptvMeta: parsed.iptvMeta,
      });
      setActiveTab('inspector');
      notify('已将历史清洗成片载入「预览与转换」', 'info');
    },
    [notify]
  );

  const handleDeleteCleaningRecord = useCallback(
    (runId: string) => {
      reportCacheRef.current.delete(runId);
      setAvailableReportIds((prev) => {
        if (!prev.has(runId)) return prev;
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
      const nextList = cleaningHistoryRef.current.filter(
        (r) => r.runId !== runId
      );
      cleaningHistoryRef.current = nextList;
      setCleaningHistory(nextList);
      void deletePersistentCleaningRecord(runId, nextList);
      notify('已删除该条清洗记录', 'info');
    },
    [notify]
  );

  const handleClearCleaningHistory = useCallback(() => {
    reportCacheRef.current.clear();
    setAvailableReportIds(new Set());
    cleaningHistoryRef.current = [];
    setCleaningHistory([]);
    void clearPersistentCleaningHistory();
    notify('已清空全部清洗记录', 'info');
  }, [notify]);

  const handleDeleteDownloadRecord = useCallback((id: string) => {
    const nextList = downloadLogsRef.current.filter((d) => d.id !== id);
    downloadLogsRef.current = nextList;
    setDownloadLogs(nextList);
    void deletePersistentDownloadRecord(id, nextList);
  }, []);

  const handleClearDownloadHistory = useCallback(() => {
    downloadLogsRef.current = [];
    setDownloadLogs([]);
    void clearPersistentDownloadHistory();
    notify('已清空全部下载记录', 'info');
  }, [notify]);

  const orderedNavItems = useMemo(() => {
    const order = settings.navOrder;
    if (!Array.isArray(order) || order.length === 0) return NAV_ITEMS;
    const map = new Map(NAV_ITEMS.map((item) => [item.id, item]));
    const seen = new Set<ActiveTab>();
    const result: typeof NAV_ITEMS = [];
    for (const id of order) {
      const found = map.get(id);
      if (found && !seen.has(id)) {
        seen.add(id);
        result.push(found);
      }
    }
    for (const item of NAV_ITEMS) {
      if (!seen.has(item.id)) {
        result.push(item);
      }
    }
    return result;
  }, [settings.navOrder]);

  const hiddenNavSet = useMemo(
    () => new Set<ActiveTab>(Array.isArray(settings.hiddenNavIds) ? settings.hiddenNavIds : []),
    [settings.hiddenNavIds]
  );

  const visibleNavItems = useMemo(() => {
    const visible = orderedNavItems.filter((item) => !hiddenNavSet.has(item.id));
    return visible.length > 0 ? visible : orderedNavItems;
  }, [orderedNavItems, hiddenNavSet]);

  const hiddenNavCount = orderedNavItems.length - visibleNavItems.length;

  const moveNavItem = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= orderedNavItems.length ||
        toIndex >= orderedNavItems.length
      ) {
        return;
      }
      const next = orderedNavItems.map((i) => i.id);
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      updateSettings({ navOrder: next });
    },
    [orderedNavItems, updateSettings]
  );

  const toggleNavVisibility = useCallback(
    (id: ActiveTab) => {
      const isHidden = hiddenNavSet.has(id);
      if (!isHidden && visibleNavItems.length <= 1) {
        notify('至少需要保留一个可见导航项', 'info');
        return;
      }
      const nextHidden = isHidden
        ? Array.from(hiddenNavSet).filter((x) => x !== id)
        : [...Array.from(hiddenNavSet), id];
      updateSettings({ hiddenNavIds: nextHidden });
      if (!isHidden && activeTab === id) {
        const fallback = orderedNavItems.find((item) => !nextHidden.includes(item.id));
        if (fallback) setActiveTab(fallback.id);
      }
    },
    [hiddenNavSet, visibleNavItems.length, updateSettings, activeTab, orderedNavItems, notify]
  );

  const handleResetNavCustomization = useCallback(() => {
    updateSettings({
      navOrder: NAV_ITEMS.map((i) => i.id),
      hiddenNavIds: [],
    });
    notify('已恢复默认导航顺序与显示状态', 'info');
  }, [updateSettings, notify]);

  const activeNavMeta =
    NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];

  const activeDownloadingCount = downloadLogs.filter(
    (t) => t.status === 'downloading'
  ).length;

  const isMac =
    typeof navigator !== 'undefined' &&
    /mac/i.test(navigator.platform || navigator.userAgent);

  const sidebarContent = (
    <div className="flex flex-col h-full bg-white dark:bg-[#111827] border-r border-slate-200 dark:border-slate-800">
      {/* Brand Header */}
      <div className="h-14 px-4 flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 shrink-0">
        <span className="font-display text-base font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0 pl-1">
          DanmuBox
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setEditingNav((v) => !v);
              setDraggingNavId(null);
              setDragOverNavId(null);
            }}
            title={editingNav ? '完成导航自定义' : '自定义导航排序与隐藏'}
            className={`h-7 px-2 rounded-md text-[11px] font-medium inline-flex items-center gap-1 transition-colors cursor-pointer ${
              editingNav
                ? 'bg-blue-600 text-white hover:bg-blue-700'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {editingNav ? (
              <>
                <Check className="w-3.5 h-3.5" />
                完成
              </>
            ) : (
              <SlidersHorizontal className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Sidebar Nav Customization Toolbar */}
      {editingNav && (
        <div className="px-3.5 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-900/60 flex items-center justify-between gap-2 text-[11px] shrink-0">
          <span className="text-slate-600 dark:text-slate-300">
            拖拽或上下排序 · 点眼睛隐藏
          </span>
          <button
            type="button"
            onClick={handleResetNavCustomization}
            title="恢复默认顺序与全部显示"
            className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline font-medium shrink-0 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            重置
          </button>
        </div>
      )}

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto px-3 py-3 space-y-1">
        {editingNav
          ? orderedNavItems.map((item, idx) => {
              const Icon = item.icon;
              const isHidden = hiddenNavSet.has(item.id);
              const isDragging = draggingNavId === item.id;
              const isDragOver = dragOverNavId === item.id && draggingNavId !== item.id;
              return (
                <div
                  key={item.id}
                  draggable
                  onDragStart={(e) => {
                    setDraggingNavId(item.id);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', item.id);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverNavId !== item.id) setDragOverNavId(item.id);
                  }}
                  onDragLeave={() => {
                    if (dragOverNavId === item.id) setDragOverNavId(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const fromId =
                      draggingNavId || (e.dataTransfer.getData('text/plain') as ActiveTab);
                    const fromIdx = orderedNavItems.findIndex((x) => x.id === fromId);
                    if (fromIdx >= 0 && fromIdx !== idx) {
                      moveNavItem(fromIdx, idx);
                    }
                    setDraggingNavId(null);
                    setDragOverNavId(null);
                  }}
                  onDragEnd={() => {
                    setDraggingNavId(null);
                    setDragOverNavId(null);
                  }}
                  className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border text-xs transition-colors select-none ${
                    isDragOver
                      ? 'border-blue-500 bg-blue-50/70 dark:bg-blue-950/30'
                      : 'border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40'
                  } ${isDragging ? 'opacity-45' : ''} ${
                    isHidden ? 'opacity-55' : ''
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0 cursor-grab active:cursor-grabbing">
                    <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <Icon className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                    <span
                      className={`truncate ${
                        isHidden
                          ? 'line-through text-slate-400 dark:text-slate-500'
                          : 'text-slate-800 dark:text-slate-200 font-medium'
                      }`}
                    >
                      {item.label}
                    </span>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveNavItem(idx, idx - 1)}
                      title="上移"
                      className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 disabled:opacity-25 rounded cursor-pointer disabled:cursor-default"
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === orderedNavItems.length - 1}
                      onClick={() => moveNavItem(idx, idx + 1)}
                      title="下移"
                      className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 disabled:opacity-25 rounded cursor-pointer disabled:cursor-default"
                    >
                      <ArrowDown className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleNavVisibility(item.id)}
                      title={isHidden ? '显示该栏目' : '隐藏该栏目'}
                      className={`p-1 rounded cursor-pointer ${
                        isHidden
                          ? 'text-slate-400 hover:text-blue-600 dark:hover:text-blue-400'
                          : 'text-slate-600 dark:text-slate-300 hover:text-amber-600 dark:hover:text-amber-400'
                      }`}
                    >
                      {isHidden ? (
                        <EyeOff className="w-3.5 h-3.5" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              );
            })
          : visibleNavItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-3 py-2 text-sm rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5 min-w-0">
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.id === 'search' && (
                    <span className="text-[11px] font-mono text-slate-400">
                      {isMac ? '⌘K' : 'Ctrl+K'}
                    </span>
                  )}
                  {item.id === 'cleaner' && cleanerStatusBadge && (
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-mono tabular-nums ${
                        cleanerStatusBadge.running
                          ? 'text-blue-600 dark:text-blue-400 font-semibold'
                          : 'text-slate-400'
                      }`}
                    >
                      {cleanerStatusBadge.running && (
                        <span className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400 animate-pulse" />
                      )}
                      {cleanerStatusBadge.label}
                    </span>
                  )}
                  {item.id === 'batch' && batchStatusBadge && (
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-mono tabular-nums ${
                        batchStatusBadge.running
                          ? 'text-blue-600 dark:text-blue-400 font-semibold'
                          : 'text-slate-400'
                      }`}
                    >
                      {batchStatusBadge.running && (
                        <span className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400 animate-pulse" />
                      )}
                      {batchStatusBadge.label}
                    </span>
                  )}
                  {item.id === 'local' && reviewStatusBadge && (
                    <span className="text-[11px] font-mono tabular-nums text-slate-400">
                      {reviewStatusBadge.label}
                    </span>
                  )}
                  {item.id === 'patch' && patchStatusBadge && (
                    <span className="text-[11px] font-mono tabular-nums text-slate-400">
                      {patchStatusBadge.label}
                    </span>
                  )}
                  {item.id === 'history' &&
                    cleaningHistory.length + downloadLogs.length > 0 && (
                      <span className="text-[11px] font-mono tabular-nums text-slate-400">
                        {cleaningHistory.length + downloadLogs.length}
                      </span>
                    )}
                </button>
              );
            })}

        {!editingNav && hiddenNavCount > 0 && (
          <button
            type="button"
            onClick={() => setEditingNav(true)}
            className="w-full mt-2 px-3 py-1.5 text-[11px] text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 flex items-center justify-center gap-1 rounded-md hover:bg-slate-100/80 dark:hover:bg-slate-800/50 transition-colors cursor-pointer"
          >
            <EyeOff className="w-3 h-3" />
            已隐藏 {hiddenNavCount} 项 · 点击管理
          </button>
        )}
      </nav>

      {/* Server Switcher & Live Connection Verification Footer */}
      <div className="p-3.5 border-t border-slate-200 dark:border-slate-800 space-y-2.5 shrink-0">
        <div>
          <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
            当前 Danmu API 实例
          </label>
          <select
            value={activeProfile.id}
            onChange={(e) => setActiveProfileId(e.target.value)}
            className="w-full h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 truncate"
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        {/* Live API Connectivity Status (real health probe, clickable to re-verify) */}
        <div className="flex items-center justify-between gap-2 text-xs pt-0.5">
          <button
            type="button"
            onClick={() => void bootstrapApiConnection(activeProfile, false)}
            title="点击重新检测 API 连通性"
            className="inline-flex items-center gap-1.5 min-w-0 text-left cursor-pointer hover:underline"
          >
            {connState.status === 'booting' && (
              <>
                <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin shrink-0" />
                <span className="text-slate-600 dark:text-slate-300 truncate">
                  正在连接 API…
                </span>
              </>
            )}
            {connState.status === 'connected' && (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="text-emerald-700 dark:text-emerald-400 truncate font-mono tabular-nums">
                  API 已联通
                  {connState.latencyMs !== null &&
                  connState.latencyMs !== undefined
                    ? ` · ${connState.latencyMs}ms`
                    : ''}
                </span>
              </>
            )}
            {connState.status === 'error' && (
              <>
                <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                <span className="text-red-600 dark:text-red-400 truncate">
                  API 未联通（重试）
                </span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() =>
              updateSettings({
                theme: settings.theme === 'dark' ? 'light' : 'dark',
              })
            }
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors shrink-0 cursor-pointer"
            title="切换浅色 / 深色外观"
          >
            {settings.theme === 'dark' ? (
              <Sun className="w-4 h-4" />
            ) : (
              <Moon className="w-4 h-4" />
            )}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-slate-50 dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-[248px] shrink-0 h-full">
        {sidebarContent}
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-[260px] h-full">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Workspace Viewport */}
      <div className="flex-1 min-w-0 flex flex-col h-full">
        {/* Top Bar Contract: Breadcrumb Left — Controls Right */}
        <header className="h-14 px-5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] flex items-center justify-between gap-6 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md"
              aria-label="打开菜单"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-400 dark:text-slate-500 hidden sm:inline whitespace-nowrap shrink-0">
                DanmuBox
              </span>
              <span className="text-slate-300 dark:text-slate-700 hidden sm:inline">
                /
              </span>
              <h1 className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                {activeNavMeta.label}
              </h1>
            </div>

            {/* 3-Step Core Workflow Indicator: Search -> Clean -> Preview */}
            <div className="hidden xl:flex items-center gap-1.5 ml-4 pl-4 border-l border-slate-200 dark:border-slate-800 text-xs">
              {PIPELINE_STEPS.map((st, idx) => {
                const isCurrent = activeTab === st.id;
                return (
                  <React.Fragment key={st.id}>
                    {idx > 0 && (
                      <span className="text-slate-300 dark:text-slate-700">→</span>
                    )}
                    <button
                      type="button"
                      onClick={() => setActiveTab(st.id)}
                      className={`px-2 py-1 rounded transition-colors whitespace-nowrap cursor-pointer ${
                        isCurrent
                          ? 'text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 font-medium'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {st.step}. {st.label}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {/* Global Download Quantity Limit Quick Selector */}
            <div className="hidden md:flex items-center gap-1.5 text-xs">
              <span className="text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
                下载总量
              </span>
              <select
                aria-label="下载弹幕总量上限"
                value={
                  [0, 3000, 5000, 10000, 20000].includes(settings.iptvConfig.maxComments)
                    ? String(settings.iptvConfig.maxComments)
                    : 'custom'
                }
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'custom') return;
                  const nextMax = Number(val) || 0;
                  updateSettings({
                    iptvConfig: {
                      ...settings.iptvConfig,
                      maxComments: nextMax,
                    },
                  });
                  notify(
                    nextMax === 0
                      ? '已切换为「全量不限制」拉取全部上游弹幕'
                      : `已设置下载弹幕总量上限为 ${nextMax.toLocaleString()} 条（均匀采样）`,
                    'info'
                  );
                }}
                className="h-8 px-2 text-xs font-medium bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                <option value="0">全量（不限）</option>
                <option value="3000">3,000 条</option>
                <option value="5000">5,000 条</option>
                <option value="10000">10,000 条</option>
                <option value="20000">20,000 条</option>
                {![0, 3000, 5000, 10000, 20000].includes(settings.iptvConfig.maxComments) && (
                  <option value="custom">
                    自定义 ({settings.iptvConfig.maxComments.toLocaleString()} 条)
                  </option>
                )}
              </select>
            </div>

            {/* Global Default Format Quick Selector */}
            <div className="hidden sm:flex items-center gap-2 text-xs">
              <span className="text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
                默认格式
              </span>
              <select
                aria-label="默认下载格式"
                value={settings.defaultFormat}
                onChange={(e) => {
                  const nextFmt = e.target.value as DanmuFormatId;
                  updateSettings({ defaultFormat: nextFmt });
                  notify(`默认下载格式已切换为 ${nextFmt}`, 'info');
                }}
                className="h-8 px-2.5 text-xs font-medium bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                {DANMU_FORMATS.map((fmt) => (
                  <option key={fmt.id} value={fmt.id}>
                    {fmt.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              下载记录
              {downloadLogs.length > 0 && (
                <span className="font-mono tabular-nums text-blue-600 dark:text-blue-400">
                  (
                  {activeDownloadingCount > 0
                    ? `${activeDownloadingCount}进行中`
                    : downloadLogs.length}
                  )
                </span>
              )}
            </button>
          </div>
        </header>

        {/* Priority Startup API Connectivity Banner (only visible when booting or disconnected) */}
        {connState.status !== 'connected' && (
          <div
            className={`px-5 py-2.5 border-b text-xs flex flex-wrap items-center justify-between gap-3 shrink-0 ${
              connState.status === 'booting'
                ? 'bg-blue-50/80 dark:bg-blue-950/30 border-blue-200 dark:border-blue-900/50 text-blue-800 dark:text-blue-200'
                : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900/60 text-amber-900 dark:text-amber-200'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {connState.status === 'booting' ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span className="truncate">{connState.message}</span>
            </div>

            {connState.status === 'error' && (
              <div className="flex items-center gap-2 shrink-0">
                {connState.embeddedReady && activeProfile.id !== 'local-default' && (
                  <button
                    type="button"
                    onClick={() => setActiveProfileId('local-default')}
                    className="px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer"
                  >
                    切换为已联通的内置 API
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void bootstrapApiConnection(activeProfile, true)}
                  className="px-2.5 py-1 text-xs font-medium border border-current/30 hover:bg-black/5 dark:hover:bg-white/10 rounded inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  重启并重连
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className="px-2.5 py-1 text-xs underline cursor-pointer"
                >
                  服务器设置
                </button>
              </div>
            )}
          </div>
        )}

        {/* Active View Content */}
        <main className="flex-1 min-h-0 overflow-hidden">
          {activeTab === 'search' && (
            <SearchView
              profile={activeProfile}
              settings={settings}
              onUpdateSettings={updateSettings}
              onInspect={handleInspect}
              onDownloadAndClean={handleSendToCleaner}
              onAddDownloadLog={addDownloadLog}
              onUpdateDownloadLog={updateDownloadLog}
              onOpenSettings={() => setActiveTab('settings')}
              onNotify={notify}
            />
          )}

          <div className={activeTab === 'batch' ? 'h-full w-full' : 'hidden'}>
            <BatchImportView
              profile={activeProfile}
              settings={settings}
              onUpdateSettings={updateSettings}
              onOpenSettings={() => setActiveTab('settings')}
              onSendBatchToCleaner={handleSendBatchToCleaner}
              onActiveStatusChange={setBatchStatusBadge}
              onAddDownloadLog={addDownloadLog}
              onUpdateDownloadLog={updateDownloadLog}
              onNotify={notify}
            />
          </div>

          <div className={activeTab === 'match' ? 'h-full w-full' : 'hidden'}>
            <MatchView
              profile={activeProfile}
              settings={settings}
              onInspect={handleInspect}
              onSendToCleaner={handleSendToCleaner}
              onSendBatchToCleaner={handleSendBatchToCleaner}
              onAddDownloadLog={addDownloadLog}
              onUpdateDownloadLog={updateDownloadLog}
              onOpenVideoDiff={handleOpenVideoDiffFromMatch}
              incomingDiffAlign={incomingMatchAlign}
              onNotify={notify}
            />
          </div>

          <div className={activeTab === 'videodiff' ? 'h-full w-full' : 'hidden'}>
            <VideoDiffView
              profile={activeProfile}
              settings={settings}
              handoff={videoDiffHandoff}
              onApplyAlignToMatch={handleApplyDiffAlignToMatch}
              onLocalVideoSelected={handleLocalVideoSelected}
              onSendToCleaner={handleSendToCleaner}
              onNotify={notify}
            />
          </div>

          {activeTab === 'direct' && (
            <DirectFetchView
              profile={activeProfile}
              settings={settings}
              onInspect={handleInspect}
              onAddDownloadLog={addDownloadLog}
              onUpdateDownloadLog={updateDownloadLog}
              onNotify={notify}
            />
          )}

          {activeTab === 'inspector' && (
            <InspectorView
              payload={inspectionPayload}
              settings={settings}
              defaultLocalVideo={activeLocalVideo}
              onLocalVideoSelected={handleLocalVideoSelected}
              onLoadLocalPayload={setInspectionPayload}
              onSendToCleaner={handleSendToCleaner}
              onNotify={notify}
            />
          )}

          <div className={activeTab === 'cleaner' ? 'h-full w-full' : 'hidden'}>
            <CleanerView
              sourcePayload={cleanerPayload}
              initialReport={viewedCleanerReport}
              viewReportNonce={viewReportNonce}
              autoStartNonce={autoStartCleanerNonce}
              incomingBatchTasks={incomingBatchCleanTasks}
              incomingBatchNonce={incomingBatchCleanNonce}
              settings={settings}
              onUpdateSettings={updateSettings}
              onLoadSourcePayload={(payload) => {
                setViewedCleanerReport(null);
                setCleanerPayload(payload);
              }}
              onReportCompleted={handleCleaningReportCompleted}
              onInspectCleaned={handleInspect}
              onActiveStatusChange={setCleanerStatusBadge}
              onOpenSettings={() => setActiveTab('settings')}
              onNotify={notify}
            />
          </div>

          {activeTab === 'history' && (
            <HistoryView
              cleaningHistory={cleaningHistory}
              downloadHistory={downloadLogs}
              hasCachedReport={hasCachedReport}
              loadCachedReport={loadCachedReport}
              persistenceMode={historyPersistenceMode}
              onOpenCleaningReport={handleOpenCleaningReportFromHistory}
              onInspectCleanedReport={handleInspectCleanedReport}
              onDeleteCleaningRecord={handleDeleteCleaningRecord}
              onDeleteDownloadRecord={handleDeleteDownloadRecord}
              onClearCleaningHistory={handleClearCleaningHistory}
              onClearDownloadHistory={handleClearDownloadHistory}
              onNotify={notify}
            />
          )}

          {activeTab === 'favorites' && (
            <FavoritesView profile={activeProfile} onNotify={notify} />
          )}

          <div className={activeTab === 'local' ? 'h-full w-full' : 'hidden'}>
            <DanmuReviewView
              settings={settings}
              onActiveStatusChange={setReviewStatusBadge}
              onNotify={notify}
            />
          </div>

          <div className={activeTab === 'patch' ? 'h-full w-full' : 'hidden'}>
            <ReviewPatchView
              settings={settings}
              onActiveStatusChange={setPatchStatusBadge}
              onNotify={notify}
            />
          </div>

          {activeTab === 'settings' && (
            <SettingsView
              profiles={profiles}
              activeProfileId={activeProfile.id}
              settings={settings}
              onSelectProfile={setActiveProfileId}
              onSaveProfile={handleSaveProfile}
              onAddProfile={handleAddProfile}
              onDeleteProfile={handleDeleteProfile}
              onUpdateSettings={updateSettings}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {/* Download History Drawer */}
      <DownloadDrawer
        open={drawerOpen}
        tasks={downloadLogs}
        onClose={() => setDrawerOpen(false)}
        onClear={handleClearDownloadHistory}
      />

      {/* Non-intrusive Toast Feedback */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 text-xs font-medium rounded-lg shadow-lg border transition-opacity max-w-sm ${
            toast.tone === 'error'
              ? 'bg-red-600 text-white border-red-700'
              : toast.tone === 'success'
                ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-800 dark:border-slate-200'
                : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border-slate-200 dark:border-slate-700'
          }`}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
