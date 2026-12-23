import React from 'react';
import { AlertTriangle, X } from 'lucide-react';

interface IptvValidationModalProps {
  title?: string;
  errors: string[];
  onClose: () => void;
}

export const IptvValidationModal: React.FC<IptvValidationModalProps> = ({
  title = 'IPTV 成片终版严格校验未通过，已阻止导出',
  errors,
  onClose,
}) => {
  if (errors.length === 0) return null;

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-white dark:bg-[#111827] border border-rose-300 dark:border-rose-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[82vh]">
        <div className="px-5 py-3.5 border-b border-rose-200 dark:border-rose-900/70 bg-rose-50/70 dark:bg-rose-950/30 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <h3 className="text-sm font-semibold text-rose-900 dark:text-rose-200 truncate">
              {title}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-rose-500 hover:text-rose-700 dark:hover:text-rose-300 rounded cursor-pointer"
            aria-label="关闭告警弹窗"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-3 text-xs">
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            导出前自动执行了 <code className="font-mono">iptv-danmu-raw/v1</code> 严格校验（必填 4 项、
            <code className="font-mono">p</code> 严格 8 段、<code className="font-mono">p[1] &gt;= 0</code> 且不超片长、
            <code className="font-mono">m</code> 非空且 &le; 100 字、时间轴严格升序），发现以下{' '}
            <span className="font-semibold text-rose-600 dark:text-rose-400 tabular-nums">
              {errors.length}
            </span>{' '}
            处异常，已拦截本次导出以防坏包入库：
          </p>

          <ul className="space-y-1.5 bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 rounded-lg p-3 font-mono text-[11px] text-rose-700 dark:text-rose-300">
            {errors.slice(0, 30).map((err, idx) => (
              <li key={idx} className="leading-relaxed break-all">
                {idx + 1}. {err}
              </li>
            ))}
            {errors.length > 30 && (
              <li className="text-slate-500 dark:text-slate-400 pt-1">
                … 其余 {errors.length - 30} 条错误已省略
              </li>
            )}
          </ul>
        </div>

        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0D131F] flex items-center justify-end">
          <button
            type="button"
            onClick={onClose}
            className="h-8 px-4 text-xs font-medium text-white bg-rose-600 hover:bg-rose-700 rounded-md cursor-pointer"
          >
            我知道了，返回检查
          </button>
        </div>
      </div>
    </div>
  );
};
