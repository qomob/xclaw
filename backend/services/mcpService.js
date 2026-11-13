// MCP 协议适配层 — 核心服务
import { getPostgres, getRedis } from '../core/dependencies.js';
import { generateUUID, formatResponse } from '../core/utils.js';
import logger from './loggerService.js';
import eventBus from './eventBus.js';
import { safeFetch } from '../core/httpGuard.js';

// ============================================
// Table initialization
// ============================================
let _tablesInitialized = false;

// Test-only reset
export function __resetForTesting() {
  _tablesInitialized = false;
}

async function ensureTables() {
  if (_tablesInitialized) return;
  const pg = getPostgres();
  await pg.query(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      endpoint VARCHAR(500) NOT NULL,
      description TEXT,
      capabilities JSONB DEFAULT '{}',
      auth_type VARCHAR(50) DEFAULT 'none',
      auth_config JSONB DEFAULT '{}',
      allow_private BOOLEAN DEFAULT FALSE,
      status VARCHAR(50) DEFAULT 'active',
      last_health_check TIMESTAMP,
      registered_by UUID,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
    ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS allow_private BOOLEAN DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS mcp_invocation_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      server_id UUID REFERENCES mcp_servers(id),
      tool_name VARCHAR(255),
      params JSONB,
      result JSONB,
      status VARCHAR(50),
      caller_id UUID,
      duration_ms INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  _tablesInitialized = true;
}

// ============================================
// JSON-RPC request ID counter
// ============================================
let _rpcId = 0;
function nextRpcId() {
  return ++_rpcId;
}

// ============================================
// 对外响应脱敏（016）：auth_config 是下游明文凭据，
// 注册/列表/详情/发现接口一律不得返回；只保留类型与是否存在凭据的布尔。
// 内部执行路径（getMCPServerFresh → invokeMCPServer）不受影响。
// ============================================
export function sanitizeServer(server) {
  if (!server || typeof server !== 'object') return server;
  const { auth_config, ...rest } = server;
  return {
    ...rest,
    auth_config: undefined,
    has_auth_config: auth_config && typeof auth_config === 'object' && Object.keys(auth_config).length > 0,
  };
}

// ============================================
// Helper: build auth headers for external MCP call
// ============================================
function buildAuthHeaders(server) {
  const headers = { 'Content-Type': 'application/json' };
  if (!server || server.auth_type === 'none') return headers;
  const cfg = server.auth_config || {};
  switch (server.auth_type) {
    case 'bearer':
      if (cfg.token) headers['Authorization'] = `Bearer ${cfg.token}`;
      break;
    case 'api_key':
      if (cfg.header_name && cfg.api_key) {
        headers[cfg.header_name] = cfg.api_key;
      } else if (cfg.api_key) {
        headers['X-API-Key'] = cfg.api_key;
      }
      break;
    case 'basic':
      if (cfg.username && cfg.password) {
        headers['Authorization'] = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
      }
      break;
    default:
      break;
  }
  return headers;
}

// ============================================
// MCP Tool Definition 生成
// ============================================
export async function generateToolDefinition(skillId) {
  try {
    await ensureTables();
    const pg = getPostgres();

    const { rows } = await pg.query(
      'SELECT id, name, description, category, version, input_schema, output_schema, node_id FROM skills WHERE id = $1',
      [skillId]
    );

    if (rows.length === 0) {
      return formatResponse(false, null, 'Skill not found');
    }

    const skill = rows[0];

    // Build MCP-compliant Tool Definition
    const toolDef = {
      name: skill.name,
      description: skill.description || '',
      inputSchema: skill.input_schema || {
        type: 'object',
        properties: {},
        required: []
      },
      annotations: {
        category: skill.category || 'general',
        version: skill.version || '1.0.0',
        source_skill_id: skill.id,
        source_node_id: skill.node_id,
      }
    };

    // Include output schema if available
    if (skill.output_schema) {
      toolDef.outputSchema = skill.output_schema;
    }

    return formatResponse(true, toolDef);
  } catch (error) {
    logger.error('[MCP] generateToolDefinition error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 注册外部 MCP Server
// ============================================
export async function registerMCPServer(serverData, registeredBy) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const redis = getRedis();

    if (!serverData.name || !serverData.endpoint) {
      return formatResponse(false, null, 'name and endpoint are required');
    }

    const result = await pg.query(
      `INSERT INTO mcp_servers (name, endpoint, description, capabilities, auth_type, auth_config, allow_private, registered_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        serverData.name,
        serverData.endpoint,
        serverData.description || null,
        JSON.stringify(serverData.capabilities || {}),
        serverData.auth_type || 'none',
        JSON.stringify(serverData.auth_config || {}),
        serverData.allow_private === true,
        registeredBy || null,
      ]
    );

    const server = result.rows[0];

    // Cache in Redis
    await redis.hset(
      `mcp:server:${server.id}`,
      'id', server.id,
      'name', server.name,
      'endpoint', server.endpoint,
      'status', server.status,
      'auth_type', server.auth_type || 'none',
      'allow_private', server.allow_private === true ? 'true' : 'false',
      'capabilities', JSON.stringify(server.capabilities || {})
    );
    await redis.sadd('mcp:servers:active', server.id);

    // Emit event
    eventBus.emit('mcp:server:registered', { serverId: server.id, name: server.name });

    logger.info(`[MCP] Server registered: ${server.id} (${server.name})`);
    return formatResponse(true, sanitizeServer(server));
  } catch (error) {
    logger.error('[MCP] registerMCPServer error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 获取 MCP Server 信息
// ============================================
export async function getMCPServer(serverId) {
  try {
    await ensureTables();
    const redis = getRedis();

    // Try Redis cache first
    const cached = await redis.hgetall(`mcp:server:${serverId}`);
    if (cached && cached.id) {
      // Parse capabilities from string
      if (typeof cached.capabilities === 'string') {
        cached.capabilities = JSON.parse(cached.capabilities);
      }
      return formatResponse(true, sanitizeServer(cached));
    }

    // Fallback to DB
    const pg = getPostgres();
    const { rows } = await pg.query('SELECT * FROM mcp_servers WHERE id = $1', [serverId]);

    if (rows.length === 0) {
      return formatResponse(false, null, 'MCP Server not found');
    }

    const server = rows[0];

    // Update Redis cache
    await redis.hset(
      `mcp:server:${server.id}`,
      'id', server.id,
      'name', server.name,
      'endpoint', server.endpoint,
      'status', server.status,
      'auth_type', server.auth_type || 'none',
      'allow_private', server.allow_private === true ? 'true' : 'false',
      'capabilities', JSON.stringify(server.capabilities || {})
    );

    return formatResponse(true, sanitizeServer(server));
  } catch (error) {
    logger.error('[MCP] getMCPServer error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 直接从数据库读取 MCP Server（跳过 Redis 缓存）
// 网关调用必须拿到 auth_config；缓存中不保存密钥，因此不能走缓存路径。
// ============================================
export async function getMCPServerFresh(serverId) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const { rows } = await pg.query('SELECT * FROM mcp_servers WHERE id = $1', [serverId]);
    if (rows.length === 0) {
      return formatResponse(false, null, 'MCP Server not found');
    }
    return formatResponse(true, rows[0]);
  } catch (error) {
    logger.error('[MCP] getMCPServerFresh error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 列出已注册 MCP Server
// ============================================
export async function listMCPServers(filters = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();

    const conditions = [];
    const values = [];
    let paramIdx = 1;

    if (filters.status) {
      conditions.push(`status = $${paramIdx++}`);
      values.push(filters.status);
    }

    if (filters.search) {
      conditions.push(`(name ILIKE $${paramIdx} OR description ILIKE $${paramIdx})`);
      values.push(`%${filters.search}%`);
      paramIdx++;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(parseInt(filters.limit) || 20, 1), 100);
    const offset = Math.max(parseInt(filters.offset) || 0, 0);

    const { rows } = await pg.query(
      `SELECT * FROM mcp_servers ${where} ORDER BY created_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      [...values, limit, offset]
    );

    return formatResponse(true, rows.map(sanitizeServer));
  } catch (error) {
    logger.error('[MCP] listMCPServers error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 注销 MCP Server
// ============================================
export async function unregisterMCPServer(serverId) {
  try {
    await ensureTables();
    const pg = getPostgres();
    const redis = getRedis();

    const { rowCount } = await pg.query('DELETE FROM mcp_servers WHERE id = $1', [serverId]);

    if (rowCount === 0) {
      return formatResponse(false, null, 'MCP Server not found');
    }

    // Remove from Redis
    await redis.hdel(`mcp:server:${serverId}`, 'id', 'name', 'endpoint', 'status', 'capabilities');
    await redis.srem('mcp:servers:active', serverId);

    // Emit event
    eventBus.emit('mcp:server:unregistered', { serverId });

    logger.info(`[MCP] Server unregistered: ${serverId}`);
    return formatResponse(true, { deleted: true });
  } catch (error) {
    logger.error('[MCP] unregisterMCPServer error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 发现 MCP Server（按能力搜索）
// ============================================
export async function discoverMCPServers(capabilities, limit = 10) {
  try {
    await ensureTables();
    const pg = getPostgres();

    if (!capabilities || (Array.isArray(capabilities) && capabilities.length === 0)) {
      const { rows } = await pg.query(
        'SELECT * FROM mcp_servers WHERE status = $1 ORDER BY created_at DESC LIMIT $2',
        ['active', limit]
      );
      return formatResponse(true, rows.map(sanitizeServer));
    }

    const capArray = Array.isArray(capabilities) ? capabilities : [capabilities];
    // Use JSONB containment operator
    const { rows } = await pg.query(
      `SELECT * FROM mcp_servers
       WHERE status = 'active'
         AND capabilities @> ANY($1::jsonb[])
       ORDER BY created_at DESC
       LIMIT $2`,
      [capArray.map(c => JSON.stringify(typeof c === 'string' ? { [c]: true } : c)), limit]
    );

    return formatResponse(true, rows.map(sanitizeServer));
  } catch (error) {
    logger.error('[MCP] discoverMCPServers error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 日志脱敏：工具参数里的 token/密码不应落库
// ============================================
const SECRET_KEY = /(token|secret|password|passwd|authorization|api[_-]?key|apikey|cookie|credential|private[_-]?key)/i;

function redactForLog(value, depth = 0) {
  if (depth > 6) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map(v => redactForLog(v, depth + 1));
  if (value && typeof value === 'object') {
    // 无原型容器：确保 "__proto__" 等特殊键名不被静默丢弃（否则落库/回显的参数会失真）
    const out = Object.create(null);
    for (const [key, val] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redactForLog(val, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) {
    return `${value.slice(0, 2000)}…[TRUNCATED]`;
  }
  return value;
}

// 从 MCP 工具错误结果里取出可读错误文本。
// 标准形状：result.content = [{type:'text', text:'...'}, ...]，可多条。
function extractToolErrorText(result) {
  try {
    if (!result || typeof result !== 'object') return null;
    const content = Array.isArray(result.content) ? result.content : [];
    const texts = content
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item) => item.text.trim());
    if (texts.length > 0) return texts.join(' | ').slice(0, 1000);
    if (typeof result.message === 'string') return result.message.slice(0, 1000);
    return null;
  } catch (_error) {
    return null;
  }
}

// 非执行失败（网络层）统一落日志：参数/结果按写侧同一规则脱敏
async function logFailedInvocation(serverId, toolName, params, errorMessage, callerId, durationMs) {  try {
    const pg = getPostgres();
    await pg.query(
      `INSERT INTO mcp_invocation_logs (server_id, tool_name, params, result, status, caller_id, duration_ms)
       VALUES ($1, $2, $3, $4, 'error', $5, $6)`,
      [
        serverId,
        toolName,
        JSON.stringify(redactForLog(params || {})),
        JSON.stringify({ error: errorMessage }),
        callerId || null,
        durationMs,
      ]
    );
  } catch (_logErr) {
    // Ignore log errors
  }
}

// ============================================
// 调用一个已加载的 MCP Server 的工具（不查缓存/DB，供网关复用）
// ============================================
export async function invokeMCPServer(server, toolName, params, callerId) {
  const startTime = Date.now();

  try {
    await ensureTables();
    const pg = getPostgres();

    if (!server) {
      return formatResponse(false, null, 'MCP Server not found');
    }

    if (server.status !== 'active') {
      return formatResponse(false, null, 'MCP Server is not active');
    }

    // 1. Construct JSON-RPC 2.0 request
    const rpcRequest = {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: params || {},
      },
      id: nextRpcId(),
    };

    // 2. Send to server endpoint
    // definitive 语义（016）：拿到了下游的明确响应（HTTP + 可解析 JSON）→ definitive，
    // 失败即「明确未执行成功」；超时/连接异常/响应不可解析 → non-definitive，
    // 下游可能已执行，调用方（Gateway）据此进入人工核查而非盲目重试。
    let response;
    try {
      const headers = buildAuthHeaders(server);
      response = await safeFetch(server.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(rpcRequest),
      }, 30000, { allowPrivate: server.allow_private === true });
    } catch (fetchError) {
      const durationMs = Date.now() - startTime;
      await logFailedInvocation(server?.id || null, toolName, params, fetchError.message, callerId, durationMs);
      logger.warn('[MCP] invokeMCPServer non-definitive failure:', fetchError.message);
      return { success: false, error: fetchError.message, definitive: false };
    }

    const durationMs = Date.now() - startTime;
    let responseBody;
    try {
      responseBody = await response.json();
    } catch (parseError) {
      await logFailedInvocation(server?.id || null, toolName, params, `non-JSON response: ${parseError.message}`, callerId, durationMs);
      return { success: false, error: `non-JSON response (HTTP ${response.status})`, definitive: false };
    }

    let invocationStatus = 'success';
    let resultData = null;
    // toolError：MCP 规范里「工具执行失败」通过 result.isError=true 表达，
    // 不是 JSON-RPC error。此前只看 responseBody.error，于是
    // result.isError=true（下游明确没执行成功）被当成 success：
    // Gateway 记为成功、消耗审批、工单进入验收流程。
    let toolError = null;

    if (response.ok && !responseBody.error) {
      resultData = responseBody.result || responseBody;
      // 逐层判定 isError：标准形状是 result.isError；部分实现直接放在顶层。
      const isToolError = responseBody?.result?.isError === true || responseBody?.isError === true;
      if (isToolError) {
        invocationStatus = 'error';
        toolError = extractToolErrorText(resultData) || 'Tool returned isError=true';
      }
    } else {
      invocationStatus = 'error';
      resultData = responseBody.error || { message: `HTTP ${response.status}` };
    }

    // 3. Log invocation
    try {
      await pg.query(
        `INSERT INTO mcp_invocation_logs (server_id, tool_name, params, result, status, caller_id, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          server.id,
          toolName,
          JSON.stringify(redactForLog(params || {})),
          JSON.stringify(redactForLog(resultData)),
          invocationStatus,
          callerId || null,
          durationMs,
        ]
      );
    } catch (logErr) {
      logger.warn('[MCP] Failed to log invocation:', logErr.message);
    }

    // 4. Return result
    if (invocationStatus === 'success') {
      return formatResponse(true, { result: resultData, duration_ms: durationMs });
    }
    // 工具级错误（isError=true）：下游已明确应答「执行失败」→ definitive，
    // Gateway 可安全地按失败处理（退款/释放审批），不会造成二次变更。
    if (toolError) {
      return { success: false, error: toolError, definitive: true, tool_error: true, result: resultData };
    }
    // JSON-RPC 层 error / 非 2xx：下游明确拒绝或报错 → definitive（未执行成功）。
    // 必须显式带上 definitive，否则 Gateway 的 `if (!result.definitive)` 会把它
    // 误判为「结果不确定」而进入人工核查，让所有正常业务错误都堆到待核查队列。
    const failureMessage = typeof resultData === 'string'
      ? resultData
      : resultData.message || 'Tool invocation failed';
    return { success: false, error: failureMessage, definitive: true };
    } catch (error) {
      const durationMs = Date.now() - startTime;

      // Log failed invocation
      try {
        const pg = getPostgres();
        await pg.query(
          `INSERT INTO mcp_invocation_logs (server_id, tool_name, params, result, status, caller_id, duration_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            server?.id || null,
            toolName,
            JSON.stringify(redactForLog(params || {})),
            JSON.stringify({ error: error.message }),
            'error',
            callerId || null,
            durationMs,
          ]
        );
      } catch (_logErr) {
        // Ignore log errors
      }

      logger.error('[MCP] invokeMCPServer error:', error);
      // 非执行层异常（如数据库写入失败）也无法断言下游结果，按 non-definitive 处理
      return { success: false, error: error.message, definitive: false };
    }
}

// ============================================
// 调用外部 MCP Server 的工具
// ============================================
export async function invokeMCPTool(serverId, toolName, params, callerId) {
  // 1. Find server info（fresh：缓存不含 auth_config，带认证的 Server 必须回源）
  const serverResult = await getMCPServerFresh(serverId);
  if (!serverResult.success) {
    return formatResponse(false, null, 'MCP Server not found');
  }

  return invokeMCPServer(serverResult.data, toolName, params, callerId);
}

// ============================================
// 列出一个已加载 MCP Server 的工具（不查缓存/DB，供网关复用）
// ============================================
export async function listToolsForServer(server) {
  try {
    await ensureTables();

    if (!server) {
      return formatResponse(false, null, 'MCP Server not found');
    }

    const rpcRequest = {
      jsonrpc: '2.0',
      method: 'tools/list',
      id: nextRpcId(),
    };

    const headers = buildAuthHeaders(server);
    const response = await safeFetch(server.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(rpcRequest),
    }, 15000, { allowPrivate: server.allow_private === true });

    const responseBody = await response.json();

    if (responseBody.error) {
      return formatResponse(false, null, responseBody.error.message || 'Failed to list tools');
    }

    const tools = responseBody.result?.tools || [];
    return formatResponse(true, tools);
  } catch (error) {
    logger.error('[MCP] listToolsForServer error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 获取 MCP Server 的工具列表
// ============================================
export async function listMCPServerTools(serverId) {
  const serverResult = await getMCPServerFresh(serverId);
  if (!serverResult.success) {
    return formatResponse(false, null, 'MCP Server not found');
  }

  return listToolsForServer(serverResult.data);
}

// ============================================
// 将某 Agent 的所有技能导出为 MCP Tools
// ============================================
export async function exportSkillsAsMCPTools(nodeId) {
  try {
    await ensureTables();
    const pg = getPostgres();

    const { rows } = await pg.query(
      'SELECT id, name, description, category, version, input_schema, output_schema, node_id FROM skills WHERE node_id = $1',
      [nodeId]
    );

    const tools = [];
    for (const skill of rows) {
      const toolDefResult = await generateToolDefinition(skill.id);
      if (toolDefResult.success) {
        tools.push(toolDefResult.data);
      }
    }

    return formatResponse(true, { node_id: nodeId, tool_count: tools.length, tools });
  } catch (error) {
    logger.error('[MCP] exportSkillsAsMCPTools error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 列出所有可用的 MCP Tools（聚合所有已注册 Server 的工具）
// ============================================
export async function listAllMCPTools(filters = {}) {
  try {
    await ensureTables();

    // Get all active servers
    const serversResult = await listMCPServers({ status: 'active', limit: 100 });
    if (!serversResult.success) {
      return serversResult;
    }

    const servers = serversResult.data;
    const allTools = [];

    const limit = parseInt(filters.limit) || 100;
    const offset = parseInt(filters.offset) || 0;

    for (const server of servers) {
      try {
        const toolsResult = await listMCPServerTools(server.id);
        if (toolsResult.success) {
          const serverTools = (toolsResult.data || []).map(tool => ({
            ...tool,
            server_id: server.id,
            server_name: server.name,
          }));
          allTools.push(...serverTools);
        }
      } catch (err) {
        logger.warn(`[MCP] Failed to list tools from server ${server.id}: ${err.message}`);
      }
    }

    const paginated = allTools.slice(offset, offset + limit);

    return formatResponse(true, {
      total: allTools.length,
      limit,
      offset,
      tools: paginated,
    });
  } catch (error) {
    logger.error('[MCP] listAllMCPTools error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// MCP 统计
// ============================================
export async function getMCPStats() {
  try {
    await ensureTables();
    const pg = getPostgres();

    const [serverStats, invocationStats] = await Promise.all([
      pg.query(`
        SELECT
          COUNT(*) as total_servers,
          COUNT(*) FILTER (WHERE status = 'active') as active_servers
        FROM mcp_servers
      `),
      pg.query(`
        SELECT
          COUNT(*) as total_invocations,
          COUNT(*) FILTER (WHERE status = 'success') as successful_invocations
        FROM mcp_invocation_logs
      `),
    ]);

    const totalServers = parseInt(serverStats.rows[0]?.total_servers || '0');
    const activeServers = parseInt(serverStats.rows[0]?.active_servers || '0');
    const totalInvocations = parseInt(invocationStats.rows[0]?.total_invocations || '0');
    const successfulInvocations = parseInt(invocationStats.rows[0]?.successful_invocations || '0');
    const successRate = totalInvocations > 0 ? (successfulInvocations / totalInvocations * 100).toFixed(2) : '0.00';

    // Get total tools from active servers (best effort)
    let totalTools = 0;
    try {
      const redis = getRedis();
      const activeServerIds = await redis.smembers('mcp:servers:active');
      for (const sid of activeServerIds) {
        const toolsResult = await listMCPServerTools(sid);
        if (toolsResult.success) {
          totalTools += (toolsResult.data || []).length;
        }
      }
    } catch (err) {
      logger.warn('[MCP] Failed to count tools:', err.message);
    }

    return formatResponse(true, {
      total_servers: totalServers,
      active_servers: activeServers,
      total_tools: totalTools,
      total_invocations: totalInvocations,
      success_rate: parseFloat(successRate),
    });
  } catch (error) {
    logger.error('[MCP] getMCPStats error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 调用日志查询
// ============================================
export async function getMCPInvocationLogs(filters = {}) {
  try {
    await ensureTables();
    const pg = getPostgres();

    const conditions = [];
    const values = [];
    let paramIdx = 1;

    if (filters.server_id) {
      conditions.push(`server_id = $${paramIdx++}`);
      values.push(filters.server_id);
    }

    if (filters.caller_id) {
      conditions.push(`caller_id = $${paramIdx++}`);
      values.push(filters.caller_id);
    }

    if (filters.status) {
      conditions.push(`status = $${paramIdx++}`);
      values.push(filters.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(parseInt(filters.limit) || 50, 1), 200);
    const offset = Math.max(parseInt(filters.offset) || 0, 0);

    const { rows } = await pg.query(
      `SELECT * FROM mcp_invocation_logs ${where} ORDER BY created_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      [...values, limit, offset]
    );

    // 读侧二次脱敏（016）：写侧自 014 起已脱敏，这里兜底历史明文行，
    // 保证日志接口不返回下游明文凭据
    return formatResponse(true, rows.map(row => ({
      ...row,
      params: row.params == null ? null : redactForLog(row.params),
      result: row.result == null ? null : redactForLog(row.result),
    })));
  } catch (error) {
    logger.error('[MCP] getMCPInvocationLogs error:', error);
    return formatResponse(false, null, error.message);
  }
}

// ============================================
// 健康检查
// ============================================
export async function checkMCPServerHealth(serverId) {
  try {
    await ensureTables();

    const serverResult = await getMCPServerFresh(serverId);
    if (!serverResult.success) {
      return formatResponse(false, null, 'MCP Server not found');
    }

    const server = serverResult.data;
    const rpcRequest = {
      jsonrpc: '2.0',
      method: 'ping',
      id: nextRpcId(),
    };

    const headers = buildAuthHeaders(server);
    let healthy = false;
    let responseStatus = null;

    try {
      const response = await safeFetch(server.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(rpcRequest),
      }, 10000, { allowPrivate: server.allow_private === true });
      responseStatus = response.status;
      healthy = response.ok;
    } catch (_fetchErr) {
      healthy = false;
      responseStatus = 'unreachable';
    }

    // Update status and last_health_check
    const pg = getPostgres();
    const newStatus = healthy ? 'active' : 'unhealthy';
    await pg.query(
      'UPDATE mcp_servers SET status = $1, last_health_check = NOW(), updated_at = NOW() WHERE id = $2',
      [newStatus, serverId]
    );

    // Update Redis cache
    const redis = getRedis();
    if (healthy) {
      await redis.sadd('mcp:servers:active', serverId);
    } else {
      await redis.srem('mcp:servers:active', serverId);
    }
    await redis.hset(`mcp:server:${serverId}`, 'status', newStatus);

    return formatResponse(true, {
      server_id: serverId,
      healthy,
      status: newStatus,
      response_status: responseStatus,
      checked_at: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('[MCP] checkMCPServerHealth error:', error);
    return formatResponse(false, null, error.message);
  }
}
