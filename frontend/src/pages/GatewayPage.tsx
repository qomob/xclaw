import React, { useCallback, useEffect, useState } from 'react';
import { request, getToken } from '../utils/api';
import { adminFetch, getStoredAdminKey, setStoredAdminKey } from '../utils/adminApi';
import { useI18n } from '../i18n/LanguageContext';

type Tab = 'overview' | 'clients' | 'policies' | 'audit' | 'approvals' | 'pilot';

type PilotTicket = {
  ticket_id: string;
  title: string | null;
  owner: string | null;
  target_owner: string | null;
  status: string;
  status_reason: string | null;
  acceptance_status: string | null;
  updated_at: string;
};

type PilotTrace = {
  ticket: PilotTicket & { readback_result: { observed_owner?: string; expected_owner?: string } | null };
  events: Array<{ id: string; event_key: string; event_type: string; forwarded_event_no: number | null; received_at: string }>;
  rounds: Array<{ run_no: number; state: string | null; outcome_summary: string | null; updated_at: string }>;
  journal: Array<{ id: number; kind: string; detail: Record<string, unknown>; actor: string | null; created_at: string }>;
  gateway_calls: Array<{ id: string; tool_name: string; status: string; decision: string; idempotency_key: string | null; params_redacted: Record<string, unknown>; approval_status?: string | null; approval_expires_at?: string | null; created_at: string }>;
};

interface Summary {
  agents: { total: number; online: number };
  skills: { total: number };
  mcp: { servers_total: number; servers_active: number };
  gateway: {
    clients_active: number;
    calls_24h: number;
    success_24h: number;
    denied_24h: number;
    pending_approvals: number;
    cost_24h: number;
  };
  top_tools: { tool_name: string; calls: number; denied: number }[];
  top_clients: { name: string; calls: number; cost: number }[];
}

interface GatewayClient {
  id: string;
  name: string;
  key_prefix: string;
  status: string;
  budget_limit: number;
  budget_used: number;
  last_seen_at: string | null;
  created_at: string;
}

interface Policy {
  id: string;
  client_id: string | null;
  client_name: string | null;
  server_id: string | null;
  tool_pattern: string;
  action: string;
  risk_level: string;
  cost_per_call: number;
  max_calls_per_day: number;
  description: string | null;
}

interface GatewayCall {
  id: string;
  client_name: string;
  server_id: string | null;
  tool_name: string;
  decision: string;
  reason: string | null;
  risk_level: string;
  status: string;
  params_redacted: Record<string, unknown>;
  cost: number;
  duration_ms: number | null;
  created_at: string;
}

interface Approval {
  id: string;
  call_id: string;
  client_name: string;
  tool_name: string;
  risk_level: string;
  params_redacted: Record<string, unknown>;
  status: string;
  requested_at: string;
}

interface McpServer {
  id: string;
  name: string;
  endpoint: string;
  status: string;
}

const EMPTY_SUMMARY: Summary = {
  agents: { total: 0, online: 0 },
  skills: { total: 0 },
  mcp: { servers_total: 0, servers_active: 0 },
  gateway: { clients_active: 0, calls_24h: 0, success_24h: 0, denied_24h: 0, pending_approvals: 0, cost_24h: 0 },
  top_tools: [],
  top_clients: [],
};

function fmtTime(value: string | null) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function fmtMoney(value: number) {
  const n = Number(value) || 0;
  return n.toFixed(2);
}

function statusColor(status: string) {
  if (status === 'success' || status === 'active' || status === 'approved') return 'text-emerald-400';
  if (status === 'pending' || status === 'pending_approval' || status === 'running') return 'text-amber-400';
  if (status === 'denied' || status === 'error' || status === 'revoked' || status === 'rejected') return 'text-red-400';
  if (status === 'used') return 'text-slate-500';
  return 'text-slate-400';
}

export default function GatewayPage() {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);

  const [tab, setTab] = useState<Tab>('overview');
  const [summary, setSummary] = useState<Summary>(EMPTY_SUMMARY);
  const [clients, setClients] = useState<GatewayClient[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [servers, setServers] = useState<McpServer[]>([]);
  const [calls, setCalls] = useState<GatewayCall[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  // 016：工单试点管理面仅管理员可用，控制台需单独持有 ADMIN_API_KEY（不落 localStorage）
  const [adminKey, setAdminKey] = useState(() => getStoredAdminKey());
  const [pilotTickets, setPilotTickets] = useState<PilotTicket[]>([]);
  const [pilotTrace, setPilotTrace] = useState<PilotTrace | null>(null);
  const [pilotAnswerText, setPilotAnswerText] = useState('');
  const [adminKeyInput, setAdminKeyInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);

  const [clientName, setClientName] = useState('');
  const [clientBudget, setClientBudget] = useState('0');
  const [policyClient, setPolicyClient] = useState('');
  const [policyServer, setPolicyServer] = useState('');
  const [policyTool, setPolicyTool] = useState('*');
  const [policyAction, setPolicyAction] = useState('allow');
  const [policyRisk, setPolicyRisk] = useState('low');
  const [policyCost, setPolicyCost] = useState('0');
  const [policyLimit, setPolicyLimit] = useState('0');
  const [policyDesc, setPolicyDesc] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const summaryRes = await request('/v1/gateway/summary');
      if (summaryRes.success && summaryRes.data) setSummary(summaryRes.data);

      if (tab === 'overview') {
        const [clientsRes, policiesRes] = await Promise.all([
          request('/v1/gateway/clients?limit=100'),
          request('/v1/gateway/policies?limit=100'),
        ]);
        setClients(clientsRes.data || []);
        setPolicies(policiesRes.data || []);
      }
      if (tab === 'clients') {
        const res = await request('/v1/gateway/clients?limit=100');
        setClients(res.data || []);
      }
      if (tab === 'policies') {
        const [policiesRes, clientsRes, serversRes] = await Promise.all([
          request('/v1/gateway/policies?limit=200'),
          request('/v1/gateway/clients?limit=100'),
          request('/v1/gateway/servers'),
        ]);
        setPolicies(policiesRes.data || []);
        setClients(clientsRes.data || []);
        setServers(serversRes.data || []);
      }
      if (tab === 'audit') {
        const res = await request('/v1/gateway/calls?limit=100');
        setCalls(res.data || []);
      }
      if (tab === 'pilot') {
        // 016：工单试点是客户数据，管理面仅 ADMIN_API_KEY 可用（Agent JWT 会 401）
        const res = await adminFetch<{ data?: PilotTicket[] }>('/v1/pilot/tickets?limit=100', adminKey);
        setPilotTickets(res.data || []);
        setPilotTrace(null);
      }
      if (tab === 'approvals') {
        const [approvalsRes, clientsRes, serversRes] = await Promise.all([
          request('/v1/gateway/approvals?status=pending&limit=100'),
          request('/v1/gateway/clients?limit=100'),
          request('/v1/gateway/servers'),
        ]);
        setApprovals(approvalsRes.data || []);
        setClients(clientsRes.data || []);
        setServers(serversRes.data || []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    load();
  }, [load]);

  const createClient = async () => {
    if (!clientName.trim()) return;
    setError('');
    try {
      const res = await request('/v1/gateway/clients', {
        method: 'POST',
        body: JSON.stringify({ name: clientName.trim(), budget_limit: Number(clientBudget) || 0 }),
      });
      if (res.success && res.data) {
        setNewKey({ name: res.data.client.name, key: res.data.key });
        setClientName('');
        setClientBudget('0');
        await load();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const revokeClient = async (id: string) => {
    setError('');
    try {
      await request(`/v1/gateway/clients/${id}/revoke`, { method: 'POST', body: '{}' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const createPolicy = async () => {
    setError('');
    try {
      const res = await request('/v1/gateway/policies', {
        method: 'POST',
        body: JSON.stringify({
          client_id: policyClient || undefined,
          server_id: policyServer || undefined,
          tool_pattern: policyTool.trim() || '*',
          action: policyAction,
          risk_level: policyRisk,
          cost_per_call: Number(policyCost) || 0,
          max_calls_per_day: Number(policyLimit) || 0,
          description: policyDesc.trim() || undefined,
        }),
      });
      if (res.success) {
        setPolicyTool('*');
        setPolicyCost('0');
        setPolicyLimit('0');
        setPolicyDesc('');
        await load();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const deletePolicy = async (id: string) => {
    setError('');
    try {
      await request(`/v1/gateway/policies/${id}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const decideApproval = async (id: string, approve: boolean) => {
    setError('');
    try {
      await request(`/v1/gateway/approvals/${id}/${approve ? 'approve' : 'reject'}`, {
        method: 'POST',
        body: JSON.stringify({ reason: approve ? 'approved from console' : 'rejected from console' }),
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openPilotTrace = async (ticketId: string) => {
    setError('');
    try {
      const res = await adminFetch<{ data?: PilotTrace }>(`/v1/pilot/tickets/${encodeURIComponent(ticketId)}`, adminKey);
      setPilotTrace(res.data || null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const answerPilotTicket = async (ticketId: string) => {
    if (!pilotAnswerText.trim()) return;
    setError('');
    try {
      // 016：代答审计身份由服务端认证主体决定，请求体不再携带 by
      await adminFetch(`/v1/pilot/tickets/${encodeURIComponent(ticketId)}/answer`, adminKey, {
        method: 'POST',
        body: JSON.stringify({ text: pilotAnswerText.trim() }),
      });
      setPilotAnswerText('');
      await load();
      await openPilotTrace(ticketId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const syncPilot = async () => {
    setError('');
    try {
      await adminFetch('/v1/pilot/sync', adminKey, { method: 'POST', body: '{}' });
      await load();
      if (pilotTrace) await openPilotTrace(pilotTrace.ticket.ticket_id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const exportAudit = async () => {
    setError('');
    try {
      const token = getToken();
      const base = import.meta.env.VITE_API_URL || '';
      const res = await fetch(`${base}/v1/gateway/calls/export`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'xclaw-gateway-audit.csv';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const tabs: { key: Tab; label: string; icon: string }[] = [
    { key: 'overview', label: L('总览', 'Overview'), icon: '📊' },
    { key: 'clients', label: L('调用方', 'Clients'), icon: '🔑' },
    { key: 'policies', label: L('策略', 'Policies'), icon: '🛡️' },
    { key: 'audit', label: L('审计', 'Audit'), icon: '📜' },
    { key: 'approvals', label: L('审批', 'Approvals'), icon: '✅' },
    { key: 'pilot', label: L('工单试点', 'Ticket Pilot'), icon: '🎫' },
  ];
  const pilotAttention = pilotTickets.filter(t => t.status === 'waiting_human' || t.status === 'failed').length;

  const card = 'bg-slate-900 border border-slate-800 rounded-xl';
  const input = 'w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-brand-500 placeholder-slate-500';
  const label = 'block text-[11px] text-slate-400 mb-1';

  return (
    <div className="h-full flex flex-col">
      <div className="px-4 pt-4 pb-2">
        <h1 className="text-lg font-bold text-white">🛡️ {L('Agent 网关与控制平面', 'Agent Gateway & Control Plane')}</h1>
        <p className="text-xs mt-0.5 text-slate-400">
          {L('统一治理个人 Agent 与 MCP 工具调用：可见、可管、可审计、可结算。', 'Govern personal agents and MCP tool calls: visibility, policy, audit and cost control.')}
        </p>
      </div>

      <div className="flex gap-1 px-4 pb-3 shrink-0 overflow-x-auto no-scrollbar">
        {tabs.map(item => (
          <button
            key={item.key}
            onClick={() => setTab(item.key)}
            className={`flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
              tab === item.key ? 'bg-brand-500 text-white' : 'text-slate-400 hover:text-white bg-slate-800'
            }`}
          >
            <span>{item.icon}</span> {item.label}
            {item.key === 'approvals' && summary.gateway.pending_approvals > 0 && (
              <span className="ml-1 px-1.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px]">
                {summary.gateway.pending_approvals}
              </span>
            )}
            {item.key === 'pilot' && pilotAttention > 0 && (
              <span className="ml-1 px-1.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px]">
                {pilotAttention}
              </span>
            )}
          </button>
        ))}
        <button
          onClick={load}
          disabled={loading}
          className="ml-auto px-3 py-1.5 text-xs rounded-lg bg-slate-800 text-slate-300 hover:text-white disabled:opacity-50"
        >
          {loading ? L('刷新中…', 'Refreshing…') : L('刷新', 'Refresh')}
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 pt-0 bg-slate-950 space-y-4">
        {error && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        {newKey && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-amber-300">
                  {L('网关密钥只显示一次', 'Gateway key is shown once')} · {newKey.name}
                </p>
                <code className="mt-2 block break-all rounded-lg bg-slate-950 px-3 py-2 text-[11px] text-amber-200">
                  {newKey.key}
                </code>
                <p className="mt-2 text-[11px] text-amber-300/80">
                  {L('请立即保存。服务端仅存 SHA-256 哈希，丢失后只能吊销重建。', 'Save it now. The server stores only a SHA-256 hash; if lost, revoke and create a new one.')}
                </p>
              </div>
              <div className="flex gap-2 shrink-0">
                <button
                  onClick={() => navigator.clipboard?.writeText(newKey.key)}
                  className="px-3 py-1.5 rounded-lg bg-amber-500/20 text-amber-200 text-xs hover:bg-amber-500/30"
                >
                  {L('复制', 'Copy')}
                </button>
                <button
                  onClick={() => setNewKey(null)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs hover:text-white"
                >
                  {L('关闭', 'Close')}
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === 'overview' && (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
              <Metric label={L('Agent 在线 / 总数', 'Agents online / total')} value={`${summary.agents.online} / ${summary.agents.total}`} icon="🤖" />
              <Metric label={L('MCP Server 活跃 / 总数', 'MCP servers active / total')} value={`${summary.mcp.servers_active} / ${summary.mcp.servers_total}`} icon="🔧" />
              <Metric label={L('活跃网关调用方', 'Active gateway clients')} value={String(summary.gateway.clients_active)} icon="🔑" />
              <Metric label={L('24h 调用', 'Calls 24h')} value={String(summary.gateway.calls_24h)} icon="📞" />
              <Metric label={L('24h 拒绝', 'Denied 24h')} value={String(summary.gateway.denied_24h)} icon="🚫" />
              <Metric label={L('24h 成本', 'Cost 24h')} value={fmtMoney(summary.gateway.cost_24h)} icon="💰" />
            </div>

            <div className="grid lg:grid-cols-2 gap-4">
              <div className={`${card} p-4`}>
                <h2 className="text-sm font-semibold text-white">{L('快速接入', 'Quick start')}</h2>
                <p className="mt-1 text-[11px] text-slate-400">
                  {L('个人 Agent 或 MCP 客户端只需一个网关密钥，即可调用受治理的工具目录。', 'A personal agent or MCP client needs only a gateway key to use the governed tool catalog.')}
                </p>
                <pre className="mt-3 overflow-x-auto rounded-lg bg-slate-950 p-3 text-[11px] leading-relaxed text-slate-300">{`curl -X POST "$XCLAW/api/v1/gateway/mcp" \\
  -H "Authorization: Bearer xg_..." \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`}</pre>
                <p className="mt-3 text-[11px] text-slate-400">
                  {L('REST 调用：POST /api/v1/gateway/call，body: { server_id, tool_name, params }。', 'REST call: POST /api/v1/gateway/call with { server_id, tool_name, params }.')}
                </p>
              </div>

              <div className={`${card} p-4`}>
                <h2 className="text-sm font-semibold text-white">{L('24h 热门工具', 'Top tools 24h')}</h2>
                {summary.top_tools.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">{L('暂无调用', 'No calls yet')}</p>
                ) : (
                  <div className="mt-3 space-y-2">
                    {summary.top_tools.map(t => (
                      <div key={t.tool_name} className="flex items-center justify-between text-xs">
                        <span className="truncate text-slate-300">{t.tool_name}</span>
                        <span className="text-slate-400">{t.calls} {L('次', 'calls')}{t.denied > 0 ? ` · ${t.denied} ${L('拒绝', 'denied')}` : ''}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className={`${card} p-4`}>
              <h2 className="text-sm font-semibold text-white">{L('最近创建的调用方', 'Recent gateway clients')}</h2>
              {clients.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">{L('还没有调用方，去“调用方”页创建第一个。', 'No clients yet. Create one in the Clients tab.')}</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500">
                      <tr>
                        <th className="py-1.5 pr-3">{L('名称', 'Name')}</th>
                        <th className="py-1.5 pr-3">{L('Key 前缀', 'Key prefix')}</th>
                        <th className="py-1.5 pr-3">{L('预算', 'Budget')}</th>
                        <th className="py-1.5 pr-3">{L('状态', 'Status')}</th>
                        <th className="py-1.5">{L('最近调用', 'Last seen')}</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300">
                      {clients.slice(0, 5).map(c => (
                        <tr key={c.id} className="border-t border-slate-800">
                          <td className="py-2 pr-3">{c.name}</td>
                          <td className="py-2 pr-3 font-mono">{c.key_prefix}…</td>
                          <td className="py-2 pr-3">{fmtMoney(c.budget_used)} / {Number(c.budget_limit) === 0 ? '∞' : fmtMoney(c.budget_limit)}</td>
                          <td className={`py-2 pr-3 ${statusColor(c.status)}`}>{c.status}</td>
                          <td className="py-2">{fmtTime(c.last_seen_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'clients' && (
          <>
            <div className={`${card} p-4`}>
              <h2 className="text-sm font-semibold text-white">{L('创建网关调用方', 'Create gateway client')}</h2>
              <p className="mt-1 text-[11px] text-slate-400">
                {L('每个个人 Agent / 应用一个调用方，密钥只返回一次。预算 0 表示不限额。', 'One client per personal agent/app. The key is returned once. Budget 0 means unlimited.')}
              </p>
              <div className="mt-3 grid md:grid-cols-3 gap-3">
                <div>
                  <label className={label}>{L('名称', 'Name')}</label>
                  <input className={input} value={clientName} onChange={e => setClientName(e.target.value)} placeholder="Muse personal agent" />
                </div>
                <div>
                  <label className={label}>{L('预算上限', 'Budget limit')}</label>
                  <input className={input} type="number" min="0" step="0.01" value={clientBudget} onChange={e => setClientBudget(e.target.value)} />
                </div>
                <div className="flex items-end">
                  <button onClick={createClient} className="w-full rounded-lg bg-brand-500 px-3 py-2 text-xs font-medium text-white hover:bg-brand-600">
                    {L('创建并生成密钥', 'Create & generate key')}
                  </button>
                </div>
              </div>
            </div>

            <div className={`${card} p-4`}>
              <h2 className="text-sm font-semibold text-white">{L('调用方列表', 'Clients')}</h2>
              {clients.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">{L('暂无调用方', 'No clients')}</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500">
                      <tr>
                        <th className="py-1.5 pr-3">{L('名称', 'Name')}</th>
                        <th className="py-1.5 pr-3">{L('Key 前缀', 'Key prefix')}</th>
                        <th className="py-1.5 pr-3">{L('预算使用', 'Budget used')}</th>
                        <th className="py-1.5 pr-3">{L('状态', 'Status')}</th>
                        <th className="py-1.5 pr-3">{L('最近调用', 'Last seen')}</th>
                        <th className="py-1.5">{L('操作', 'Actions')}</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300">
                      {clients.map(c => (
                        <tr key={c.id} className="border-t border-slate-800">
                          <td className="py-2 pr-3">{c.name}</td>
                          <td className="py-2 pr-3 font-mono">{c.key_prefix}…</td>
                          <td className="py-2 pr-3">{fmtMoney(c.budget_used)} / {Number(c.budget_limit) === 0 ? '∞' : fmtMoney(c.budget_limit)}</td>
                          <td className={`py-2 pr-3 ${statusColor(c.status)}`}>{c.status}</td>
                          <td className="py-2 pr-3">{fmtTime(c.last_seen_at)}</td>
                          <td className="py-2">
                            {c.status === 'active' && (
                              <button onClick={() => revokeClient(c.id)} className="rounded bg-red-500/10 px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/20">
                                {L('吊销', 'Revoke')}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'policies' && (
          <>
            <div className={`${card} p-4`}>
              <h2 className="text-sm font-semibold text-white">{L('新建工具策略', 'Create tool policy')}</h2>
              <p className="mt-1 text-[11px] text-slate-400">
                {L('策略按调用方 + Server + 工具名收窄；工具名支持 * 通配。deny 永远优先。', 'Policies narrow by client + server + tool; tool names support * wildcards. Deny always wins.')}
              </p>
              <div className="mt-3 grid md:grid-cols-3 gap-3">
                <div>
                  <label className={label}>{L('调用方（留空=全局）', 'Client (empty = global)')}</label>
                  <select className={input} value={policyClient} onChange={e => setPolicyClient(e.target.value)}>
                    <option value="">{L('全局（仅管理员）', 'Global (admin only)')}</option>
                    {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className={label}>{L('MCP Server（留空=全部）', 'MCP server (empty = all)')}</label>
                  <select className={input} value={policyServer} onChange={e => setPolicyServer(e.target.value)}>
                    <option value="">{L('全部 Server', 'All servers')}</option>
                    {servers.map(s => <option key={s.id} value={s.id}>{s.name} ({s.status})</option>)}
                  </select>
                </div>
                <div>
                  <label className={label}>{L('工具名 / 通配', 'Tool name / pattern')}</label>
                  <input className={input} value={policyTool} onChange={e => setPolicyTool(e.target.value)} placeholder="read_*" />
                </div>
                <div>
                  <label className={label}>{L('动作', 'Action')}</label>
                  <select className={input} value={policyAction} onChange={e => setPolicyAction(e.target.value)}>
                    <option value="allow">allow</option>
                    <option value="deny">deny</option>
                    <option value="approve">approve</option>
                  </select>
                </div>
                <div>
                  <label className={label}>{L('风险等级', 'Risk level')}</label>
                  <select className={input} value={policyRisk} onChange={e => setPolicyRisk(e.target.value)}>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                  </select>
                </div>
                <div>
                  <label className={label}>{L('单次成本', 'Cost per call')}</label>
                  <input className={input} type="number" min="0" step="0.01" value={policyCost} onChange={e => setPolicyCost(e.target.value)} />
                </div>
                <div>
                  <label className={label}>{L('每日上限（0=不限）', 'Daily limit (0 = unlimited)')}</label>
                  <input className={input} type="number" min="0" step="1" value={policyLimit} onChange={e => setPolicyLimit(e.target.value)} />
                </div>
                <div className="md:col-span-2">
                  <label className={label}>{L('说明', 'Description')}</label>
                  <input className={input} value={policyDesc} onChange={e => setPolicyDesc(e.target.value)} placeholder={L('例如：禁止个人 Agent 调用删除类工具', 'e.g. block destructive tools for personal agents')} />
                </div>
                <div className="flex items-end">
                  <button onClick={createPolicy} className="w-full rounded-lg bg-brand-500 px-3 py-2 text-xs font-medium text-white hover:bg-brand-600">
                    {L('创建策略', 'Create policy')}
                  </button>
                </div>
              </div>
            </div>

            <div className={`${card} p-4`}>
              <h2 className="text-sm font-semibold text-white">{L('策略列表', 'Policies')}</h2>
              {policies.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">{L('暂无策略；默认放行，生产环境建议先建 deny 规则。', 'No policies; default is allow. In production, start with deny rules.')}</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500">
                      <tr>
                        <th className="py-1.5 pr-3">{L('调用方', 'Client')}</th>
                        <th className="py-1.5 pr-3">{L('工具', 'Tool')}</th>
                        <th className="py-1.5 pr-3">{L('动作', 'Action')}</th>
                        <th className="py-1.5 pr-3">{L('风险', 'Risk')}</th>
                        <th className="py-1.5 pr-3">{L('成本', 'Cost')}</th>
                        <th className="py-1.5 pr-3">{L('每日上限', 'Daily cap')}</th>
                        <th className="py-1.5">{L('操作', 'Actions')}</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300">
                      {policies.map(p => (
                        <tr key={p.id} className="border-t border-slate-800">
                          <td className="py-2 pr-3">{p.client_name || L('全局', 'Global')}</td>
                          <td className="py-2 pr-3 font-mono">{p.tool_pattern}</td>
                          <td className={`py-2 pr-3 ${p.action === 'deny' ? 'text-red-300' : p.action === 'approve' ? 'text-amber-300' : 'text-emerald-300'}`}>{p.action}</td>
                          <td className="py-2 pr-3">{p.risk_level}</td>
                          <td className="py-2 pr-3">{fmtMoney(p.cost_per_call)}</td>
                          <td className="py-2 pr-3">{Number(p.max_calls_per_day) === 0 ? '∞' : p.max_calls_per_day}</td>
                          <td className="py-2">
                            <button onClick={() => deletePolicy(p.id)} className="rounded bg-red-500/10 px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/20">
                              {L('删除', 'Delete')}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'audit' && (
          <div className={`${card} p-4`}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white">{L('调用审计', 'Call audit')}</h2>
                <p className="mt-1 text-[11px] text-slate-400">
                  {L('参数已脱敏；结果只保留摘要/预览。每次 allow / deny / approve 都有记录。', 'Params are redacted; results are summarized. Every allow/deny/approve decision is recorded.')}
                </p>
              </div>
              <button
                onClick={exportAudit}
                className="shrink-0 rounded-lg bg-slate-800 px-3 py-1.5 text-[11px] text-slate-300 hover:text-white"
              >
                {L('导出 CSV', 'Export CSV')}
              </button>
            </div>
            {calls.length === 0 ? (
              <p className="mt-3 text-xs text-slate-500">{L('暂无调用记录', 'No calls yet')}</p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-slate-500">
                    <tr>
                      <th className="py-1.5 pr-3">{L('时间', 'Time')}</th>
                      <th className="py-1.5 pr-3">{L('调用方', 'Client')}</th>
                      <th className="py-1.5 pr-3">{L('工具', 'Tool')}</th>
                      <th className="py-1.5 pr-3">{L('决策', 'Decision')}</th>
                      <th className="py-1.5 pr-3">{L('状态', 'Status')}</th>
                      <th className="py-1.5 pr-3">{L('风险', 'Risk')}</th>
                      <th className="py-1.5 pr-3">{L('成本', 'Cost')}</th>
                      <th className="py-1.5 pr-3">{L('耗时', 'Latency')}</th>
                      <th className="py-1.5">{L('参数', 'Params')}</th>
                    </tr>
                  </thead>
                  <tbody className="text-slate-300">
                    {calls.map(c => (
                      <tr key={c.id} className="border-t border-slate-800 align-top">
                        <td className="py-2 pr-3 whitespace-nowrap">{fmtTime(c.created_at)}</td>
                        <td className="py-2 pr-3">{c.client_name}</td>
                        <td className="py-2 pr-3 font-mono">{c.tool_name}</td>
                        <td className="py-2 pr-3">{c.decision}</td>
                        <td className={`py-2 pr-3 ${statusColor(c.status)}`}>{c.status}</td>
                        <td className="py-2 pr-3">{c.risk_level}</td>
                        <td className="py-2 pr-3">{fmtMoney(c.cost)}</td>
                        <td className="py-2 pr-3">{c.duration_ms != null ? `${c.duration_ms} ms` : '—'}</td>
                        <td className="py-2 max-w-[240px] truncate font-mono text-[10px] text-slate-500">
                          {JSON.stringify(c.params_redacted || {})}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'pilot' && !adminKey && (
          <div className={`${card} p-4`}>
            <h2 className="text-sm font-semibold text-white">{L('工单试点需要管理员密钥', 'Admin key required for ticket pilot')}</h2>
            <p className="mt-1 text-[11px] text-slate-400">
              {L('工单内容是客户数据，仅 ADMIN_API_KEY 可读取与代答（Agent 凭据会 401）。密钥只保存在当前标签页。',
                'Ticket content is customer data; only ADMIN_API_KEY can read or answer it (Agent credentials get 401). The key stays in this tab only.')}
            </p>
            <div className="mt-3 flex gap-2">
              <input
                type="password"
                value={adminKeyInput}
                onChange={(e) => setAdminKeyInput(e.target.value)}
                placeholder="ADMIN_API_KEY"
                className="w-72 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
              />
              <button
                onClick={() => { setStoredAdminKey(adminKeyInput.trim()); setAdminKey(adminKeyInput.trim()); }}
                className="rounded bg-emerald-700 px-3 py-1 text-[11px] text-white hover:bg-emerald-600"
              >
                {L('使用此密钥', 'Use this key')}
              </button>
            </div>
          </div>
        )}

        {tab === 'pilot' && adminKey && (
          <div className="space-y-4">
            <div className={`${card} p-4`}>
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-white">{L('Agent 后台处理异常工单', 'Agent-handled exception tickets')}</h2>
                  <p className="mt-1 text-[11px] text-slate-400">
                    {L('业务任务、进度与验收都保存在 XClaw；AutoLoop 只负责派发与续办；写入经 Gateway 审批。', 'Business tasks live in XClaw; AutoLoop only dispatches runs; writes go through Gateway approvals.')}
                  </p>
                </div>
                <button onClick={syncPilot} className="rounded bg-slate-800 px-3 py-1 text-[11px] text-slate-300 hover:text-white">
                  {L('立即对账', 'Sync now')}
                </button>
              </div>
              {pilotTickets.length === 0 ? (
                <p className="mt-3 text-xs text-slate-500">{L('暂无试点工单', 'No pilot tickets yet')}</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-slate-500">
                      <tr>
                        <th className="py-1.5 pr-3">{L('工单', 'Ticket')}</th>
                        <th className="py-1.5 pr-3">{L('标题', 'Title')}</th>
                        <th className="py-1.5 pr-3">{L('状态', 'Status')}</th>
                        <th className="py-1.5 pr-3">{L('目标负责人', 'Target owner')}</th>
                        <th className="py-1.5 pr-3">{L('验收', 'Acceptance')}</th>
                        <th className="py-1.5 pr-3">{L('更新时间', 'Updated')}</th>
                        <th className="py-1.5">{L('操作', 'Actions')}</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300">
                      {pilotTickets.map(t => (
                        <tr key={t.ticket_id} className="border-t border-slate-800">
                          <td className="py-2 pr-3 font-mono">{t.ticket_id}</td>
                          <td className="py-2 pr-3 max-w-[180px] truncate">{t.title || '—'}</td>
                          <td className={`py-2 pr-3 ${statusColor(t.status)}`}>
                            {t.status}
                            {t.status_reason && <span className="ml-1 text-[10px] text-slate-500">{t.status_reason}</span>}
                          </td>
                          <td className="py-2 pr-3">{t.target_owner || '—'}</td>
                          <td className="py-2 pr-3">{t.acceptance_status || '—'}</td>
                          <td className="py-2 pr-3 whitespace-nowrap text-slate-400">{fmtTime(t.updated_at)}</td>
                          <td className="py-2">
                            <button onClick={() => openPilotTrace(t.ticket_id)} className="rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:text-white">
                              {L('追溯', 'Trace')}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {pilotTrace && (
              <div className={`${card} p-4`}>
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-white">
                    {L('任务追溯', 'Task trace')} · <span className="font-mono">{pilotTrace.ticket.ticket_id}</span>
                  </h3>
                  <button onClick={() => setPilotTrace(null)} className="text-xs text-slate-400 hover:text-white">✕</button>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 text-[11px] text-slate-400 sm:grid-cols-4">
                  <div>{L('状态', 'Status')}: <span className={`text-xs ${statusColor(pilotTrace.ticket.status)}`}>{pilotTrace.ticket.status}</span></div>
                  <div>{L('负责人', 'Owner')}: {pilotTrace.ticket.owner || '—'} → {pilotTrace.ticket.target_owner || '—'}</div>
                  <div>{L('回读', 'Readback')}: {pilotTrace.ticket.readback_result?.observed_owner
                    ? `${pilotTrace.ticket.readback_result.observed_owner} / ${pilotTrace.ticket.readback_result.expected_owner}`
                    : '—'}</div>
                  <div>{L('轮次', 'Rounds')}: {pilotTrace.rounds.length}</div>
                </div>

                {pilotTrace.ticket.status === 'waiting_human' && pilotTrace.ticket.status_reason === 'need_info' && (
                  <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
                    <p className="text-[11px] text-amber-300">
                      {L('等待人工补充资料（约定写法：负责人改为 xxx）', 'Waiting for human input (format: 负责人改为 xxx)')}
                    </p>
                    <div className="mt-2 flex gap-2">
                      <input
                        value={pilotAnswerText}
                        onChange={e => setPilotAnswerText(e.target.value)}
                        placeholder="负责人改为 xxx"
                        className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-white outline-none focus:border-brand-500"
                      />
                      <button
                        onClick={() => answerPilotTicket(pilotTrace.ticket.ticket_id)}
                        className="rounded bg-brand-500/20 px-3 py-1 text-[11px] text-brand-300 hover:bg-brand-500/30"
                      >
                        {L('代答回复并续办', 'Answer & resume')}
                      </button>
                    </div>
                  </div>
                )}

                <div className="mt-3 grid gap-3 md:grid-cols-2">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <p className="text-[11px] font-semibold text-slate-300">{L('时间线（关键决定）', 'Timeline (key decisions)')}</p>
                    <div className="mt-2 max-h-52 space-y-1 overflow-y-auto text-[11px]">
                      {pilotTrace.journal.slice().reverse().map(j => (
                        <div key={j.id} className="flex gap-2">
                          <span className="w-28 shrink-0 text-slate-500">{fmtTime(j.created_at)}</span>
                          <span className="w-40 shrink-0 text-slate-300">{j.kind}</span>
                          <span className="truncate text-slate-500">{Object.keys(j.detail || {}).length ? JSON.stringify(j.detail) : ''}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <p className="text-[11px] font-semibold text-slate-300">{L('执行轮次与写入', 'Runs & writes')}</p>
                    <div className="mt-2 max-h-52 space-y-1 overflow-y-auto text-[11px]">
                      {pilotTrace.rounds.map(r => (
                        <div key={`r${r.run_no}`} className="flex gap-2">
                          <span className="w-14 shrink-0 text-slate-500">#{r.run_no}</span>
                          <span className={`w-16 shrink-0 ${statusColor(r.state || '')}`}>{r.state}</span>
                          <span className="truncate text-slate-500">{r.outcome_summary || ''}</span>
                        </div>
                      ))}
                      {pilotTrace.gateway_calls.map(c => (
                        <div key={c.id} className="flex gap-2">
                          <span className="w-14 shrink-0 text-slate-600">{fmtTime(c.created_at)}</span>
                          <span className={`w-32 shrink-0 ${statusColor(c.status)}`}>{c.tool_name}:{c.status}</span>
                          <span className="truncate text-slate-500">{c.idempotency_key || ''}{c.approval_expires_at ? ` · 审批有效期 ${fmtTime(c.approval_expires_at)}` : ''}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'approvals' && (
          <div className={`${card} p-4`}>
            <h2 className="text-sm font-semibold text-white">{L('待审批的高风险调用', 'Pending approvals')}</h2>
            <p className="mt-1 text-[11px] text-slate-400">
              {L('批准后，调用方需带 approval_id 重试；参数不在审批单中落库。', 'After approval, the caller retries with approval_id; params are not stored with the approval.')}
            </p>
            {approvals.length === 0 ? (
              <p className="mt-3 text-xs text-slate-500">{L('没有待审批请求', 'Nothing pending')}</p>
            ) : (
              <div className="mt-3 space-y-2">
                {approvals.map(a => (
                  <div key={a.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-white">{a.tool_name}</span>
                      <span className="text-slate-500">·</span>
                      <span className="text-slate-400">{a.client_name}</span>
                      <span className={`rounded px-1.5 py-0.5 text-[10px] ${a.risk_level === 'high' ? 'bg-red-500/15 text-red-300' : 'bg-amber-500/15 text-amber-300'}`}>
                        {a.risk_level}
                      </span>
                      <span className="ml-auto text-slate-500">{fmtTime(a.requested_at)}</span>
                    </div>
                    <pre className="mt-2 overflow-x-auto rounded bg-slate-900 p-2 text-[10px] text-slate-400">{JSON.stringify(a.params_redacted || {}, null, 2)}</pre>
                    <div className="mt-2 flex gap-2">
                      <button onClick={() => decideApproval(a.id, true)} className="rounded bg-emerald-500/15 px-3 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/25">
                        {L('批准', 'Approve')}
                      </button>
                      <button onClick={() => decideApproval(a.id, false)} className="rounded bg-red-500/15 px-3 py-1 text-[11px] text-red-300 hover:bg-red-500/25">
                        {L('拒绝', 'Reject')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Metric({ label, value, icon }: { label: string; value: string; icon: string }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
      <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
        <span>{icon}</span>
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-1 text-lg font-bold text-white">{value}</div>
    </div>
  );
}
