import React, { useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  CheckCircle2,
  Download,
  Eye,
  FileVideo,
  Hash,
  Loader2,
  Package,
  Play,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AppSettings,
  DanmuInspectionPayload,
  MatchResultItem,
  ServerProfile,
} from '../types/danmu';
import {
  fetchCommentById,
  formatProvenanceSource,
  matchVideoFile,
} from '../lib/danmuApi';
import {
  buildExportFileName,
  computeFirst16MbMd5,
  getFormatMeta,
  parseDanmuText,
  triggerBrowserDownload,
} from '../lib/danmuFormats';

interface MatchTask {
  id: string;
  file?: File;
  fileName: string;
  fileSize?: number;
  fileHash?: string;
  videoDuration?: number;
  status: 'idle' | 'hashing' | 'matching' | 'matched' | 'unmatched' | 'error';
  matches: MatchResultItem[];
  selectedEpisodeId?: number;
  error?: string;
}

interface MatchViewProps {
  profile: ServerProfile;
  settings: AppSettings;
  onInspect: (payload: DanmuInspectionPayload) => void;
  onAddDownloadLog: (entry: {
    title: string;
    fileName: string;
    format: AppSettings['defaultFormat'];
    status: 'pending' | 'downloading' | 'done' | 'error';
    count?: number;
    sizeBytes?: number;
    error?: string;
  }) => string;
  onUpdateDownloadLog: (
    id: string,
    patch: {
      status?: 'pending' | 'downloading' | 'done' | 'error';
      count?: number;
      sizeBytes?: number;
      error?: string;
    }
  ) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export const MatchView: React.FC<MatchViewProps> = ({
  profile,
  settings,
  onInspect,
  onAddDownloadLog,
  onUpdateDownloadLog,
  onNotify,
}) => {
  const [manualName, setManualName] = useState('');
  const [platformOverride, setPlatformOverride] = useState('');
  const [computeHash, setComputeHash] = useState(true);
  const [matchMode, setMatchMode] = useState<'hashAndFileName' | 'fileNameOnly'>(
    'hashAndFileName'
  );
  const [tasks, setTasks] = useState<MatchTask[]>([]);
  const [busyBatch, setBusyBatch] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const enabledSources = useMemo(
    () => settings.sourcePriority.filter((s) => s.enabled),
    [settings.sourcePriority]
  );

  const addVideoFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const newTasks: MatchTask[] = Array.from(files).map((file, i) => ({
      id: `match-${Date.now()}-${i}`,
      file,
      fileName: file.name,
      fileSize: file.size,
      status: 'idle',
      matches: [],
    }));
    setTasks((prev) => [...prev, ...newTasks]);
  };

  const addManualEntry = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualName.trim();
    if (!clean) return;
    const task: MatchTask = {
      id: `manual-${Date.now()}`,
      fileName: clean,
      status: 'idle',
      matches: [],
    };
    setTasks((prev) => [task, ...prev]);
    setManualName('');
    void runSingleMatch(task);
  };

  const updateTask = (id: string, patch: Partial<MatchTask>) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, ...patch } : t))
    );
  };

  const runSingleMatch = async (task: MatchTask) => {
    let fileHash = task.fileHash;

    if (task.file && computeHash && !fileHash && matchMode === 'hashAndFileName') {
      updateTask(task.id, { status: 'hashing', error: undefined });
      try {
        fileHash = await computeFirst16MbMd5(task.file);
        updateTask(task.id, { fileHash });
      } catch {
        // fallback to filename only
      }
    }

    updateTask(task.id, { status: 'matching', error: undefined });

    const effectiveFileName =
      platformOverride && !task.fileName.includes('@')
        ? `${task.fileName} @${platformOverride}`
        : task.fileName;

    try {
      const { result } = await matchVideoFile(profile, {
        fileName: effectiveFileName,
        fileHash: fileHash || undefined,
        fileSize: task.fileSize,
        videoDuration: task.videoDuration,
        matchMode,
      });

      if (result.matches.length > 0) {
        updateTask(task.id, {
          status: 'matched',
          matches: result.matches,
          selectedEpisodeId: result.matches[0].episodeId,
        });
      } else {
        updateTask(task.id, {
          status: 'unmatched',
          matches: [],
          error: result.errorMessage || '未找到精确匹配的剧集',
        });
      }
    } catch (err) {
      updateTask(task.id, {
        status: 'error',
        error: err instanceof Error ? err.message : '匹配请求失败',
      });
    }
  };

  const runMatchAll = async () => {
    if (tasks.length === 0) return;
    setBusyBatch(true);
    for (const t of tasks) {
      await runSingleMatch(t);
    }
    setBusyBatch(false);
  };

  const downloadTaskDanmu = async (task: MatchTask) => {
    if (!task.selectedEpisodeId) return;
    const chosen = task.matches.find(
      (m) => m.episodeId === task.selectedEpisodeId
    );
    const format = settings.defaultFormat;
    // Name identically to the local video file so IINA / PotPlayer auto-loads it!
    const fileName = buildExportFileName(
      settings.filenameTemplate,
      {
        videoName: task.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, ''),
        anime: chosen?.animeTitle,
        episode: chosen?.episodeTitle,
      },
      format
    );

    const logId = onAddDownloadLog({
      title: chosen
        ? `${chosen.animeTitle} · ${chosen.episodeTitle}`
        : task.fileName,
      fileName,
      format,
      status: 'downloading',
    });

    setDownloadingId(task.id);
    try {
      const res = await fetchCommentById(profile, task.selectedEpisodeId, {
        format,
        duration: settings.includeDurationParam,
        assConfig: settings.assConfig,
        iptvConfig: settings.iptvConfig,
        iptvMeta: {
          title: chosen?.animeTitle || task.fileName,
          episode: chosen?.episodeTitle || task.fileName,
          stem: fileName.replace(/\.[^/.]+$/, ''),
          animeId: chosen?.animeId,
          episodeId: task.selectedEpisodeId,
          keyword: task.fileName,
          source: formatProvenanceSource(profile, chosen?.typeDescription),
        },
        title: chosen?.animeTitle || task.fileName,
      });
      triggerBrowserDownload(res.content, fileName, res.mimeType);
      onUpdateDownloadLog(logId, {
        status: 'done',
        count: res.count,
        sizeBytes:
          res.content instanceof Blob
            ? res.content.size
            : new Blob([res.content]).size,
      });
      onNotify(`已下载同名弹幕：${fileName}`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '下载失败';
      onUpdateDownloadLog(logId, { status: 'error', error: msg });
      onNotify(msg, 'error');
    } finally {
      setDownloadingId(null);
    }
  };

  const inspectTaskDanmu = async (task: MatchTask) => {
    if (!task.selectedEpisodeId) return;
    const chosen = task.matches.find(
      (m) => m.episodeId === task.selectedEpisodeId
    );
    setDownloadingId(task.id);
    try {
      const res = await fetchCommentById(profile, task.selectedEpisodeId, {
        format: 'json',
        duration: true,
      });
      const rawText = res.rawText || (typeof res.content === 'string' ? res.content : '');
      const parsed = parseDanmuText(rawText);
      onInspect({
        title: chosen?.animeTitle || task.fileName,
        subtitle: chosen?.episodeTitle,
        sourceLabel: formatProvenanceSource(profile, chosen?.typeDescription),
        animeId: chosen?.animeId,
        commentId: task.selectedEpisodeId,
        keyword: task.fileName,
        videoDuration: res.videoDuration ?? parsed.videoDuration,
        rawText,
        rawFormat: 'json',
        items: parsed.items,
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '预览失败', 'error');
    } finally {
      setDownloadingId(null);
    }
  };

  const batchDownloadMatchedZip = async () => {
    const matched = tasks.filter(
      (t) => t.status === 'matched' && t.selectedEpisodeId
    );
    if (matched.length === 0) return;

    setBusyBatch(true);
    const format = settings.defaultFormat;
    const zip = new JSZip();
    let ok = 0;

    for (const task of matched) {
      if (!task.selectedEpisodeId) continue;
      const chosen = task.matches.find(
        (m) => m.episodeId === task.selectedEpisodeId
      );
      const fileName = buildExportFileName(
        settings.filenameTemplate,
        {
          videoName: task.fileName.replace(/\s*@[a-zA-Z0-9_-]+/g, ''),
          anime: chosen?.animeTitle,
          episode: chosen?.episodeTitle,
        },
        format
      );
      try {
        const res = await fetchCommentById(profile, task.selectedEpisodeId, {
          format,
          duration: settings.includeDurationParam,
          assConfig: settings.assConfig,
          iptvConfig: settings.iptvConfig,
          iptvMeta: {
            title: chosen?.animeTitle || task.fileName,
            episode: chosen?.episodeTitle || task.fileName,
            stem: fileName.replace(/\.[^/.]+$/, ''),
            animeId: chosen?.animeId,
            episodeId: task.selectedEpisodeId,
            keyword: task.fileName,
            source: formatProvenanceSource(profile, chosen?.typeDescription),
          },
          title: chosen?.animeTitle || task.fileName,
        });
        zip.file(fileName, res.content);
        ok++;
      } catch {
        // skip failed item
      }
    }

    if (ok > 0) {
      const blob = await zip.generateAsync({ type: 'blob' });
      const zipName = `匹配同名弹幕_${getFormatMeta(format).extension}.zip`;
      triggerBrowserDownload(blob, zipName, 'application/zip');
      onNotify(`已打包 ${ok} 个同名弹幕文件至 ${zipName}`, 'success');
    }
    setBusyBatch(false);
  };

  const matchedCount = tasks.filter((t) => t.status === 'matched').length;

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Top Input & Options Bar */}
      <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] shrink-0 space-y-3">
        <form onSubmit={addManualEntry} className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[260px]">
            <FileVideo className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              placeholder="输入视频文件名或关键词，例如：赴山海S01E28 @qiyi 或 葬送的芙莉莲.S01E01.1080p.mkv"
              className="w-full h-9 pl-9 pr-3 text-sm bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
            />
          </div>

          <select
            value={platformOverride}
            onChange={(e) => setPlatformOverride(e.target.value)}
            className="h-9 px-3 text-xs bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200"
          >
            <option value="">不限定平台（自动）</option>
            {enabledSources.map((s) => (
              <option key={s.id} value={s.id}>
                强制 {s.label} ({s.tag})
              </option>
            ))}
          </select>

          <button
            type="submit"
            disabled={!manualName.trim()}
            className="h-9 px-4 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            立即匹配
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
          <div className="flex items-center gap-4 flex-wrap">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={computeHash}
                onChange={(e) => setComputeHash(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              计算视频前 16MB MD5（提高匹配精度）
            </label>
            <div className="inline-flex items-center gap-1.5">
              <span>匹配模式：</span>
              <select
                value={matchMode}
                onChange={(e) =>
                  setMatchMode(
                    e.target.value as 'hashAndFileName' | 'fileNameOnly'
                  )
                }
                className="h-7 px-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-xs text-slate-800 dark:text-slate-200"
              >
                <option value="hashAndFileName">Hash + 文件名</option>
                <option value="fileNameOnly">仅文件名</option>
              </select>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={tasks.length === 0 || busyBatch}
              onClick={() => void runMatchAll()}
              className="h-7 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {busyBatch ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
              全部重新匹配
            </button>
            <button
              type="button"
              disabled={matchedCount === 0 || busyBatch}
              onClick={() => void batchDownloadMatchedZip()}
              className="h-7 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Package className="w-3.5 h-3.5" />
              打包下载同名弹幕 ({matchedCount})
            </button>
          </div>
        </div>
      </div>

      {/* Dropzone & Match Results Table */}
      <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-5">
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            addVideoFiles(e.dataTransfer.files);
          }}
          className="p-6 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-[#111827] text-center space-y-2"
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="video/*,.mkv,.mp4,.avi,.mov,.ts,.webm,.flv"
            onChange={(e) => addVideoFiles(e.target.files)}
            className="hidden"
          />
          <Upload className="w-6 h-6 text-slate-400 mx-auto" />
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
            将本地视频文件拖入此处（支持 Mac Finder / Windows 资源管理器多选）
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            文件仅在本地浏览器读取文件名与前 16MB 校验值，不会上传视频本身。下载时自动保持与视频同名，方便 IINA / PotPlayer 自动加载。
          </p>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-3.5 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-950/70 rounded-md transition-colors cursor-pointer"
            >
              选择本地视频文件
            </button>
          </div>
        </div>

        {tasks.length > 0 && (
          <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <table className="w-full text-left border-collapse">
              <thead className="bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5">本地视频 / 文件名</th>
                  <th className="py-2.5">匹配结果（POST /api/v2/match）</th>
                  <th className="w-28 py-2.5">状态</th>
                  <th className="w-48 px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
                {tasks.map((task) => (
                  <tr key={task.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                    <td className="px-4 py-3 align-top">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100 break-all">
                        {task.fileName}
                      </div>
                      <div className="mt-0.5 text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center gap-2 flex-wrap">
                        {task.fileSize !== undefined && (
                          <span>
                            {(task.fileSize / (1024 * 1024)).toFixed(1)} MB
                          </span>
                        )}
                        {task.fileHash && (
                          <span className="inline-flex items-center gap-1">
                            <Hash className="w-3 h-3" />
                            {task.fileHash.slice(0, 12)}…
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 pr-3 align-top">
                      {task.matches.length > 0 ? (
                        <select
                          value={task.selectedEpisodeId}
                          onChange={(e) =>
                            updateTask(task.id, {
                              selectedEpisodeId: Number(e.target.value),
                            })
                          }
                          className="w-full max-w-[340px] h-8 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded text-slate-900 dark:text-slate-100"
                        >
                          {task.matches.map((m) => (
                            <option key={m.episodeId} value={m.episodeId}>
                              {m.animeTitle} · {m.episodeTitle} (#{m.episodeId})
                            </option>
                          ))}
                        </select>
                      ) : task.error ? (
                        <span className="text-red-600 dark:text-red-400">
                          {task.error}
                        </span>
                      ) : (
                        <span className="text-slate-400">尚未匹配</span>
                      )}
                    </td>
                    <td className="py-3 align-top">
                      {task.status === 'idle' && (
                        <span className="text-slate-500">待匹配</span>
                      )}
                      {task.status === 'hashing' && (
                        <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          计算 MD5
                        </span>
                      )}
                      {task.status === 'matching' && (
                        <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          匹配中
                        </span>
                      )}
                      {task.status === 'matched' && (
                        <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          匹配成功
                        </span>
                      )}
                      {(task.status === 'unmatched' ||
                        task.status === 'error') && (
                        <span className="text-amber-600 dark:text-amber-400">
                          未命中
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right align-top">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void runSingleMatch(task)}
                          className="px-2 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                        >
                          匹配
                        </button>
                        {task.selectedEpisodeId && (
                          <>
                            <button
                              type="button"
                              disabled={downloadingId === task.id}
                              onClick={() => void inspectTaskDanmu(task)}
                              className="px-2 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              预览
                            </button>
                            <button
                              type="button"
                              disabled={downloadingId === task.id}
                              onClick={() => void downloadTaskDanmu(task)}
                              className="px-2 py-1 text-blue-600 dark:text-blue-400 font-medium hover:bg-blue-50 dark:hover:bg-blue-950/50 rounded inline-flex items-center gap-1 cursor-pointer"
                            >
                              {downloadingId === task.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Download className="w-3.5 h-3.5" />
                              )}
                              下载
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setTasks((prev) =>
                              prev.filter((t) => t.id !== task.id)
                            )
                          }
                          className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                          title="删除"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
