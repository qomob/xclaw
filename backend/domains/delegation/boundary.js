// 数据边界断言（对应 docs/xclaw-v5/data-boundary.md）
// 回执/导出/审计记录只应包含白名单字段；不得混入业务凭据、工单正文、私聊、模型提示词。

export const FORBIDDEN_KEYS = Object.freeze([
  'api_key', 'apikey', 'x-api-key', 'password', 'passwd', 'secret', 'client_secret',
  'token', 'access_token', 'refresh_token', 'authorization', 'private_key',
  'ticket_body', 'description', 'content', 'body', 'subject', 'email', 'phone',
  'prompt', 'prompts', 'messages', 'message', 'chat', 'conversation', 'memory',
  'credentials', 'cookie', 'set-cookie',
]);

export const ALLOWED_RECEIPT_KEYS = Object.freeze([
  'delegation_id', 'agreement_id', 'revision', 'object_ref', 'source_id', 'episode',
  'rule_version', 'rule_digest', 'outcome', 'reason', 'reason_code', 'evidence_refs',
  'issued_at', 'previous_digest', 'digest', 'signature', 'signing_key_id', 'mode',
  'would_qualify', 'dispute', 'current', 'body', 'delegation_revision', 'agreement_revision',
  'customer_org', 'provider_org', 't0', 'ack_at', 'change_ref', 'timeline',
  'at', 'kind', 'source_ref',
]);

/**
 * 递归扫描对象中的禁用字段名（大小写不敏感）。
 * @returns {Array<{path:string, key:string}>}
 */
export function findBoundaryViolations(value, path = '$') {
  const violations = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => violations.push(...findBoundaryViolations(item, `${path}[${index}]`)));
    return violations;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const normalized = key.toLowerCase().replace(/[-_\s]/g, '');
      const forbidden = FORBIDDEN_KEYS.some((k) => k.toLowerCase().replace(/[-_\s]/g, '') === normalized);
      if (forbidden) violations.push({ path, key });
      violations.push(...findBoundaryViolations(child, `${path}.${key}`));
    }
  }
  return violations;
}

export function assertDataBoundary(value) {
  const violations = findBoundaryViolations(value);
  if (violations.length > 0) {
    const error = new Error(`data boundary violation: ${violations.map((v) => `${v.path}.${v.key}`).join(', ')}`);
    error.violations = violations;
    throw error;
  }
  return true;
}
