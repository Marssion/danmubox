import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { FavoriteItem, ServerProfile } from '../types/danmu';
import {
  addFavorite,
  listFavorites,
  refreshFavorite,
  removeFavorite,
} from '../lib/danmuApi';

interface FavoritesViewProps {
  profile: ServerProfile;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export const FavoritesView: React.FC<FavoritesViewProps> = ({
  profile,
  onNotify,
}) => {
  const [items, setItems] = useState<FavoriteItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newKeyword, setNewKeyword] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyKeyword, setBusyKeyword] = useState<string | null>(null);

  const loadList = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listFavorites(profile);
      setItems(res.items);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : '获取收藏列表失败，请检查服务器地址'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadList();
  }, [profile.id, profile.baseUrl, profile.token]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = newKeyword.trim();
    if (!q) return;
    setAdding(true);
    try {
      await addFavorite(profile, q);
      setNewKeyword('');
      onNotify(`已添加收藏与持久化缓存：${q}`, 'success');
      await loadList();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '添加收藏失败', 'error');
    } finally {
      setAdding(false);
    }
  };

  const handleRefresh = async (kw: string) => {
    setBusyKeyword(kw);
    try {
      await refreshFavorite(profile, kw);
      onNotify(`已强制刷新「${kw}」的缓存`, 'success');
      await loadList();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '刷新缓存失败', 'error');
    } finally {
      setBusyKeyword(null);
    }
  };

  const handleRemove = async (kw: string) => {
    setBusyKeyword(kw);
    try {
      await removeFavorite(profile, kw);
      onNotify(`已移除收藏：${kw}`, 'info');
      setItems((prev) => prev.filter((item) => item.keyword !== kw));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '删除收藏失败', 'error');
    } finally {
      setBusyKeyword(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-5">
      <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              收藏与长期缓存管理（/api/v2/favorite）
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              适用于《名侦探柯南》《火影忍者》等长篇连载剧集，服务器会持久化缓存搜索结果，加速日常搜索与匹配。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadList()}
            disabled={loading}
            className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新列表
          </button>
        </div>

        <form onSubmit={handleAdd} className="flex items-center gap-3">
          <input
            type="text"
            value={newKeyword}
            onChange={(e) => setNewKeyword(e.target.value)}
            placeholder="输入要长期缓存的剧集关键词（例如：名侦探柯南）"
            className="flex-1 h-9 px-3 text-sm bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600/30 focus:border-blue-600"
          />
          <button
            type="submit"
            disabled={adding || !newKeyword.trim()}
            className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {adding ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Plus className="w-4 h-4" />
            )}
            新增收藏缓存
          </button>
        </form>
      </div>

      {error && (
        <div className="px-4 py-3 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-lg">
          {error}
        </div>
      )}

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
        ) : items.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Bookmark className="w-7 h-7 text-slate-300 dark:text-slate-700 mx-auto" />
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              当前服务器暂无收藏缓存
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              在上方输入长篇剧集关键词并点击「新增收藏缓存」，即可持久化保存在您的 danmu_api 实例中。
            </p>
          </div>
        ) : (
          <table className="w-full text-left border-collapse text-sm">
            <thead className="bg-slate-50 dark:bg-[#0D131F] border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
              <tr>
                <th className="px-5 py-2.5">关键词</th>
                <th className="w-32 py-2.5">缓存作品 / 集数</th>
                <th className="w-44 py-2.5">更新时间</th>
                <th className="w-40 px-5 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {items.map((item) => {
                const kw = item.keyword || item.title || '';
                const isBusy = busyKeyword === kw;
                return (
                  <tr
                    key={kw}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40"
                  >
                    <td className="px-5 py-3 font-medium text-slate-900 dark:text-slate-100">
                      {kw}
                    </td>
                    <td className="py-3 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {item.animeCount !== undefined
                        ? `${item.animeCount} 部`
                        : '—'}
                      {item.episodeCount !== undefined
                        ? ` · ${item.episodeCount} 集`
                        : ''}
                    </td>
                    <td className="py-3 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {item.updatedAt || item.createdAt || '—'}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleRefresh(kw)}
                          className="px-2.5 py-1 text-xs text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded inline-flex items-center gap-1 cursor-pointer"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`}
                          />
                          刷新缓存
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleRemove(kw)}
                          className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                          title="删除收藏"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
