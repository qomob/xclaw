// 受控写入执行器：跳过路径与连接器解析测试
import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';

const mockQuery = jest.fn();
const mockRelease = jest.fn();
const mockClient = { query: mockQuery, release: mockRelease };
const mockPool = { connect: jest.fn(async () => mockClient) };
const mockCreateHttpConnector = jest.fn(() => ({ applyConditional: jest.fn() }));
const mockReserve = jest.fn(async () => ({ ok: true }));
const mockRefund = jest.fn(async () => {});

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => mockPool),
  initPostgres: jest.fn(),
  closeConnections: jest.fn(),
}));
jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../../services/gatewayService.js', () => ({
  redactParams: (p) => p,
  reserveBudgetWith: mockReserve,
  refundBudgetWith: mockRefund,
}));
jest.unstable_mockModule('../../domains/connectors/sdk.js', () => ({
  createHttpConnector: mockCreateHttpConnector,
}));

const { executeDelegation, connectorFromAgreement } = await import('../../domains/execution/executor.js');

function setupDb({ delegation = null, agreement = null, control = null, intent = null } = {}) {
  mockQuery.mockImplementation(async (sql) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('SELECT * FROM dl_delegations')) return { rows: delegation ? [delegation] : [] };
    if (sql.includes('SELECT * FROM dl_agreements')) return { rows: agreement ? [agreement] : [] };
    if (sql.includes('SELECT * FROM dl_controls')) return { rows: control ? [control] : [] };
    if (sql.includes('SELECT * FROM dl_intents')) return { rows: intent ? [intent] : [] };
    return { rows: [] };
  });
}

const originalEnv = { ...process.env };
beforeEach(() => {
  mockQuery.mockReset();
  mockRelease.mockReset();
  mockCreateHttpConnector.mockClear();
  mockReserve.mockClear();
  mockRefund.mockClear();
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('delegation executor', () => {
  test('skips when delegation missing or phase not queued', async () => {
    setupDb({ delegation: null });
    expect(await executeDelegation('d-missing')).toEqual({ status: 'skipped', reason: 'delegation_not_found' });
    expect(mockQuery.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);

    setupDb({ delegation: { id: 'd1', phase: 'collecting' } });
    expect(await executeDelegation('d1')).toEqual({ status: 'skipped', reason: 'phase_collecting' });
  });

  test('skips shadow/non-controlled agreement and disabled control', async () => {
    setupDb({
      delegation: { id: 'd1', phase: 'queued', agreement_id: 'agr', revision: 1 },
      agreement: { agreement_id: 'agr', revision: 1, mode: 'shadow', rules: {}, snapshot: {} },
    });
    expect(await executeDelegation('d1')).toEqual({ status: 'skipped', reason: 'agreement_not_controlled' });

    setupDb({
      delegation: { id: 'd1', phase: 'queued', agreement_id: 'agr', revision: 1 },
      agreement: { agreement_id: 'agr', revision: 1, mode: 'controlled', rules: {}, snapshot: {} },
      control: { enabled: false, epoch: 1, revoked_at: null },
    });
    expect(await executeDelegation('d1')).toEqual({ status: 'skipped', reason: 'control_disabled' });
  });

  test('skips before state change when connector is not configured', async () => {
    setupDb({
      delegation: { id: 'd1', phase: 'queued', agreement_id: 'agr', revision: 1 },
      agreement: { agreement_id: 'agr', revision: 1, mode: 'controlled', rules: {}, snapshot: {} },
      control: { enabled: true, epoch: 1, revoked_at: null },
      intent: { intent_version: 1, expires_at: new Date(Date.now() + 60000).toISOString(), target: 'U17', source_version: 'v36' },
    });
    process.env.DELEGATION_CONNECTOR_URL = '';
    expect(await executeDelegation('d1')).toEqual({ status: 'skipped', reason: 'connector_not_configured' });
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
  });

  test('connectorFromAgreement builds HTTP connector from rules and env token', () => {
    const agreement = {
      rules: JSON.stringify({ connector: { base_url: 'http://127.0.0.1:9999', token_env: 'MY_CONN_TOKEN' } }),
      snapshot: '{}',
    };
    process.env.MY_CONN_TOKEN = 'tok-123';
    const connector = connectorFromAgreement(agreement, process.env);
    expect(connector).toBeTruthy();
    expect(mockCreateHttpConnector).toHaveBeenCalledWith({ baseUrl: 'http://127.0.0.1:9999', apiKey: 'tok-123' });
    expect(connectorFromAgreement({ rules: '{}', snapshot: '{}' }, {})).toBeNull();
  });
});
