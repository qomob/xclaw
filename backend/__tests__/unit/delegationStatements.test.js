// 对账单仅计量 controlled 模式（shadow 不预扣、不进清单）
import { jest, describe, test, expect } from '@jest/globals';

const mockQuery = jest.fn();

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({
    query: mockQuery,
    connect: jest.fn(async () => ({ query: mockQuery, release: jest.fn() })),
  })),
}));
jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { createStatement } = await import('../../domains/delegation/service.js');

describe('statement eligibility', () => {
  test('only controlled delegations are selected for statements', async () => {
    const calls = [];
    mockQuery.mockImplementation(async (sql, params) => {
      calls.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('SELECT * FROM dl_agreements')) return { rows: [{ agreement_id: 'agr-a-s', revision: 1, customer_org: 'A', provider_org: 'S' }] };
      if (sql.includes('SELECT * FROM dl_statements')) return { rows: [] };
      if (sql.includes('FROM dl_delegations d') && sql.includes("d.outcome = 'qualified'")) return { rows: [] };
      if (sql.includes('INSERT INTO dl_statements')) {
        return { rows: [{ id: 'stmt-1', agreement_id: 'agr-a-s', revision: 1, period_start: new Date(params[2]), period_end: new Date(params[3]), version: 1, state: 'draft', digest: params[5], created_at: new Date(), updated_at: new Date() }] };
      }
      return { rows: [] };
    });
    const result = await createStatement({ agreement_id: 'agr-a-s', revision: 1, period_start: '2026-12-01T00:00:00Z', period_end: '2027-01-01T00:00:00Z' });
    expect(result.statement.id).toBe('stmt-1');
    const eligibility = calls.find((c) => c.sql.includes('FROM dl_delegations d') && c.sql.includes("d.outcome = 'qualified'"));
    expect(eligibility).toBeTruthy();
    expect(eligibility.sql).toContain("d.mode = 'controlled'");
  });
});
