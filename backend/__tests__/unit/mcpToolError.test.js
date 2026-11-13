// 016 阶段四回归：MCP 工具级错误（result.isError）不能被当成成功
//
// 已复现缺陷：MCP 规范用 result.isError=true 表达「工具执行失败」，
// 但 invokeMCPServer 只看 responseBody.error（JSON-RPC 层），
// 于是 isError=true 被记为 success：Gateway 消耗审批、把调用标记成功，
// 工单随之进入验收流程，而下游其实没有执行任何写入。
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockQuery = jest.fn();
const mockSafeFetch = jest.fn();
const mockRedis = { hgetall: jest.fn(async () => ({})), hset: jest.fn(), sadd: jest.fn(), srem: jest.fn(), smembers: jest.fn(async () => []) };

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({ query: mockQuery, connect: jest.fn() })),
  getRedis: jest.fn(() => mockRedis),
}));

jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('../../services/eventBus.js', () => ({
  default: { emit: jest.fn(), on: jest.fn() },
}));

jest.unstable_mockModule('../../core/httpGuard.js', () => ({
  safeFetch: mockSafeFetch,
}));

jest.unstable_mockModule('../../core/utils.js', () => ({
  generateUUID: jest.fn(() => 'uuid'),
  formatResponse: jest.fn((success, data, error) => ({
    success,
    ...(data !== null && data !== undefined && { data }),
    ...(error && { error }),
  })),
}));

const { invokeMCPServer } = await import('../../services/mcpService.js');

const server = {
  id: 'srv-1',
  name: 'TicketSystem',
  endpoint: 'http://mcp.internal/rpc',
  status: 'active',
  auth_type: 'none',
  auth_config: {},
  allow_private: true,
};

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockSafeFetch.mockReset();
  // ensureTables + 日志写入
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('016-10 MCP result.isError 必须判为失败', () => {
  test('isError=true 返回成功信封 → 判为失败且 definitive（下游明确未执行）', async () => {
    mockSafeFetch.mockResolvedValue(jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        isError: true,
        content: [{ type: 'text', text: 'assignee not found: Carol' }],
      },
    }));

    const result = await invokeMCPServer(server, 'update_assignee', { ticket_id: 'T-1' }, 'caller');
    expect(result.success).toBe(false);
    expect(result.definitive).toBe(true);
    expect(result.tool_error).toBe(true);
    expect(result.error).toMatch(/assignee not found/);
  });

  test('isError=false 仍判为成功（不误伤正常返回）', async () => {
    mockSafeFetch.mockResolvedValue(jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: false, content: [{ type: 'text', text: '{"owner":"bob"}' }] },
    }));

    const result = await invokeMCPServer(server, 'update_assignee', { ticket_id: 'T-1' }, 'caller');
    expect(result.success).toBe(true);
  });

  test('无 isError 字段的普通成功返回仍判为成功', async () => {
    mockSafeFetch.mockResolvedValue(jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'ok' }] },
    }));

    const result = await invokeMCPServer(server, 'get_ticket', {}, 'caller');
    expect(result.success).toBe(true);
  });

  test('isError=true 且 content 为多条时合并错误文本', async () => {
    mockSafeFetch.mockResolvedValue(jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        isError: true,
        content: [
          { type: 'text', text: 'validation failed' },
          { type: 'text', text: 'field: new_owner' },
        ],
      },
    }));

    const result = await invokeMCPServer(server, 'update_assignee', {}, 'caller');
    expect(result.success).toBe(false);
    expect(result.error).toBe('validation failed | field: new_owner');
  });

  test('isError=true 但无 content 文本时给出兜底错误信息', async () => {
    mockSafeFetch.mockResolvedValue(jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true },
    }));

    const result = await invokeMCPServer(server, 'update_assignee', {}, 'caller');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/isError/);
  });

  test('JSON-RPC 层 error 仍按原有路径处理且 definitive', async () => {
    mockSafeFetch.mockResolvedValue(jsonResponse({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'Invalid params' },
    }));
    const result = await invokeMCPServer(server, 'update_assignee', {}, 'caller');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid params/);
    expect(result.definitive).toBe(true);
  });

  test('网络异常仍是 non-definitive（可能已执行，需人工核查）', async () => {
    mockSafeFetch.mockRejectedValue(new Error('socket hang up'));
    const result = await invokeMCPServer(server, 'update_assignee', {}, 'caller');
    expect(result.success).toBe(false);
    expect(result.definitive).toBe(false);
  });
});
