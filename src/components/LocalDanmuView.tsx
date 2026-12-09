import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Database,
  Edit3,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { LocalDanmuResource, ServerProfile } from '../types/danmu';
import {
  deleteLocalDanmu,
  listLocalDanmu,
  patchLocalDanmu,
  uploadLocalDanmuFile,
} from '../lib/danmuApi';

interface LocalDanmuViewProps {
  profile: ServerProfile;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export const LocalDanmuView: React.FC<LocalDanmuViewProps> = ({
  profile,
  onNotify,
}) => {
  const [resources, setResources] = useState<LocalDanmuResource[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Upload form state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [year, setYear] = useState('');
  const [mediaType, setMediaType] = useState<'tv' | 'movie'>('tv');
  const [season, setSeason] = useState('1');
  const [episode, setEpisode] = useState('1');
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Edit metadata state
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editScope, setEditScope] = useState<'resource' | 'group'>('resource');
  const [editTitle, setEditTitle] = useState('');
  const [editYear, setEditYear] = useState('');
  const [editSeason, setEditSeason] = useState('');
  const [editEpisode, setEditEpisode] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete inline confirmation
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  const loadResources = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listLocalDanmu(profile);
      setResources(res.resources);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : '加载本地弹幕库失败（请确认服务器已启用 local-danmu 且 Token 权限正确）'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadResources();
  }, [profile.id, profile.baseUrl, profile.token, profile.adminToken]);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || !title.trim()) {
      onNotify('请选择弹幕文件并填写作品标题', 'error');
      return;
    }

    setUploading(true);
    try {
      await uploadLocalDanmuFile(profile, {
        file: selectedFile,
        title: title.trim(),
        year: year.trim() || undefined,
        type: mediaType,
        season: mediaType === 'tv' ? season.trim() || undefined : undefined,
        episode: mediaType === 'tv' ? episode.trim() || undefined : undefined,
      });
      onNotify(`已上传本地弹幕：${selectedFile.name}`, 'success');
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await loadResources();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '上传失败', 'error');
    } finally {
      setUploading(false);
    }
  };

  const openEdit = (res: LocalDanmuResource) => {
    setEditingKey(res.resourceKey);
    setEditScope('resource');
    setEditTitle(String(res.title || ''));
    setEditYear(res.year !== undefined ? String(res.year) : '');
    setEditSeason(res.season !== undefined ? String(res.season) : '');
    setEditEpisode(res.episode !== undefined ? String(res.episode) : '');
  };

  const handleSaveEdit = async () => {
    if (!editingKey) return;
    setSavingEdit(true);
    try {
      await patchLocalDanmu(profile, editingKey, {
        scope: editScope,
        title: editTitle.trim() || undefined,
        year: editYear.trim() || undefined,
        season: editSeason.trim() || undefined,
        episode: editEpisode.trim() || undefined,
      });
      onNotify('已更新本地弹幕元数据', 'success');
      setEditingKey(null);
      await loadResources();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存元数据失败', 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDelete = async (resourceKey: string) => {
    try {
      await deleteLocalDanmu(profile, resourceKey);
      onNotify('已删除该本地弹幕资源', 'info');
      setConfirmDeleteKey(null);
      setResources((prev) => prev.filter((r) => r.resourceKey !== resourceKey));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '删除失败', 'error');
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      {/* Upload Form */}
      <form
        onSubmit={handleUpload}
        className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              上传本地弹幕到服务器（POST /api/v2/local-danmu/upload）
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              支持上传 XML / JSON 弹幕并按标题、年份、类型与季/集归档；如服务器开启管理鉴权，请在设置中填写 ADMIN_TOKEN。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadResources()}
            disabled={loading}
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新列表
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-6 gap-3">
          <div className="md:col-span-2">
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              弹幕文件 *
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xml,.json,.txt"
              onChange={(e) => {
                const f = e.target.files?.[0] || null;
                setSelectedFile(f);
                if (f && !title) {
                  setTitle(f.name.replace(/\.[^/.]+$/, ''));
                }
              }}
              className="block w-full text-xs text-slate-600 dark:text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-slate-200 dark:file:border-slate-700 file:text-xs file:font-medium file:bg-slate-50 dark:file:bg-slate-800 file:text-slate-700 dark:file:text-slate-200 hover:file:bg-slate-100 cursor-pointer"
            />
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              作品标题（title）*
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：葬送的芙莉莲"
              className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              类型（type）
            </label>
            <select
              value={mediaType}
              onChange={(e) => setMediaType(e.target.value as 'tv' | 'movie')}
              className="w-full h-8 px-2 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
            >
              <option value="tv">剧集 / 番剧 (tv)</option>
              <option value="movie">电影 (movie)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              年份（year）
            </label>
            <input
              type="text"
              value={year}
              onChange={(e) => setYear(e.target.value)}
              placeholder="2024"
              className="w-full h-8 px-2.5 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-3">
          {mediaType === 'tv' ? (
            <div className="flex items-center gap-3">
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  季（season）
                </label>
                <input
                  type="text"
                  value={season}
                  onChange={(e) => setSeason(e.target.value)}
                  className="w-20 h-8 px-2.5 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  集（episode）
                </label>
                <input
                  type="text"
                  value={episode}
                  onChange={(e) => setEpisode(e.target.value)}
                  className="w-20 h-8 px-2.5 text-xs font-mono bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          ) : (
            <div />
          )}

          <button
            type="submit"
            disabled={uploading || !selectedFile || !title.trim()}
            className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
          >
            {uploading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Upload className="w-4 h-4" />
            )}
            上传至本地弹幕库
          </button>
        </div>
      </form>

      {error && (
        <div className="px-4 py-3 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg">
          {error}
        </div>
      )}

      {/* Resources Table */}
      <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-2.5">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className="h-11 rounded bg-slate-100 dark:bg-slate-800/70 animate-pulse"
              />
            ))}
          </div>
        ) : resources.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Database className="w-7 h-7 text-slate-300 dark:text-slate-700 mx-auto" />
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              服务器本地弹幕库为空
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              上传自定义弹幕文件后，可通过 PATCH 编辑单集或整组元数据，或随时删除资源。
            </p>
          </div>
        ) : (
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
              <tr>
                <th className="px-4 py-2.5">标题 / Key</th>
                <th className="w-28 py-2.5">类型与年份</th>
                <th className="w-24 py-2.5 font-mono">季 / 集</th>
                <th className="w-24 py-2.5 font-mono">弹幕数</th>
                <th className="w-40 px-4 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {resources.map((res) => {
                const isEditing = editingKey === res.resourceKey;
                const isConfirmingDel = confirmDeleteKey === res.resourceKey;
                return (
                  <React.Fragment key={res.resourceKey}>
                    <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          {res.title || res.fileName || res.resourceKey}
                        </div>
                        <div className="font-mono text-slate-400 mt-0.5 truncate max-w-md">
                          {res.resourceKey}
                        </div>
                      </td>
                      <td className="py-3 text-slate-600 dark:text-slate-300">
                        {res.type || 'tv'}
                        {res.year ? ` · ${res.year}` : ''}
                      </td>
                      <td className="py-3 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        {res.season !== undefined ? `S${res.season}` : '—'}
                        {res.episode !== undefined ? `E${res.episode}` : ''}
                      </td>
                      <td className="py-3 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        {res.commentCount !== undefined
                          ? res.commentCount
                          : '—'}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {isConfirmingDel ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleDelete(res.resourceKey)}
                              className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteKey(null)}
                              className="px-2 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEdit(res)}
                              className="px-2 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                              编辑
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmDeleteKey(res.resourceKey)
                              }
                              className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                              title="删除资源"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>

                    {isEditing && (
                      <tr className="bg-slate-50/90 dark:bg-slate-900/70">
                        <td colSpan={5} className="px-4 py-3">
                          <div className="flex flex-wrap items-end gap-3">
                            <div>
                              <label className="block text-[11px] text-slate-500 mb-1">
                                修改范围（scope）
                              </label>
                              <select
                                value={editScope}
                                onChange={(e) =>
                                  setEditScope(
                                    e.target.value as 'resource' | 'group'
                                  )
                                }
                                className="h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded"
                              >
                                <option value="resource">
                                  仅当前单集 (resource)
                                </option>
                                <option value="group">
                                  整组元数据 (group)
                                </option>
                              </select>
                            </div>
                            <div className="flex-1 min-w-[160px]">
                              <label className="block text-[11px] text-slate-500 mb-1">
                                标题
                              </label>
                              <input
                                type="text"
                                value={editTitle}
                                onChange={(e) => setEditTitle(e.target.value)}
                                className="w-full h-7 px-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded"
                              />
                            </div>
                            <div className="w-20">
                              <label className="block text-[11px] text-slate-500 mb-1">
                                年份
                              </label>
                              <input
                                type="text"
                                value={editYear}
                                onChange={(e) => setEditYear(e.target.value)}
                                className="w-full h-7 px-2 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded"
                              />
                            </div>
                            <div className="w-16">
                              <label className="block text-[11px] text-slate-500 mb-1">
                                季
                              </label>
                              <input
                                type="text"
                                value={editSeason}
                                onChange={(e) => setEditSeason(e.target.value)}
                                className="w-full h-7 px-2 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded"
                              />
                            </div>
                            <div className="w-16">
                              <label className="block text-[11px] text-slate-500 mb-1">
                                集
                              </label>
                              <input
                                type="text"
                                value={editEpisode}
                                onChange={(e) => setEditEpisode(e.target.value)}
                                className="w-full h-7 px-2 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded"
                              />
                            </div>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={savingEdit}
                                onClick={() => void handleSaveEdit()}
                                className="h-7 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded inline-flex items-center gap-1 cursor-pointer"
                              >
                                {savingEdit ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Check className="w-3 h-3" />
                                )}
                                保存
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingKey(null)}
                                className="h-7 px-2 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded inline-flex items-center cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
