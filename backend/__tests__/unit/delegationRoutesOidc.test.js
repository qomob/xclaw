// 委托路由身份接入（OIDC 验签 / 工作负载 / 角色）与语句过滤测试
import { jest, describe, test, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import crypto from 'node:crypto';
import express from 'express';

function b64(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }

const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'rsa-1', alg: 'RS256', use: 'sig' };
const NOW = Date.now();

function signJwt(payload) {
  const header = { alg: 'RS256', kid: 'rsa-1', typ: 'JWT' };
  const input = `${b64(header)}.${b64(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(input), keyPair.privateKey);
  return `${input}.${sig.toString('base64url')}`;
}

function sessionToken(roles) {
  return signJwt({
    iss: 'https://idp.example', aud: 'xclaw-console', sub: 'user-7', exp: Math.floor(NOW / 1000) + 3600,
    org_id: 'customer-a', roles,
  });
}

function workloadToken(sourceId = 'helpdesk-a') {
  return signJwt({
    iss: 'https://idp.example', aud: 'xclaw-source', sub: 'connector-1', source_id: sourceId,
    token_use: 'workload', exp: Math.floor(NOW / 1000) + 3600,
  });
}

class MockDelegationError extends Error {
  constructor(message, { status = 400, code = 'delegation_error', details = null } = {}) {
    super(message); this.status = status; this.code = code; this.details = details;
  }
}

const delegation = {
  id: '11111111-1111-4111-8111-111111111111',
  agreement_id: 'agr-a-s', revision: 1, object_ref: 'T-1042', source_id: 'helpdesk-a',
  episode: '3', source_version: 'v36', version: 1, mode: 'controlled', phase: 'collecting',
  execution: 'none', outcome: 'pending', dispute: 'none',
  t0: '2026-12-01T09:00:00.000Z', deadline: '2026-12-01T09:15:00.000Z',
  allowed_commands: ['propose', 'revoke'],
};
const serviceMock = {
  DelegationError: MockDelegationError,
  etagForVersion: (v) => `"${v}"`,
  putAgreement: jest.fn(async () => ({ agreement_id: 'agr-a-s', revision: 1, digest: 'a'.repeat(64) })),
  listAgreements: jest.fn(async () => ({ items: [] })),
  createDelegation: jest.fn(async (body, opts) => ({ delegation, duplicate: false, opts })),
  listDelegations: jest.fn(async () => ({ items: [delegation], next_cursor: null })),
  getDelegation: jest.fn(async () => ({ delegation, facts: { events: [] }, version: 1 })),
  getDelegationRow: jest.fn(async () => delegation),
  applyCommand: jest.fn(async () => ({ delegation: { ...delegation, version: 2, phase: 'queued' }, version: 2 })),
  appendObservation: jest.fn(async () => ({ duplicate: false, delegation, receipt: null })),
  getReceipt: jest.fn(async () => ({ delegation_id: delegation.id, revision: 1, outcome: 'qualified', reason: 'attributed_and_acknowledged', evidence_refs: ['ev-1'], digest: 'b'.repeat(64), issued_at: '2026-12-02T09:15:00.000Z' })),
  createStatement: jest.fn(async (input) => ({ statement: { id: delegation.id, agreement_id: input.agreement_id, revision: input.revision, period_start: input.period_start, period_end: input.period_end, version: 1, state: 'draft', digest: 'c'.repeat(64), lines: [] }, duplicate: false })),
  listStatements: jest.fn(async () => ({ items: [] })),
  getStatement: jest.fn(async () => ({ statement: { id: delegation.id, version: 1 }, confirmations: [] })),
  confirmStatement: jest.fn(async (id, input) => ({ statement: { id, version: 1, state: 'draft', digest: input.digest, lines: [] }, confirmed: false })),
};

jest.unstable_mockModule('../../gateway/auth.js', () => ({
  verifyApiKey: (req, _res, next) => { req.isAdmin = true; next(); },
  verifyApiKeyOrAgent: (req, _res, next) => { req.isAdmin = true; req.agentId = 'legacy-agent'; next(); },
}));
jest.unstable_mockModule('../../domains/delegation/service.js', () => serviceMock);
jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { __clearIdentityVerifierCacheForTesting } = await import('../../gateway/delegationAuth.js');

let server;
let baseUrl;
const savedEnv = {};

beforeAll(async () => {
  for (const k of ['DELEGATION_OIDC_ISSUER', 'DELEGATION_OIDC_JWKS_JSON', 'DELEGATION_SESSION_AUDIENCE', 'DELEGATION_WORKLOAD_AUDIENCE', 'DELEGATION_ORG_ID', 'DELEGATION_ALLOWED_SOURCES']) savedEnv[k] = process.env[k];
  const routes = (await import('../../gateway/delegationRoutes.js')).default;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.requestId = 'req-oidc'; next(); });
  app.use(routes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(() => {
  __clearIdentityVerifierCacheForTesting();
});

afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await new Promise((resolve) => server.close(resolve));
});

async function req(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json };
}

function enableOidc() {
  process.env.DELEGATION_OIDC_ISSUER = 'https://idp.example';
  process.env.DELEGATION_OIDC_JWKS_JSON = JSON.stringify({ keys: [jwk] });
  process.env.DELEGATION_SESSION_AUDIENCE = 'xclaw-console';
  process.env.DELEGATION_WORKLOAD_AUDIENCE = 'xclaw-source';
  process.env.DELEGATION_ORG_ID = 'customer-a';
  process.env.DELEGATION_ALLOWED_SOURCES = 'helpdesk-a,helpdesk-b';
}

describe('delegation routes with OIDC identity', () => {
  test('unauthenticated request is rejected when OIDC is configured', async () => {
    enableOidc();
    const res = await req('/v1/delegations');
    expect(res.status).toBe(401);
    expect(res.json.code).toBe('unauthenticated');
  });

  test('valid session token is accepted; workload token creates delegation only for its source', async () => {
    enableOidc();
    const list = await req('/v1/delegations', { headers: { Authorization: `Bearer ${sessionToken(['observer'])}` } });
    expect(list.status).toBe(200);

    const body = { agreement_id: 'agr-a-s', revision: 1, source_id: 'helpdesk-b', event_id: 'e1' };
    const denied = await req('/v1/delegations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${workloadToken('helpdesk-a')}`, 'Idempotency-Key': 'k1' },
      body,
    });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe('source_mismatch');

    const ok = await req('/v1/delegations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${workloadToken('helpdesk-b')}`, 'Idempotency-Key': 'k2' },
      body,
    });
    expect(ok.status).toBe(200);
  });

  test('command roles are enforced: reviewer cannot approve; approver can', async () => {
    enableOidc();
    const reviewer = await req(`/v1/delegations/${delegation.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken(['reviewer'])}`, 'Idempotency-Key': 'k3', 'If-Match': '"1"' },
      body: { type: 'approve' },
    });
    expect(reviewer.status).toBe(403);
    expect(reviewer.json.code).toBe('forbidden');

    const approver = await req(`/v1/delegations/${delegation.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken(['approver'])}`, 'Idempotency-Key': 'k4', 'If-Match': '"1"' },
      body: { type: 'approve' },
    });
    expect(approver.status).toBe(200);
  });

  test('statements require accountant role; source workload cannot create', async () => {
    enableOidc();
    const denied = await req('/v1/statements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken(['observer'])}`, 'Idempotency-Key': 'k5' },
      body: { agreement_id: 'agr-a-s', revision: 1, period: '2026-12' },
    });
    expect(denied.status).toBe(403);

    const srcDenied = await req('/v1/statements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${workloadToken('helpdesk-a')}`, 'Idempotency-Key': 'k6' },
      body: { agreement_id: 'agr-a-s', revision: 1, period: '2026-12' },
    });
    expect(srcDenied.status).toBe(403);

    const ok = await req('/v1/statements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken(['accountant'])}`, 'Idempotency-Key': 'k7' },
      body: { agreement_id: 'agr-a-s', revision: 1, period: '2026-12' },
    });
    expect(ok.status).toBe(200);
  });
});
