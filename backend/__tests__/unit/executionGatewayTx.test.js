// 执行域事务原语：recordCall / recordEffect
import { jest, describe, test, expect } from '@jest/globals';

jest.unstable_mockModule('../../services/gatewayService.js', () => ({
  redactParams: (p) => p,
}));

const { recordCall, updateCall, recordEffect, updateEffect } = await import('../../domains/execution/gatewayTx.js');

function fakeDb(...responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return queue.shift() ?? { rows: [] };
    },
  };
}

describe('execution gatewayTx primitives', () => {
  test('recordCall inserts gateway_calls with idempotency key and returns row', async () => {
    const row = { id: 'call-1', status: 'running' };
    const db = fakeDb({ rows: [row] });
    const result = await recordCall(db, {
      clientId: 'client-1', toolName: 'update_assignee',
      params: { object_ref: 'T-1042', target: 'U17' }, cost: 5, idempotencyKey: 'dl:req-1',
    });
    expect(result).toBe(row);
    expect(db.calls[0].sql).toContain('INSERT INTO gateway_calls');
    expect(db.calls[0].params[0]).toBe('client-1');
    expect(db.calls[0].params[9]).toBe('dl:req-1');
    expect(db.calls[0].params[8]).toBe(5);
  });

  test('recordCall falls back to existing call on idempotency conflict', async () => {
    const existing = { id: 'call-existing' };
    const db = fakeDb({ rows: [] }, { rows: [existing] });
    const result = await recordCall(db, { clientId: 'client-1', toolName: 't', idempotencyKey: 'k' });
    expect(result).toBe(existing);
    expect(db.calls[1].sql).toContain('SELECT * FROM gateway_calls');
  });

  test('recordEffect inserts dl_effects and falls back to existing', async () => {
    const row = { id: 'eff-1', state: 'in_flight' };
    const db1 = fakeDb({ rows: [row] });
    const first = await recordEffect(db1, { delegationId: 'd1', intentVersion: 1, requestId: 'r1', state: 'in_flight', hold: 'held', reservedUnits: 5 });
    expect(first).toBe(row);
    expect(db1.calls[0].sql).toContain('INSERT INTO dl_effects');

    const db2 = fakeDb({ rows: [] }, { rows: [row] });
    const replay = await recordEffect(db2, { delegationId: 'd1', intentVersion: 1, requestId: 'r1' });
    expect(replay).toBe(row);
    expect(db2.calls[1].sql).toContain('SELECT * FROM dl_effects');
  });

  test('updateCall and updateEffect apply only provided transitions', async () => {
    const db1 = fakeDb({ rows: [{ id: 'call-1', status: 'success' }] });
    const c = await updateCall(db1, 'call-1', { status: 'success', resultSummary: { change_ref: 'CH-1' }, durationMs: 12 });
    expect(c.status).toBe('success');
    expect(db1.calls[0].sql).toContain('UPDATE gateway_calls');
    expect(db1.calls[0].params[1]).toBe('success');

    const db2 = fakeDb({ rows: [{ id: 'eff-1', state: 'applied' }] });
    const e = await updateEffect(db2, 'eff-1', { state: 'applied', hold: 'consumed', changeRef: 'CH-1' });
    expect(e.state).toBe('applied');
    expect(db2.calls[0].sql).toContain('UPDATE dl_effects');
  });
});
