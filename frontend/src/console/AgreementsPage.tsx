import React, { useCallback, useEffect, useState } from 'react';
import { consoleRequest, type Agreement } from './api';

const SAMPLE_AGREEMENT = {
  agreement_id: 'agr-a-s',
  revision: 1,
  customer_org: 'A',
  provider_org: 'S',
  workflow: 'ticket_handoff',
  source_id: 'helpdesk-a',
  queue: 'L2',
  mode: 'shadow',
  rules: {
    accept_within_seconds: 900,
    return_window_seconds: 86400,
    max_evidence_lag_seconds: 3600,
    requires_customer_approval: true,
  },
  snapshot: {
    requires_customer_approval: true,
    approval_ttl_seconds: 300,
    max_effects: 1,
    evidence_policy: 'attributed_change_and_ack_v1',
  },
};

export default function AgreementsPage() {
  const [items, setItems] = useState<Agreement[]>([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState(JSON.stringify(SAMPLE_AGREEMENT, null, 2));

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await consoleRequest<{ items: Agreement[] }>('/v1/admin/delegation/agreements');
      setItems(res.data.items || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const publish = async () => {
    setError('');
    setMessage('');
    try {
      const parsed = JSON.parse(draft);
      const res = await consoleRequest<{ agreement_id: string; revision: number; digest: string }>('/v1/admin/delegation/agreements', {
        method: 'PUT',
        body: parsed,
      });
      setMessage(`已登记 ${res.data.agreement_id} r${res.data.revision}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发布失败');
    }
  };

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-4">
      <div>
        <h1 className="text-lg font-bold text-white">工作约定</h1>
        <p className="text-xs text-slate-400 mt-1">部署时受控导入、双方签认摘要；不可变修订，首版不提供可视化编辑器。</p>
      </div>

      {error && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</div>}
      {message && <div className="rounded-lg border border-green-500/30 bg-green-500/10 px-3 py-2 text-xs text-green-300">{message}</div>}

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
        <h2 className="text-sm font-semibold text-white">已登记约定</h2>
        {loading ? (
          <div className="text-xs text-slate-500">加载中…</div>
        ) : items.length === 0 ? (
          <div className="text-xs text-slate-500">还没有约定；用下方模板登记第一份 shadow 约定。</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-400">
                <tr>
                  <th className="text-left px-2 py-1.5">约定 / 修订</th>
                  <th className="text-left px-2 py-1.5">双方</th>
                  <th className="text-left px-2 py-1.5">流程 / 队列</th>
                  <th className="text-left px-2 py-1.5">模式</th>
                  <th className="text-left px-2 py-1.5">启用</th>
                  <th className="text-left px-2 py-1.5">摘要</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={`${a.agreement_id}:${a.revision}`} className="border-t border-slate-800/80">
                    <td className="px-2 py-1.5 text-slate-200">{a.agreement_id} r{a.revision}</td>
                    <td className="px-2 py-1.5 text-slate-300">{a.customer_org} → {a.provider_org}</td>
                    <td className="px-2 py-1.5 text-slate-300">{a.workflow} / {a.queue || '—'}</td>
                    <td className="px-2 py-1.5 text-slate-300">{a.mode}</td>
                    <td className="px-2 py-1.5 text-slate-400">{a.enabled ? `是 (epoch ${a.epoch})` : '否'}</td>
                    <td className="px-2 py-1.5 text-slate-500 font-mono">{a.digest.slice(0, 12)}…</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
        <h2 className="text-sm font-semibold text-white">登记新修订（管理员密钥）</h2>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={16}
          className="w-full bg-slate-950 border border-slate-700 rounded-lg p-3 text-[11px] font-mono text-slate-200"
        />
        <button onClick={publish} className="px-3 py-1.5 text-xs rounded-lg bg-brand-500/20 text-brand-300 border border-brand-500/30">发布约定</button>
      </div>
    </div>
  );
}
