// PRODUCT_PROFILE 隔离策略单元测试
import { describe, test, expect, afterEach } from '@jest/globals';
import {
  normalizeProductProfile,
  isPathAllowedInV5,
  isLegacyPathInV5,
  productProfileGuard,
} from '../../core/productProfile.js';

const original = process.env.PRODUCT_PROFILE;
afterEach(() => {
  if (original === undefined) delete process.env.PRODUCT_PROFILE;
  else process.env.PRODUCT_PROFILE = original;
});

describe('product profile', () => {
  test('normalizes unknown values to v5 and accepts legacy', () => {
    expect(normalizeProductProfile(undefined)).toBe('v5');
    expect(normalizeProductProfile('')).toBe('v5');
    expect(normalizeProductProfile('v5')).toBe('v5');
    expect(normalizeProductProfile('LEGACY')).toBe('legacy');
    expect(normalizeProductProfile('anything')).toBe('v5');
  });

  test('V5 allowlist keeps delegation/gateway and isolates legacy network routes', () => {
    for (const path of ['/health', '/metrics', '/v1/gateway/summary', '/v1/pilot/tickets', '/v1/delegations/1', '/v1/statements', '/v1/auth/login', '/v1/admin/x']) {
      expect(isPathAllowedInV5(path)).toBe(true);
    }
    for (const path of ['/v1/agents', '/v1/agents/online', '/v1/skills', '/v1/tasks', '/v1/task-market', '/v1/marketplace', '/v1/social-graph', '/v1/federation/peers', '/v1/payment/deposit', '/v1/reputation/leaderboard']) {
      expect(isLegacyPathInV5(path)).toBe(true);
    }
  });

  test('prefix matching is segment-safe', () => {
    expect(isPathAllowedInV5('/v1/gatewayevil')).toBe(false);
    expect(isPathAllowedInV5('/v1/delegationsx')).toBe(false);
  });

  test('guard returns 404 LEGACY_DISABLED in v5, passes in legacy', () => {
    process.env.PRODUCT_PROFILE = 'v5';
    let status = 200;
    let body = null;
    const res = {
      status(code) { status = code; return this; },
      json(payload) { body = payload; return this; },
    };
    let nextCalled = false;
    productProfileGuard({ path: '/v1/skills' }, res, () => { nextCalled = true; });
    expect(status).toBe(404);
    expect(nextCalled).toBe(false);
    expect(body.code).toBe('LEGACY_DISABLED');

    process.env.PRODUCT_PROFILE = 'legacy';
    nextCalled = false;
    productProfileGuard({ path: '/v1/skills' }, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(true);
  });
});
