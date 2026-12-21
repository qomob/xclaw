// OIDC / 工作负载 JWT 验签测试（RSA + EC + 常见攻击面）
import { jest, describe, test, expect } from '@jest/globals';
import crypto from 'node:crypto';
import { createOidcVerifier, parseJwt } from '../../domains/identity/oidc.js';

const now = Date.parse('2026-12-21T00:00:00Z');

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function makeRsa() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'rsa-1', alg: 'RS256', use: 'sig' };
  return { privateKey, jwk };
}

function makeEc() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'ec-1', alg: 'ES256', use: 'sig' };
  return { privateKey, jwk };
}

function signJwt(payload, privateKey, { kid, alg = 'RS256' } = {}) {
  const header = { alg, kid, typ: 'JWT' };
  const input = `${b64(header)}.${b64(payload)}`;
  let sig;
  if (alg === 'RS256') sig = crypto.sign('RSA-SHA256', Buffer.from(input), privateKey);
  else if (alg === 'ES256') sig = crypto.sign('SHA256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  else throw new Error('unsupported test alg');
  return `${input}.${sig.toString('base64url')}`;
}

const sessionClaims = () => ({
  iss: 'https://idp.example',
  aud: 'xclaw-console',
  sub: 'user-7',
  exp: Math.floor(now / 1000) + 3600,
  org_id: 'customer-a',
  roles: ['approver', 'reviewer'],
});

const workloadClaims = () => ({
  iss: 'https://idp.example',
  aud: 'xclaw-source',
  sub: 'connector-1',
  source_id: 'helpdesk-a',
  token_use: 'workload',
  exp: Math.floor(now / 1000) + 3600,
});

describe('OIDC verifier', () => {
  test('parses JWT segments and verifies RS256 session token', async () => {
    const { privateKey, jwk } = makeRsa();
    const verifier = createOidcVerifier({
      issuer: 'https://idp.example', sessionAudience: 'xclaw-console', workloadAudience: 'xclaw-source',
      jwks: { keys: [jwk] }, orgId: 'customer-a', allowedSources: ['helpdesk-a'], now: () => now,
    });
    const token = signJwt(sessionClaims(), privateKey, { kid: 'rsa-1', alg: 'RS256' });
    expect(parseJwt(token).header.kid).toBe('rsa-1');
    const principal = await verifier.verifySession(token);
    expect(principal.principal_id).toBe('https://idp.example#user-7');
    expect(principal.roles).toEqual(['approver', 'reviewer']);
  });

  test('verifies ES256 session token', async () => {
    const { privateKey, jwk } = makeEc();
    const verifier = createOidcVerifier({
      issuer: 'https://idp.example', sessionAudience: 'xclaw-console', workloadAudience: 'xclaw-source',
      jwks: { keys: [jwk] }, orgId: 'customer-a', now: () => now,
    });
    const token = signJwt(sessionClaims(), privateKey, { kid: 'ec-1', alg: 'ES256' });
    const principal = await verifier.verifySession(token);
    expect(principal.org_id).toBe('customer-a');
  });

  test('rejects tampered signature, wrong audience, unknown kid, alg none, expired token', async () => {
    const { privateKey, jwk } = makeRsa();
    const verifier = createOidcVerifier({
      issuer: 'https://idp.example', sessionAudience: 'xclaw-console', workloadAudience: 'xclaw-source',
      jwks: { keys: [jwk] }, orgId: 'customer-a', now: () => now,
    });
    const token = signJwt(sessionClaims(), privateKey, { kid: 'rsa-1' });
    const tampered = `${token.slice(0, -4)}AAAA`;
    await expect(verifier.verifySession(tampered)).rejects.toMatchObject({ code: 'invalid_signature' });

    const wrongAud = signJwt({ ...sessionClaims(), aud: 'other-app' }, privateKey, { kid: 'rsa-1' });
    await expect(verifier.verifySession(wrongAud)).rejects.toMatchObject({ code: 'audience_mismatch' });

    const unknownKid = signJwt(sessionClaims(), privateKey, { kid: 'nope' });
    await expect(verifier.verifySession(unknownKid)).rejects.toMatchObject({ code: 'signing_key_not_found' });

    const noneToken = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(sessionClaims())}.`;
    await expect(verifier.verifySession(noneToken)).rejects.toMatchObject({ code: 'malformed_token' });

    const expired = signJwt({ ...sessionClaims(), exp: Math.floor(now / 1000) - 120 }, privateKey, { kid: 'rsa-1' });
    await expect(verifier.verifySession(expired)).rejects.toMatchObject({ code: 'token_expired' });
  });

  test('verifies workload token and enforces allowed source', async () => {
    const { privateKey, jwk } = makeRsa();
    const verifier = createOidcVerifier({
      issuer: 'https://idp.example', sessionAudience: 'xclaw-console', workloadAudience: 'xclaw-source',
      jwks: { keys: [jwk] }, orgId: 'customer-a', allowedSources: ['helpdesk-a'], now: () => now,
    });
    const token = signJwt(workloadClaims(), privateKey, { kid: 'rsa-1' });
    const workload = await verifier.verifyWorkload(token);
    expect(workload.source_id).toBe('helpdesk-a');
    expect(workload.kind).toBe('workload');

    const badSource = signJwt({ ...workloadClaims(), source_id: 'helpdesk-b' }, privateKey, { kid: 'rsa-1' });
    await expect(verifier.verifyWorkload(badSource)).rejects.toMatchObject({ code: 'source_not_registered' });
  });

  test('supports remote JWKS fetch with cache', async () => {
    const { privateKey, jwk } = makeRsa();
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ keys: [jwk] }) }));
    const verifier = createOidcVerifier({
      issuer: 'https://idp.example', sessionAudience: 'xclaw-console', workloadAudience: 'xclaw-source',
      jwksUri: 'https://idp.example/.well-known/jwks.json', fetchImpl, orgId: 'customer-a', now: () => now,
    });
    const token = signJwt(sessionClaims(), privateKey, { kid: 'rsa-1' });
    await verifier.verifySession(token);
    await verifier.verifySession(token);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
