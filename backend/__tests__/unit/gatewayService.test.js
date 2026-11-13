import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockPoolQuery = jest.fn();
const mockMcpGetServerFresh = jest.fn();
const mockMcpInvokeServer = jest.fn();
const mockEventEmit = jest.fn();

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({ query: mockPoolQuery })),
}));

jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.unstable_mockModule('../../services/eventBus.js', () => ({
  default: {
    emit: mockEventEmit,
    on: jest.fn(),
  },
}));

jest.unstable_mockModule('../../services/mcpService.js', () => ({
  getMCPServerFresh: mockMcpGetServerFresh,
  invokeMCPServer: mockMcpInvokeServer,
  listMCPServers: jest.fn(),
  listToolsForServer: jest.fn(),
}));

jest.unstable_mockModule('../../core/utils.js', () => ({
  formatResponse: jest.fn((success, data, error) => ({
    success,
    ...(data && { data }),
    ...(error && { error }),
  })),
}));

const {
  __resetForTesting,
  hashGatewayKey,
  classifyRisk,
  redactParams,
  selectPolicy,
  normalizeAction,
  normalizeRisk,
  createClient,
  callTool,
  getSummary,
  createPolicy,
  exportCallsCsv,
} = await import('../../services/gatewayService.js');

const client = {
  id: 'client-1',
  name: 'Personal Agent Bridge',
  owner_id: 'owner-1',
  status: 'active',
  budget_limit: 100,
  budget_used: 0,
};

function tablesQuery(sql) {
  return sql.includes('CREATE TABLE') || sql.includes('CREATE UNIQUE INDEX') || sql.includes('CREATE INDEX');
}

describe('gatewayService', () => {
  beforeEach(() => {
    __resetForTesting();
    mockPoolQuery.mockReset();
    mockMcpGetServerFresh.mockReset();
    mockMcpInvokeServer.mockReset();
    mockEventEmit.mockReset();
  });

  describe('pure helpers', () => {
    test('hashes gateway keys deterministically without storing raw key', () => {
      const hash = hashGatewayKey('xg_test_key');
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hashGatewayKey('xg_test_key')).toBe(hash);
      expect(hashGatewayKey('xg_other')).not.toBe(hash);
    });

    test('classifies destructive tools as high risk and read tools as low risk', () => {
      expect(classifyRisk('delete_file')).toBe('high');
      expect(classifyRisk('transfer_funds')).toBe('high');
      expect(classifyRisk('read_file')).toBe('low');
      expect(classifyRisk('search_docs')).toBe('low');
      expect(classifyRisk('summarize')).toBe('medium');
    });

    test('redacts secret-bearing params recursively and truncates long strings', () => {
      const redacted = redactParams({
        query: 'hello',
        api_key: 'sk-live',
        nested: { authorization: 'Bearer abc', password: 'p@ss' },
        long: 'x'.repeat(2500),
      });
      expect(redacted.query).toBe('hello');
      expect(redacted.api_key).toBe('[REDACTED]');
      expect(redacted.nested.authorization).toBe('[REDACTED]');
      expect(redacted.nested.password).toBe('[REDACTED]');
      expect(redacted.long).toContain('[TRUNCATED]');
      expect(redacted.long.length).toBeLessThan(2100);
    });

    test('normalizes invalid action/risk values to safe defaults', () => {
      expect(normalizeAction('drop')).toBe('allow');
      expect(normalizeAction('deny')).toBe('deny');
      expect(normalizeRisk('critical')).toBe('low');
      expect(normalizeRisk('high')).toBe('high');
    });
  });

  describe('selectPolicy', () => {
    const base = { client_id: null, server_id: null, tool_pattern: '*', risk_level: 'low', cost_per_call: 0, max_calls_per_day: 0 };

    test('defaults to allow when no policy matches', () => {
      const result = selectPolicy([], 'server-1', 'read_file');
      expect(result.action).toBe('allow');
      expect(result.policy_id).toBeNull();
    });

    test('deny wins over a broader allow', () => {
      const result = selectPolicy([
        { ...base, id: 'allow-all', action: 'allow' },
        { ...base, id: 'deny-delete', tool_pattern: 'delete_*', action: 'deny' },
      ], 'server-1', 'delete_file');
      expect(result.action).toBe('deny');
      expect(result.policy_id).toBe('deny-delete');
    });

    test('matches client/server-scoped policies and exact tool names', () => {
      const result = selectPolicy([
        { ...base, id: 'global', action: 'allow' },
        { ...base, id: 'scoped', client_id: 'client-1', server_id: 'server-1', tool_pattern: 'read_file', action: 'approve', _clientMatch: true, cost_per_call: '0.25' },
      ], 'server-1', 'read_file');
      expect(result.action).toBe('approve');
      expect(result.policy_id).toBe('scoped');
      expect(result.cost_per_call).toBe(0.25);
    });

    test('does not match a policy scoped to a different server', () => {
      const result = selectPolicy([
        { ...base, id: 'other-server', server_id: 'server-2', action: 'deny' },
      ], 'server-1', 'delete_file');
      expect(result.action).toBe('allow');
    });
  });

  describe('createClient', () => {
    test('returns the raw key once and stores only its hash', async () => {
      mockPoolQuery.mockImplementation(async (sql, params) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('INSERT INTO gateway_clients')) {
          return {
            rows: [{
              id: 'client-1', name: params[0], owner_id: params[1], key_hash: params[2],
              key_prefix: params[3], status: 'active', budget_limit: params[4], budget_used: 0,
            }],
          };
        }
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await createClient({ name: 'My Agent', ownerId: 'owner-1', budgetLimit: 10 });
      expect(result.success).toBe(true);
      expect(result.data.key).toMatch(/^xg_/);
      expect(result.data.client.key_hash).toBeUndefined();
      expect(result.data.client.key_prefix).toBe(result.data.key.slice(0, 12));

      const insertParams = mockPoolQuery.mock.calls.find(c => c[0].includes('INSERT INTO gateway_clients'))[1];
      expect(insertParams[2]).toBe(hashGatewayKey(result.data.key));
      expect(insertParams[2]).not.toBe(result.data.key);
    });

    test('rejects an empty name', async () => {
      const result = await createClient({ name: '  ' });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/name is required/);
    });
  });

  describe('callTool', () => {
    test('denies a tool when a deny policy matches and writes an audit row', async () => {
      mockMcpGetServerFresh.mockResolvedValue({
        success: true,
        data: { id: 'server-1', name: 'Files', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
      });

      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
        if (sql.includes('FROM gateway_policies')) {
          return { rows: [{ id: 'p-deny', client_id: 'client-1', server_id: null, tool_pattern: 'delete_*', action: 'deny', risk_level: 'high', cost_per_call: 0, max_calls_per_day: 0 }] };
        }
        if (sql.includes('INSERT INTO gateway_calls')) {
          return { rows: [{ id: 'call-denied', status: 'denied' }] };
        }
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await callTool(client, {
        serverId: 'server-1',
        toolName: 'delete_file',
        params: { path: '/tmp/x' },
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/denied by policy/i);
      expect(result.data.call_id).toBe('call-denied');
      expect(mockMcpInvokeServer).not.toHaveBeenCalled();
    });

    test('denies when the budget is exhausted', async () => {
      mockMcpGetServerFresh.mockResolvedValue({
        success: true,
        data: { id: 'server-1', name: 'Files', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
      });

      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
        if (sql.includes('FROM gateway_policies')) {
          return { rows: [{ id: 'p-allow', client_id: null, server_id: null, tool_pattern: '*', action: 'allow', risk_level: 'low', cost_per_call: '1', max_calls_per_day: 0 }] };
        }
        if (sql.includes('INSERT INTO gateway_calls')) {
          return { rows: [{ id: 'call-budget', status: 'running' }] };
        }
        if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) {
          return { rows: [] };
        }
        // 016 原子边界重排：占位行先入，预算不足再把该行收敛为 denied
        if (sql.includes("SET status = 'denied', decision = 'deny', reason = 'budget_exceeded'")) {
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await callTool(client, { serverId: 'server-1', toolName: 'read_file', params: {} });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/budget exceeded/i);
      expect(mockMcpInvokeServer).not.toHaveBeenCalled();
      // 占位行必须收敛为 denied，不能留在 running（否则会被恢复扫描误判为中断）
      const denied = mockPoolQuery.mock.calls.find((c) => c[0].includes("reason = 'budget_exceeded'"));
      expect(denied).toBeDefined();
      expect(denied[1]).toEqual(['call-budget']);
    });

    test('executes an allowed tool and records the audit result', async () => {
      mockMcpGetServerFresh.mockResolvedValue({
        success: true,
        data: { id: 'server-1', name: 'Files', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
      });
      mockMcpInvokeServer.mockResolvedValue({
        success: true,
        data: { result: { content: 'ok' }, duration_ms: 12 },
      });

      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
        if (sql.includes('FROM gateway_policies')) {
          return { rows: [{ id: 'p-allow', client_id: null, server_id: null, tool_pattern: '*', action: 'allow', risk_level: 'low', cost_per_call: '0.5', max_calls_per_day: 0 }] };
        }
        if (sql.includes('UPDATE gateway_clients') && sql.includes('budget_used +')) {
          return { rows: [{ budget_limit: '100', budget_used: '1.5' }] };
        }
        if (sql.includes('INSERT INTO gateway_calls') && sql.includes('RETURNING id')) {
          return { rows: [{ id: 'call-ok' }] };
        }
        if (sql.includes('UPDATE gateway_calls')) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await callTool(client, {
        serverId: 'server-1',
        toolName: 'read_file',
        params: { path: '/tmp/x', api_key: 'secret' },
      });

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('success');
      expect(result.data.result).toEqual({ content: 'ok' });
      expect(result.data.cost).toBe(0.5);
      expect(mockMcpInvokeServer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'server-1' }),
        'read_file',
        expect.objectContaining({ path: '/tmp/x' }),
        'owner-1'
      );

      const insertParams = mockPoolQuery.mock.calls.find(c => c[0].includes('INSERT INTO gateway_calls'))[1];
      const storedParams = JSON.parse(insertParams[5]);
      expect(storedParams.api_key).toBe('[REDACTED]');
      expect(storedParams.path).toBe('/tmp/x');
    });

    test('creates an approval request instead of executing an approve-policy tool', async () => {
      mockMcpGetServerFresh.mockResolvedValue({
        success: true,
        data: { id: 'server-1', name: 'Files', status: 'active', endpoint: 'http://mcp', auth_type: 'none' },
      });

      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) return { rows: [] };
        if (sql.includes('FROM gateway_policies')) {
          return { rows: [{ id: 'p-approve', client_id: null, server_id: null, tool_pattern: '*', action: 'approve', risk_level: 'high', cost_per_call: 0, max_calls_per_day: 0 }] };
        }
        if (sql.includes('INSERT INTO gateway_calls') && sql.includes("'pending'")) {
          return { rows: [{ id: 'call-pending' }] };
        }
        if (sql.includes('INSERT INTO gateway_approvals')) {
          return { rows: [{ id: 'approval-1', call_id: 'call-pending' }] };
        }
        if (sql.includes('UPDATE gateway_calls SET approval_id')) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await callTool(client, { serverId: 'server-1', toolName: 'delete_file', params: { path: '/tmp/x' } });
      expect(result.success).toBe(true);
      expect(result.data.status).toBe('pending_approval');
      expect(result.data.approval_id).toBe('approval-1');
      expect(mockMcpInvokeServer).not.toHaveBeenCalled();
    });

    test('returns the cached result for a repeated idempotency key', async () => {
      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM gateway_calls WHERE client_id = $1 AND idempotency_key')) {
          return {
            rows: [{
              id: 'call-cached', status: 'success', decision: 'allow', risk_level: 'low',
              cost: '0.1', result_summary: { full: { ok: true } },
            }],
          };
        }
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await callTool(client, {
        serverId: 'server-1',
        toolName: 'read_file',
        params: {},
        idempotencyKey: 'idem-1',
      });
      expect(result.success).toBe(true);
      expect(result.data.cached).toBe(true);
      expect(result.data.result).toEqual({ ok: true });
      expect(mockMcpGetServerFresh).not.toHaveBeenCalled();
      expect(mockMcpInvokeServer).not.toHaveBeenCalled();
    });
  });

  describe('createPolicy', () => {
    test('rejects negative cost', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] });
      const result = await createPolicy({ costPerCall: -1 });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/must be >= 0/);
    });
  });

  describe('exportCallsCsv', () => {
    test('exports redacted audit metadata as escaped CSV', async () => {
      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM gateway_calls c')) {
          return {
            rows: [{
              created_at: new Date('2026-10-22T00:00:00Z'),
              client_name: 'Muse "personal" agent',
              server_id: 'server-1',
              tool_name: 'read_file',
              decision: 'allow',
              status: 'success',
              risk_level: 'low',
              cost: '0.5',
              duration_ms: 12,
              params_redacted: { path: '/tmp/a', api_key: '[REDACTED]' },
            }],
          };
        }
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await exportCallsCsv({ isAdmin: true });
      expect(result.success).toBe(true);
      expect(result.data.count).toBe(1);
      expect(result.data.csv).toContain('"created_at"');
      expect(result.data.csv).toContain('"Muse ""personal"" agent"');
      expect(result.data.csv).toContain('"read_file"');
      expect(result.data.csv).toContain('[REDACTED]');
    });
  });

  describe('getSummary', () => {
    test('aggregates control-plane counters', async () => {
      mockPoolQuery.mockImplementation(async (sql) => {
        if (tablesQuery(sql)) return { rows: [] };
        if (sql.includes('FROM nodes')) return { rows: [{ total: 10, online: 4 }] };
        if (sql.includes('FROM skills')) return { rows: [{ total: 7 }] };
        if (sql.includes('FROM mcp_servers')) return { rows: [{ total: 3, active: 2 }] };
        if (sql.includes('FROM gateway_clients WHERE status')) return { rows: [{ active: 2 }] };
        if (sql.includes('FROM gateway_calls c') && sql.includes('success_24h')) {
          return { rows: [{ calls_24h: 12, success_24h: 9, denied_24h: 2, cost_24h: '1.5' }] };
        }
        if (sql.includes('FROM gateway_approvals a')) return { rows: [{ pending: 1 }] };
        if (sql.includes('GROUP BY c.tool_name')) return { rows: [{ tool_name: 'read_file', calls: 5, denied: 1 }] };
        if (sql.includes('GROUP BY g.name')) return { rows: [{ name: 'My Agent', calls: 5, cost: '0.5' }] };
        throw new Error(`unexpected query: ${sql}`);
      });

      const result = await getSummary({ isAdmin: true });
      expect(result.success).toBe(true);
      expect(result.data.agents).toEqual({ total: 10, online: 4 });
      expect(result.data.mcp).toEqual({ servers_total: 3, servers_active: 2 });
      expect(result.data.gateway.calls_24h).toBe(12);
      expect(result.data.gateway.denied_24h).toBe(2);
      expect(result.data.gateway.cost_24h).toBe(1.5);
      expect(result.data.gateway.pending_approvals).toBe(1);
      expect(result.data.top_tools[0].tool_name).toBe('read_file');
    });
  });
});
