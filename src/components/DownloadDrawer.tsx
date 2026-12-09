import React from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import type { DownloadTaskItem } from '../types/danmu';
import { getFormatMeta } from '../lib/danmuFormats';

interface DownloadDrawerProps {
  open: boolean;
  tasks: DownloadTaskItem[];
  onClose: () => void;
  onClear: () => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const DownloadDrawer: React.FC<DownloadDrawerProps> = ({
  open,
  tasks,
  onClose,
  onClear,
}) => {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-slate-950/40 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <div className="relative z-10 w-full max-w-md bg-white dark:bg-[#111827] border-l border-slate-200 dark:border-slate-800 h-full flex flex-col shadow-xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              下载记录（{tasks.length}）
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              最近的单集与批量弹幕下载状态
            </p>
          </div>
          <div className="flex items-center gap-2">
            {tasks.length > 0 && (
              <button
                type="button"
                onClick={onClear}
                className="px-2 py-1 text-xs text-slate-500 hover:text-red-600 inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                清空
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80">
          {tasks.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
              暂无下载记录
            </div>
          ) : (
            tasks.map((task) => {
              const fmt = getFormatMeta(task.format);
              return (
                <div key={task.id} className="px-5 py-3.5 space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-xs font-medium text-slate-900 dark:text-slate-100 break-all">
                      {task.fileName}
                    </div>
                    <span className="shrink-0 mt-0.5">
                      {task.status === 'downloading' && (
                        <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin" />
                      )}
                      {task.status === 'done' && (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                      )}
                      {task.status === 'error' && (
                        <AlertCircle className="w-3.5 h-3.5 text-red-600" />
                      )}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center gap-2 flex-wrap">
                    <span>{fmt.extension.toUpperCase()}</span>
                    {task.count !== undefined && (
                      <>
                        <span>·</span>
                        <span>{task.count} 条</span>
                      </>
                    )}
                    {task.sizeBytes !== undefined && (
                      <>
                        <span>·</span>
                        <span>{formatBytes(task.sizeBytes)}</span>
                      </>
                    )}
                  </div>
                  {task.error && (
                    <div className="text-[11px] text-red-600 dark:text-red-400">
                      {task.error}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
