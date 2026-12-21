// OIDC / 工作负载 JWT 验签（纯 Node crypto，无额外依赖）
//
// 支持 JWKS（RSA/EC/OKP）与 RS/PS/ES/EdDSA；拒绝 alg=none 与 HS*。
// 验签成功后交给 identity/adapter.js 做 issuer/audience/过期/组织/角色映射。
import crypto from 'node:crypto';
import { resolveSessionPrincipal, resolveWorkloadIdentity, IdentityError } from './adapter.js';

export const DEFAULT_ALLOWED_ALGS = Object.freeze([
  'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512',
  'ES256', 'ES384', 'ES512', 'EdDSA',
]);

function decodeJsonPart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch (_) {
    throw new IdentityError('malformed token segment', 'malformed_token');
  }
}

export function parseJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new IdentityError('malformed token', 'malformed_token');
  }
  return { header: decodeJsonPart(parts[0]), payload: decodeJsonPart(parts[1]), signingInput: `${parts[0]}.${parts[1]}`, signature: parts[2] };
}

function verifyWithKey(alg, data, key, signature) {
  const sig = Buffer.from(signature, 'base64url');
  if (alg === 'RS256') return crypto.verify('RSA-SHA256', data, key, sig);
  if (alg === 'RS384') return crypto.verify('RSA-SHA384', data, key, sig);
  if (alg === 'RS512') return crypto.verify('RSA-SHA512', data, key, sig);
  if (alg === 'PS256' || alg === 'PS384' || alg === 'PS512') {
    const hash = alg === 'PS256' ? 'sha256' : alg === 'PS384' ? 'sha384' : 'sha512';
    return crypto.verify(hash, data, {
      key,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
    }, sig);
  }
  if (alg === 'ES256' || alg === 'ES384' || alg === 'ES512') {
    const hash = alg === 'ES256' ? 'SHA256' : alg === 'ES384' ? 'SHA384' : 'SHA512';
    return crypto.verify(hash, data, { key, dsaEncoding: 'ieee-p1363' }, sig);
  }
  if (alg === 'EdDSA') return crypto.verify(null, data, key, sig);
  throw new IdentityError(`unsupported alg ${alg}`, 'unsupported_alg');
}

function keyMatchesAlg(jwk, alg) {
  if (!jwk || jwk.use && jwk.use !== 'sig') return false;
  if (jwk.alg && jwk.alg !== alg) return false;
  if (alg.startsWith('RS') || alg.startsWith('PS')) return jwk.kty === 'RSA';
  if (alg.startsWith('ES')) return jwk.kty === 'EC';
  if (alg === 'EdDSA') return jwk.kty === 'OKP';
  return false;
}

function jwkToKey(jwk) {
  try {
    return crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch (_) {
    throw new IdentityError('invalid JWK', 'invalid_jwk');
  }
}

/**
 * 创建 OIDC 验签器。JWKS 支持静态数组（测试/离线配置）或远程 URI（带 5 分钟缓存）。
 */
export function createOidcVerifier(config = {}) {
  const {
    issuer,
    sessionAudience,
    workloadAudience,
    jwksUri,
    jwks = null,
    fetchImpl = globalThis.fetch,
    allowedAlgs = DEFAULT_ALLOWED_ALGS,
    orgId,
    orgAliases,
    allowedSources,
    clockToleranceSec = 30,
    now = () => Date.now(),
    cacheTtlMs = 5 * 60 * 1000,
  } = config;
  if (!issuer) throw new Error('issuer is required');
  const algSet = new Set(allowedAlgs);
  let cached = null;
  let cachedAt = 0;

  async function getJwks() {
    if (jwks) {
      const list = Array.isArray(jwks) ? jwks : jwks.keys;
      if (!Array.isArray(list)) throw new Error('jwks must be array or {keys: []}');
      return list;
    }
    if (!jwksUri) throw new Error('jwksUri or jwks is required');
    if (cached && now() - cachedAt < cacheTtlMs) return cached;
    if (typeof fetchImpl !== 'function') throw new Error('fetchImpl is required for remote JWKS');
    const res = await fetchImpl(jwksUri);
    if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body?.keys)) throw new Error('JWKS response missing keys');
    cached = body.keys;
    cachedAt = now();
    return cached;
  }

  async function verifySignedToken(token, { audience, workload = false }) {
    const { header, payload, signingInput, signature } = parseJwt(token);
    const alg = header.alg;
    if (!alg || alg === 'none' || !algSet.has(alg)) {
      throw new IdentityError(`alg not allowed: ${alg || 'none'}`, 'alg_not_allowed');
    }
    const keys = await getJwks();
    let candidates = keys.filter((k) => keyMatchesAlg(k, alg));
    if (header.kid) candidates = candidates.filter((k) => k.kid === header.kid);
    if (candidates.length === 0) throw new IdentityError('signing key not found', 'signing_key_not_found');

    const data = Buffer.from(signingInput, 'utf8');
    let verified = false;
    for (const jwk of candidates) {
      try {
        const key = jwkToKey(jwk);
        if (verifyWithKey(alg, data, key, signature)) { verified = true; break; }
      } catch (_) {
        // try next candidate
      }
    }
    if (!verified) throw new IdentityError('invalid token signature', 'invalid_signature');

    const effectiveNow = now();
    const tolerance = clockToleranceSec * 1000;
    if (Number.isFinite(Number(payload.exp)) && Number(payload.exp) * 1000 + tolerance <= effectiveNow) {
      throw new IdentityError('token expired', 'token_expired');
    }
    if (payload.nbf !== undefined && Number(payload.nbf) * 1000 - tolerance > effectiveNow) {
      throw new IdentityError('token not yet valid', 'token_not_yet_valid');
    }
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (audience && !audiences.includes(audience)) {
      throw new IdentityError('audience mismatch', 'audience_mismatch');
    }

    if (workload) {
      return resolveWorkloadIdentity({
        issuer: payload.iss,
        subject: payload.sub,
        source_id: payload.source_id,
        expires_at: payload.exp ? new Date(Number(payload.exp) * 1000).toISOString() : undefined,
      }, { issuer, allowed_sources: allowedSources, now: effectiveNow });
    }
    return resolveSessionPrincipal(payload, {
      issuer,
      audience: sessionAudience,
      org_id: orgId,
      org_aliases: orgAliases,
      now: effectiveNow,
    });
  }

  return {
    async verifySession(token) {
      return verifySignedToken(token, { audience: sessionAudience, workload: false });
    },
    async verifyWorkload(token) {
      return verifySignedToken(token, { audience: workloadAudience, workload: true });
    },
  };
}
