import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import {
  consoleRequest, newIdempotencyKey, formatTime, type Delegation, type ReceiptEnvelope,
} from './api';

interface Facts {
  events: Array<{ id?: string; kind: string; occurred_at?: string; [key: string]: unknown }>;
}

export default function DelegationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [delegation, setDelegation] = useState<Delegation | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [facts, setFacts] = useState<Facts>({ events: [] });
  const [receipt, setReceipt] = useState<ReceiptEnvelope | null>(null);
  const [receiptMessage, setReceiptMessage] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const loadDetail = useCallback(async () => {
    if (!id) return;
    setError('');
    try {
      const detail = await consoleRequest<Delegation>(`/v1/delegations/${id}`);
      setDelegation(detail.data);
      setEtag(detail.etag);
      setTarget(detail.data.target || '');
      try {
        const factsRes = await consoleRequest<{ facts: Facts }>(`/v1/delegations/${id}/observations`);
        if (factsRes.data?.facts) setFacts(factsRes.data.facts);
      } catch {
        // 事实以回执 evidence_refs 为准
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    }
  }, [id]);

  const loadReceipt = useCallback(async () => {
    if (!id) return;
    setReceiptMessage('');
    try {
      const res = await consoleRequest<ReceiptEnvelope>(`/v1/delegations/${id}/receipt`);
      setReceipt(res.data);
    } catch (err: any) {
      setReceipt(null);
      setReceiptMessage(err?.status === 409 ? '回执尚未封存（等待覆盖/观察期结束）' : (err?.message || '回执加载失败'));
    }
  }, [id]);

  useEffect(() => {
    loadDetail();
    loadReceipt();
  }, [loadDetail, loadReceipt]);

  const sendCommand = async (body: Record<string, unknown>) => {
    if (!id || !etag) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const res = await consoleRequest<Delegation>(`/v1/delegations/${id}`, {
        method: 'POST',
        headers: { 'If-Match': etag, 'Idempotency-Key': newIdempotencyKey('cmd') },
        body,
      });
      setDelegation(res.data);
      setEtag(res.etag);
      setMessage(`命令已记录：${String(body.type)}`);
      await loadReceipt();
    } catch (err) {
      setError(err instanceof Error ? err.message : '命令失败');
    } finally {
      setBusy(false);
    }
  };

  if (error && !delegation) {
    return (
      <div className="p-6 max-w-4xl mx-auto space-y-3">
        <Link to="/" className="text-xs text-brand-300 hover:underline">← 返回待办</Link>
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</div>
      </div>
    );
  }

  if (!delegation) {
    return <div className="p-6 text-xs text-slate-400">加载中…</div>;
  }

  const allowed = delegation.allowed_commands || [];

  return (
    <div className="p-4 md:p-6 max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-2">
        <Link to="/" className="text-xs text-brand-300 hover:underline">← 返回待办</Link>
        <button onClick={() => { loadDetail(); loadReceipt(); }} className="px-3 py-1.5 text-xs rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800">刷新</button>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-bold text-white">{delegation.object_ref} · 第 {delegation.episode} 轮</h1>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300">{delegation.phase}</span>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300">{delegation.mode}</span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
          <div><div className="text-slate-500">结论</div><div className="text-slate-200">{delegation.outcome}</div></div>
          <div><div className="text-slate-500">执行</div><div className="text-slate-200">{delegation.execution}</div></div>
          <div><div className="text-slate-500">来源</div><div className="text-slate-200">{delegation.source_id}</div></div>
          <div><div className="text-slate-500">约定</div><div className="text-slate-200">{delegation.agreement_id} r{delegation.revision}</div></div>
          <div><div className="text-slate-500">t0</div><div className="text-slate-200">{formatTime(delegation.t0)}</div></div>
          <div><div className="text-slate-500">截止</div><div className="text-slate-200">{formatTime(delegation.deadline)}</div></div>
          <div><div className="text-slate-500">源版本</div><div className="text-slate-200">{delegation.source_version}</div></div>
          <div><div className="text-slate-500">版本</div><div className="text-slate-200">v{delegation.version}</div></div>
        </div>
        {delegation.target && (
          <div className="text-xs text-slate-300">当前提议目标：<span className="text-brand-300 font-medium">{delegation.target}</span>{delegation.proposed_reason ? `（${delegation.proposed_reason}）` : ''}</div>
        )}
      </div>

      {message && <div className="rounded-lg border border-green-500/30 bg-green-500/10 px-3 py-2 text-xs text-green-300">{message}</div>}
      {error && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</div>}

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
        <h2 className="text-sm font-semibold text-white">可执行动作</h2>
        {allowed.length === 0 ? (
          <p className="text-xs text-slate-500">当前阶段没有可执行命令。</p>
        ) : (
          <div className="space-y-3">
            {allowed.includes('propose') && (
              <div className="flex flex-wrap gap-2 items-center">
                <input
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  placeholder="拟接手人（如 U17）"
                  className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200"
                />
                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="理由（最多 320 字）"
                  className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 flex-1 min-w-[160px]"
                />
                <button
                  disabled={busy || !target.trim()}
                  onClick={() => sendCommand({ type: 'propose', target: target.trim(), reason: reason.trim() || undefined })}
                  className="px-3 py-1.5 text-xs rounded-lg bg-brand-500/20 text-brand-300 border border-brand-500/30 disabled:opacity-40"
                >提议</button>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {allowed.includes('approve') && (
                <button disabled={busy} onClick={() => sendCommand({ type: 'approve' })} className="px-3 py-1.5 text-xs rounded-lg bg-green-500/15 text-green-300 border border-green-500/30 disabled:opacity-40">批准</button>
              )}
              {allowed.includes('reject') && (
                <button disabled={busy} onClick={() => sendCommand({ type: 'reject' })} className="px-3 py-1.5 text-xs rounded-lg bg-amber-500/15 text-amber-300 border border-amber-500/30 disabled:opacity-40">拒绝</button>
              )}
              {allowed.includes('revoke') && (
                <button disabled={busy} onClick={() => sendCommand({ type: 'revoke' })} className="px-3 py-1.5 text-xs rounded-lg bg-red-500/15 text-red-300 border border-red-500/30 disabled:opacity-40">撤销</button>
              )}
            </div>
            <p className="text-[11px] text-slate-500">受控写入执行器尚未在本切片启用：approve 只推进状态，真正由客户连接器写入需接入 execution 模块。</p>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
        <h2 className="text-sm font-semibold text-white">回执</h2>
        {receipt ? (
          <div className="space-y-1 text-xs">
            <div className="flex flex-wrap gap-2 items-center">
              <span className="px-2 py-0.5 rounded-full bg-slate-800 text-slate-200">{receipt.body.outcome}</span>
              <span className="text-slate-400">{receipt.body.reason}</span>
              {receipt.body.would_qualify !== undefined && (
                <span className="text-amber-300">would_qualify={String(receipt.body.would_qualify)}</span>
              )}
              <span className="text-slate-500">第 {receipt.body.revision} 版</span>
            </div>
            <div className="text-slate-500 break-all">digest: {receipt.digest}</div>
            <div className="text-slate-400">证据引用：{(receipt.body.evidence_refs || []).join(', ') || '—'}</div>
          </div>
        ) : (
          <p className="text-xs text-slate-500">{receiptMessage || '暂无回执'}</p>
        )}
      </div>

      {facts.events.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
          <h2 className="text-sm font-semibold text-white">来源事实</h2>
          <ul className="space-y-1 text-xs text-slate-300">
            {facts.events.map((ev, idx) => (
              <li key={ev.id || idx} className="flex gap-2">
                <span className="text-slate-500 w-36 shrink-0">{formatTime(ev.occurred_at)}</span>
                <span className="text-brand-300">{ev.kind}</span>
                <span className="text-slate-500">{ev.id || ''}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
