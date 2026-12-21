// 受控写入执行器（V5 §5.3 最小实现）
//
// 执行一次已批准（phase=queued）的委托：
//   T2 领取委托 → 校验约定/控制/意图/预算 → recordEffect + recordCall + 预扣 → dispatching/in_flight
//   IO 调用客户连接器 applyConditional（单次条件写入，幂等 request_id）
//   T3 按结果落地：applied → verifying；明确未生效 → 释放预算/not_applied；未知 → review/unknown（不盲重试）
//
// 本模块不抓取事实、不生成验收结论；业务事实仍由客户来源事件 + acceptance 纯函数判定。
import crypto from 'node:crypto';
import { getPostgres } from '../../core/dependencies.js';
import logger from '../../services/loggerService.js';
import { reserveBudgetWith, refundBudgetWith } from '../../services/gatewayService.js';
import { createHttpConnector } from '../connectors/sdk.js';
import { recordCall, updateCall, recordEffect, updateEffect } from './gatewayTx.js';

class ExecutorSkip extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ExecutorSkip';
    this.reason = reason;
  }
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return fallback; }
  }
  return value;
}

export function connectorFromAgreement(agreement, env = process.env) {
  const rules = parseJson(agreement?.rules, {});
  const snapshot = parseJson(agreement?.snapshot, {});
  const cfg = rules.connector || snapshot.connector || {};
  const baseUrl = cfg.base_url || env.DELEGATION_CONNECTOR_URL;
  if (!baseUrl) return null;
  const token = cfg.token_env ? env[cfg.token_env] : (cfg.token || env.DELEGATION_CONNECTOR_TOKEN || null);
  return createHttpConnector({ baseUrl, apiKey: token });
}

async function nextJournalSeq(client, delegationId) {
  const { rows } = await client.query(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM dl_journal WHERE delegation_id = $1',
    [delegationId]
  );
  return rows[0].next_seq;
}

async function journal(client, delegationId, principal, action, before, after, reason) {
  const seq = await nextJournalSeq(client, delegationId);
  await client.query(
    `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [delegationId, seq, principal, action, JSON.stringify(before), JSON.stringify(after), reason]
  );
}

async function withTx(fn) {
  const pg = getPostgres();
  const client = await pg.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    try { client.release(); } catch (_) { /* ignore */ }
  }
}

/**
 * 执行一张 queued 委托。返回 { status, ... }，不抛出业务跳过错误。
 * @param {string} delegationId
 * @param {object} [opts] { connector?, env? }
 */
export async function executeDelegation(delegationId, { connector = null, env = process.env } = {}) {
  let dispatch = null;

  try {
    dispatch = await withTx(async (client) => {
      const res = await client.query('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE', [delegationId]);
      const row = res.rows[0];
      if (!row) throw new ExecutorSkip('delegation_not_found');
      if (row.phase !== 'queued') throw new ExecutorSkip(`phase_${row.phase}`);

      const agreementRes = await client.query(
        'SELECT * FROM dl_agreements WHERE agreement_id = $1 AND revision = $2',
        [row.agreement_id, row.revision]
      );
      const agreement = agreementRes.rows[0];
      if (!agreement) throw new ExecutorSkip('agreement_not_found');
      if (agreement.mode !== 'controlled') throw new ExecutorSkip('agreement_not_controlled');

      const controlRes = await client.query(
        'SELECT * FROM dl_controls WHERE agreement_id = $1 AND revision = $2',
        [row.agreement_id, row.revision]
      );
      const control = controlRes.rows[0];
      if (!control || !control.enabled || control.revoked_at) throw new ExecutorSkip('control_disabled');

      const intentRes = await client.query(
        'SELECT * FROM dl_intents WHERE delegation_id = $1 ORDER BY intent_version DESC LIMIT 1',
        [delegationId]
      );
      const intent = intentRes.rows[0];
      if (!intent) throw new ExecutorSkip('intent_not_found');
      if (new Date(intent.expires_at).getTime() <= Date.now()) {
        const before = { phase: row.phase, version: row.version };
        const updated = await client.query(
          `UPDATE dl_delegations SET phase = 'collecting', version = version + 1, updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [delegationId]
        );
        await journal(client, delegationId, 'executor', 'expire_intent', before, { phase: 'collecting', version: updated.rows[0].version }, 'intent_expired');
        return { skipped: false, status: 'expired', delegation: updated.rows[0] };
      }

      // 每单最多一个未查清或已成功的效果
      const active = await client.query(
        `SELECT id FROM dl_effects WHERE delegation_id = $1 AND state IN ('in_flight', 'unknown', 'applied') LIMIT 1`,
        [delegationId]
      );
      if (active.rows[0]) throw new ExecutorSkip('active_effect_exists');

      // 连接器必须在事务推进前可用，否则回滚全部状态
      let activeConnector = connector;
      if (!activeConnector) activeConnector = connectorFromAgreement(agreement, env);
      if (!activeConnector) throw new ExecutorSkip('connector_not_configured');

      const rules = parseJson(agreement.rules, {});
      const snapshot = parseJson(agreement.snapshot, {});
      const cost = Number(rules.cost_per_call ?? snapshot.cost_per_call ?? 0);
      const gatewayClientId = rules.gateway_client_id || snapshot.gateway_client_id || null;
      const requestIdFinal = `req:${delegationId}:${intent.intent_version}`;

      if (cost > 0 && gatewayClientId) {
        const budget = await reserveBudgetWith(client, gatewayClientId, cost);
        if (!budget.ok) {
          const before = { phase: row.phase, version: row.version };
          const updated = await client.query(
            `UPDATE dl_delegations SET phase = 'collecting', version = version + 1, updated_at = NOW()
             WHERE id = $1 RETURNING *`,
            [delegationId]
          );
          await journal(client, delegationId, 'executor', 'budget_exceeded', before, { phase: 'collecting', version: updated.rows[0].version }, 'budget_exceeded');
          return { skipped: false, status: 'budget_exceeded', delegation: updated.rows[0] };
        }
      }

      let effect = await recordEffect(client, {
        delegationId,
        intentVersion: intent.intent_version,
        requestId: requestIdFinal,
        hold: cost > 0 && gatewayClientId ? 'held' : 'none',
        reservedUnits: cost > 0 && gatewayClientId ? cost : 0,
        state: 'in_flight',
      });

      let call = null;
      if (gatewayClientId) {
        call = await recordCall(client, {
          clientId: gatewayClientId,
          toolName: rules.tool || 'update_assignee',
          decision: 'allow',
          reason: 'delegation_dispatch',
          riskLevel: rules.risk_level || 'medium',
          status: 'running',
          params: { object_ref: row.object_ref, target: intent.target, request_id: requestIdFinal, source_version: intent.source_version },
          cost,
          idempotencyKey: `dl:${requestIdFinal}`,
        });
        if (call) {
          effect = await updateEffect(client, effect.id, { callId: call.id });
        }
      }

      const before = { phase: row.phase, execution: row.execution, version: row.version };
      const updated = await client.query(
        `UPDATE dl_delegations
         SET phase = 'dispatching', execution = 'in_flight', version = version + 1, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [delegationId]
      );
      await journal(client, delegationId, 'executor', 'dispatch', before, { phase: 'dispatching', execution: 'in_flight', version: updated.rows[0].version }, `intent:${intent.intent_version}`);

      return {
        skipped: false,
        status: 'dispatching',
        connector: activeConnector,
        delegation: updated.rows[0],
        intent,
        control,
        effect,
        call,
        requestId: requestIdFinal,
        target: intent.target,
        gatewayClientId,
      };
    });
  } catch (error) {
    if (error instanceof ExecutorSkip) {
      return { status: 'skipped', reason: error.reason };
    }
    logger.error('[DelegationExecutor] dispatch transaction failed', { error: error.message, delegationId });
    throw error;
  }

  if (dispatch.status !== 'dispatching') return dispatch;

  const startedAt = Date.now();
  let result = null;
  let failure = null;
  try {
    result = await dispatch.connector.applyConditional(dispatch.delegation.object_ref, {
      request_id: dispatch.requestId,
      target: dispatch.target,
      source_version: dispatch.intent.source_version,
      epoch: dispatch.control.epoch,
    });
  } catch (error) {
    failure = error;
  }

  return withTx(async (client) => {
    const before = { phase: dispatch.delegation.phase, version: dispatch.delegation.version };
    if (result && result.applied !== false && result.change_ref) {
      await updateEffect(client, dispatch.effect.id, {
        state: 'applied',
        hold: dispatch.effect.hold === 'held' ? 'consumed' : dispatch.effect.hold,
        changeRef: result.change_ref,
      });
      if (dispatch.call?.id) {
        await updateCall(client, dispatch.call.id, {
          status: 'success',
          resultSummary: {
            change_ref: result.change_ref,
            target: dispatch.target,
            source_version: result.source_version ?? null,
          },
          durationMs: Date.now() - startedAt,
        });
      }
      const updated = await client.query(
        `UPDATE dl_delegations
         SET phase = 'verifying', execution = 'applied', version = version + 1, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [delegationId]
      );
      await journal(client, delegationId, 'executor', 'apply_success', before, { phase: 'verifying', execution: 'applied', version: updated.rows[0].version }, `change:${result.change_ref}`);
      return { status: 'applied', change_ref: result.change_ref, delegation: updated.rows[0], effect_id: dispatch.effect.id };
    }

    // 明确未生效（版本冲突 / 控制代次过期 / 幂等内容冲突）：释放预扣，允许重提
    const code = failure?.code || failure?.payload?.code || '';
    const knownNotApplied = failure && [409, 422].includes(failure.status);
    if (knownNotApplied) {
      if (dispatch.effect.hold === 'held') {
        const gatewayClientId = dispatch.gatewayClientId;
        const cost = Number(dispatch.effect.reserved_units || 0);
        if (gatewayClientId && cost > 0) {
          try { await refundBudgetWith(client, gatewayClientId, cost); } catch (e) {
            logger.warn('[DelegationExecutor] refund failed', { error: e.message, delegationId });
          }
        }
      }
      await updateEffect(client, dispatch.effect.id, { state: 'not_applied', hold: dispatch.effect.hold === 'held' ? 'released' : dispatch.effect.hold });
      if (dispatch.call?.id) {
        await updateCall(client, dispatch.call.id, {
          status: 'denied',
          reason: code || failure.message || 'connector_rejected',
          resultSummary: { error_code: code || 'connector_rejected' },
          durationMs: Date.now() - startedAt,
        });
      }
      const updated = await client.query(
        `UPDATE dl_delegations
         SET phase = 'collecting', execution = 'not_applied', version = version + 1, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [delegationId]
      );
      await journal(client, delegationId, 'executor', 'apply_rejected', before, { phase: 'collecting', execution: 'not_applied', version: updated.rows[0].version }, code || 'connector_rejected');
      return { status: 'not_applied', reason: code || failure?.message || 'connector_rejected', delegation: updated.rows[0] };
    }

    // 响应丢失/超时/下游 5xx：结果未知，进入人工核查，绝不盲重试
    await updateEffect(client, dispatch.effect.id, { state: 'unknown' });
    if (dispatch.call?.id) {
      await updateCall(client, dispatch.call.id, {
        status: 'needs_review',
        reason: 'unknown_result',
        resultSummary: { error_code: code || 'unknown_result' },
        durationMs: Date.now() - startedAt,
      });
    }
    const updated = await client.query(
      `UPDATE dl_delegations
       SET phase = 'review', execution = 'unknown', version = version + 1, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [delegationId]
    );
    await journal(client, delegationId, 'executor', 'apply_unknown', before, { phase: 'review', execution: 'unknown', version: updated.rows[0].version }, code || failure?.message || 'unknown_result');
    return { status: 'unknown', reason: code || failure?.message || 'unknown_result', delegation: updated.rows[0] };
  });
}

export function newRequestId() {
  return crypto.randomUUID();
}
