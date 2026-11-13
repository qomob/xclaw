// 016 生产加固回归：权限单调性 / 审批绑定升级 / 原子边界 / 中断恢复 / 凭据脱敏
//
// 每个用例对应一个已复现的缺陷，断言修复后的安全属性。
import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';

const mockPoolQuery = jest.fn();
const mockMcpGetServerFresh = jest.fn();
const mockMcpInvokeServer = jest.fn();
const mockEventEmit = jest.fn();

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({ query: mockPoolQuery })),
}));

jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('../../services/eventBus.js', () => ({
  default: { emit: mockEventEmit, on: jest.fn() },
}));

jest.unstable_mockModule('../../services/mcpService.js', () => ({
  getMCPServerFresh: mockMcpGetServerFresh,
  invokeMCPServer: mockMcpInvokeServer,
  listMCPServers: jest.fn(),
  listToolsForServer: jest.fn(),
}));

jest.unstable_mockModule('../../core/utils.js', () => ({
  formatResponse: jest.fn((success, data, error) => ({ success, ...(data && { data }), ...(error && { error }) })),
}));

// encryptionService 用真实实现（Node crypto），只需提供可控主密钥
process.env.ENCRYPTION_KEY = 'a'.repeat(64);

const {
  __resetForTesting,
  __resetApprovalBindingKeyForTesting,
  canonicalParamsHash,
  getApprovalTtlSeconds,
  selectPolicy,
  callTool,
  decideApproval,
  recoverStaleCalls,
} = await import('../../services/gatewayService.js');

const client = { id: 'client-1', owner_id: 'owner-1', status: 'active', budget_limit: 100, budget_used: 0 };

function tablesQuery(sql) {
  return sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX') || sql.includes('ALTER TABLE');
}

const ADMIN_APPROVE_GLOBAL = {
  id: 'p-admin-approve', client_id: null, server_id: null, tool_pattern: 'update_assignee',
  action: 'approve', risk_level: 'high', cost_per_call: 0, max_calls_per_day: 0,
};
const SELF_ALLOW = {
  id: 'p-self-allow', client_id: 'client-1', _clientMatch: true, server_id: null, tool_pattern: '*',
  action: 'allow', risk_level: 'low', cost_per_call: 0, max_calls_per_day: 0,
};
const ADMIN_DENY_GLOBAL = {
  id: 'p-admin-deny', client_id: null, server_id: null, tool_pattern: 'delete_ticket',
  action: 'deny', risk_level: 'high', cost_per_call: 0, max_calls_per_day: 0,
};

describe('016-1 策略权限单调性（管理员约束不可被自助策略覆盖）', () => {
  test('普通 Agent 用 client 专属 allow 无法放行管理员要求审批的工具', () => {
    const decision = selectPolicy([ADMIN_APPROVE_GLOBAL, SELF_ALLOW], null, 'update_assignee');
    expect(decision.action).toBe('approve');
    expect(decision.required_by).toBe('admin');
    expect(decision.policy_id).toBe('p-admin-approve');
  });

  test('自助策略只能收紧：client deny 压过管理员 allow', () => {
    const adminAllow = { ...ADMIN_APPROVE_GLOBAL, action: 'allow' };
    const selfDeny = { ...SELF_ALLOW, action: 'deny', tool_pattern: 'update_assignee' };
    const decision = selectPolicy([adminAllow, selfDeny], null, 'update_assignee');
    expect(decision.action).toBe('deny');
  });

  test('管理员全局 deny 不可被 client allow 覆盖', () => {
    const decision = selectPolicy([ADMIN_DENY_GLOBAL, SELF_ALLOW], null, 'delete_ticket');
    expect(decision.action).toBe('deny');
    expect(decision.required_by).toBe('admin');
  });

  test('无任何策略时遵循默认动作且审批归属为 owner', () => {
    delete process.env.GATEWAY_DEFAULT_ACTION;
    expect(selectPolicy([], null, 'read_file').action).toBe('allow');
    process.env.GATEWAY_DEFAULT_ACTION = 'deny';
    const denied = selectPolicy([], null, 'read_file');
    expect(denied.action).toBe('deny');
    expect(denied.required_by).toBe('owner');
    delete process.env.GATEWAY_DEFAULT_ACTION;
  });

  test('仅自助 approve 策略产生的审批归属 owner（资源所有者可自批）', () => {
    const selfApprove = { ...SELF_ALLOW, action: 'approve', tool_pattern: 'update_assignee' };
    const decision = selectPolicy([selfApprove], null, 'update_assignee');
    expect(decision.action).toBe('approve');
    expect(decision.required_by).toBe('owner');
  });
});

describe('016-1b 默认拒绝不能被自助策略打开（阶段四修复）', () => {
  // 已复现缺陷：selectPolicy 只在「无任何策略命中」时才看 GATEWAY_DEFAULT_ACTION，
  // 于是 GATEWAY_DEFAULT_ACTION=deny 的语义退化成「没配策略时拒绝」——
  // 普通 Agent 给自己建一条 client 级 allow 就能在默认拒绝部署里调到工具。
  const SELF_ALLOW = {
    id: 'p-self', client_id: 'client-1', _clientMatch: true, server_id: null,
    tool_pattern: '*', action: 'allow', risk_level: 'low', cost_per_call: 0, max_calls_per_day: 0,
    created_by: 'owner-1',
  };
  const ADMIN_ALLOW = {
    id: 'p-admin', client_id: null, server_id: null, tool_pattern: 'read_*',
    action: 'allow', risk_level: 'low', cost_per_call: 0, max_calls_per_day: 0, created_by: null,
  };

  afterEach(() => { delete process.env.GATEWAY_DEFAULT_ACTION; });

  test('default=deny + 仅自助 allow → 拒绝', () => {
    process.env.GATEWAY_DEFAULT_ACTION = 'deny';
    const d = selectPolicy([SELF_ALLOW], null, 'update_assignee');
    expect(d.action).toBe('deny');
    expect(d.reason).toBe('default_deny_until_admin_allow');
  });

  test('default=deny + 管理员显式 allow → 放行', () => {
    process.env.GATEWAY_DEFAULT_ACTION = 'deny';
    const d = selectPolicy([ADMIN_ALLOW, SELF_ALLOW], null, 'read_ticket');
    expect(d.action).toBe('allow');
    expect(d.policy_id).toBe('p-admin');
  });

  test('default=deny + 管理员 allow 但工单目标工具不匹配 → 仍拒绝', () => {
    process.env.GATEWAY_DEFAULT_ACTION = 'deny';
    const d = selectPolicy([ADMIN_ALLOW, SELF_ALLOW], null, 'update_assignee');
    expect(d.action).toBe('deny');
  });

  test('default=allow 时自助 allow 正常生效（不回归）', () => {
    delete process.env.GATEWAY_DEFAULT_ACTION;
    const d = selectPolicy([SELF_ALLOW], null, 'update_assignee');
    expect(d.action).toBe('allow');
  });

  test('default=deny + 管理员 approve → 审批且仅管理员可批', () => {
    process.env.GATEWAY_DEFAULT_ACTION = 'deny';
    const adminApprove = { ...ADMIN_ALLOW, id: 'p-appr', tool_pattern: 'update_*', action: 'approve', risk_level: 'high' };
    const d = selectPolicy([SELF_ALLOW, adminApprove], null, 'update_assignee');
    expect(d.action).toBe('approve');
    expect(d.required_by).toBe('admin');
  });
});

describe('016-2 审批绑定升级与强制重批', () => {
  beforeEach(() => {
    __resetForTesting();
    __resetApprovalBindingKeyForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
    delete process.env.GATEWAY_APPROVAL_TTL_SECONDS;
  });

  function mockFor(approvalRow, { claimOk = true } = {}) {
    mockPoolQuery.mockImplementation(async (sql, params) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_approvals WHERE id = $1 AND client_id')) {
        return { rows: approvalRow ? [approvalRow] : [] };
      }
      if (sql.includes('FROM gateway_approvals a') && sql.includes('JOIN gateway_clients g')) {
        return { rows: approvalRow ? [approvalRow] : [] };
      }
      if (sql.includes('FROM gateway_policies')) return { rows: [{ ...SELF_ALLOW, action: 'allow', cost_per_call: '0' }] };
      if (sql.includes("SET status = 'executing', claimed_at")) return { rows: claimOk ? [{ id: approvalRow?.id }] : [] };
      if (sql.includes("SET status = 'review'")) return { rows: [] };
      if (sql.includes("SET status = 'used'")) return { rows: [] };
      if (sql.includes("SET status = 'approved', claimed_at = NULL")) return { rows: [] };
      if (sql.includes("SET status = 'needs_review'")) return { rows: [] };
      if (sql.includes("SET status = 'expired'")) return { rows: [] };
      if (sql.includes("reason = 'approval_unbound'")) return { rows: [] };
      if (sql.includes("SET status = 'running', decision = 'approved'")) return { rows: [] };
      if (sql.includes("SET status = 'success'")) return { rows: [] };
      if (sql.includes('UPDATE gateway_clients') && sql.includes('GREATEST')) return { rows: [] };
      if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) return { rows: [{ budget_limit: '100', budget_used: '0' }] };
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  test('014 旧审批（裸 sha256 无 hmac 前缀）在执行侧被强制重新审批', async () => {
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
    mockFor({
      id: 'ap-legacy', call_id: 'call-1', client_id: 'client-1', server_id: 'server-1',
      tool_name: 'update_assignee', status: 'approved',
      params_hash: 'f'.repeat(64), // 014 格式：无 hmac: 前缀
      expires_at: new Date(Date.now() + 60000),
      required_by: 'owner',
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'ap-legacy',
      params: { ticket_id: 'T-1', new_owner: 'bob' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/re-request approval/i);
    expect(mockMcpInvokeServer).not.toHaveBeenCalled();
    // 强制置 expired + 调用置 denied，避免旧审批被反复尝试
    expect(mockPoolQuery.mock.calls.some((c) => c[0].includes("SET status = 'expired'"))).toBe(true);
  });

  test('缺有效期的旧审批同样强制重新审批', async () => {
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
    mockFor({
      id: 'ap-noexp', call_id: 'call-1', client_id: 'client-1', server_id: 'server-1',
      tool_name: 'update_assignee', status: 'approved',
      params_hash: `hmac:${'a'.repeat(64)}`, expires_at: null, required_by: 'owner',
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'ap-noexp',
      params: { ticket_id: 'T-1', new_owner: 'bob' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/re-request approval/i);
  });

  test('管理员强制的审批：资源所有者不能自批（403 语义）', async () => {
    mockFor({
      id: 'ap-admin', call_id: 'call-1', client_id: 'client-1', owner_id: 'owner-1',
      tool_name: 'update_assignee', status: 'pending', required_by: 'admin',
      params_hash: `hmac:${'a'.repeat(64)}`, expires_at: new Date(Date.now() + 60000),
    });
    const asOwner = await decideApproval('ap-admin', { approve: true, ownerId: 'owner-1', actorId: 'owner-1' });
    expect(asOwner.success).toBe(false);
    expect(asOwner.error).toMatch(/仅管理员/);
  });

  test('管理员强制的审批：管理员可以批准', async () => {
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('SELECT a.*, g.owner_id')) {
        return {
          rows: [{
            id: 'ap-admin', call_id: 'call-1', client_id: 'client-1', owner_id: 'owner-1',
            tool_name: 'update_assignee', status: 'pending', required_by: 'admin',
            params_hash: `hmac:${'a'.repeat(64)}`, expires_at: new Date(Date.now() + 60000),
          }],
        };
      }
      if (sql.includes('UPDATE gateway_approvals') && sql.includes("status = $1")) {
        return { rows: [{ id: 'ap-admin', status: 'approved' }] };
      }
      if (sql.includes('UPDATE gateway_calls')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    const asAdmin = await decideApproval('ap-admin', { approve: true, isAdmin: true, actorId: 'admin-1' });
    expect(asAdmin.success).toBe(true);
  });

  test.each([
    ['旧哈希', canonicalParamsHash({}), new Date(Date.now() + 60000)],
    ['缺少哈希', null, new Date(Date.now() + 60000)],
    ['缺少有效期', `hmac:${'a'.repeat(64)}`, null],
  ])('批准时拒绝%s并置 expired', async (_case, hash, expiresAt) => {
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('SELECT a.*, g.owner_id')) {
        return {
          rows: [{
            id: 'ap-legacy', call_id: 'call-1', client_id: 'client-1', owner_id: 'owner-1',
            tool_name: 'update_assignee', status: 'pending', required_by: 'owner',
            params_hash: hash, expires_at: expiresAt,
          }],
        };
      }
      if (sql.includes("reason = 'approval_unbound_requires_reapproval'")) return { rows: [{ id: 'ap-legacy' }] };
      if (sql.includes("reason = 'approval_unbound'")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    const result = await decideApproval('ap-legacy', { approve: true, ownerId: 'owner-1', actorId: 'owner-1' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/params binding/i);
  });
});

test.each([['', 3600], ['0', 3600], ['bad', 3600], ['120', 120], ['999999', 604800]])(
  '审批有效期配置 %j 生效为 %i 秒', (value, expected) => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, GATEWAY_APPROVAL_TTL_SECONDS: value });
    try {
      expect(getApprovalTtlSeconds()).toBe(expected);
    } finally {
      env.restore();
    }
  }
);

describe('016-3 原子边界：并发只产生一次下游变更与一次扣费', () => {
  beforeEach(() => {
    __resetForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
  });

  test('同一 approval_id 12 路并发：仅 1 次下游调用、1 次预算预扣', async () => {
    // 模拟真实并发：审批状态机 + 缓存
    let approvalState = 'approved';
    let claimed = 0;
    let budgetHits = 0;
    let invokeCount = 0;

    const approvalRow = () => ({
      id: 'ap-conc', call_id: 'call-conc', client_id: 'client-1', server_id: 'server-1',
      tool_name: 'update_assignee', status: approvalState,
      params_hash: null, // 由下面的 liveParamsHash 覆盖
      expires_at: new Date(Date.now() + 60000),
      required_by: 'owner',
    });
    let liveParamsHash = null;

    mockPoolQuery.mockImplementation(async (sql, params) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_approvals WHERE id = $1 AND client_id')) {
        const row = approvalRow();
        row.params_hash = liveParamsHash;
        return { rows: [row] };
      }
      if (sql.includes('FROM gateway_policies')) {
        return { rows: [{ ...SELF_ALLOW, action: 'approve', cost_per_call: '0.25', tool_pattern: 'update_assignee' }] };
      }
      if (sql.includes("SET status = 'executing', claimed_at")) {
        // 真实原子性：只有第一次 approved→executing 成功
        if (approvalState !== 'approved') return { rows: [] };
        approvalState = 'executing';
        claimed += 1;
        return { rows: [{ id: 'ap-conc' }] };
      }
      if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) {
        budgetHits += 1;
        return { rows: [{ budget_limit: '100', budget_used: '0.25' }] };
      }
      if (sql.includes("SET status = 'running', decision = 'approved'")) return { rows: [] };
      if (sql.includes("SET status = 'success'")) return { rows: [] };
      if (sql.includes("SET status = 'used'")) { approvalState = 'used'; return { rows: [] }; }
      if (sql.includes('UPDATE gateway_clients') && sql.includes('GREATEST')) return { rows: [] };
      if (sql.includes("SET status = 'approved', claimed_at = NULL")) { approvalState = 'approved'; return { rows: [] }; }
      throw new Error(`unexpected query: ${sql}`);
    });

    // 先算出真实 HMAC（与执行侧一致的算法）
    const { selectPolicy: _sp } = await import('../../services/gatewayService.js');
    void _sp;
    const crypto = await import('crypto');
    const canonicalize = (v) => {
      if (Array.isArray(v)) return v.map(canonicalize);
      if (v && typeof v === 'object') {
        return Object.keys(v).sort().reduce((a, k) => { a[k] = canonicalize(v[k]); return a; }, {});
      }
      return v;
    };
    const key = crypto.createHash('sha256').update(`${process.env.ENCRYPTION_KEY}:gateway-approval-binding`).digest('hex');
    liveParamsHash = `hmac:${crypto.createHmac('sha256', key).update(JSON.stringify(canonicalize({ ticket_id: 'T-9', new_owner: 'bob' }))).digest('hex')}`;

    mockMcpInvokeServer.mockImplementation(async () => {
      invokeCount += 1;
      await new Promise((r) => setTimeout(r, 5));
      return { success: true, data: { result: { ok: true }, duration_ms: 5 } };
    });

    const results = await Promise.all(
      Array.from({ length: 12 }, () => callTool(client, {
        serverId: 'server-1', toolName: 'update_assignee', approvalId: 'ap-conc',
        params: { ticket_id: 'T-9', new_owner: 'bob' },
      }))
    );

    const succeeded = results.filter((r) => r.success);
    expect(succeeded).toHaveLength(1);
    expect(invokeCount).toBe(1);
    expect(budgetHits).toBe(1);
    expect(claimed).toBe(1);
    // 其余 11 路必须是被原子领取挡下的显式拒绝，而非静默成功
    expect(results.filter((r) => !r.success && /already claimed/i.test(r.error || '')).length).toBe(11);
  });

  test('同一 idempotency_key 12 路并发：只插入一次占位、只扣一次预算', async () => {
    let runningCallId = null;
    let budgetHits = 0;
    let invokeCount = 0;

    mockPoolQuery.mockImplementation(async (sql, params) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('INSERT INTO gateway_calls') && sql.includes('ON CONFLICT')) {
        if (runningCallId) return { rows: [] }; // 唯一索引冲突 → DO NOTHING
        runningCallId = 'call-idem';
        return { rows: [{ id: 'call-idem' }] };
      }
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) {
        if (!runningCallId) return { rows: [] };
        return { rows: [{ id: runningCallId, status: 'running', result_summary: {} }] };
      }
      if (sql.includes('FROM gateway_policies')) {
        return { rows: [{ ...SELF_ALLOW, action: 'allow', cost_per_call: '0.5' }] };
      }
      if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) {
        budgetHits += 1;
        return { rows: [{ budget_limit: '100', budget_used: '0.5' }] };
      }
      if (sql.includes("SET status = 'success'")) return { rows: [] };
      if (sql.includes('UPDATE gateway_clients') && sql.includes('GREATEST')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });

    mockMcpInvokeServer.mockImplementation(async () => {
      invokeCount += 1;
      await new Promise((r) => setTimeout(r, 5));
      return { success: true, data: { result: { ok: true } } };
    });

    const results = await Promise.all(
      Array.from({ length: 12 }, () => callTool(client, {
        serverId: 'server-1', toolName: 'read_file', params: { path: '/a' }, idempotencyKey: 'key-1',
      }))
    );

    expect(invokeCount).toBe(1);
    expect(budgetHits).toBe(1);
    // 至多一个成功执行，其余为 duplicate_call_in_flight（并发中）或缓存结果
    expect(results.filter((r) => r.success).length).toBeLessThanOrEqual(1);
    expect(results.filter((r) => !r.success && /duplicate_call_in_flight/i.test(r.error || '')).length)
      .toBe(12 - results.filter((r) => r.success).length);
  });
});

describe('016-3b ON CONFLICT 必须匹配部分唯一索引谓词', () => {
  // 真实缺陷（016 端到端验证发现）：uq_gateway_calls_idempotency 是部分唯一索引
  // `WHERE idempotency_key IS NOT NULL`，ON CONFLICT 推断必须带同一谓词，
  // 否则 PostgreSQL 报 "no unique or exclusion constraint matching the ON CONFLICT specification"，
  // 幂等占位直接失败 → 所有带幂等键的调用都会 500。
  beforeEach(() => {
    __resetForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Files', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
  });

  test('带幂等键的插入语句包含 WHERE idempotency_key IS NOT NULL', async () => {
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_policies')) return { rows: [{ ...SELF_ALLOW, action: 'allow', cost_per_call: '0' }] };
      if (sql.includes('INSERT INTO gateway_calls')) return { rows: [{ id: 'call-x' }] };
      if (sql.includes("SET status = 'success'")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    mockMcpInvokeServer.mockResolvedValue({ success: true, data: { result: {} } });

    await callTool(client, {
      serverId: 'server-1', toolName: 'read_file', params: {}, idempotencyKey: 'k-1',
    });

    const insert = mockPoolQuery.mock.calls.find((c) => c[0].includes('ON CONFLICT'));
    expect(insert).toBeDefined();
    expect(insert[0]).toContain('ON CONFLICT (client_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING');
  });
});

describe('016-4 中断恢复：结果不确定不盲目重放', () => {
  beforeEach(() => {
    __resetForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
  });

  test('下游结果不确定（超时/连接异常）→ needs_review，不退款、不释放审批', async () => {
    let approvalState = 'approved';
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_approvals WHERE id = $1 AND client_id')) {
        return {
          rows: [{
            id: 'ap-nd', call_id: 'call-nd', client_id: 'client-1', server_id: 'server-1',
            tool_name: 'update_assignee', status: approvalState,
            params_hash: `hmac:${'c'.repeat(64)}`, expires_at: new Date(Date.now() + 60000), required_by: 'owner',
          }],
        };
      }
      if (sql.includes('FROM gateway_policies')) {
        return { rows: [{ ...SELF_ALLOW, action: 'approve', cost_per_call: '1', tool_pattern: 'update_assignee' }] };
      }
      if (sql.includes("SET status = 'executing', claimed_at")) { approvalState = 'executing'; return { rows: [{ id: 'ap-nd' }] }; }
      if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) return { rows: [{ budget_limit: '100', budget_used: '1' }] };
      if (sql.includes("SET status = 'running', decision = 'approved'")) return { rows: [] };
      if (sql.includes("SET status = 'review'")) { approvalState = 'review'; return { rows: [] }; }
      if (sql.includes("SET status = 'needs_review'")) return { rows: [] };
      if (sql.includes('UPDATE gateway_clients') && sql.includes('GREATEST')) throw new Error('must not refund budget');
      if (sql.includes("SET status = 'approved', claimed_at = NULL")) throw new Error('must not release approval');
      throw new Error(`unexpected query: ${sql}`);
    });

    const crypto = await import('crypto');
    const canonicalize = (v) => {
      if (Array.isArray(v)) return v.map(canonicalize);
      if (v && typeof v === 'object') {
        return Object.keys(v).sort().reduce((a, k) => { a[k] = canonicalize(v[k]); return a; }, {});
      }
      return v;
    };
    const key = crypto.createHash('sha256').update(`${process.env.ENCRYPTION_KEY}:gateway-approval-binding`).digest('hex');
    const params = { ticket_id: 'T-3', new_owner: 'carol' };
    const hash = `hmac:${crypto.createHmac('sha256', key).update(JSON.stringify(canonicalize(params))).digest('hex')}`;
    // 覆盖为正确 hash
    const orig = mockPoolQuery.getMockImplementation();
    mockPoolQuery.mockImplementation(async (sql, p) => {
      if (sql.includes('FROM gateway_approvals WHERE id = $1 AND client_id')) {
        return {
          rows: [{
            id: 'ap-nd', call_id: 'call-nd', client_id: 'client-1', server_id: 'server-1',
            tool_name: 'update_assignee', status: 'approved',
            params_hash: hash, expires_at: new Date(Date.now() + 60000), required_by: 'owner',
          }],
        };
      }
      return orig(sql, p);
    });

    mockMcpInvokeServer.mockResolvedValue({ success: false, error: 'socket timeout', definitive: false });

    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'ap-nd', params,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('call_needs_manual_review');
    expect(result.data.status).toBe('needs_review');
    expect(approvalState).toBe('review');
    expect(mockEventEmit).toHaveBeenCalledWith(
      'gateway.call.needs_review',
      expect.objectContaining({ reason: 'socket timeout', budget_kept: true }),
      expect.anything()
    );
  });

  test('明确失败的调用不进入 needs_review（可安全重试）', async () => {
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_policies')) {
        return { rows: [{ ...SELF_ALLOW, action: 'allow', cost_per_call: '0' }] };
      }
      if (sql.includes('INSERT INTO gateway_calls')) return { rows: [{ id: 'call-d' }] };
      if (sql.includes("SET status = 'error'")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    mockMcpInvokeServer.mockResolvedValue({ success: false, error: 'HTTP 400: bad tool', definitive: true });

    const result = await callTool(client, { serverId: 'server-1', toolName: 'read_file', params: {} });
    expect(result.success).toBe(false);
    expect(result.data.status).toBe('error');
    expect(mockPoolQuery.mock.calls.some((c) => c[0].includes("SET status = 'needs_review'"))).toBe(false);
  });

  test('恢复扫描：running 调用与 executing 审批转入人工核查', async () => {
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes("SET status = 'needs_review', reason = 'stale_running_recovered'")) {
        return { rows: [{ id: 'call-stale', client_id: 'client-1', server_id: 'server-1', tool_name: 'update_assignee', approval_id: 'ap-stale' }] };
      }
      if (sql.includes("SET status = 'review'")) {
        return { rows: [{ id: 'ap-stale', call_id: 'call-stale', client_id: 'client-1', tool_name: 'update_assignee' }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const result = await recoverStaleCalls({ staleSeconds: 60 });
    expect(result.success).toBe(true);
    expect(result.data.calls_reviewed).toBe(1);
    expect(result.data.approvals_reviewed).toBe(1);
    expect(mockEventEmit).toHaveBeenCalledWith(
      'gateway.call.needs_review',
      expect.objectContaining({ reason: 'stale_recovered' }),
      expect.anything()
    );
  });

  test('needs_review 的调用遇到同幂等键重放时拒绝重放', async () => {
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) {
        return { rows: [{ id: 'call-nr', status: 'needs_review', result_summary: {} }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', params: {}, idempotencyKey: 'k-nr',
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('call_needs_manual_review');
    expect(mockMcpInvokeServer).not.toHaveBeenCalled();
  });
});

describe('016-6 完整参数绑定覆盖秘密值', () => {
  beforeEach(() => {
    __resetForTesting();
    __resetApprovalBindingKeyForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
  });

  test('批准后替换秘密值（api_key）被 HMAC 绑定拒绝', async () => {
    // 创建审批，捕获真实写入的 params_hash
    let capturedHash = null;
    mockPoolQuery.mockImplementation(async (sql, params) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_policies')) {
        return { rows: [{ ...SELF_ALLOW, action: 'approve', tool_pattern: 'call_api' }] };
      }
      if (sql.includes('INSERT INTO gateway_calls')) return { rows: [{ id: 'call-secret' }] };
      if (sql.includes('INSERT INTO gateway_approvals')) {
        capturedHash = params[5];
        return { rows: [{ id: 'ap-secret', call_id: 'call-secret', params_hash: params[5], expires_at: params[6], required_by: params[7] }] };
      }
      if (sql.includes('UPDATE gateway_calls SET approval_id')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });

    const created = await callTool(client, {
      serverId: 'server-1', toolName: 'call_api',
      params: { ticket_id: 'T-7', api_key: 'real-key-A' },
    });
    expect(created.data.status).toBe('pending_approval');
    expect(capturedHash).toMatch(/^hmac:[0-9a-f]{64}$/);

    // 用替换后的秘密值重试 → 必须拒绝
    mockPoolQuery.mockImplementation(async (sql) => {
      if (tablesQuery(sql)) return { rows: [] };
      if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
      if (sql.includes('FROM gateway_approvals WHERE id = $1 AND client_id')) {
        return {
          rows: [{
            id: 'ap-secret', call_id: 'call-secret', client_id: 'client-1', server_id: 'server-1',
            tool_name: 'call_api', status: 'approved', params_hash: capturedHash,
            expires_at: new Date(Date.now() + 60000), required_by: 'owner',
          }],
        };
      }
      if (sql.includes('FROM gateway_policies')) {
        return { rows: [{ ...SELF_ALLOW, action: 'approve', tool_pattern: 'call_api' }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const tampered = await callTool(client, {
      serverId: 'server-1', toolName: 'call_api', approvalId: 'ap-secret',
      params: { ticket_id: 'T-7', api_key: 'attacker-key-B' },
    });
    expect(tampered.success).toBe(false);
    expect(tampered.error).toBe('Approval params mismatch');
    expect(mockMcpInvokeServer).not.toHaveBeenCalled();
  });
});

describe('016-7 参数规范化必须保留特殊键名（__proto__ 绕过）', () => {
  // 真实缺陷（016 端到端验证发现）：canonicalize 用普通对象累加时
  // acc["__proto__"] = {...} 是原型赋值而非自有属性，该键被静默丢弃，
  // 于是 {"api_key":"x","__proto__":{...}} 与 {"api_key":"x"} 哈希相同 ——
  // 攻击者可在已批准的参数里夹带任意 __proto__ 载荷而通过绑定校验。
  let redactParams;
  beforeAll(async () => {
    ({ redactParams } = await import('../../services/gatewayService.js'));
  });

  test('redactParams 不丢弃 __proto__ / constructor 键', () => {
    const malicious = JSON.parse('{"api_key":"secret-value","__proto__":{"role":"admin"}}');
    const out = redactParams(malicious);
    expect(Object.keys(out)).toContain('__proto__');
    expect(Object.keys(out)).toContain('api_key');
    // 秘密值仍被脱敏
    expect(out.api_key).toBe('[REDACTED]');
    // 原型未被污染
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect({}.role).toBeUndefined();

    const ctor = JSON.parse('{"api_key":"secret-value","constructor":{"x":1}}');
    expect(Object.keys(redactParams(ctor))).toContain('constructor');
  });
});
