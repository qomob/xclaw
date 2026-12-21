// V5 委托路由契约测试（不依赖数据库；验证头/ETag/状态码/响应形状）
import { jest, describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';

class MockDelegationError extends Error {
  constructor(message, { status = 400, code = 'delegation_error', details = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const calls = [];
const delegation = {
  id: '11111111-1111-4111-8111-111111111111',
  agreement_id: 'agr-a-s', revision: 1, object_ref: 'T-1042', source_id: 'helpdesk-a',
  episode: '3', source_version: 'v36', version: 1, mode: 'shadow', phase: 'collecting',
  execution: 'none', outcome: 'pending', dispute: 'none',
  t0: '2026-12-01T09:00:00.000Z', deadline: '2026-12-01T09:15:00.000Z',
  allowed_commands: ['propose', 'revoke'],
};

const serviceMock = {
  DelegationError: MockDelegationError,
  etagForVersion: (v) => `"${v}"`,
  putAgreement: jest.fn(async (body) => { calls.push(['putAgreement', body]); return { agreement_id: 'agr-a-s', revision: 1, digest: 'a'.repeat(64) }; }),
  listAgreements: jest.fn(async () => ({ items: [] })),
  createDelegation: jest.fn(async (body) => { calls.push(['createDelegation', body]); return { delegation, duplicate: false }; }),
  listDelegations: jest.fn(async () => ({ items: [delegation], next_cursor: null })),
  getDelegation: jest.fn(async () => ({ delegation, facts: { events: [] }, version: 1 })),
  getDelegationRow: jest.fn(async () => delegation),
  applyCommand: jest.fn(async (id, body) => ({ delegation: { ...delegation, version: 2, phase: 'awaiting_approval' }, version: 2 })),
  appendObservation: jest.fn(async () => ({ duplicate: false, delegation, receipt: null })),
  getReceipt: jest.fn(async () => ({ delegation_id: delegation.id, revision: 1, outcome: 'qualified', reason: 'attributed_and_acknowledged', evidence_refs: ['ev-1'], digest: 'b'.repeat(64), issued_at: '2026-12-02T09:15:00.000Z' })),
  createStatement: jest.fn(async (input) => { calls.push(['createStatement', input]); return { statement: { id: delegation.id, agreement_id: input.agreement_id, revision: input.revision, period_start: input.period_start, period_end: input.period_end, version: 1, state: 'draft', digest: 'c'.repeat(64), lines: [] }, duplicate: false }; }),
  listStatements: jest.fn(async () => ({ items: [] })),
  getStatement: jest.fn(async () => ({ statement: { id: delegation.id, version: 1 }, confirmations: [] })),
  confirmStatement: jest.fn(async (id, input) => ({ statement: { id, version: 1, state: 'draft', digest: input.digest, lines: [] }, confirmed: false })),
};

jest.unstable_mockModule('../../gateway/auth.js', () => ({
  verifyApiKey: (req, _res, next) => { req.isAdmin = true; next(); },
  verifyApiKeyOrAgent: (req, _res, next) => { req.isAdmin = true; req.agentId = 'agent-1'; next(); },
}));
jest.unstable_mockModule('../../domains/delegation/service.js', () => serviceMock);
jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let server;
let baseUrl;

async function req(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, etag: res.headers.get('etag') };
}

beforeAll(async () => {
  const routes = (await import('../../gateway/delegationRoutes.js')).default;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.requestId = 'req-test'; next(); });
  app.use(routes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('delegationRoutes', () => {
  test('POST /v1/delegations requires Idempotency-Key and returns ETag', async () => {
    const missing = await req('/v1/delegations', { method: 'POST', body: {} });
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe('missing_idempotency_key');

    const ok = await req('/v1/delegations', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-1' },
      body: { agreement_id: 'agr-a-s' },
    });
    expect(ok.status).toBe(200);
    expect(ok.etag).toBe('"1"');
    expect(ok.json.id).toBe(delegation.id);
  });

  test('POST /v1/delegations/:id requires If-Match and validates UUID', async () => {
    const bad = await req('/v1/delegations/not-a-uuid', { method: 'POST', headers: { 'Idempotency-Key': 'k' }, body: { type: 'propose' } });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('invalid_uuid');

    const noIfMatch = await req(`/v1/delegations/${delegation.id}`, {
      method: 'POST', headers: { 'Idempotency-Key': 'k2' }, body: { type: 'propose', target: 'U17' },
    });
    expect(noIfMatch.status).toBe(428);
    expect(noIfMatch.json.code).toBe('precondition_required');

    const ok = await req(`/v1/delegations/${delegation.id}`, {
      method: 'POST', headers: { 'Idempotency-Key': 'k3', 'If-Match': '"1"' }, body: { type: 'propose', target: 'U17' },
    });
    expect(ok.status).toBe(200);
    expect(ok.etag).toBe('"2"');
    expect(ok.json.phase).toBe('awaiting_approval');
  });

  test('observations accept 202 and receipt wraps body/digest/dispute/current', async () => {
    const obs = await req(`/v1/delegations/${delegation.id}/observations`, {
      method: 'POST', headers: { 'Idempotency-Key': 'obs-1' }, body: { event_id: 'ev-1', kind: 'coverage' },
    });
    expect(obs.status).toBe(202);
    expect(obs.json.duplicate).toBe(false);

    const receipt = await req(`/v1/delegations/${delegation.id}/receipt`);
    expect(receipt.status).toBe(200);
    expect(receipt.json.body.outcome).toBe('qualified');
    expect(receipt.json.digest).toBe('b'.repeat(64));
    expect(receipt.json.dispute).toBe('none');
    expect(receipt.json.current).toBe(true);
  });

  test('statements accept period YYYY-MM and map to UTC range', async () => {
    const ok = await req('/v1/statements', {
      method: 'POST', headers: { 'Idempotency-Key': 'stmt-1' }, body: { agreement_id: 'agr-a-s', revision: 1, period: '2026-12' },
    });
    expect(ok.status).toBe(200);
    const call = calls.find((c) => c[0] === 'createStatement');
    expect(call[1].period_start).toBe('2026-12-01T00:00:00.000Z');
    expect(call[1].period_end).toBe('2027-01-01T00:00:00.000Z');

    const invalid = await req('/v1/statements', {
      method: 'POST', headers: { 'Idempotency-Key': 'stmt-2' }, body: { agreement_id: 'agr-a-s', revision: 1, period: '2026-13' },
    });
    expect(invalid.status).toBe(422);
  });

  test('errors map to OpenAPI-style {code,message,trace_id}', async () => {
    serviceMock.getDelegation.mockRejectedValueOnce(new MockDelegationError('委托不存在', { status: 404, code: 'not_found' }));
    const res = await req(`/v1/delegations/${delegation.id}`);
    expect(res.status).toBe(404);
    expect(res.json.code).toBe('not_found');
    expect(res.json.trace_id).toBe('req-test');
  });
});
