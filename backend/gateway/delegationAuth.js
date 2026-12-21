// 委托路由身份接入：OIDC 会话验签 / 客户源工作负载令牌 / 角色检查
//
// 环境变量（都配置后启用严格模式；否则回退到 verifyApiKeyOrAgent 过渡方案）：
//   DELEGATION_OIDC_ISSUER
//   DELEGATION_OIDC_JWKS_URI 或 DELEGATION_OIDC_JWKS_JSON
//   DELEGATION_SESSION_AUDIENCE（默认 xclaw-console）
//   DELEGATION_WORKLOAD_AUDIENCE（默认 xclaw-source）
//   DELEGATION_ORG_ID / DELEGATION_ORG_ALIASES(JSON) / DELEGATION_ALLOWED_SOURCES(逗号分隔)
//   DELEGATION_OIDC_ALGS（可选，逗号分隔）
import { verifyApiKeyOrAgent } from './auth.js';
import { createOidcVerifier } from '../domains/identity/oidc.js';
import { IdentityError } from '../domains/identity/adapter.js';

const verifierCache = new Map();

export function parseDelegationIdentityConfig(env = process.env) {
  const issuer = env.DELEGATION_OIDC_ISSUER;
  const jwksJson = env.DELEGATION_OIDC_JWKS_JSON;
  const jwksUri = env.DELEGATION_OIDC_JWKS_URI;
  if (!issuer || (!jwksJson && !jwksUri)) return null;
  let jwks = null;
  if (jwksJson) {
    try { jwks = JSON.parse(jwksJson); } catch (_) { throw new Error('DELEGATION_OIDC_JWKS_JSON 不是合法 JSON'); }
  }
  let orgAliases = null;
  if (env.DELEGATION_ORG_ALIASES) {
    try { orgAliases = JSON.parse(env.DELEGATION_ORG_ALIASES); } catch (_) { throw new Error('DELEGATION_ORG_ALIASES 不是合法 JSON'); }
  }
  const allowedAlgs = env.DELEGATION_OIDC_ALGS ? env.DELEGATION_OIDC_ALGS.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  return {
    issuer,
    sessionAudience: env.DELEGATION_SESSION_AUDIENCE || 'xclaw-console',
    workloadAudience: env.DELEGATION_WORKLOAD_AUDIENCE || 'xclaw-source',
    jwksUri: jwksUri || undefined,
    jwks,
    orgId: env.DELEGATION_ORG_ID || undefined,
    orgAliases,
    allowedSources: env.DELEGATION_ALLOWED_SOURCES ? env.DELEGATION_ALLOWED_SOURCES.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    allowedAlgs,
  };
}

function getVerifier(config) {
  const key = JSON.stringify({
    issuer: config.issuer,
    sessionAudience: config.sessionAudience,
    workloadAudience: config.workloadAudience,
    jwksUri: config.jwksUri,
    jwks: config.jwks,
    orgId: config.orgId,
    orgAliases: config.orgAliases,
    allowedSources: config.allowedSources,
    allowedAlgs: config.allowedAlgs,
  });
  if (!verifierCache.has(key)) verifierCache.set(key, createOidcVerifier(config));
  return verifierCache.get(key);
}

export function __clearIdentityVerifierCacheForTesting() {
  verifierCache.clear();
}

function bearerToken(req) {
  const auth = req.headers?.authorization || req.headers?.Authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const alt = req.headers?.['x-delegation-token'];
  return typeof alt === 'string' ? alt.trim() : null;
}

function peekClaims(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function errorResponse(req, res, status, code, message) {
  return res.status(status).json({ code, message, trace_id: req.requestId || 'req' });
}

export async function delegationAuthMiddleware(req, res, next) {
  let config;
  try {
    config = parseDelegationIdentityConfig(process.env);
  } catch (error) {
    return errorResponse(req, res, 500, 'identity_config_invalid', error.message);
  }
  if (!config) {
    // 过渡方案：未配置 OIDC 时沿用平台 API Key / Agent JWT（仅限本地与试点）
    return verifyApiKeyOrAgent(req, res, () => {
      req.delegationPrincipal = {
        principal_id: req.agentId || (req.isAdmin ? 'admin' : 'platform-key'),
        roles: ['admin'],
        org_id: process.env.DELEGATION_ORG_ID || 'local',
        legacy: true,
      };
      next();
    });
  }

  const token = bearerToken(req);
  if (!token) {
    return errorResponse(req, res, 401, 'unauthenticated', '需要 OIDC 会话或客户源工作负载令牌');
  }
  try {
    const verifier = getVerifier(config);
    const claims = peekClaims(token);
    const isWorkload = claims?.token_use === 'workload'
      || (!claims?.org_id && !claims?.org && Boolean(claims?.source_id));
    if (isWorkload) {
      const workload = await verifier.verifyWorkload(token);
      req.delegationWorkload = workload;
      req.delegationPrincipal = {
        principal_id: workload.principal_id,
        roles: ['source'],
        kind: 'workload',
        source_id: workload.source_id,
        org_id: config.orgId || null,
      };
    } else {
      req.delegationPrincipal = await verifier.verifySession(token);
    }
    return next();
  } catch (error) {
    if (error instanceof IdentityError) {
      return errorResponse(req, res, 401, error.code || 'invalid_token', error.message);
    }
    return errorResponse(req, res, 401, 'invalid_token', error.message || 'token verification failed');
  }
}

function isPrivileged(principal) {
  return Boolean(principal && (principal.legacy || principal.roles?.includes('admin')));
}

export function requireCommandRole(req, res, next) {
  const principal = req.delegationPrincipal;
  if (!principal) return errorResponse(req, res, 401, 'unauthenticated', '需要有效身份');
  if (isPrivileged(principal)) return next();
  const type = req.body?.type;
  const rolesByType = {
    propose: ['proposer'],
    approve: ['approver'],
    reject: ['approver'],
    revoke: ['approver'],
    resolve_execution: ['reviewer'],
  };
  const required = rolesByType[type];
  if (required && !required.some((role) => principal.roles?.includes(role))) {
    return errorResponse(req, res, 403, 'forbidden', `当前角色无权执行 ${type}`);
  }
  return next();
}

export function requireSourceOrAdmin(req, res, next) {
  const principal = req.delegationPrincipal;
  if (!principal) return errorResponse(req, res, 401, 'unauthenticated', '需要有效身份');
  if (isPrivileged(principal)) return next();
  if (principal.kind === 'workload' && principal.source_id) return next();
  return errorResponse(req, res, 403, 'forbidden', '需要已登记的客户源工作负载身份或管理员');
}

export function requireWorkloadSourceMatchesBody(req, res, next) {
  const workload = req.delegationWorkload;
  if (!workload) return next();
  if (req.body?.source_id !== workload.source_id) {
    return errorResponse(req, res, 403, 'source_mismatch', '工作负载身份与 source_id 不一致');
  }
  return next();
}

export function requireAccountantOrAdmin(req, res, next) {
  const principal = req.delegationPrincipal;
  if (!principal) return errorResponse(req, res, 401, 'unauthenticated', '需要有效身份');
  if (isPrivileged(principal) || principal.roles?.includes('accountant')) return next();
  return errorResponse(req, res, 403, 'forbidden', '需要对账角色（accountant）或管理员');
}
