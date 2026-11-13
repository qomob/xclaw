// Agent/MCP Gateway — 控制平面核心服务
//
// 把"Agent 调用外部工具"变成可审计、可限额、可审批的动作：
//   1. 调用方身份与平台 API Key 分离（xg_ 前缀的网关密钥，仅存哈希）
//   2. 工具级策略 allow / deny / approve（按调用方 + MCP Server + 工具名收窄）
//   3. 每次调用落审计记录，参数脱敏，结果按需截断
//   4. 预算与每日调用上限，超限即拒绝
//   5. 高风险工具进入人工审批队列，批准后由调用方带 approval_id 重试
import crypto from 'crypto';
import { getPostgres } from '../core/dependencies.js';
import { formatResponse } from '../core/utils.js';
import logger from './loggerService.js';
import eventBus from './eventBus.js';
import * as mcpService from './mcpService.js';

const KEY_PREFIX = 'xg_';
const RESULT_INLINE_LIMIT = 8000;
const PARAM_STRING_LIMIT = 2000;

let _tablesInitialized = false;
let _toolsCache = { at: 0, data: null };

export function __resetForTesting() {
  _tablesInitialized = false;
  _toolsCache = { at: 0, data: null };
}

async function ensureTables() {
  if (_tablesInitialized) return;
  const pg = getPostgres();
  await pg.query(`
    CREATE TABLE IF NOT EXISTS gateway_clients (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      owner_id UUID,
      key_hash VARCHAR(64) NOT NULL,
      key_prefix VARCHAR(24) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      budget_limit DECIMAL(16, 4) NOT NULL DEFAULT 0,
      budget_used DECIMAL(16, 4) NOT NULL DEFAULT 0,
      metadata JSONB NOT NULL DEFAULT '{}',
      last_seen_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_gateway_clients_key_hash ON gateway_clients(key_hash);
    CREATE INDEX IF NOT EXISTS idx_gateway_clients_owner ON gateway_clients(owner_id);

    CREATE TABLE IF NOT EXISTS gateway_policies (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_id UUID REFERENCES gateway_clients(id) ON DELETE CASCADE,
      server_id UUID,
      tool_pattern VARCHAR(255) NOT NULL DEFAULT '*',
      action VARCHAR(20) NOT NULL DEFAULT 'allow',
      risk_level VARCHAR(20) NOT NULL DEFAULT 'low',
      cost_per_call DECIMAL(16, 4) NOT NULL DEFAULT 0,
      max_calls_per_day INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      created_by UUID,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_policies_client ON gateway_policies(client_id);
    CREATE INDEX IF NOT EXISTS idx_gateway_policies_server ON gateway_policies(server_id);
    CREATE INDEX IF NOT EXISTS idx_gateway_policies_created ON gateway_policies(created_at DESC);

    CREATE TABLE IF NOT EXISTS gateway_calls (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_id UUID NOT NULL REFERENCES gateway_clients(id) ON DELETE CASCADE,
      server_id UUID,
      tool_name VARCHAR(255) NOT NULL,
      decision VARCHAR(20) NOT NULL DEFAULT 'allow',
      reason VARCHAR(255),
      risk_level VARCHAR(20) NOT NULL DEFAULT 'low',
      status VARCHAR(20) NOT NULL DEFAULT 'running',
      params_redacted JSONB NOT NULL DEFAULT '{}',
      result_summary JSONB,
      duration_ms INTEGER,
      cost DECIMAL(16, 4) NOT NULL DEFAULT 0,
      idempotency_key VARCHAR(255),
      approval_id UUID,
      created_at TIMESTAMP DEFAULT NOW(),
      completed_at TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_calls_client_created ON gateway_calls(client_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_calls_created ON gateway_calls(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_calls_status ON gateway_calls(status);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_gateway_calls_idempotency
      ON gateway_calls(client_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS gateway_approvals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      call_id UUID REFERENCES gateway_calls(id) ON DELETE CASCADE,
      client_id UUID NOT NULL REFERENCES gateway_clients(id) ON DELETE CASCADE,
      server_id UUID,
      tool_name VARCHAR(255) NOT NULL,
      params_redacted JSONB NOT NULL DEFAULT '{}',
      -- 014 审批加固：有效期 / 参数绑定哈希 / 执行领取时间（与 014_gateway_approval_hardening.sql 保持同构）
      expires_at TIMESTAMPTZ,
      params_hash VARCHAR(64),
      claimed_at TIMESTAMPTZ,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      requested_at TIMESTAMP DEFAULT NOW(),
      decided_at TIMESTAMP,
      decided_by UUID,
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_approvals_status ON gateway_approvals(status, requested_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_approvals_client ON gateway_approvals(client_id, requested_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_approvals_expiry
      ON gateway_approvals(status, expires_at) WHERE expires_at IS NOT NULL;
  `);
  _tablesInitialized = true;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ============================================
// 审批加固（014）：有效期 / 参数绑定 / 并发领取
// ============================================

// 审批有效期（毫秒）。默认 1 小时；GATEWAY_APPROVAL_TTL_SECONDS 显式设置时生效，0 表示不设有效期。
function approvalTtlMs() {
  const raw = Number(process.env.GATEWAY_APPROVAL_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw < 0) return 3600 * 1000;
  return Math.min(raw, 604800) * 1000; // 上限 7 天
}

// 规范化 JSON：键递归排序后序列化，保证同一参数集合哈希稳定
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, key) => {
      acc[key] = canonicalize(value[key]);
      return acc;
    }, {});
  }
  return value;
}

// 参数绑定哈希：对脱敏后参数做规范化 sha256。
// 用脱敏形式是为了不在库里留低熵秘密的暴力破解预言机；非秘密业务字段（目标、参数值）完整参与绑定。
function canonicalParamsHash(params) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(params ?? {}))).digest('hex');
}

function publicClient(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    owner_id: row.owner_id,
    key_prefix: row.key_prefix,
    status: row.status,
    budget_limit: num(row.budget_limit),
    budget_used: num(row.budget_used),
    metadata: row.metadata || {},
    last_seen_at: row.last_seen_at,
    created_at: row.created_at,
  };
}

// ============================================
// 密钥
// ============================================
export function hashGatewayKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function generateGatewayKey() {
  return `${KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

// ============================================
// 调用方（Gateway Client）
// ============================================
export async function createClient({ name, ownerId = null, budgetLimit = 0, metadata = {} } = {}, _createdBy = null) {
  try {
    await ensureTables();
    if (!name || !String(name).trim()) {
      return formatResponse(false, null, 'name is required');
    }
    const limit = num(budgetLimit);
    if (limit < 0) {
      return formatResponse(false, null, 'budget_limit must be >= 0');
    }

    const rawKey = generateGatewayKey();
    const pg = getPostgres();
    const { rows } = await pg.query(
      `INSERT INTO gateway_clients (name, owner_id, key_hash, key_prefix, budget_limit, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [String(name).trim(), ownerId || null, hashGatewayKey(rawKey), rawKey.slice(0, 12), limit, JSON.stringify(metadata || {})]
    );

    eventBus.emit('gateway.client.created', {
      client_id: rows[0].id,
      name: rows[0].name,
      owner_id: rows[0].owner_id,
    }, { sourceId: ownerId || null });

    return formatResponse(true, {
      client: publicClient(rows[0]),
      key: rawKey,
      warning: '网关密钥只返回一次，请立即保存；服务端仅存 SHA-256 哈希。',
    });
  } catch (error) {
    logger.error('[Gateway] createClient error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function listClients({ ownerId = null, isAdmin = false, limit = 50, offset = 0 } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

    const conditions = [];
    const values = [];
    if (!isAdmin) {
      if (!ownerId) return formatResponse(true, []);
      values.push(ownerId);
      conditions.push(`owner_id = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    values.push(cappedLimit, safeOffset);

    const { rows } = await pg.query(
      `SELECT id, name, owner_id, key_prefix, status, budget_limit, budget_used, metadata, last_seen_at, created_at
       FROM gateway_clients ${where}
       ORDER BY created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return formatResponse(true, rows.map(publicClient));
  } catch (error) {
    logger.error('[Gateway] listClients error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function getClient(clientId, { ownerId = null, isAdmin = false } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const { rows } = await pg.query(
      `SELECT id, name, owner_id, key_prefix, status, budget_limit, budget_used, metadata, last_seen_at, created_at
       FROM gateway_clients WHERE id = $1`,
      [clientId]
    );
    if (rows.length === 0) return formatResponse(false, null, 'Gateway client not found');
    if (!isAdmin && rows[0].owner_id !== ownerId) {
      return formatResponse(false, null, '无权访问该网关客户端');
    }
    return formatResponse(true, publicClient(rows[0]));
  } catch (error) {
    logger.error('[Gateway] getClient error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function revokeClient(clientId, { ownerId = null, isAdmin = false } = {}) {  try {
    await ensureTables();
    const pg = getPostgres();
    const values = [clientId];
    let ownership = '';
    if (!isAdmin) {
      if (!ownerId) return formatResponse(false, null, '无权操作该网关客户端');
      values.push(ownerId);
      ownership = ` AND owner_id = $${values.length}`;
    }

    const { rows } = await pg.query(
      `UPDATE gateway_clients SET status = 'revoked', updated_at = NOW()
       WHERE id = $1${ownership} AND status <> 'revoked'
       RETURNING id, name, status`,
      values
    );

    if (rows.length === 0) {
      return formatResponse(false, null, 'Gateway client not found');
    }
    return formatResponse(true, rows[0]);
  } catch (error) {
    logger.error('[Gateway] revokeClient error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function authenticateKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  await ensureTables();
  const pg = getPostgres();
  const { rows } = await pg.query(
    `UPDATE gateway_clients
     SET last_seen_at = NOW()
     WHERE key_hash = $1 AND status = 'active'
     RETURNING id, name, owner_id, key_prefix, status, budget_limit, budget_used, metadata`,
    [hashGatewayKey(rawKey)]
  );
  return rows.length ? publicClient(rows[0]) : null;
}

// ============================================
// 策略
// ============================================
export function classifyRisk(toolName = '', description = '') {
  const text = `${toolName} ${description}`;
  if (/(delete|drop|truncate|destroy|remove|revoke|transfer|pay|purchase|order|send|publish|deploy|exec|execute|shell|run\b|write|update|create|insert|modify|grant|permission|admin)/i.test(text)) {
    return 'high';
  }
  if (/(read|get|list|search|query|fetch|describe|lookup|inspect|status|health|ping)/i.test(text)) {
    return 'low';
  }
  return 'medium';
}

const SECRET_KEY = /(token|secret|password|passwd|authorization|api[_-]?key|apikey|cookie|credential|private[_-]?key)/i;

export function redactParams(value, depth = 0) {
  if (depth > 6) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map(v => redactParams(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redactParams(val, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > PARAM_STRING_LIMIT) {
    return `${value.slice(0, PARAM_STRING_LIMIT)}…[TRUNCATED]`;
  }
  return value;
}

function packResult(result) {
  try {
    const json = JSON.stringify(result ?? null);
    if (json.length <= RESULT_INLINE_LIMIT) {
      return { full: result ?? null };
    }
    return { truncated: true, preview: json.slice(0, 2000) };
  } catch (_error) {
    return { truncated: true, preview: '[UNSERIALIZABLE_RESULT]' };
  }
}

export function normalizeAction(action) {
  return ['allow', 'deny', 'approve'].includes(action) ? action : 'allow';
}

export function normalizeRisk(risk) {
  return ['low', 'medium', 'high'].includes(risk) ? risk : 'low';
}

export async function createPolicy({
  clientId = null,
  serverId = null,
  toolPattern = '*',
  action = 'allow',
  riskLevel = 'low',
  costPerCall = 0,
  maxCallsPerDay = 0,
  description = null,
} = {}, createdBy = null) {
  try {
    await ensureTables();
    const cost = num(costPerCall);
    const daily = parseInt(maxCallsPerDay, 10) || 0;
    if (cost < 0 || daily < 0) {
      return formatResponse(false, null, 'cost_per_call and max_calls_per_day must be >= 0');
    }

    const pg = getPostgres();
    const { rows } = await pg.query(
      `INSERT INTO gateway_policies
         (client_id, server_id, tool_pattern, action, risk_level, cost_per_call, max_calls_per_day, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        clientId || null,
        serverId || null,
        toolPattern || '*',
        normalizeAction(action),
        normalizeRisk(riskLevel),
        cost,
        daily,
        description || null,
        createdBy || null,
      ]
    );

    return formatResponse(true, rows[0]);
  } catch (error) {
    logger.error('[Gateway] createPolicy error:', error);
    return formatResponse(false, null, error.message);
  }
}

export function selectPolicy(policies, serverId, toolName) {
  const matches = (policies || []).filter(p => {
    if (p.client_id && !p._clientMatch) return false;
    if (p.server_id && p.server_id !== serverId) return false;
    if (!p.tool_pattern || p.tool_pattern === '*') return true;
    try {
      // 只允许 * 通配，其余字符按字面量匹配，避免用户输入正则
      const pattern = String(p.tool_pattern).split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      return new RegExp(`^${pattern}$`).test(toolName);
    } catch (_error) {
      return false;
    }
  });

  const scored = matches.map(p => {
    let score = 0;
    if (p.client_id) score += 4;
    if (p.server_id) score += 2;
    if (p.tool_pattern && p.tool_pattern !== '*') score += 2;
    return { ...p, _score: score };
  }).sort((a, b) => {
    if (b._score !== a._score) return b._score - a._score;
    return (a.action === 'deny' ? 0 : 1) - (b.action === 'deny' ? 0 : 1);
  });

  // deny 优先：任何命中 deny 的策略都压过 allow/approve，
  // 避免宽泛 allow 意外放行被明确禁止的工具。
  const deny = scored.find(p => p.action === 'deny');
  const selected = deny || scored[0];

  if (!selected) {
    return {
      action: process.env.GATEWAY_DEFAULT_ACTION === 'deny' ? 'deny' : 'allow',
      risk_level: classifyRisk(toolName),
      cost_per_call: 0,
      max_calls_per_day: 0,
      policy_id: null,
    };
  }

  const p = selected;
  return {
    action: normalizeAction(p.action),
    risk_level: normalizeRisk(p.risk_level || classifyRisk(toolName)),
    cost_per_call: num(p.cost_per_call),
    max_calls_per_day: parseInt(p.max_calls_per_day, 10) || 0,
    policy_id: p.id,
    description: p.description,
  };
}

async function fetchPoliciesForClient(clientId) {
  const pg = getPostgres();
  const { rows } = await pg.query(
    `SELECT * FROM gateway_policies
     WHERE client_id = $1 OR client_id IS NULL
     ORDER BY created_at DESC`,
    [clientId]
  );
  return rows;
}

export async function evaluatePolicy(clientId, serverId, toolName) {
  try {
    await ensureTables();
    const policies = await fetchPoliciesForClient(clientId);
    const normalized = policies.map(p => ({ ...p, _clientMatch: true }));
    return selectPolicy(normalized, serverId, toolName);
  } catch (error) {
    logger.error('[Gateway] evaluatePolicy error:', error);
    // fail-closed：策略读取失败时不放行
    return {
      action: 'deny',
      risk_level: 'high',
      cost_per_call: 0,
      max_calls_per_day: 0,
      policy_id: null,
      error: error.message,
    };
  }
}

export async function listPolicies({ clientId = null, serverId = null, ownerId = null, isAdmin = false, limit = 100, offset = 0 } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const conditions = [];
    const values = [];

    if (clientId) {
      values.push(clientId);
      conditions.push(`p.client_id = $${values.length}`);
    }
    if (serverId) {
      values.push(serverId);
      conditions.push(`p.server_id = $${values.length}`);
    }
    if (!isAdmin) {
      if (!ownerId) return formatResponse(true, []);
      values.push(ownerId);
      conditions.push(`(p.client_id IS NULL OR p.client_id IN (SELECT id FROM gateway_clients WHERE owner_id = $${values.length}))`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 200);
    const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);
    values.push(cappedLimit, safeOffset);

    const { rows } = await pg.query(
      `SELECT p.*, c.name AS client_name
       FROM gateway_policies p
       LEFT JOIN gateway_clients c ON p.client_id = c.id
       ${where}
       ORDER BY p.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );
    return formatResponse(true, rows);
  } catch (error) {
    logger.error('[Gateway] listPolicies error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function deletePolicy(policyId, { ownerId = null, isAdmin = false } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const { rows } = await pg.query(
      `SELECT p.*, c.owner_id FROM gateway_policies p
       LEFT JOIN gateway_clients c ON p.client_id = c.id
       WHERE p.id = $1`,
      [policyId]
    );
    if (rows.length === 0) return formatResponse(false, null, 'Policy not found');

    const policy = rows[0];
    if (!isAdmin && policy.client_id && policy.owner_id !== ownerId) {
      return formatResponse(false, null, '无权删除该策略');
    }
    if (!isAdmin && !policy.client_id) {
      return formatResponse(false, null, '只有管理员可以删除全局策略');
    }

    await pg.query('DELETE FROM gateway_policies WHERE id = $1', [policyId]);
    return formatResponse(true, { deleted: true, id: policyId });
  } catch (error) {
    logger.error('[Gateway] deletePolicy error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 预算与限额
// ============================================
async function reserveBudget(clientId, cost) {
  if (!cost || cost <= 0) return { ok: true };
  const pg = getPostgres();
  const { rows } = await pg.query(
    `UPDATE gateway_clients
     SET budget_used = budget_used + $2, updated_at = NOW()
     WHERE id = $1 AND (budget_limit = 0 OR budget_used + $2 <= budget_limit)
     RETURNING budget_limit, budget_used`,
    [clientId, cost]
  );
  if (rows.length === 0) return { ok: false, reason: 'budget_exceeded' };
  return { ok: true, budget_limit: num(rows[0].budget_limit), budget_used: num(rows[0].budget_used) };
}

async function refundBudget(clientId, cost) {
  if (!cost || cost <= 0) return;
  try {
    const pg = getPostgres();
    await pg.query(
      'UPDATE gateway_clients SET budget_used = GREATEST(0, budget_used - $2), updated_at = NOW() WHERE id = $1',
      [clientId, cost]
    );
  } catch (error) {
    logger.warn('[Gateway] refundBudget failed', { error: error.message, clientId, cost });
  }
}

async function countCallsToday(clientId) {
  const pg = getPostgres();
  const { rows } = await pg.query(
    `SELECT COUNT(*)::int AS count FROM gateway_calls
     WHERE client_id = $1 AND created_at >= CURRENT_DATE`,
    [clientId]
  );
  return parseInt(rows[0]?.count, 10) || 0;
}

// ============================================
// 调用
// ============================================
async function insertDeniedCall({ client, serverId, toolName, params, riskLevel, reason, idempotencyKey, cost = 0, existingCallId = null }) {
  const pg = getPostgres();
  if (existingCallId) {
    const { rows } = await pg.query(
      `UPDATE gateway_calls
       SET status = 'denied', decision = 'deny', reason = $2, completed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [existingCallId, reason]
    );
    return rows[0];
  }
  const { rows } = await pg.query(
    `INSERT INTO gateway_calls
       (client_id, server_id, tool_name, decision, reason, risk_level, status, params_redacted, cost, idempotency_key, completed_at)
     VALUES ($1, $2, $3, 'deny', $4, $5, 'denied', $6, $7, $8, NOW())
     RETURNING *`,
    [
      client.id,
      serverId || null,
      toolName,
      reason,
      riskLevel || 'low',
      JSON.stringify(redactParams(params || {})),
      cost,
      idempotencyKey || null,
    ]
  );
  return rows[0];
}

function cachedResponse(row) {
  const summary = row.result_summary || {};
  const base = {
    call_id: row.id,
    status: row.status,
    decision: row.decision,
    risk_level: row.risk_level,
    cost: num(row.cost),
    cached: true,
  };
  if (row.status === 'success') {
    return {
      success: true,
      data: {
        ...base,
        result: Object.prototype.hasOwnProperty.call(summary, 'full') ? summary.full : summary.preview,
        truncated: !!summary.truncated,
      },
    };
  }
  return {
    success: false,
    error: row.status === 'denied' ? (row.reason || 'denied') : 'previous_call_failed',
    data: base,
  };
}

export async function callTool(client, { serverId, toolName, params = {}, idempotencyKey = null, approvalId = null } = {}) {
  try {
    await ensureTables();
    if (!client || !client.id) return formatResponse(false, null, 'Gateway client required');
    if (!serverId || !toolName) return formatResponse(false, null, 'server_id and tool_name are required');

    const pg = getPostgres();

    // 1. 幂等：重复请求直接返回已有结果
    if (idempotencyKey) {
      const { rows } = await pg.query(
        'SELECT * FROM gateway_calls WHERE client_id = $1 AND idempotency_key = $2',
        [client.id, idempotencyKey]
      );
      if (rows.length) {
        const existing = rows[0];
        if (['success', 'error', 'denied'].includes(existing.status)) {
          return cachedResponse(existing);
        }
        if (existing.status === 'running') {
          return formatResponse(false, null, 'duplicate_call_in_flight');
        }
        // pending：必须带已批准的 approval_id 才能继续
        if (existing.status === 'pending' && !approvalId) {
          return {
            success: true,
            data: {
              call_id: existing.id,
              status: 'pending_approval',
              approval_id: existing.approval_id,
              decision: existing.decision,
              risk_level: existing.risk_level,
              cached: true,
            },
          };
        }
        // approved：审批已通过，等待调用方带 approval_id 重试
        if (existing.status === 'approved' && !approvalId) {
          return {
            success: true,
            data: {
              call_id: existing.id,
              status: 'approved',
              approval_id: existing.approval_id,
              decision: existing.decision,
              risk_level: existing.risk_level,
              cached: true,
            },
          };
        }
      }
    }

    // 2. 读取 Server（必须绕过缓存，拿到 auth_config）
    const serverResult = await mcpService.getMCPServerFresh(serverId);
    if (!serverResult.success) return formatResponse(false, null, 'MCP Server not found');
    const server = serverResult.data;
    if (server.status !== 'active') return formatResponse(false, null, 'MCP Server is not active');

    // 3. 审批令牌校验（状态 → 有效期 → 参数/目标绑定 → 工具匹配）
    let approval = null;
    if (approvalId) {
      const { rows } = await pg.query(
        'SELECT * FROM gateway_approvals WHERE id = $1 AND client_id = $2',
        [approvalId, client.id]
      );
      if (rows.length === 0) return formatResponse(false, null, 'Approval not found');
      approval = rows[0];
      if (approval.status !== 'approved') {
        return formatResponse(false, null, `Approval is ${approval.status}`);
      }
      if (approval.expires_at && new Date(approval.expires_at).getTime() <= Date.now()) {
        await pg.query(
          `UPDATE gateway_approvals SET status = 'expired'
           WHERE id = $1 AND status = 'approved'`,
          [approval.id]
        );
        await pg.query(
          `UPDATE gateway_calls SET status = 'denied', decision = 'deny', reason = 'approval_expired', completed_at = NOW()
           WHERE id = $1 AND status IN ('approved', 'pending')`,
          [approval.call_id]
        );
        return formatResponse(false, null, 'Approval expired');
      }
      // 批准后替换目标或参数必须失败：重试参数的绑定哈希与批准时不一致即拒绝
      // （旧行 params_hash 为 NULL 时不绑定，保持历史审批可回放）
      if (approval.params_hash) {
        const submitted = canonicalParamsHash(redactParams(params || {}));
        if (submitted !== approval.params_hash) {
          eventBus.emit('gateway.approval.params_mismatch', {
            approval_id: approval.id,
            call_id: approval.call_id,
            client_id: client.id,
            tool_name: toolName,
          }, { sourceId: client.owner_id || null });
          return formatResponse(false, null, 'Approval params mismatch');
        }
      }
      if (String(approval.server_id) !== String(serverId) || approval.tool_name !== toolName) {
        return formatResponse(false, null, 'Approval does not match this tool call');
      }
    }

    // 4. 策略决策（deny 优先，即使已有审批也不放行后来新增的 deny）
    const policy = await evaluatePolicy(client.id, serverId, toolName);
    if (policy.action === 'deny') {
      const row = await insertDeniedCall({
        client,
        serverId,
        toolName,
        params,
        riskLevel: policy.risk_level,
        reason: policy.policy_id ? 'policy_denied' : 'default_deny',
        idempotencyKey,
        existingCallId: approval?.call_id || null,
      });
      return {
        success: false,
        error: 'Tool call denied by policy',
        data: { call_id: row.id, decision: 'deny', risk_level: policy.risk_level },
      };
    }

    // 5. 每日上限（按调用方统计，避免策略切换绕过）
    if (policy.max_calls_per_day > 0) {
      const count = await countCallsToday(client.id);
      if (count >= policy.max_calls_per_day) {
        const row = await insertDeniedCall({
          client,
          serverId,
          toolName,
          params,
          riskLevel: policy.risk_level,
          reason: 'daily_limit_exceeded',
          idempotencyKey,
          existingCallId: approval?.call_id || null,
        });
        return {
          success: false,
          error: `Daily call limit exceeded (${policy.max_calls_per_day})`,
          data: { call_id: row.id, decision: 'deny', risk_level: policy.risk_level },
        };
      }
    }

    // 6. 需要审批：落 pending 调用 + 审批单，等管理员批准后由调用方重试
    if (policy.action === 'approve' && !approval) {
      const redacted = redactParams(params || {});
      const callInsert = await pg.query(
        `INSERT INTO gateway_calls
           (client_id, server_id, tool_name, decision, reason, risk_level, status, params_redacted, cost, idempotency_key)
         VALUES ($1, $2, $3, 'approve', 'approval_required', $4, 'pending', $5, 0, $6)
         RETURNING *`,
        [client.id, serverId, toolName, policy.risk_level, JSON.stringify(redacted), idempotencyKey || null]
      );
      const call = callInsert.rows[0];
      const ttlMs = approvalTtlMs();
      const approvalInsert = await pg.query(
        `INSERT INTO gateway_approvals
           (call_id, client_id, server_id, tool_name, params_redacted, params_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          call.id,
          client.id,
          serverId,
          toolName,
          JSON.stringify(redacted),
          canonicalParamsHash(redacted),
          ttlMs > 0 ? new Date(Date.now() + ttlMs) : null,
        ]
      );
      const approvalRow = approvalInsert.rows[0];
      await pg.query('UPDATE gateway_calls SET approval_id = $1 WHERE id = $2', [approvalRow.id, call.id]);

      eventBus.emit('gateway.call.approval_required', {
        call_id: call.id,
        approval_id: approvalRow.id,
        client_id: client.id,
        tool_name: toolName,
        risk_level: policy.risk_level,
      }, { sourceId: client.owner_id || null });

      return {
        success: true,
        data: {
          call_id: call.id,
          status: 'pending_approval',
          approval_id: approvalRow.id,
          decision: 'approve',
          risk_level: policy.risk_level,
          expires_at: approvalRow.expires_at,
          retry_with: { approval_id: approvalRow.id },
        },
      };
    }

    // 7. 预算预扣（失败即拒绝）
    const cost = policy.cost_per_call || 0;
    const budget = await reserveBudget(client.id, cost);
    if (!budget.ok) {
      const row = await insertDeniedCall({
        client,
        serverId,
        toolName,
        params,
        riskLevel: policy.risk_level,
        reason: 'budget_exceeded',
        idempotencyKey,
        cost: 0,
        existingCallId: approval?.call_id || null,
      });
      return {
        success: false,
        error: 'Gateway budget exceeded',
        data: { call_id: row.id, decision: 'deny', risk_level: policy.risk_level },
      };
    }

    // 8. 执行
    const startedAt = Date.now();
    let callId;
    if (approval) {
      // 8a. 原子领取审批：并发重放同一 approval_id 只放行一个执行（成功置 used，失败退回 approved 供重试）
      const claimed = await pg.query(
        `UPDATE gateway_approvals
         SET status = 'executing', claimed_at = NOW()
         WHERE id = $1 AND client_id = $2 AND status = 'approved'
           AND (expires_at IS NULL OR expires_at > NOW())
         RETURNING id`,
        [approval.id, client.id]
      );
      if (claimed.rows.length === 0) {
        return formatResponse(false, null, 'Approval already claimed, used or expired');
      }
      callId = approval.call_id;
      await pg.query(
        `UPDATE gateway_calls
         SET status = 'running', decision = 'approved', approval_id = $2, cost = $3,
             params_redacted = $4, risk_level = $5
         WHERE id = $1`,
        [callId, approval.id, cost, JSON.stringify(redactParams(params || {})), policy.risk_level]
      );
    } else {
      const inserted = await pg.query(
        `INSERT INTO gateway_calls
           (client_id, server_id, tool_name, decision, reason, risk_level, status, params_redacted, cost, idempotency_key)
         VALUES ($1, $2, $3, 'allow', $4, $5, 'running', $6, $7, $8)
         RETURNING id`,
        [
          client.id,
          serverId,
          toolName,
          policy.policy_id ? 'policy_allowed' : 'default_allow',
          policy.risk_level,
          JSON.stringify(redactParams(params || {})),
          cost,
          idempotencyKey || null,
        ]
      );
      callId = inserted.rows[0].id;
    }

    const result = await mcpService.invokeMCPServer(server, toolName, params, client.owner_id || null)
      .catch((error) => {
        logger.error('[Gateway] invokeMCPServer threw:', error);
        return { success: false, error: error.message };
      });
    const durationMs = Date.now() - startedAt;

    if (result.success) {
      const packed = packResult(result.data?.result ?? null);
      await pg.query(
        `UPDATE gateway_calls
         SET status = 'success', result_summary = $2, duration_ms = $3, completed_at = NOW()
         WHERE id = $1`,
        [callId, JSON.stringify(packed), durationMs]
      );

      // 审批单一次性使用：执行成功后从 executing 置 used，防止同一 approval_id 被重放
      if (approval) {
        await pg.query(
          `UPDATE gateway_approvals SET status = 'used', decided_at = COALESCE(decided_at, NOW())
           WHERE id = $1 AND status = 'executing'`,
          [approval.id]
        );
      }

      eventBus.emit('gateway.call.completed', {
        call_id: callId,
        client_id: client.id,
        server_id: serverId,
        tool_name: toolName,
        status: 'success',
        risk_level: policy.risk_level,
        cost,
        duration_ms: durationMs,
      }, { sourceId: client.owner_id || null });

      return {
        success: true,
        data: {
          call_id: callId,
          status: 'success',
          decision: approval ? 'approved' : 'allow',
          risk_level: policy.risk_level,
          cost,
          duration_ms: durationMs,
          result: result.data?.result,
        },
      };
    }

    // 失败：退回预扣预算，释放审批领取（同一 approval_id 可重试），保留审计
    await refundBudget(client.id, cost);
    if (approval) {
      await pg.query(
        `UPDATE gateway_approvals SET status = 'approved', claimed_at = NULL
         WHERE id = $1 AND status = 'executing'`,
        [approval.id]
      );
    }
    await pg.query(
      `UPDATE gateway_calls
       SET status = 'error', result_summary = $2, duration_ms = $3, completed_at = NOW()
       WHERE id = $1`,
      [callId, JSON.stringify(packResult({ error: result.error || 'Tool invocation failed' })), durationMs]
    );

    eventBus.emit('gateway.call.completed', {
      call_id: callId,
      client_id: client.id,
      server_id: serverId,
      tool_name: toolName,
      status: 'error',
      risk_level: policy.risk_level,
      cost: 0,
      duration_ms: durationMs,
    }, { sourceId: client.owner_id || null });

    return {
      success: false,
      error: result.error || 'Tool invocation failed',
      data: {
        call_id: callId,
        status: 'error',
        decision: approval ? 'approved' : 'allow',
        risk_level: policy.risk_level,
        cost: 0,
        duration_ms: durationMs,
      },
    };
  } catch (error) {
    logger.error('[Gateway] callTool error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 审计 / 审批
// ============================================
export async function listCalls({ clientId = null, status = null, ownerId = null, isAdmin = false, limit = 50, offset = 0 } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const conditions = [];
    const values = [];

    if (clientId) {
      values.push(clientId);
      conditions.push(`c.client_id = $${values.length}`);
    }
    if (status) {
      values.push(status);
      conditions.push(`c.status = $${values.length}`);
    }
    if (!isAdmin) {
      if (!ownerId) return formatResponse(true, []);
      values.push(ownerId);
      conditions.push(`g.owner_id = $${values.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);
    values.push(cappedLimit, safeOffset);

    const { rows } = await pg.query(
      `SELECT c.*, g.name AS client_name, g.owner_id
       FROM gateway_calls c
       JOIN gateway_clients g ON c.client_id = g.id
       ${where}
       ORDER BY c.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );
    return formatResponse(true, rows);
  } catch (error) {
    logger.error('[Gateway] listCalls error:', error);
    return formatResponse(false, null, error.message);
  }
}

function csvEscape(value) {
  let text = value === null || value === undefined ? '' : String(value);
  // 防止 Excel/Sheets 把单元格当公式执行（CSV injection）
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * 审计导出：企业合规/等保取证的最小闭环。
 * 只导出元数据与脱敏参数，不导出工具结果正文。
 */
export async function exportCallsCsv({ clientId = null, status = null, ownerId = null, isAdmin = false, limit = 10000 } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const conditions = [];
    const values = [];

    if (clientId) {
      values.push(clientId);
      conditions.push(`c.client_id = $${values.length}`);
    }
    if (status) {
      values.push(status);
      conditions.push(`c.status = $${values.length}`);
    }
    if (!isAdmin) {
      if (!ownerId) {
        return formatResponse(true, { csv: 'created_at,client_name,tool_name,decision,status,risk_level,cost,duration_ms,params\n', count: 0 });
      }
      values.push(ownerId);
      conditions.push(`g.owner_id = $${values.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 10000, 1), 50000);
    values.push(cappedLimit);

    const { rows } = await pg.query(
      `SELECT c.created_at, g.name AS client_name, c.server_id, c.tool_name,
              c.decision, c.status, c.risk_level, c.cost, c.duration_ms, c.params_redacted
       FROM gateway_calls c
       JOIN gateway_clients g ON c.client_id = g.id
       ${where}
       ORDER BY c.created_at DESC
       LIMIT $${values.length}`,
      values
    );

    const header = [
      'created_at', 'client_name', 'server_id', 'tool_name', 'decision',
      'status', 'risk_level', 'cost', 'duration_ms', 'params_redacted',
    ];
    const lines = rows.map(row => [
      row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      row.client_name,
      row.server_id,
      row.tool_name,
      row.decision,
      row.status,
      row.risk_level,
      num(row.cost),
      row.duration_ms,
      JSON.stringify(row.params_redacted || {}),
    ].map(csvEscape).join(','));

    return formatResponse(true, {
      csv: `${header.map(csvEscape).join(',')}\n${lines.join('\n')}${lines.length ? '\n' : ''}`,
      count: rows.length,
    });
  } catch (error) {
    logger.error('[Gateway] exportCallsCsv error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function listApprovals({ status = 'pending', ownerId = null, isAdmin = false, limit = 50, offset = 0 } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const conditions = [];
    const values = [];

    if (status) {
      values.push(status);
      conditions.push(`a.status = $${values.length}`);
    }
    if (!isAdmin) {
      if (!ownerId) return formatResponse(true, []);
      values.push(ownerId);
      conditions.push(`g.owner_id = $${values.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);
    values.push(cappedLimit, safeOffset);

    const { rows } = await pg.query(
      `SELECT a.*, g.name AS client_name, g.owner_id
       FROM gateway_approvals a
       JOIN gateway_clients g ON a.client_id = g.id
       ${where}
       ORDER BY a.requested_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );
    return formatResponse(true, rows);
  } catch (error) {
    logger.error('[Gateway] listApprovals error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function decideApproval(approvalId, { approve, actorId = null, reason = null, ownerId = null, isAdmin = false } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const { rows } = await pg.query(
      `SELECT a.*, g.owner_id FROM gateway_approvals a
       JOIN gateway_clients g ON a.client_id = g.id
       WHERE a.id = $1`,
      [approvalId]
    );
    if (rows.length === 0) return formatResponse(false, null, 'Approval not found');

    const approval = rows[0];
    if (!isAdmin && approval.owner_id !== ownerId) {
      return formatResponse(false, null, '无权审批该请求');
    }
    if (approval.status !== 'pending') {
      return formatResponse(false, null, `Approval already ${approval.status}`);
    }

    // 有效期：过期审批不许再批（deliberately fail-closed；历史行 expires_at 为 NULL 不受影响）
    if (approval.expires_at && new Date(approval.expires_at).getTime() <= Date.now()) {
      const expired = await pg.query(
        `UPDATE gateway_approvals
         SET status = 'expired', decided_at = NOW(), reason = COALESCE(reason, 'approval_expired')
         WHERE id = $1 AND status = 'pending'
         RETURNING *`,
        [approvalId]
      );
      if (expired.rows.length > 0) {
        await pg.query(
          `UPDATE gateway_calls
           SET status = 'denied', decision = 'deny', reason = 'approval_expired', completed_at = NOW()
           WHERE id = $1 AND status = 'pending'`,
          [approval.call_id]
        );
        eventBus.emit('gateway.approval.decided', {
          approval_id: approvalId,
          call_id: approval.call_id,
          client_id: approval.client_id,
          tool_name: approval.tool_name,
          status: 'expired',
          decided_by: actorId || null,
        }, { sourceId: actorId || null });
        return formatResponse(false, null, 'Approval expired');
      }
    }

    const status = approve ? 'approved' : 'rejected';
    const updated = await pg.query(
      `UPDATE gateway_approvals
       SET status = $1, decided_at = NOW(), decided_by = $2, reason = $3
       WHERE id = $4 AND status = 'pending'
       RETURNING *`,
      [status, actorId || null, reason || null, approvalId]
    );
    if (updated.rows.length === 0) {
      return formatResponse(false, null, 'Approval already decided');
    }

    await pg.query(
      `UPDATE gateway_calls
       SET status = $2, decision = $3, reason = $4, completed_at = $5
       WHERE id = $1`,
      [
        approval.call_id,
        approve ? 'approved' : 'denied',
        approve ? 'approved' : 'deny',
        approve ? 'approval_granted' : 'approval_rejected',
        approve ? null : new Date(),
      ]
    );

    eventBus.emit('gateway.approval.decided', {
      approval_id: approvalId,
      call_id: approval.call_id,
      client_id: approval.client_id,
      tool_name: approval.tool_name,
      status,
      decided_by: actorId || null,
    }, { sourceId: actorId || null });

    return formatResponse(true, updated.rows[0]);
  } catch (error) {
    logger.error('[Gateway] decideApproval error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 工具目录（带网关命名空间）
// ============================================
function toolNamespace(serverName) {
  const slug = String(serverName || 'server')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${slug || 'server'}__`;
}

export async function listGatewayTools({ maxAgeMs = 30000 } = {}) {
  try {
    await ensureTables();
    const now = Date.now();
    if (_toolsCache.data && now - _toolsCache.at < maxAgeMs) {
      return formatResponse(true, _toolsCache.data);
    }

    const serversResult = await mcpService.listMCPServers({ status: 'active', limit: 100 });
    if (!serversResult.success) return serversResult;

    const servers = serversResult.data || [];
    const perServer = await Promise.all(servers.map(async (listed) => {
      const fresh = await mcpService.getMCPServerFresh(listed.id);
      if (!fresh.success) return [];
      const server = fresh.data;
      const result = await mcpService.listToolsForServer(server);
      if (!result.success) return [];

      const prefix = toolNamespace(server.name);
      return (result.data || []).map(tool => ({
        name: `${prefix}${tool.name}`,
        original_name: tool.name,
        description: tool.description || '',
        inputSchema: tool.inputSchema || tool.input_schema || { type: 'object', properties: {} },
        server_id: server.id,
        server_name: server.name,
        annotations: tool.annotations || {},
      }));
    }));

    const tools = perServer.flat();
    _toolsCache = { at: now, data: tools };
    return formatResponse(true, tools);
  } catch (error) {
    logger.error('[Gateway] listGatewayTools error:', error);
    return formatResponse(false, null, error.message);
  }
}

export async function getVisibleGatewayTools(clientId, maxAgeMs = 30000) {
  const toolsResult = await listGatewayTools({ maxAgeMs });
  if (!toolsResult.success) return toolsResult;

  if (!clientId) return toolsResult;

  const policies = (await fetchPoliciesForClient(clientId)).map(p => ({ ...p, _clientMatch: true }));
  const visible = toolsResult.data.filter(tool => {
    const decision = selectPolicy(policies, tool.server_id, tool.original_name);
    return decision.action !== 'deny';
  });
  return formatResponse(true, visible);
}

export async function resolveGatewayTool(toolName, clientId = null) {
  const toolsResult = await getVisibleGatewayTools(clientId);
  if (!toolsResult.success) return toolsResult;

  const exact = toolsResult.data.find(t => t.name === toolName);
  if (exact) return formatResponse(true, exact);

  // 兼容未带命名空间的调用：工具名在全网唯一时放行
  const matches = toolsResult.data.filter(t => t.original_name === toolName);
  if (matches.length === 1) return formatResponse(true, matches[0]);
  if (matches.length > 1) return formatResponse(false, null, 'Tool name is ambiguous — use the namespaced name');
  return formatResponse(false, null, 'Tool not found');
}

// ============================================
// 控制平面汇总
// ============================================
export async function getSummary({ ownerId = null, isAdmin = false } = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const scopeValues = [];
    let callScope = '1=1';
    let clientScope = '1=1';
    if (!isAdmin) {
      if (!ownerId) {
        return formatResponse(true, {
          agents: { total: 0, online: 0 },
          skills: { total: 0 },
          mcp: { servers_total: 0, servers_active: 0 },
          gateway: { clients_active: 0, calls_24h: 0, success_24h: 0, denied_24h: 0, pending_approvals: 0, cost_24h: 0 },
          top_tools: [],
          top_clients: [],
          generated_at: new Date().toISOString(),
        });
      }
      scopeValues.push(ownerId);
      callScope = `c.client_id IN (SELECT id FROM gateway_clients WHERE owner_id = $1)`;
      clientScope = 'owner_id = $1';
    }

    const nodesPromise = pg.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'online')::int AS online FROM nodes`
    ).catch(() => ({ rows: [{ total: 0, online: 0 }] }));

    const skillsPromise = pg.query('SELECT COUNT(*)::int AS total FROM skills')
      .catch(() => ({ rows: [{ total: 0 }] }));

    const mcpPromise = pg.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'active')::int AS active FROM mcp_servers`
    ).catch(() => ({ rows: [{ total: 0, active: 0 }] }));

    const clientsPromise = pg.query(
      `SELECT COUNT(*)::int AS active FROM gateway_clients WHERE status = 'active' AND ${clientScope}`,
      scopeValues
    );

    const callsPromise = pg.query(
      `SELECT
         COUNT(*)::int AS calls_24h,
         COUNT(*) FILTER (WHERE status = 'success')::int AS success_24h,
         COUNT(*) FILTER (WHERE status = 'denied')::int AS denied_24h,
         COALESCE(SUM(cost) FILTER (WHERE status = 'success'), 0) AS cost_24h
       FROM gateway_calls c
       WHERE c.created_at >= NOW() - INTERVAL '24 hours' AND ${callScope}`,
      scopeValues
    );

    const approvalsPromise = pg.query(
      `SELECT COUNT(*)::int AS pending FROM gateway_approvals a
       JOIN gateway_clients g ON a.client_id = g.id
       WHERE a.status = 'pending' AND ${isAdmin ? '1=1' : 'g.owner_id = $1'}`,
      scopeValues
    );

    const topToolsPromise = pg.query(
      `SELECT c.tool_name, COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE c.status = 'denied')::int AS denied
       FROM gateway_calls c
       WHERE c.created_at >= NOW() - INTERVAL '24 hours' AND ${callScope}
       GROUP BY c.tool_name ORDER BY calls DESC LIMIT 5`,
      scopeValues
    );

    const topClientsPromise = pg.query(
      `SELECT g.name, COUNT(*)::int AS calls, COALESCE(SUM(c.cost), 0) AS cost
       FROM gateway_calls c JOIN gateway_clients g ON c.client_id = g.id
       WHERE c.created_at >= NOW() - INTERVAL '24 hours' AND ${isAdmin ? '1=1' : 'g.owner_id = $1'}
       GROUP BY g.name ORDER BY calls DESC LIMIT 5`,
      scopeValues
    );

    const [nodes, skills, mcp, clients, calls, approvals, topTools, topClients] = await Promise.all([
      nodesPromise,
      skillsPromise,
      mcpPromise,
      clientsPromise,
      callsPromise,
      approvalsPromise,
      topToolsPromise,
      topClientsPromise,
    ]);

    return formatResponse(true, {
      agents: {
        total: parseInt(nodes.rows[0]?.total, 10) || 0,
        online: parseInt(nodes.rows[0]?.online, 10) || 0,
      },
      skills: { total: parseInt(skills.rows[0]?.total, 10) || 0 },
      mcp: {
        servers_total: parseInt(mcp.rows[0]?.total, 10) || 0,
        servers_active: parseInt(mcp.rows[0]?.active, 10) || 0,
      },
      gateway: {
        clients_active: parseInt(clients.rows[0]?.active, 10) || 0,
        calls_24h: parseInt(calls.rows[0]?.calls_24h, 10) || 0,
        success_24h: parseInt(calls.rows[0]?.success_24h, 10) || 0,
        denied_24h: parseInt(calls.rows[0]?.denied_24h, 10) || 0,
        pending_approvals: parseInt(approvals.rows[0]?.pending, 10) || 0,
        cost_24h: num(calls.rows[0]?.cost_24h),
      },
      top_tools: topTools.rows.map(r => ({ tool_name: r.tool_name, calls: parseInt(r.calls, 10) || 0, denied: parseInt(r.denied, 10) || 0 })),
      top_clients: topClients.rows.map(r => ({ name: r.name, calls: parseInt(r.calls, 10) || 0, cost: num(r.cost) })),
      generated_at: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('[Gateway] getSummary error:', error);
    return formatResponse(false, null, error.message);
  }
}
