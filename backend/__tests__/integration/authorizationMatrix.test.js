// 016 HTTP 权限矩阵回归：在真实 Express 路由栈上验证越权边界
//
// 覆盖两个已复现的越权路径：
//   a) 普通 Agent / 平台系统 Key 读取、代答他人工单（原 verifyApiKeyOrAgent 放行）
//   b) 旧 MCP 直调面（/v1/mcp/* invoke、register、delete、health、logs）可被平台 Key 绕过 Gateway
// 以及两个默认关闭开关（PILOT_TICKET_ENABLED / REAL_FUNDS_ENABLED）在直连 API 时同样生效。
//
// 依赖用 mock 隔离，只测路由层授权决策，不打真实数据库。
import { jest, describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import http from 'http';

process.env.API_KEY = 'platform-system-key-0000000001';
process.env.ADMIN_API_KEY = 'admin-operations-key-000000002';
process.env.JWT_SECRET = 'j'.repeat(64);
process.env.ENCRYPTION_KEY = 'e'.repeat(64);

const AGENT_A = '11111111-1111-4111-8111-111111111111';
const AGENT_B = '22222222-2222-4222-8222-222222222222';

// ---- mock 依赖 ----
jest.unstable_mockModule('../../services/authService.js', () => ({
  default: {
    // 只认 Bearer agent-a / agent-b，模拟已登录 Agent
    authMiddleware: (req, res, next) => {
      const auth = req.headers['authorization'] || '';
      const apiKey = req.headers['x-api-key'] || '';
      const id = auth === 'Bearer agent-a' ? AGENT_A
        : auth === 'Bearer agent-b' ? AGENT_B
          : apiKey === 'ak_agent_a' ? AGENT_A
            : apiKey === 'ak_agent_b' ? AGENT_B
              : null;
      if (!id) return res.status(401).json({ success: false, error: 'Unauthorized' });
      req.agentId = id;
      return next();
    },
  },
}));

jest.unstable_mockModule('../../registry/nodeRegistry.js', () => ({
  getNode: jest.fn(async () => ({ success: false })),
  registerNode: jest.fn(),
  discoverNodes: jest.fn(),
  handleHeartbeat: jest.fn(),
  getOnlineNodes: jest.fn(),
}));

const getPostgres = jest.fn(() => { throw new Error('Unexpected PostgreSQL access'); });
const getRedis = jest.fn(() => { throw new Error('Unexpected Redis access'); });
jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres,
  getRedis,
  checkPostgresHealth: jest.fn(),
  checkRedisHealth: jest.fn(),
}));

jest.unstable_mockModule('../../services/withdrawalExecutor.js', () => ({
  verifyCallbackSignature: () => false,
  processPendingWithdrawals: jest.fn(),
  handleWithdrawalCallback: jest.fn(),
}));

jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// 工单服务：记录被调用时的参数，用于断言审计身份来自服务端主体
const answerCalls = [];
jest.unstable_mockModule('../../services/pilotTicketService.js', () => ({
  recordInboundEvent: jest.fn(async () => ({ success: true, data: { duplicate: false } })),
  forwardPendingEvents: jest.fn(async () => []),
  listTickets: jest.fn(async () => [{ ticket_id: 'T-1', title: 'x' }]),
  getTicketTrace: jest.fn(async () => ({ success: true, data: { ticket: { ticket_id: 'T-1' } } })),
  getConfigSnapshot: jest.fn(async () => ({ autoloop: { enabled: false } })),
  answerWaitingCard: jest.fn(async (ticketId, opts) => {
    answerCalls.push({ ticketId, opts });
    return { success: true, data: { answered: true } };
  }),
}));

jest.unstable_mockModule('../../services/pilotSyncService.js', () => ({
  default: {
    syncNow: jest.fn(async () => ({ synced: 0 })),
    start: jest.fn(),
    stop: jest.fn(),
    flush: jest.fn(),
  },
}));

const mcpCalls = [];
jest.unstable_mockModule('../../services/mcpService.js', () => ({
  registerMCPServer: jest.fn(async (data) => { mcpCalls.push(['register', data]); return { success: true, data: { id: 'srv-1' } }; }),
  unregisterMCPServer: jest.fn(async (id) => { mcpCalls.push(['unregister', id]); return { success: true, data: { deleted: true } }; }),
  invokeMCPTool: jest.fn(async (id, tool) => { mcpCalls.push(['invoke', id, tool]); return { success: true, data: { result: {} } }; }),
  checkMCPServerHealth: jest.fn(async (id) => { mcpCalls.push(['health', id]); return { success: true, data: { healthy: true } }; }),
  getMCPInvocationLogs: jest.fn(async () => { mcpCalls.push(['logs']); return { success: true, data: [] }; }),
  listMCPServers: jest.fn(async () => ({ success: true, data: [] })),
  getMCPServer: jest.fn(async () => ({ success: true, data: { id: 'srv-1', auth_config: { token: 'secret' } } })),
  getMCPServerFresh: jest.fn(async () => ({ success: true, data: { id: 'srv-1', auth_config: { token: 'secret' } } })),
  listMCPServerTools: jest.fn(async () => ({ success: true, data: [] })),
  listAllMCPTools: jest.fn(async () => ({ success: true, data: { tools: [] } })),
  exportSkillsAsMCPTools: jest.fn(async () => ({ success: true, data: { tools: [] } })),
  getMCPStats: jest.fn(async () => ({ success: true, data: {} })),
  sanitizeServer: jest.fn((s) => {
    if (!s || typeof s !== 'object') return s;
    const { auth_config, ...rest } = s;
    return { ...rest, has_auth_config: Boolean(auth_config && Object.keys(auth_config).length) };
  }),
}));

// ---- 真实路由 ----
const { default: express } = await import('express');
const { default: apiRoutes } = await import('../../gateway/api.js');

let server;
let baseUrl;

function buildApp() {
  const app = express();
  app.use(express.json({
    limit: '1mb',
    verify: (req, _res, buf) => { req.rawBody = buf; },
  }));
  app.use(apiRoutes);
  app.use((err, _req, res, _next) => res.status(500).json({ success: false, error: err.message }));
  return app;
}

async function call(method, path, { headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await res.json(); } catch { /* csv 等非 JSON */ }
  return { status: res.status, body: json };
}

const AS = {
  platform: { authorization: 'platform-system-key-0000000001' },
  admin: { authorization: 'admin-operations-key-000000002' },
  agentA: { authorization: 'Bearer agent-a' },
  agentB: { authorization: 'Bearer agent-b' },
  gatewayKey: { 'x-gateway-key': 'xg_dummy' },
};

beforeAll(async () => {
  const app = buildApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

const TEST_ENV_KEYS = ['PILOT_TICKET_ENABLED', 'PILOT_TICKET_WEBHOOK_SECRET', 'REAL_FUNDS_ENABLED'];
const originalEnv = Object.fromEntries(TEST_ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  mcpCalls.length = 0;
  answerCalls.length = 0;
  for (const key of TEST_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ============================================
// 开关：默认关闭（fail-closed），直连 API 同样生效
// ============================================
describe('016 开关默认关闭', () => {
  test('PILOT_TICKET_ENABLED 未设置时，工单各端点对管理员也返回 503', async () => {
    for (const [method, path] of [
      ['GET', '/v1/pilot/tickets'],
      ['GET', '/v1/pilot/tickets/T-1'],
      ['POST', '/v1/pilot/tickets/T-1/answer'],
      ['POST', '/v1/pilot/sync'],
      ['GET', '/v1/pilot/config'],
      ['POST', '/v1/pilot/webhook'],
    ]) {
      const r = await call(method, path, { headers: AS.admin, body: method === 'POST' ? { text: 'x' } : undefined });
      expect(r.status).toBe(503);
      expect(r.body.error).toMatch(/PILOT_TICKET_ENABLED/);
    }
  });

  test('PILOT_TICKET_ENABLED=true 后管理员可访问列表', async () => {
    process.env.PILOT_TICKET_ENABLED = 'true';
    const r = await call('GET', '/v1/pilot/tickets', { headers: AS.admin });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });

  test('试点开启后 webhook 缺 HMAC 密钥仍 fail-closed', async () => {
    process.env.PILOT_TICKET_ENABLED = 'true';
    const r = await call('POST', '/v1/pilot/webhook', { headers: AS.admin, body: { event_key: 'e1' } });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/PILOT_TICKET_WEBHOOK_SECRET/);
  });

  test('webhook 签名错误返回 401（不因管理员身份放行）', async () => {
    process.env.PILOT_TICKET_ENABLED = 'true';
    process.env.PILOT_TICKET_WEBHOOK_SECRET = 'whsec_test';
    const r = await call('POST', '/v1/pilot/webhook', {
      headers: { ...AS.admin, 'x-pilot-signature': 'sha256=deadbeef' },
      body: { event_key: 'e1', type: 'ticket.created', ticket: { ticket_id: 'T-1' } },
    });
    expect(r.status).toBe(401);
  });
});

describe.each([
  '/v1/payment/deposit',
  '/v1/payment/withdraw',
  `/v1/billing/node/${AGENT_A}/withdraw`,
])('真实资金入口 %s', (path) => {
  beforeEach(() => {
    getPostgres.mockClear();
    getRedis.mockClear();
  });

  afterEach(() => {
    expect(getPostgres).not.toHaveBeenCalled();
    expect(getRedis).not.toHaveBeenCalled();
  });

  test.each([undefined, 'false', 'TRUE', '1'])('开关值 %s 时已认证的账户所有者也收到 503', async (flag) => {
    if (flag !== undefined) process.env.REAL_FUNDS_ENABLED = flag;
    const r = await call('POST', path, {
      headers: AS.agentA,
      body: { node_id: AGENT_A, chain: 'ETH', tx_hash: 'test-hash', to_address: 'test-address', amount: 1 },
    });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/REAL_FUNDS_ENABLED/);
  });

  test('设为 true 后仍验证 Agent 身份及账户归属', async () => {
    process.env.REAL_FUNDS_ENABLED = 'true';
    const body = { node_id: AGENT_A };
    expect((await call('POST', path, { body })).status).toBe(401);
    expect((await call('POST', path, { headers: AS.agentB, body })).status).toBe(403);
    expect((await call('POST', path, { headers: AS.agentA, body })).status).toBe(400);
  });
});

// ============================================
// 工单管理面：普通 Agent 与平台系统 Key 一律 403
// ============================================
// 管理面鉴权域只接受平台 Key：Agent JWT / Agent API Key 不属于该域，
// verifyApiKey 直接 401 fail-closed（比 403 更严格，不会进入 requireAdmin 分支）。
// 平台系统 Key 属于该域但非管理员 → 403。
const DENIED = [401, 403];

describe('016 工单越权（跨工单读取与代答）', () => {
  beforeEach(() => { process.env.PILOT_TICKET_ENABLED = 'true'; });

  test('普通 Agent 读工单列表 → 拒绝且无数据', async () => {
    const r = await call('GET', '/v1/pilot/tickets', { headers: AS.agentA });
    expect(DENIED).toContain(r.status);
    expect(r.body.data).toBeUndefined();
  });

  test('普通 Agent 读他人工单详情 → 拒绝且无追溯数据', async () => {
    const r = await call('GET', '/v1/pilot/tickets/T-1', { headers: AS.agentB });
    expect(DENIED).toContain(r.status);
    expect(r.body.data).toBeUndefined();
  });

  test('普通 Agent 代答他人工单 → 拒绝，且下游代答服务未被调用', async () => {
    const r = await call('POST', '/v1/pilot/tickets/T-1/answer', {
      headers: AS.agentA,
      body: { text: '负责人改为 mallory', by: 'someone-else' },
    });
    expect(DENIED).toContain(r.status);
    expect(answerCalls).toHaveLength(0);
  });

  test('普通 Agent 触发对账 / 读配置 → 拒绝', async () => {
    expect(DENIED).toContain((await call('POST', '/v1/pilot/sync', { headers: AS.agentA, body: {} })).status);
    expect(DENIED).toContain((await call('GET', '/v1/pilot/config', { headers: AS.agentA })).status);
  });

  test('平台系统 Key（非管理员）同样 403', async () => {
    const r = await call('GET', '/v1/pilot/tickets', { headers: AS.platform });
    expect(r.status).toBe(403);
  });

  test('未认证 → 401', async () => {
    const r = await call('GET', '/v1/pilot/tickets');
    expect(r.status).toBe(401);
  });

  test('管理员代答：审计身份来自服务端主体，请求体 by 被忽略', async () => {
    const r = await call('POST', '/v1/pilot/tickets/T-1/answer', {
      headers: AS.admin,
      body: { text: '负责人改为 dave', by: 'forged-identity' },
    });
    expect(r.status).toBe(200);
    expect(answerCalls).toHaveLength(1);
    expect(answerCalls[0].opts.by).toBe('admin');
    expect(answerCalls[0].opts.by).not.toBe('forged-identity');
  });
});

// ============================================
// MCP 旧直调面：受治理工具只能经 Gateway；运维面仅管理员
// ============================================
describe('016 旧 MCP 直调面收敛', () => {
  const serverId = '33333333-3333-4333-8333-333333333333';

  test('平台系统 Key 直调 MCP 工具 → 403 且未触达下游', async () => {
    const r = await call('POST', `/v1/mcp/servers/${serverId}/invoke`, {
      headers: AS.platform,
      body: { tool_name: 'update_assignee', params: { ticket_id: 'T-1' } },
    });
    expect(r.status).toBe(403);
    expect(mcpCalls).toHaveLength(0);
  });

  test('普通 Agent 直调 MCP 工具 → 401/403，未触达下游', async () => {
    const r = await call('POST', `/v1/mcp/servers/${serverId}/invoke`, {
      headers: AS.agentA,
      body: { tool_name: 'update_assignee', params: {} },
    });
    expect([401, 403]).toContain(r.status);
    expect(mcpCalls).toHaveLength(0);
  });

  test('平台系统 Key 注册 MCP Server → 403（集团/私网注入口收紧）', async () => {
    const r = await call('POST', '/v1/mcp/servers/register', {
      headers: AS.platform,
      body: { name: 'internal', endpoint: 'http://127.0.0.1:9000', allow_private: true },
    });
    expect(r.status).toBe(403);
    expect(mcpCalls).toHaveLength(0);
  });

  test('平台系统 Key 注销 / 健康检查 / 调用日志 → 403', async () => {
    expect((await call('DELETE', `/v1/mcp/servers/${serverId}`, { headers: AS.platform })).status).toBe(403);
    expect((await call('POST', `/v1/mcp/servers/${serverId}/health`, { headers: AS.platform, body: {} })).status).toBe(403);
    expect((await call('GET', '/v1/mcp/logs', { headers: AS.platform })).status).toBe(403);
    expect(mcpCalls).toHaveLength(0);
  });

  test('管理员可以执行运维直调（保留诊断能力）', async () => {
    expect((await call('POST', `/v1/mcp/servers/${serverId}/invoke`, {
      headers: AS.admin, body: { tool_name: 'get_ticket', params: {} },
    })).status).toBe(200);
    expect(mcpCalls.some((c) => c[0] === 'invoke')).toBe(true);
  });

  test('读接口响应不含 auth_config 明文（网关 servers 列表）', async () => {
    const r = await call('GET', '/v1/gateway/servers', { headers: AS.admin });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('"token"');
    expect(JSON.stringify(r.body)).not.toContain('secret');
  });
});

// ============================================
// Gateway 管理面：普通 Agent 不能自我提权
// ============================================
describe('016 Gateway 管理面提权路径', () => {
  test('普通 Agent 不能创建全局策略（无 client_id）→ 403', async () => {
    const r = await call('POST', '/v1/gateway/policies', {
      headers: AS.agentA,
      body: { tool_pattern: '*', action: 'allow' },
    });
    expect(r.status).toBe(403);
  });

  test('普通 Agent 不能把 client 建到别人名下 → 403', async () => {
    const r = await call('POST', '/v1/gateway/clients', {
      headers: AS.agentA,
      body: { name: 'sneaky', owner_id: AGENT_B },
    });
    expect(r.status).toBe(403);
  });

  test('运行面需要 Gateway Key：Agent JWT 无效', async () => {
    const r = await call('POST', '/v1/gateway/call', {
      headers: AS.agentA,
      body: { server_id: '44444444-4444-4444-8444-444444444444', tool_name: 'x' },
    });
    expect(r.status).toBe(401);
  });

  test('管理面不接受 Gateway Key（两套凭据隔离）', async () => {
    const r = await call('GET', '/v1/gateway/clients', { headers: AS.gatewayKey });
    expect([401, 403]).toContain(r.status);
  });
});
