import React, { useCallback, useEffect, useState } from 'react';
import { consoleRequest, newIdempotencyKey, formatTime, type Statement } from './api';

export default function StatementsPage() {
  const [items, setItems] = useState<Statement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [detail, setDetail] = useState<Statement | null>(null);
  const [detailEtag, setDetailEtag] = useState<string | null>(null);
  const [agreementId, setAgreementId] = useState('');
  const [revision, setRevision] = useState('1');
  const [period, setPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const [orgId, setOrgId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await consoleRequest<{ items: Statement[] }>('/v1/statements?limit=50');
      setItems(res.data.items || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const openDetail = async (id: string) => {
    setError('');
    try {
      const res = await consoleRequest<{ statement: Statement }>(`/v1/statements/${id}`);
      setDetail(res.data.statement);
      setDetailEtag(res.etag);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载对账单失败');
    }
  };

  const createDraft = async () => {
    setError('');
    setMessage('');
    try {
      const res = await consoleRequest<Statement>('/v1/statements', {
        method: 'POST',
        headers: { 'Idempotency-Key': newIdempotencyKey('stmt') },
        body: { agreement_id: agreementId.trim(), revision: Number(revision), period },
      });
      setMessage(`已生成对账草稿 ${res.data.id}`);
      await load();
      await openDetail(res.data.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成失败');
    }
  };

  const confirm = async () => {
    if (!detail || !detailEtag || !orgId.trim()) return;
    setError('');
    setMessage('');
    try {
      const res = await consoleRequest<Statement>(`/v1/statements/${detail.id}`, {
        method: 'POST',
        headers: { 'Idempotency-Key': newIdempotencyKey('confirm'), 'If-Match': detailEtag },
        body: { statement_digest: detail.digest, org_id: orgId.trim() },
      });
      setDetail(res.data);
      setDetailEtag(res.etag);
      setMessage('已确认本方签认');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '确认失败');
    }
  };

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-4">
      <div>
        <h1 className="text-lg font-bold text-white">对账</h1>
        <p className="text-xs text-slate-400 mt-1">合格单位按接手时刻归属 UTC 月；双方分别确认同一摘要后才锁定。</p>
      </div>

      {error && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</div>}
      {message && <div className="rounded-lg border border-green-500/30 bg-green-500/10 px-3 py-2 text-xs text-green-300">{message}</div>}

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <h2 className="text-sm font-semibold text-white mb-3">生成对账草稿</h2>
        <div className="flex flex-wrap gap-2 items-center">
          <input value={agreementId} onChange={(e) => setAgreementId(e.target.value)} placeholder="agreement_id（如 agr-a-s）" className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200" />
          <input value={revision} onChange={(e) => setRevision(e.target.value)} placeholder="revision" className="w-20 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200" />
          <input value={period} onChange={(e) => setPeriod(e.target.value)} placeholder="YYYY-MM" className="w-28 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200" />
          <button disabled={!agreementId.trim()} onClick={createDraft} className="px-3 py-1.5 text-xs rounded-lg bg-brand-500/20 text-brand-300 border border-brand-500/30 disabled:opacity-40">生成草稿</button>
        </div>
      </div>

      {loading ? (
        <div className="text-xs text-slate-400 py-8 text-center">加载中…</div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-xs text-slate-500">还没有对账单</div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-800">
          <table className="w-full text-xs">
            <thead className="bg-slate-900/80 text-slate-400">
              <tr>
                <th className="text-left px-3 py-2">约定 / 期间</th>
                <th className="text-left px-3 py-2">状态</th>
                <th className="text-left px-3 py-2">净单位</th>
                <th className="text-left px-3 py-2">创建时间</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.id} className="border-t border-slate-800/80 hover:bg-slate-900/40 cursor-pointer" onClick={() => openDetail(s.id)}>
                  <td className="px-3 py-2 text-slate-200">{s.agreement_id} r{s.revision} · {s.period_start.slice(0, 7)}</td>
                  <td className="px-3 py-2 text-slate-300">{s.state}</td>
                  <td className="px-3 py-2 text-slate-300">{(s.lines || []).reduce((sum, l) => sum + l.units, 0)}</td>
                  <td className="px-3 py-2 text-slate-400">{formatTime(s.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {detail && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">对账单 {detail.id.slice(0, 8)}</h2>
            <button onClick={() => setDetail(null)} className="text-xs text-slate-400 hover:text-slate-200">关闭</button>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            <div><span className="text-slate-500">期间</span> <span className="text-slate-200">{detail.period_start.slice(0, 10)} ~ {detail.period_end.slice(0, 10)}</span></div>
            <div><span className="text-slate-500">状态</span> <span className="text-slate-200">{detail.state}</span></div>
            <div><span className="text-slate-500">版本</span> <span className="text-slate-200">v{detail.version}</span></div>
            <div><span className="text-slate-500">净单位</span> <span className="text-slate-200">{(detail.lines || []).reduce((sum, l) => sum + l.units, 0)}</span></div>
          </div>
          <div className="text-[11px] text-slate-500 break-all">digest: {detail.digest}</div>
          <div className="text-xs text-slate-300 space-y-1">
            {(detail.lines || []).length === 0 ? <div className="text-slate-500">没有明细行</div> : (detail.lines || []).map((l) => (
              <div key={l.id} className="flex gap-2">
                <span className="text-slate-500">{l.delegation_id.slice(0, 8)}</span>
                <span className="text-slate-200">+{l.units}</span>
                <span className="text-slate-500">{l.reason}</span>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-2 items-center">
            <input value={orgId} onChange={(e) => setOrgId(e.target.value)} placeholder="确认组织（customer_org / provider_org）" className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200" />
            <button disabled={!orgId.trim()} onClick={confirm} className="px-3 py-1.5 text-xs rounded-lg bg-green-500/15 text-green-300 border border-green-500/30 disabled:opacity-40">确认本方签认</button>
          </div>
        </div>
      )}
    </div>
  );
}
