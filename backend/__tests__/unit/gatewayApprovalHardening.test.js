// Gateway 审批加固（014）单元测试：有效期 / 参数绑定 / 原子领取 / 失败释放
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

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

const { __resetForTesting, callTool, decideApproval } = await import('../../services/gatewayService.js');

const client = { id: 'client-1', owner_id: 'owner-1', status: 'active', budget_limit: 100, budget_used: 0 };
const APPROVE_POLICY = {
  id: 'p-approve', client_id: null, server_id: null, tool_pattern: '*',
  action: 'approve', risk_level: 'high', cost_per_call: 0, max_calls_per_day: 0,
};

function tablesQuery(sql) {
  return sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX');
}

function baseMock(overrides = {}) {
  mockPoolQuery.mockImplementation(async (sql, params) => {
    if (tablesQuery(sql)) return { rows: [] };
    if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
    if (sql.includes('FROM gateway_approvals WHERE id = $1 AND client_id')) {
      return {
        rows: overrides.approval
          ? [{ required_by: 'admin', policy_id: APPROVE_POLICY.id, ...overrides.approval }]
          : [],
      };
    }
    if (sql.includes('FROM gateway_approvals a') && sql.includes('JOIN gateway_clients g')) {
      return { rows: overrides.approval ? [overrides.approval] : [] };
    }
    if (sql.includes('FROM gateway_policies')) return { rows: [APPROVE_POLICY] };
    if (sql.includes('INSERT INTO gateway_calls') && sql.includes("'pending'")) {
      return { rows: [{ id: 'call-pending' }] };
    }
    if (sql.includes('INSERT INTO gateway_approvals')) {
      return { rows: [{ id: 'approval-1', call_id: 'call-pending', params_hash: params[5], expires_at: params[6], required_by: params[7] }] };
    }
    if (sql.includes('UPDATE gateway_calls SET approval_id')) return { rows: [] };
    if (sql.includes("SET status = 'executing', claimed_at")) {
      return { rows: overrides.claimFails ? [] : [{ id: 'approval-1' }] };
    }
    if (sql.includes("SET status = 'used'")) return { rows: [] };
    if (sql.includes("SET status = 'review'")) return { rows: [] };
    if (sql.includes("SET status = 'approved', claimed_at = NULL")) return { rows: [] };
    if (sql.includes("SET status = 'needs_review'")) return { rows: [] };
    if (sql.includes("reason = 'approval_unbound_requires_reapproval'")) return { rows: [] };
    if (sql.includes("reason = 'approval_unbound'")) return { rows: [] };
    if (sql.includes("SET status = 'running', decision = 'approved'")) return { rows: [] };
    if (sql.includes("SET status = 'success'")) return { rows: [] };
    if (sql.includes("SET status = 'error'")) return { rows: [] };
    if (sql.includes('UPDATE gateway_clients') && sql.includes('GREATEST')) return { rows: [] };
    if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) return { rows: [{ budget_limit: '100', budget_used: '0' }] };
    if (overrides.extra && overrides.extra(sql, params)) return overrides.extra(sql, params);
    throw new Error(`unexpected query: ${sql}`);
  });
}

async function createApproval(params) {
  baseMock();
  mockMcpGetServerFresh.mockResolvedValue({
    success: true,
    data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
  });
  const result = await callTool(client, { serverId: 'server-1', toolName: 'update_assignee', params });
  expect(result.success).toBe(true);
  expect(result.data.status).toBe('pending_approval');
  const insertCall = mockPoolQuery.mock.calls.find((c) => c[0].includes('INSERT INTO gateway_approvals'));
  return { approvalId: result.data.approval_id, paramsHash: insertCall[1][5], expiresAt: insertCall[1][6], responseExpiresAt: result.data.expires_at };
}

describe('gateway 审批加固（014）', () => {
  beforeEach(() => {
    __resetForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
    delete process.env.GATEWAY_APPROVAL_TTL_SECONDS;
    mockMcpGetServerFresh.mockResolvedValue({
      success: true,
      data: { id: 'server-1', name: 'Tickets', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
    });
  });

  test('创建审批时写入有效期与参数绑定哈希，并在响应中返回有效期', async () => {
    process.env.GATEWAY_APPROVAL_TTL_SECONDS = '120';
    const { paramsHash, expiresAt, responseExpiresAt } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    // 016：完整参数 HMAC 绑定（秘密值参与绑定），不再是脱敏参数的裸 sha256
    expect(paramsHash).toMatch(/^hmac:[0-9a-f]{64}$/);
    expect(expiresAt).toBeInstanceOf(Date);
    const ttl = expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(110 * 1000);
    expect(ttl).toBeLessThanOrEqual(120 * 1000);
    expect(new Date(responseExpiresAt).getTime()).toBe(expiresAt.getTime());
  });

  test('重试参数替换（换负责人）被参数绑定拒绝', async () => {
    const { paramsHash } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() + 60 * 1000),
      },
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-1001', new_owner: 'mallory' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Approval params mismatch');
    expect(mockMcpInvokeServer).not.toHaveBeenCalled();
    // 塞回正确参数可以继续（审批未被烧掉）
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() + 60 * 1000),
      },
    });
    mockMcpInvokeServer.mockResolvedValue({ success: true, data: { result: { ok: true }, duration_ms: 5 } });
    const retry = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-1001', new_owner: 'bob' },
    });
    expect(retry.success).toBe(true);
  });

  test('替换目标（换工单 ID）同样被拒绝', async () => {
    const { paramsHash } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() + 60 * 1000),
      },
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-2002', new_owner: 'bob' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Approval params mismatch');
  });

  test('过期审批无法执行并被标记 expired', async () => {
    const { paramsHash } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() - 1000),
      },
      extra: (sql) => (sql.includes("SET status = 'expired'")
        ? { rows: [] }
        : (sql.includes("SET status = 'denied', decision = 'deny', reason = 'approval_expired'") ? { rows: [] } : undefined)),
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-1001', new_owner: 'bob' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Approval expired');
    expect(mockMcpInvokeServer).not.toHaveBeenCalled();
  });

  test('过期审批无法被批准（decideApproval fail-closed）', async () => {
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', owner_id: 'owner-1',
        tool_name: 'update_assignee', status: 'pending', params_hash: `hmac:${'a'.repeat(64)}`,
        expires_at: new Date(Date.now() - 1000),
      },
      extra: (sql) => (sql.includes("SET status = 'expired'")
        ? { rows: [{ id: 'approval-1' }] }
        : (sql.includes("reason = 'approval_expired', completed_at = NOW()") ? { rows: [] } : undefined)),
    });
    const result = await decideApproval('approval-1', { approve: true, ownerId: 'owner-1', actorId: 'owner-1' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Approval expired');
  });

  test('并发领取：同一审批第二次执行被原子领取挡下', async () => {
    const { paramsHash } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() + 60 * 1000),
      },
      claimFails: true,
    });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-1001', new_owner: 'bob' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/already claimed/i);
    expect(mockMcpInvokeServer).not.toHaveBeenCalled();
  });

  test('执行成功：审批从 executing 置 used（一次性消耗）', async () => {
    const { paramsHash } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() + 60 * 1000),
      },
    });
    mockMcpInvokeServer.mockResolvedValue({ success: true, data: { result: { owner: 'bob' }, duration_ms: 5 } });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-1001', new_owner: 'bob' },
    });
    expect(result.success).toBe(true);
    const usedUpdate = mockPoolQuery.mock.calls.find((c) => c[0].includes("SET status = 'used'"));
    expect(usedUpdate[0]).toContain("status = 'executing'");
  });

  test('执行失败（明确失败）：审批退回 approved 可重试（零成本策略不触发预算预扣/退款）', async () => {
    const { paramsHash } = await createApproval({ ticket_id: 'T-1001', new_owner: 'bob' });
    baseMock({
      approval: {
        id: 'approval-1', call_id: 'call-pending', client_id: 'client-1', server_id: 'server-1',
        tool_name: 'update_assignee', status: 'approved', params_hash: paramsHash,
        expires_at: new Date(Date.now() + 60 * 1000),
      },
    });
    // definitive=true：下游给了明确失败响应，必然未执行 → 可安全重试
    mockMcpInvokeServer.mockResolvedValue({ success: false, error: 'HTTP 500: boom', definitive: true });
    const result = await callTool(client, {
      serverId: 'server-1', toolName: 'update_assignee', approvalId: 'approval-1',
      params: { ticket_id: 'T-1001', new_owner: 'bob' },
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('HTTP 500: boom');
    const revert = mockPoolQuery.mock.calls.find((c) => c[0].includes("SET status = 'approved', claimed_at = NULL"));
    expect(revert).toBeDefined();
    expect(mockEventEmit).toHaveBeenCalledWith('gateway.call.completed', expect.objectContaining({ status: 'error' }), expect.anything());
  });
});
