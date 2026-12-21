// 受托执行路径的事务内原语（V5 §5.3）
//
// recordCall / recordEffect 接受调用方传入的 pg.Client，保证：
//   网关调用占位 + 效果占位 + 预算预扣 + 委托状态推进在同一个事务边界内。
// 新委托路径不得再次经由旧 /v1/gateway/call 入口预扣或重复写效果。
import { redactParams } from '../../services/gatewayService.js';

export async function recordCall(db, {
  clientId,
  serverId = null,
  toolName,
  decision = 'allow',
  reason = 'delegation_dispatch',
  riskLevel = 'low',
  status = 'running',
  params = {},
  cost = 0,
  idempotencyKey = null,
  approvalId = null,
} = {}) {
  if (!clientId) throw new Error('clientId is required');
  if (!toolName) throw new Error('toolName is required');
  const paramsRedacted = redactParams(params || {});
  const inserted = await db.query(
    `INSERT INTO gateway_calls
       (client_id, server_id, tool_name, decision, reason, risk_level, status, params_redacted, cost, idempotency_key, approval_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (client_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING *`,
    [clientId, serverId, toolName, decision, reason, riskLevel, status, JSON.stringify(paramsRedacted), cost, idempotencyKey, approvalId]
  );
  if (inserted.rows.length > 0) return inserted.rows[0];
  const { rows } = await db.query(
    'SELECT * FROM gateway_calls WHERE client_id = $1 AND idempotency_key = $2',
    [clientId, idempotencyKey]
  );
  return rows[0] || null;
}

export async function updateCall(db, callId, { status, reason = null, resultSummary = null, durationMs = null } = {}) {
  if (!callId) return null;
  const { rows } = await db.query(
    `UPDATE gateway_calls
     SET status = $2::varchar(20),
         reason = COALESCE($3::text, reason),
         result_summary = COALESCE($4::jsonb, result_summary),
         duration_ms = COALESCE($5::int, duration_ms),
         completed_at = CASE WHEN $2::varchar(20) IN ('success', 'error', 'denied', 'needs_review') THEN NOW() ELSE completed_at END
     WHERE id = $1
     RETURNING *`,
    [callId, status, reason, resultSummary ? JSON.stringify(resultSummary) : null, durationMs]
  );
  return rows[0] || null;
}

export async function recordEffect(db, {
  delegationId,
  intentVersion,
  requestId,
  callId = null,
  hold = 'none',
  reservedUnits = 0,
  state = 'none',
  changeRef = null,
  leaseUntil = null,
  fence = 0,
} = {}) {
  if (!delegationId || !requestId) throw new Error('delegationId and requestId are required');
  const inserted = await db.query(
    `INSERT INTO dl_effects
       (delegation_id, intent_version, request_id, call_id, hold, reserved_units, state, change_ref, lease_until, fence)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (delegation_id, request_id) DO NOTHING
     RETURNING *`,
    [delegationId, intentVersion, requestId, callId, hold, reservedUnits, state, changeRef, leaseUntil, fence]
  );
  if (inserted.rows.length > 0) return inserted.rows[0];
  const { rows } = await db.query(
    'SELECT * FROM dl_effects WHERE delegation_id = $1 AND request_id = $2',
    [delegationId, requestId]
  );
  return rows[0] || null;
}

export async function updateEffect(db, effectId, { state = null, hold = null, changeRef = null, callId = null } = {}) {
  if (!effectId) return null;
  const { rows } = await db.query(
    `UPDATE dl_effects
     SET state = COALESCE($2, state),
         hold = COALESCE($3, hold),
         change_ref = COALESCE($4, change_ref),
         call_id = COALESCE($5, call_id),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [effectId, state, hold, changeRef, callId]
  );
  return rows[0] || null;
}
