// 网关事务内原语测试（V5 §5.3 要求的新旧路径共享事务边界）
import { jest, describe, test, expect } from '@jest/globals';

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({ query: jest.fn(async () => ({ rows: [] })) })),
}));
jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../../services/eventBus.js', () => ({
  default: { emit: jest.fn(), on: jest.fn() },
}));
jest.unstable_mockModule('../../services/mcpService.js', () => ({
  getMCPServerFresh: jest.fn(),
  invokeMCPServer: jest.fn(),
  listMCPServers: jest.fn(),
  listToolsForServer: jest.fn(),
}));
jest.unstable_mockModule('../../core/utils.js', () => ({
  formatResponse: jest.fn((success, data, error) => ({ success, ...(data && { data }), ...(error && { error }) })),
}));

const {
  reserveBudgetWith,
  refundBudgetWith,
  claimApprovalWith,
  releaseApprovalClaimWith,
} = await import('../../services/gatewayService.js');

function fakeDb(rows = []) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows };
    },
  };
}

describe('gateway transaction-scoped primitives', () => {
  test('reserveBudgetWith uses the supplied db and does not charge zero cost', async () => {
    const db = fakeDb();
    const zero = await reserveBudgetWith(db, 'client-1', 0);
    expect(zero.ok).toBe(true);
    expect(db.calls.length).toBe(0);

    const db2 = fakeDb([{ budget_limit: 100, budget_used: 10 }]);
    const result = await reserveBudgetWith(db2, 'client-1', 5);
    expect(result).toEqual({ ok: true, budget_limit: 100, budget_used: 10 });
    expect(db2.calls[0].sql).toContain('UPDATE gateway_clients');
    expect(db2.calls[0].params).toEqual(['client-1', 5]);
  });

  test('reserveBudgetWith reports budget_exceeded when no row updated', async () => {
    const db = fakeDb([]);
    expect(await reserveBudgetWith(db, 'client-1', 5)).toEqual({ ok: false, reason: 'budget_exceeded' });
  });

  test('refundBudgetWith decrements once via supplied db', async () => {
    const db = fakeDb();
    await refundBudgetWith(db, 'client-1', 3);
    expect(db.calls.length).toBe(1);
    expect(db.calls[0].sql).toContain('GREATEST(0, budget_used - $2)');
    expect(db.calls[0].params).toEqual(['client-1', 3]);
  });

  test('claimApprovalWith returns claimed row or null', async () => {
    const db = fakeDb([{ id: 'appr-1' }]);
    expect(await claimApprovalWith(db, 'appr-1', 'client-1')).toEqual({ id: 'appr-1' });
    expect(db.calls[0].sql).toContain("status = 'executing'");

    const dbEmpty = fakeDb([]);
    expect(await claimApprovalWith(dbEmpty, 'appr-1', 'client-1')).toBeNull();
  });

  test('releaseApprovalClaimWith reverts executing claim', async () => {
    const db = fakeDb();
    await releaseApprovalClaimWith(db, 'appr-1');
    expect(db.calls[0].sql).toContain("SET status = 'approved'");
    expect(db.calls[0].params).toEqual(['appr-1']);
  });
});
