import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { consoleRequest, formatTime, type Delegation } from './api';

const PHASE_LABELS: Record<string, string> = {
  collecting: '待提议',
  awaiting_approval: '待批准',
  queued: '待执行',
  dispatching: '执行中',
  verifying: '核验中',
  review: '待核查',
  observing: '观察期',
  closed: '已结案',
};

function phaseClass(phase: string) {
  if (phase === 'closed') return 'bg-slate-700 text-slate-300';
  if (phase === 'review') return 'bg-amber-500/15 text-amber-300 border border-amber-500/30';
  if (phase === 'awaiting_approval' || phase === 'queued') return 'bg-brand-500/15 text-brand-300 border border-brand-500/30';
  return 'bg-slate-800 text-slate-300 border border-slate-700';
}

export default function WorkbenchPage() {
  const [items, setItems] = useState<Delegation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [phase, setPhase] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const query = phase ? `?phase=${encodeURIComponent(phase)}&limit=50` : '?limit=50';
      const res = await consoleRequest<{ items: Delegation[] }>(`/v1/delegations${query}`);
      setItems(res.data.items || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, [phase]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold text-white">委托待办</h1>
          <p className="text-xs text-slate-400 mt-1">跨组织可验证委托：谁在什么权限内改了什么、何时接手、是否可计服务量。</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={phase}
            onChange={(e) => setPhase(e.target.value)}
            className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200"
            aria-label="按阶段筛选"
          >
            <option value="">全部阶段</option>
            <option value="collecting">待提议</option>
            <option value="awaiting_approval">待批准</option>
            <option value="review">待核查</option>
            <option value="closed">已结案</option>
          </select>
          <button onClick={load} className="px-3 py-1.5 text-xs rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800">刷新</button>
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">示例回放（模拟数据，非真实客户）</h2>
          <span className="text-[11px] text-slate-500">docs/xclaw-v5/acceptance.yaml · 10 个可重放用例</span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-[11px]">
          <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2"><div className="text-slate-500">09:00 触发</div><div className="text-slate-200">T-1042 转派请求</div></div>
          <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2"><div className="text-slate-500">09:05 写入</div><div className="text-slate-200">CH-82 归因本次请求</div></div>
          <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2"><div className="text-slate-500">09:11 接手</div><div className="text-slate-200">U17 值班合格</div></div>
          <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2"><div className="text-slate-500">24h 观察窗</div><div className="text-slate-200">覆盖完整且无退回 → 合格 +1</div></div>
          <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2"><div className="text-slate-500">窗内退回</div><div className="text-slate-200">不合格；迟到退回次月 −1 调整</div></div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-xs text-slate-400 py-10 text-center">加载中…</div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center space-y-2">
          <p className="text-sm text-slate-300">还没有委托单</p>
          <p className="text-xs text-slate-500">从客户工单系统接入来源事件，或先回放 docs/xclaw-v5/acceptance.yaml 的示例。</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-800">
          <table className="w-full text-xs">
            <thead className="bg-slate-900/80 text-slate-400">
              <tr>
                <th className="text-left px-3 py-2">对象 / 轮次</th>
                <th className="text-left px-3 py-2">阶段</th>
                <th className="text-left px-3 py-2">结论</th>
                <th className="text-left px-3 py-2">模式</th>
                <th className="text-left px-3 py-2">截止</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="border-t border-slate-800/80 hover:bg-slate-900/40">
                  <td className="px-3 py-2">
                    <Link to={`/delegations/${item.id}`} className="text-brand-300 hover:underline font-medium">
                      {item.object_ref} · 第 {item.episode} 轮
                    </Link>
                    <div className="text-[11px] text-slate-500 mt-0.5">{item.source_id} · {item.agreement_id} r{item.revision}</div>
                  </td>
                  <td className="px-3 py-2">
                    <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] ${phaseClass(item.phase)}`}>
                      {PHASE_LABELS[item.phase] || item.phase}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-slate-300">{item.outcome}</td>
                  <td className="px-3 py-2 text-slate-400">{item.mode}</td>
                  <td className="px-3 py-2 text-slate-400">{formatTime(item.deadline)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
