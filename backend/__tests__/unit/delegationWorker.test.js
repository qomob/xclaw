// 委托 worker 待办领取/重试测试
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockQuery = jest.fn();
const mockExecutor = jest.fn();
const mockRecompute = jest.fn();

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({
    query: mockQuery,
    connect: jest.fn(async () => ({ query: mockQuery, release: jest.fn() })),
  })),
  initPostgres: jest.fn(),
  closeConnections: jest.fn(),
}));
jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../../domains/execution/executor.js', () => ({
  executeDelegation: jest.fn(),
}));
jest.unstable_mockModule('../../domains/delegation/service.js', () => ({
  recomputeDelegationFromEvidence: mockRecompute,
}));

const { runOnce, processInboxOnce, sweepDeadlinesOnce } = await import('../../workers/delegationWorker.js');

function setup(claimedRows, executorImpl) {
  mockQuery.mockImplementation(async (sql) => {
    if (sql.includes('UPDATE dl_outbox') && sql.includes('RETURNING *')) return { rows: claimedRows };
    return { rows: [] };
  });
  mockExecutor.mockImplementation(executorImpl);
}

beforeEach(() => {
  mockQuery.mockReset();
  mockExecutor.mockReset();
  mockRecompute.mockReset();
});

describe('delegation worker', () => {
  test('dispatches queued outbox row and marks done', async () => {
    setup([{ id: 'o1', kind: 'delegation.dispatch', payload: { delegation_id: 'd1' }, attempts: 0 }], async () => ({ status: 'applied', change_ref: 'CH-1' }));
    const result = await runOnce({ limit: 5, executor: mockExecutor });
    expect(mockExecutor).toHaveBeenCalledWith('d1');
    expect(result.claimed).toBe(1);
    expect(result.results[0]).toMatchObject({ id: 'o1', status: 'done', outcome: 'applied' });
    const doneSql = mockQuery.mock.calls.find(([sql]) => sql.includes("status = 'done'"));
    expect(doneSql).toBeTruthy();
    expect(doneSql[1]).toEqual(['o1']);
  });

  test('retries when connector is not configured with backoff', async () => {
    setup([{ id: 'o2', kind: 'delegation.dispatch', payload: { delegation_id: 'd2' }, attempts: 0 }], async () => ({ status: 'skipped', reason: 'connector_not_configured' }));
    const result = await runOnce({ limit: 5, executor: mockExecutor });
    expect(result.results[0]).toMatchObject({ id: 'o2', status: 'retry', reason: 'connector_not_configured' });
    const retryCall = mockQuery.mock.calls.find(([sql]) => sql.includes("SET status = 'pending'"));
    expect(retryCall).toBeTruthy();
    expect(retryCall[1]).toEqual(['o2', 1, 'connector_not_configured', 5000]);
  });

  test('executor exception increments attempts and fails after max attempts', async () => {
    setup([{ id: 'o3', kind: 'delegation.dispatch', payload: { delegation_id: 'd3' }, attempts: 3 }], async () => { throw new Error('db down'); });
    const result = await runOnce({ limit: 5, executor: mockExecutor });
    expect(result.results[0]).toMatchObject({ id: 'o3', status: 'error' });
    const failedCall = mockQuery.mock.calls.find(([sql]) => sql.includes("status = 'failed'"));
    expect(failedCall).toBeTruthy();
    expect(failedCall[1]).toEqual(['o3', 4, 'db down']);
  });

  test('ignores non-dispatch outbox rows safely', async () => {
    setup([{ id: 'o4', kind: 'other.event', payload: {}, attempts: 0 }], async () => ({ status: 'x' }));
    const result = await runOnce({ limit: 5, executor: mockExecutor });
    expect(mockExecutor).not.toHaveBeenCalled();
    expect(result.results[0]).toMatchObject({ id: 'o4', status: 'ignored' });
  });

  test('merges pending inbox row into evidence and recomputes delegation', async () => {
    let inboxSelects = 0;
    mockQuery.mockImplementation(async (sql) => {
      if (sql.includes('SELECT * FROM dl_inbox') && sql.includes('FOR UPDATE SKIP LOCKED')) {
        inboxSelects += 1;
        if (inboxSelects === 1) {
          return { rows: [{
            source_id: 'helpdesk-a', event_id: 'ev-9', delegation_id: 'd9', payload_digest: 'digest-9',
            payload: { kind: 'acknowledged', occurred_at: '2026-12-01T09:11:00Z', acknowledged_by: 'U17', target: 'U17' },
          }] };
        }
        return { rows: [] };
      }
      if (sql.includes('SELECT digest FROM dl_evidence')) return { rows: [] };
      return { rows: [] };
    });
    mockRecompute.mockResolvedValue({ delegation: { outcome: 'qualified', phase: 'closed' }, evaluation: { outcome: 'qualified' } });
    const result = await processInboxOnce({ limit: 5 });
    expect(result.processed).toBe(1);
    expect(result.results[0]).toMatchObject({ status: 'processed', delegation_id: 'd9', outcome: 'qualified' });
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO dl_evidence'))).toBe(true);
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes("SET status = 'processed'"))).toBe(true);
    expect(mockRecompute).toHaveBeenCalledWith('d9', expect.objectContaining({ actor: 'worker', reasonCode: 'inbox_merged' }));
  });

  test('marks inbox digest conflict and moves delegation to review', async () => {
    let inboxSelects = 0;
    mockQuery.mockImplementation(async (sql) => {
      if (sql.includes('SELECT * FROM dl_inbox') && sql.includes('FOR UPDATE SKIP LOCKED')) {
        inboxSelects += 1;
        if (inboxSelects === 1) {
          return { rows: [{
            source_id: 'helpdesk-a', event_id: 'ev-conflict', delegation_id: 'd-conf', payload_digest: 'new-digest',
            payload: { kind: 'coverage' },
          }] };
        }
        return { rows: [] };
      }
      if (sql.includes('SELECT digest FROM dl_evidence')) return { rows: [{ digest: 'old-digest' }] };
      if (sql.includes('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE')) return { rows: [{ id: 'd-conf', phase: 'verifying' }] };
      if (sql.includes('SELECT COALESCE(MAX(seq)')) return { rows: [{ next_seq: 2 }] };
      return { rows: [] };
    });
    const result = await processInboxOnce({ limit: 5 });
    expect(result.results[0]).toMatchObject({ status: 'conflict', delegation_id: 'd-conf' });
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes("SET status = 'conflict'"))).toBe(true);
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes("SET phase = 'review'"))).toBe(true);
    expect(mockRecompute).not.toHaveBeenCalled();
  });

  test('deadline sweep escalates pending-without-coverage to review', async () => {
    mockQuery.mockImplementation(async (sql) => {
      if (sql.includes('SELECT id FROM dl_delegations') && sql.includes("deadline + INTERVAL '1 hour' < NOW()")) {
        return { rows: [{ id: 'd-sweep' }] };
      }
      if (sql.includes('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ id: 'd-sweep', phase: 'verifying', version: 1, outcome: 'pending' }] };
      }
      if (sql.includes('SELECT COALESCE(MAX(seq)')) return { rows: [{ next_seq: 3 }] };
      return { rows: [] };
    });
    mockRecompute.mockResolvedValue({
      delegation: { phase: 'verifying', outcome: 'pending' },
      evaluation: { outcome: 'pending', reason: 'awaiting_ack' },
    });
    const result = await sweepDeadlinesOnce({ limit: 5 });
    expect(result.checked).toBe(1);
    expect(result.results[0]).toMatchObject({ id: 'd-sweep', phase: 'review', reason: 'awaiting_ack' });
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes("SET phase = 'review'"))).toBe(true);
  });
});
