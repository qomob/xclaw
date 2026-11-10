// Agent/MCP Gateway 路由
//
// 管理面（控制台/Agent JWT/平台 Key）：
//   /v1/gateway/clients      调用方与网关密钥
//   /v1/gateway/policies     工具级策略
//   /v1/gateway/calls        审计记录
//   /v1/gateway/approvals    高风险调用审批
//   /v1/gateway/summary      控制平面汇总
//
// 运行面（网关密钥 xg_...）：
//   /v1/gateway/tools        可见工具目录
//   /v1/gateway/call         单次工具调用（REST）
//   /v1/gateway/mcp          MCP JSON-RPC（Streamable HTTP 风格，无状态）
import { Router } from 'express';
import {
  verifyApiKeyOrAgent,
  verifyGatewayKey,
} from './auth.js';
import * as gatewayService from '../services/gatewayService.js';
import * as mcpService from '../services/mcpService.js';
import logger from '../services/loggerService.js';

const router = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateUUIDParam(paramName) {
  return (req, res, next) => {
    const val = req.params[paramName];
    if (val && !UUID_REGEX.test(val)) {
      return res.status(400).json({ success: false, error: `参数 ${paramName} 必须是有效的 UUID 格式` });
    }
    next();
  };
}

function actorOf(req) {
  return {
    ownerId: req.agentId || null,
    isAdmin: !!req.isAdmin,
  };
}

function requireActor(req, res) {
  const actor = actorOf(req);
  if (!actor.isAdmin && !actor.ownerId) {
    res.status(403).json({ success: false, error: '需要 Agent 身份或管理员权限' });
    return null;
  }
  return actor;
}

// ============================================
// 调用方
// ============================================
router.post('/v1/gateway/clients', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const { name, budget_limit, metadata, owner_id } = req.body || {};
  if (owner_id && !actor.isAdmin) {
    return res.status(403).json({ success: false, error: '只有管理员可以指定其他 owner_id' });
  }
  const ownerId = actor.isAdmin ? (owner_id || actor.ownerId || null) : actor.ownerId;

  const result = await gatewayService.createClient(
    { name, ownerId, budgetLimit: budget_limit, metadata },
    actor.ownerId
  );
  res.status(result.success ? 201 : 400).json(result);
});

router.get('/v1/gateway/clients', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const { limit, offset } = req.query;
  const result = await gatewayService.listClients({ ...actor, limit, offset });
  res.status(result.success ? 200 : 400).json(result);
});

router.post('/v1/gateway/clients/:clientId/revoke', verifyApiKeyOrAgent, validateUUIDParam('clientId'), async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const result = await gatewayService.revokeClient(req.params.clientId, actor);
  res.status(result.success ? 200 : 404).json(result);
});

// ============================================
// 策略
// ============================================
router.post('/v1/gateway/policies', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const {
    client_id,
    server_id,
    tool_pattern,
    action,
    risk_level,
    cost_per_call,
    max_calls_per_day,
    description,
  } = req.body || {};

  if (!client_id && !actor.isAdmin) {
    return res.status(403).json({ success: false, error: '只有管理员可以创建全局策略' });
  }

  if (client_id) {
    const clientResult = await gatewayService.getClient(client_id, actor);
    if (!clientResult.success) {
      return res.status(403).json(clientResult);
    }
  }

  if (server_id && !UUID_REGEX.test(server_id)) {
    return res.status(400).json({ success: false, error: 'server_id 必须是有效的 UUID' });
  }

  if (server_id) {
    const serverResult = await mcpService.getMCPServerFresh(server_id);
    if (!serverResult.success) {
      return res.status(400).json({ success: false, error: 'MCP Server not found' });
    }
  }

  const result = await gatewayService.createPolicy({
    clientId: client_id || null,
    serverId: server_id || null,
    toolPattern: tool_pattern,
    action,
    riskLevel: risk_level,
    costPerCall: cost_per_call,
    maxCallsPerDay: max_calls_per_day,
    description,
  }, actor.ownerId);

  res.status(result.success ? 201 : 400).json(result);
});

router.get('/v1/gateway/policies', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const { client_id, server_id, limit, offset } = req.query;
  const result = await gatewayService.listPolicies({
    ...actor,
    clientId: client_id || null,
    serverId: server_id || null,
    limit,
    offset,
  });
  res.status(result.success ? 200 : 400).json(result);
});

router.delete('/v1/gateway/policies/:policyId', verifyApiKeyOrAgent, validateUUIDParam('policyId'), async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const result = await gatewayService.deletePolicy(req.params.policyId, actor);
  res.status(result.success ? 200 : 404).json(result);
});

// ============================================
// 审计与审批
// ============================================
router.get('/v1/gateway/calls/export', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const { client_id, status, limit } = req.query;
  const result = await gatewayService.exportCallsCsv({
    ...actor,
    clientId: client_id || null,
    status: status || null,
    limit,
  });
  if (!result.success) {
    return res.status(400).json(result);
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="xclaw-gateway-audit.csv"');
  return res.status(200).send(result.data.csv);
});

router.get('/v1/gateway/calls', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const { client_id, status, limit, offset } = req.query;
  const result = await gatewayService.listCalls({
    ...actor,
    clientId: client_id || null,
    status: status || null,
    limit,
    offset,
  });
  res.status(result.success ? 200 : 400).json(result);
});

router.get('/v1/gateway/approvals', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const { status = 'pending', limit, offset } = req.query;
  const result = await gatewayService.listApprovals({ ...actor, status, limit, offset });
  res.status(result.success ? 200 : 400).json(result);
});

router.post('/v1/gateway/approvals/:approvalId/approve', verifyApiKeyOrAgent, validateUUIDParam('approvalId'), async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const result = await gatewayService.decideApproval(req.params.approvalId, {
    ...actor,
    approve: true,
    actorId: actor.ownerId,
    reason: req.body?.reason || null,
  });
  res.status(result.success ? 200 : 404).json(result);
});

router.post('/v1/gateway/approvals/:approvalId/reject', verifyApiKeyOrAgent, validateUUIDParam('approvalId'), async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const result = await gatewayService.decideApproval(req.params.approvalId, {
    ...actor,
    approve: false,
    actorId: actor.ownerId,
    reason: req.body?.reason || null,
  });
  res.status(result.success ? 200 : 404).json(result);
});

// ============================================
// 控制平面汇总
// ============================================
router.get('/v1/gateway/servers', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const result = await mcpService.listMCPServers({ limit: 100 });
  if (!result.success) {
    return res.status(400).json(result);
  }
  // 不返回 auth_config / auth_type 等凭据信息
  res.json({
    success: true,
    data: (result.data || []).map(s => ({
      id: s.id,
      name: s.name,
      endpoint: s.endpoint,
      description: s.description,
      status: s.status,
      capabilities: s.capabilities,
      allow_private: s.allow_private === true,
      last_health_check: s.last_health_check,
      created_at: s.created_at,
    })),
  });
});

router.get('/v1/gateway/summary', verifyApiKeyOrAgent, async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;

  const result = await gatewayService.getSummary(actor);
  res.status(result.success ? 200 : 500).json(result);
});

// ============================================
// 运行面：网关密钥
// ============================================
router.get('/v1/gateway/me', verifyGatewayKey, async (req, res) => {
  res.json({ success: true, data: req.gatewayClient });
});

router.get('/v1/gateway/tools', verifyGatewayKey, async (req, res) => {
  const result = await gatewayService.getVisibleGatewayTools(req.gatewayClient.id);
  res.status(result.success ? 200 : 400).json(result);
});

function mapCallErrorStatus(error = '') {
  const message = String(error);
  if (/budget/i.test(message)) return 402;
  if (/daily call limit/i.test(message)) return 429;
  if (/duplicate_call_in_flight/i.test(message)) return 409;
  if (/denied by policy/i.test(message)) return 403;
  if (/not active|not found/i.test(message)) return 404;
  return 400;
}

router.post('/v1/gateway/call', verifyGatewayKey, async (req, res) => {
  const { server_id, tool_name, params, arguments: args, idempotency_key, approval_id } = req.body || {};
  const toolName = tool_name || req.body?.tool;
  const callParams = params !== undefined ? params : (args || {});

  if (!server_id || !toolName) {
    return res.status(400).json({ success: false, error: 'server_id and tool_name are required' });
  }
  if (!UUID_REGEX.test(server_id)) {
    return res.status(400).json({ success: false, error: 'server_id 必须是有效的 UUID' });
  }
  if (approval_id && !UUID_REGEX.test(approval_id)) {
    return res.status(400).json({ success: false, error: 'approval_id 必须是有效的 UUID' });
  }

  const result = await gatewayService.callTool(req.gatewayClient, {
    serverId: server_id,
    toolName,
    params: callParams || {},
    idempotencyKey: idempotency_key || null,
    approvalId: approval_id || null,
  });

  if (result.success && result.data?.status === 'pending_approval') {
    return res.status(202).json(result);
  }
  if (result.success) {
    return res.status(200).json(result);
  }
  return res.status(mapCallErrorStatus(result.error)).json(result);
});

// ============================================
// MCP JSON-RPC（无状态 Streamable HTTP）
// ============================================
function rpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

router.post('/v1/gateway/mcp', verifyGatewayKey, async (req, res) => {
  const body = req.body;
  if (!body || body.jsonrpc !== '2.0' || !body.method) {
    return res.status(400).json(rpcError(body?.id, -32600, 'Invalid Request'));
  }

  const { id, method, params } = body;

  try {
    if (method === 'initialize') {
      return res.json(rpcResult(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'xclaw-gateway', version: '1.0.0' },
        instructions: 'XClaw Agent Gateway: every tool call is policy-checked, budgeted and audited.',
      }));
    }

    if (method.startsWith('notifications/')) {
      return res.status(202).end();
    }

    if (method === 'ping') {
      return res.json(rpcResult(id, {}));
    }

    if (method === 'tools/list') {
      const toolsResult = await gatewayService.getVisibleGatewayTools(req.gatewayClient.id);
      if (!toolsResult.success) {
        return res.status(500).json(rpcError(id, -32603, toolsResult.error || 'Failed to list tools'));
      }
      return res.json(rpcResult(id, {
        tools: toolsResult.data.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: {
            ...tool.annotations,
            'xclaw/server': tool.server_name,
            'xclaw/server_id': tool.server_id,
            'xclaw/original_name': tool.original_name,
          },
        })),
      }));
    }

    if (method === 'tools/call') {
      const name = params?.name;
      if (!name) {
        return res.status(400).json(rpcError(id, -32602, 'Tool name is required'));
      }

      const args = { ...(params?.arguments || {}) };
      const approvalId = args._xclaw_approval_id || params?._meta?.approval_id || null;
      delete args._xclaw_approval_id;

      const resolved = await gatewayService.resolveGatewayTool(name, req.gatewayClient.id);
      if (!resolved.success) {
        return res.json(rpcResult(id, {
          content: [{ type: 'text', text: resolved.error || 'Tool not found' }],
          isError: true,
        }));
      }

      const call = await gatewayService.callTool(req.gatewayClient, {
        serverId: resolved.data.server_id,
        toolName: resolved.data.original_name,
        params: args,
        approvalId,
      });

      if (call.success && call.data?.status === 'pending_approval') {
        return res.json(rpcResult(id, {
          content: [{
            type: 'text',
            text: `Approval required. approval_id=${call.data.approval_id}. After approval, retry with arguments._xclaw_approval_id="${call.data.approval_id}".`,
          }],
          isError: false,
          _meta: { approval_id: call.data.approval_id, call_id: call.data.call_id, status: 'pending_approval' },
        }));
      }

      if (!call.success) {
        return res.json(rpcResult(id, {
          content: [{ type: 'text', text: call.error || 'Tool call failed' }],
          isError: true,
          _meta: { call: call.data || null },
        }));
      }

      return res.json(rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(call.data.result ?? null) }],
        isError: false,
        _meta: {
          call_id: call.data.call_id,
          cost: call.data.cost,
          risk_level: call.data.risk_level,
          duration_ms: call.data.duration_ms,
        },
      }));
    }

    return res.status(404).json(rpcError(id, -32601, `Method not found: ${method}`));
  } catch (error) {
    logger.error('[Gateway] MCP handler error:', error);
    return res.status(500).json(rpcError(id, -32603, 'Internal error'));
  }
});

export default router;
