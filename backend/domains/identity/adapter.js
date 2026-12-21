// 身份适配器最小实现（V5 §6「身份」）
//
// 客户实例信任登记的身份适配器：
//   - 人类具名用户：OIDC/SAML 校验后的 claims → 本地主体 + 组织映射；
//   - 机器会话/源工作负载：独立 issuer/audience 校验，不能拿 Agent 凭证代替；
//   - 通用管理员密钥不得作为具名业务决定。
// 本模块只做纯校验与映射；OIDC 令牌签名验证由部署入口（authService/PASSPORT）完成。

export const DELEGATION_ROLES = Object.freeze([
  'proposer', 'approver', 'reviewer', 'accountant', 'admin', 'observer',
]);

export class IdentityError extends Error {
  constructor(message, code = 'invalid_identity') {
    super(message);
    this.name = 'IdentityError';
    this.code = code;
  }
}

function requiredString(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new IdentityError(`${field} is required`, 'invalid_claim');
  return value.trim();
}

/**
 * 校验已验签的会话 claims（iss/aud/exp/nbf）并映射到本地主体。
 * @param {object} claims { iss, aud, sub, exp, nbf?, org_id, roles?, email? }
 * @param {object} adapterConfig { issuer, audience, org_id, org_aliases?, now? }
 */
export function resolveSessionPrincipal(claims, adapterConfig = {}) {
  if (!claims || typeof claims !== 'object') throw new IdentityError('claims required');
  const issuer = requiredString(claims.iss, 'iss');
  const subject = requiredString(claims.sub, 'sub');
  const rawOrgId = requiredString(claims.org_id || claims.org || adapterConfig.org_id, 'org_id');
  const orgId = adapterConfig.org_aliases && adapterConfig.org_aliases[rawOrgId]
    ? adapterConfig.org_aliases[rawOrgId]
    : rawOrgId;
  const now = adapterConfig.now ?? Date.now();
  if (!Number.isFinite(Number(claims.exp)) || Number(claims.exp) * 1000 <= now) {
    throw new IdentityError('token expired', 'token_expired');
  }
  if (claims.nbf !== undefined && Number(claims.nbf) * 1000 > now) {
    throw new IdentityError('token not yet valid', 'token_not_yet_valid');
  }
  if (adapterConfig.issuer && issuer !== adapterConfig.issuer) {
    throw new IdentityError('issuer mismatch', 'issuer_mismatch');
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (adapterConfig.audience && !audiences.includes(adapterConfig.audience)) {
    throw new IdentityError('audience mismatch', 'audience_mismatch');
  }
  if (adapterConfig.org_id && orgId !== adapterConfig.org_id) {
    throw new IdentityError('org mismatch', 'org_mismatch');
  }
  const rawRoles = Array.isArray(claims.roles) ? claims.roles : [];
  const roles = Array.from(new Set(rawRoles.filter((r) => DELEGATION_ROLES.includes(r))));
  if (roles.length === 0) roles.push('observer');
  return {
    principal_id: `${issuer}#${subject}`,
    subject,
    issuer,
    org_id: orgId,
    roles,
    ...(claims.email ? { email: String(claims.email) } : {}),
  };
}

/**
 * 校验客户源工作负载身份（连接器/来源事件提交者）。
 * 工作负载身份与人类会话分开：必须声明 source_id 且与登记来源一致。
 */
export function resolveWorkloadIdentity(identity, adapterConfig = {}) {
  if (!identity || typeof identity !== 'object') throw new IdentityError('workload identity required');
  const issuer = requiredString(identity.issuer, 'issuer');
  const subject = requiredString(identity.subject || identity.sub, 'subject');
  const sourceId = requiredString(identity.source_id, 'source_id');
  const now = adapterConfig.now ?? Date.now();
  if (identity.expires_at !== undefined && Date.parse(identity.expires_at) <= now) {
    throw new IdentityError('workload credential expired', 'credential_expired');
  }
  if (adapterConfig.issuer && issuer !== adapterConfig.issuer) {
    throw new IdentityError('workload issuer mismatch', 'issuer_mismatch');
  }
  if (adapterConfig.source_id && sourceId !== adapterConfig.source_id) {
    throw new IdentityError('source mismatch', 'source_mismatch');
  }
  const allowed = Array.isArray(adapterConfig.allowed_sources) ? adapterConfig.allowed_sources : null;
  if (allowed && !allowed.includes(sourceId)) {
    throw new IdentityError('source not registered', 'source_not_registered');
  }
  return {
    principal_id: `workload:${issuer}#${subject}`,
    issuer,
    subject,
    source_id: sourceId,
    kind: 'workload',
  };
}

/** 角色检查：任一匹配即可（默认拒绝） */
export function hasRole(principal, requiredRole) {
  if (!principal || !Array.isArray(principal.roles)) return false;
  return principal.roles.includes('admin') || principal.roles.includes(requiredRole);
}

/** 提议人/批准人分离：同一主体不得批准自己的提议 */
export function assertSeparateDuty(proposerId, approverId) {
  if (!proposerId || !approverId || String(proposerId) === String(approverId)) {
    throw new IdentityError('proposer and approver must be different', 'separation_of_duty_violation');
  }
  return true;
}
