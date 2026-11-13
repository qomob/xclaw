#!/usr/bin/env node
// 模拟工单系统（试点专用，仅本地测试）
//
// 三件事：
//   1. MCP JSON-RPC 端点 POST /mcp：get_ticket / update_assignee 两个工具
//      - update_assignee 以业务幂等键 request_id 去重：同一键重复提交只变更一次
//      - 故障注入：TICKET_FAULT=drop_response 时"写入成功但响应丢失"（复现中断恢复场景）
//   2. 业务凭据：MCP 调用必须带 X-API-Key（该凭据只配置在 XClaw 的 mcp_servers.auth_config，
//      永不下发给执行端 Agent —— 这是"业务写入凭据留在受控端"的落点）
//   3. 业务事件外发：工单创建/补充时向 XClaw POST /v1/pilot/webhook（HMAC 签名）
//
// 管理端点（演示用）：GET /admin/state POST /admin/fault POST /admin/emit GET /metrics
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.TICKET_SYSTEM_PORT || 8091);
const TOKEN = process.env.TICKET_SYSTEM_TOKEN || 'ticket-test-token';
const WEBHOOK_SECRET = process.env.PILOT_TICKET_WEBHOOK_SECRET || '';
const XCLAW_BASE_URL = (process.env.XCLAW_BASE_URL || 'http://127.0.0.1:8081').replace(/\/+$/, '');

let fault = process.env.TICKET_FAULT || 'none'; // none | drop_response | error

const tickets = new Map(); // ticket_id -> {ticket_id, title, owner, history:[], applied: Map<request_id, result>}
const mutations = [];      // 每次真实变更一条（幂等重放不记）

function getTicket(id) {
  if (!tickets.has(id)) {
    tickets.set(id, { ticket_id: id, title: null, owner: 'unassigned', history: [], applied: new Map() });
  }
  return tickets.get(id);
}

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function handleToolsCall(id, name, args) {
  if (name === 'get_ticket') {
    const ticket = getTicket(String(args.ticket_id || ''));
    return rpcResult(id, toolResult({
      ticket_id: ticket.ticket_id, title: ticket.title, owner: ticket.owner,
      history: ticket.history.slice(-10), mutations_total: mutations.filter((m) => m.ticket_id === ticket.ticket_id).length,
    }));
  }
  if (name === 'update_assignee') {
    const ticketId = String(args.ticket_id || '');
    const newOwner = String(args.new_owner || '');
    const requestId = String(args.request_id || '');
    if (!ticketId || !newOwner || !requestId) {
      return rpcResult(id, { isError: true, ...toolResult({ error: 'ticket_id/new_owner/request_id are required' }) });
    }
    const ticket = getTicket(ticketId);
    // 业务幂等：同一 request_id 只变更一次，重放返回已应用结果（replayed: true）
    if (ticket.applied.has(requestId)) {
      return rpcResult(id, toolResult({ ...ticket.applied.get(requestId), replayed: true }));
    }
    const old = ticket.owner;
    ticket.owner = newOwner;
    ticket.history.push({ from: old, to: newOwner, request_id: requestId, at: new Date().toISOString() });
    const payload = { ticket_id: ticketId, owner: newOwner, previous_owner: old, applied: true, request_id: requestId };
    ticket.applied.set(requestId, payload);
    mutations.push({ ticket_id: ticketId, from: old, to: newOwner, request_id: requestId, at: new Date().toISOString() });
    if (fault === 'drop_response') {
      // 写入已生效但响应丢失：直接断开连接，调用方收到网络错误
      return { __drop: true };
    }
    if (fault === 'error') {
      return rpcResult(id, { isError: true, ...toolResult({ error: 'injected downstream error' }) });
    }
    return rpcResult(id, toolResult(payload));
  }
  return rpcError(id, -32602, `unknown tool: ${name}`);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);

    // ---- MCP JSON-RPC ----
    if (req.method === 'POST' && req.url === '/mcp') {
      if (req.headers['x-api-key'] !== TOKEN) {
        return json(res, 401, { error: 'invalid ticket-system credential' });
      }
      let body;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return json(res, 400, rpcError(null, -32700, 'parse error'));
      }
      const { id, method, params } = body;
      if (method === 'initialize') {
        return json(res, 200, rpcResult(id, {
          protocolVersion: '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'ticket-system-sim', version: '1.0.0' },
        }));
      }
      if (method === 'tools/list') {
        return json(res, 200, rpcResult(id, {
          tools: [
            { name: 'get_ticket', description: '读取工单当前负责人', inputSchema: { type: 'object', properties: { ticket_id: { type: 'string' } }, required: ['ticket_id'] } },
            { name: 'update_assignee', description: '变更工单负责人（业务幂等键 request_id）', inputSchema: { type: 'object', properties: { ticket_id: { type: 'string' }, new_owner: { type: 'string' }, request_id: { type: 'string' } }, required: ['ticket_id', 'new_owner', 'request_id'] } },
          ],
        }));
      }
      if (method === 'tools/call') {
        const outcome = handleToolsCall(id, params?.name, params?.arguments || {});
        if (outcome.__drop) {
          res.destroy(); // 模拟响应丢失
          return;
        }
        return json(res, 200, outcome);
      }
      if (method === 'ping') return json(res, 200, rpcResult(id, {}));
      return json(res, 200, rpcError(id, -32601, `unknown method: ${method}`));
    }

    // ---- 管理端点（演示/测试用，仅本机） ----
    if (req.url.startsWith('/admin/')) {
      if (req.method === 'GET' && req.url === '/admin/state') {
        return json(res, 200, {
          tickets: [...tickets.values()].map((t) => ({ ...t, applied: [...t.applied.keys()] })),
          mutations, fault,
        });
      }
      if (req.method === 'POST' && req.url === '/admin/fault') {
        const body = JSON.parse(raw.toString('utf8') || '{}');
        fault = body.mode || 'none';
        return json(res, 200, { fault });
      }
      // 签名外发业务事件到 XClaw（工单系统的真实行为）
      if (req.method === 'POST' && req.url === '/admin/emit') {
        const body = JSON.parse(raw.toString('utf8'));
        const event = { event_key: body.event_key, type: body.type, ticket: body.ticket };
        if (!WEBHOOK_SECRET) return json(res, 500, { error: 'PILOT_TICKET_WEBHOOK_SECRET not configured' });
        const payload = JSON.stringify(event);
        const signature = `sha256=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex')}`;
        fetch(`${XCLAW_BASE_URL}/v1/pilot/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Pilot-Signature': signature },
          body: payload,
        })
          .then(async (r) => json(res, r.status, await r.json().catch(() => ({}))))
          .catch((e) => json(res, 502, { error: e.message }));
        return;
      }
      return json(res, 404, { error: 'not found' });
    }

    if (req.method === 'GET' && req.url === '/metrics') {
      return json(res, 200, { mutations_total: mutations.length, fault });
    }
    if (req.method === 'GET' && req.url === '/healthz') {
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[ticket-system] listening on http://127.0.0.1:${PORT} (fault=${fault})`);
});
