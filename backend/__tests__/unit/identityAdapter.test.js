// 身份适配器最小实现测试
import { describe, test, expect } from '@jest/globals';
import {
  resolveSessionPrincipal,
  resolveWorkloadIdentity,
  hasRole,
  assertSeparateDuty,
  IdentityError,
} from '../../domains/identity/adapter.js';

const now = Date.parse('2026-12-21T00:00:00Z');
const validClaims = {
  iss: 'https://idp.example',
  aud: ['xclaw-console'],
  sub: 'user-7',
  exp: Math.floor(now / 1000) + 3600,
  org_id: 'customer-a',
  roles: ['approver', 'reviewer', 'unknown-role'],
  email: 'approver@example.invalid',
};

describe('identity adapter', () => {
  test('resolves session principal and filters roles', () => {
    const p = resolveSessionPrincipal(validClaims, { issuer: 'https://idp.example', audience: 'xclaw-console', now });
    expect(p.principal_id).toBe('https://idp.example#user-7');
    expect(p.org_id).toBe('customer-a');
    expect(p.roles).toEqual(['approver', 'reviewer']);
    expect(hasRole(p, 'approver')).toBe(true);
    expect(hasRole(p, 'accountant')).toBe(false);
  });

  test('rejects expired, wrong issuer/audience/org tokens', () => {
    expect(() => resolveSessionPrincipal({ ...validClaims, exp: Math.floor(now / 1000) - 1 }, { now })).toThrow(IdentityError);
    expect(() => resolveSessionPrincipal(validClaims, { issuer: 'https://other', now })).toThrow(/issuer/);
    expect(() => resolveSessionPrincipal(validClaims, { audience: 'other', now })).toThrow(/audience/);
    expect(() => resolveSessionPrincipal(validClaims, { org_id: 'other-org', now })).toThrow(/org/);
    expect(() => resolveSessionPrincipal({ ...validClaims, roles: [] }, { now }).roles).toBeTruthy();
  });

  test('workload identity is separate and enforces source allowlist', () => {
    const id = { issuer: 'spiffe://customer', subject: 'connector-1', source_id: 'helpdesk-a', expires_at: '2027-01-01T00:00:00Z' };
    const w = resolveWorkloadIdentity(id, { issuer: 'spiffe://customer', allowed_sources: ['helpdesk-a'], now });
    expect(w.principal_id).toBe('workload:spiffe://customer#connector-1');
    expect(w.kind).toBe('workload');
    expect(() => resolveWorkloadIdentity(id, { allowed_sources: ['helpdesk-b'], now })).toThrow(/not registered/);
    expect(() => resolveWorkloadIdentity({ ...id, expires_at: '2026-01-01T00:00:00Z' }, { now })).toThrow(/expired/);
  });

  test('separation of duty: proposer cannot approve own proposal', () => {
    expect(assertSeparateDuty('u1', 'u2')).toBe(true);
    expect(() => assertSeparateDuty('u1', 'u1')).toThrow(/different/);
  });
});
