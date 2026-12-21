// V5 委托域服务（最小切片：创建委托、接收观测、纯函数验收、只读回执、基础状态命令、对账草稿）
//
// 说明：受控写入执行器（effects + gateway 事务预扣 + 写入连接器重驱动）不在本文件第一阶段
// 开放；approve 只推进状态，真正写入必须由后续 execution 模块按 V5 §5.3 实现。
import crypto from 'node:crypto';
import { getPostgres } from '../../core/dependencies.js';
import logger from '../../services/loggerService.js';
import { evaluate } from './acceptance.js';
import { buildReceipt, digestOf } from './receipt.js';
import {
  getSigningConfig,
  signAgreementDigest,
  signReceiptDigest,
} from './signing.js';

export class DelegationError extends Error {
  constructor(message, { status = 400, code = 'delegation_error', details = null } = {}) {
    super(message);
    this.name = 'DelegationError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const DEFAULT_ACCEPT_WITHIN_SECONDS = 900;
const DEFAULT_RETURN_WINDOW_SECONDS = 86400;

const OPEN_PHASES = new Set(['collecting', 'awaiting_approval', 'queued', 'dispatching', 'verifying', 'review', 'observing']);

function iso(value) {
  if (!value) return value;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toISOString();
}

function parseDate(value, field) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new DelegationError(`${field} 不是合法时间`, { status: 422, code: 'invalid_time' });
  }
  return ms;
}

function requireString(value, field, { max = 128 } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new DelegationError(`${field} 必填且长度不超过 ${max}`, { status: 422, code: 'invalid_field', details: { field } });
  }
  return value;
}

export function validateCreateDelegation(input) {
  const body = input || {};
  const required = ['agreement_id', 'revision', 'source_id', 'event_id', 'object_ref', 'episode', 'occurred_at', 'source_version'];
  for (const field of required) {
    if (body[field] === undefined || body[field] === null || body[field] === '') {
      return { ok: false, error: `${field} is required` };
    }
  }
  if (!Number.isInteger(body.revision) || body.revision < 1) return { ok: false, error: 'revision must be a positive integer' };
  if (body.sequence !== undefined && body.sequence !== 1) return { ok: false, error: 'sequence must be 1' };
  if (!Number.isFinite(Date.parse(body.occurred_at))) return { ok: false, error: 'occurred_at must be an ISO timestamp' };
  return { ok: true };
}

export function allowedCommandsFor(row) {
  if (!row || row.phase === 'closed') return [];
  const cmds = [];
  if (row.phase === 'collecting') cmds.push('propose');
  if (row.phase === 'awaiting_approval') cmds.push('approve', 'reject');
  if (row.phase === 'review') cmds.push('resolve_execution', 'revoke');
  if (OPEN_PHASES.has(row.phase)) cmds.push('revoke');
  return Array.from(new Set(cmds));
}

export function serializeDelegation(row) {
  if (!row) return null;
  return {
    id: row.id,
    agreement_id: row.agreement_id,
    revision: row.revision,
    object_ref: row.object_ref,
    source_id: row.source_id,
    episode: row.episode,
    source_version: row.source_version,
    version: row.version,
    mode: row.mode,
    phase: row.phase,
    execution: row.execution,
    outcome: row.outcome,
    dispute: row.dispute,
    t0: iso(row.t0),
    deadline: iso(row.deadline),
    allowed_commands: allowedCommandsFor(row),
    ...(row.intent_version > 0 ? { intent_version: row.intent_version } : {}),
    ...(row.target ? { target: row.target } : {}),
    ...(row.proposed_reason ? { proposed_reason: row.proposed_reason } : {}),
    ...(row.revoked_at ? { revoked_at: iso(row.revoked_at) } : {}),
  };
}

export function etagForVersion(version) {
  return `"${Number(version) || 1}"`;
}

function parseSnapshotAgreement(row) {
  const snapshot = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : (row.snapshot || {});
  const rules = typeof row.rules === 'string' ? JSON.parse(row.rules) : (row.rules || {});
  return { snapshot, rules };
}

function buildDelegationSnapshot({ id, input, agreement, rules, t0, deadline }) {
  return {
    id,
    agreement_id: input.agreement_id,
    revision: input.revision,
    source_id: input.source_id,
    object_ref: input.object_ref,
    episode: String(input.episode),
    source_version: input.source_version,
    mode: agreement.mode || 'shadow',
    customer_org: agreement.customer_org ?? agreement.snapshot?.customer_org ?? null,
    provider_org: agreement.provider_org ?? agreement.snapshot?.provider_org ?? null,
    queue: agreement.queue ?? agreement.snapshot?.queue ?? null,
    t0: iso(t0),
    deadline: iso(deadline),
    accept_within_seconds: Number(rules.accept_within_seconds ?? agreement.snapshot?.accept_within_seconds ?? DEFAULT_ACCEPT_WITHIN_SECONDS),
    return_window_seconds: Number(rules.return_window_seconds ?? agreement.snapshot?.return_window_seconds ?? DEFAULT_RETURN_WINDOW_SECONDS),
    max_evidence_lag_seconds: Number(rules.max_evidence_lag_seconds ?? agreement.snapshot?.max_evidence_lag_seconds ?? 3600),
    service_identity: rules.service_identity ?? null,
  };
}

function evidenceToFacts(rows) {
  return {
    events: (rows || []).map((r) => ({
      ...(typeof r.facts === 'string' ? JSON.parse(r.facts) : (r.facts || {})),
      id: r.event_id,
      kind: r.kind,
      occurred_at: iso(r.occurred_at ?? (typeof r.facts === 'string' ? JSON.parse(r.facts).occurred_at : r.facts?.occurred_at)),
    })),
  };
}

async function withTransaction(fn) {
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

async function getAgreementRow(db, agreementId, revision) {
  const result = await db.query(
    'SELECT * FROM dl_agreements WHERE agreement_id = $1 AND revision = $2',
    [agreementId, revision]
  );
  return result.rows[0] || null;
}

export async function putAgreement(input, db = null) {
  const body = input || {};
  const agreementId = requireString(body.agreement_id, 'agreement_id');
  const revision = Number(body.revision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new DelegationError('revision 必须是正整数', { status: 422, code: 'invalid_field' });
  }
  const customerOrg = requireString(body.customer_org, 'customer_org');
  const providerOrg = requireString(body.provider_org, 'provider_org');
  if (customerOrg === providerOrg) {
    throw new DelegationError('customer_org 与 provider_org 不能相同', { status: 422, code: 'invalid_agreement' });
  }
  const workflow = requireString(body.workflow || 'ticket_handoff', 'workflow');
  const sourceId = requireString(body.source_id, 'source_id');
  const rules = body.rules && typeof body.rules === 'object' ? body.rules : {};
  const snapshot = body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : {};
  const mode = ['shadow', 'controlled'].includes(body.mode) ? body.mode : 'shadow';
  const digest = digestOf({ agreement_id: agreementId, revision, customer_org: customerOrg, provider_org: providerOrg, workflow, source_id: sourceId, rules, snapshot, mode });
  const signing = getSigningConfig();
  const signature = signing ? signAgreementDigest(digest, signing.privateKey) : null;
  const signingKeyId = signing ? signing.keyId : null;
  const runner = db || getPostgres();
  await runner.query(
    `INSERT INTO dl_agreements
       (agreement_id, revision, customer_org, provider_org, workflow, source_id, queue, rules, snapshot, digest, mode, signature, signing_key_id, valid_from, valid_to, signed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (agreement_id, revision) DO NOTHING`,
    [
      agreementId, revision, customerOrg, providerOrg, workflow, sourceId,
      body.queue ?? null, JSON.stringify(rules), JSON.stringify(snapshot), digest, mode,
      signature, signingKeyId,
      body.valid_from || null, body.valid_to || null, body.signed_at || null,
    ]
  );
  await runner.query(
    `INSERT INTO dl_controls (agreement_id, revision, enabled, epoch)
     VALUES ($1,$2,FALSE,1)
     ON CONFLICT (agreement_id, revision) DO NOTHING`,
    [agreementId, revision]
  );
  return { agreement_id: agreementId, revision, digest, mode, signature, signing_key_id: signingKeyId };
}

export async function listAgreements(db = null) {
  const runner = db || getPostgres();
  const { rows } = await runner.query(
    `SELECT a.agreement_id, a.revision, a.customer_org, a.provider_org, a.workflow, a.source_id, a.queue,
            a.rules, a.mode, a.digest, a.signature, a.signing_key_id, a.valid_from, a.valid_to, a.signed_at, a.created_at,
            COALESCE(c.enabled, FALSE) AS enabled, COALESCE(c.epoch, 1) AS epoch, c.revoked_at
     FROM dl_agreements a
     LEFT JOIN dl_controls c ON c.agreement_id = a.agreement_id AND c.revision = a.revision
     ORDER BY a.created_at DESC, a.revision DESC`
  );
  return {
    items: rows.map((r) => ({
      agreement_id: r.agreement_id,
      revision: r.revision,
      customer_org: r.customer_org,
      provider_org: r.provider_org,
      workflow: r.workflow,
      source_id: r.source_id,
      queue: r.queue,
      rules: typeof r.rules === 'string' ? JSON.parse(r.rules) : (r.rules || {}),
      mode: r.mode,
      digest: r.digest,
      signature: r.signature || null,
      signing_key_id: r.signing_key_id || null,
      valid_from: iso(r.valid_from),
      valid_to: iso(r.valid_to),
      signed_at: iso(r.signed_at),
      enabled: r.enabled,
      epoch: r.epoch,
      revoked_at: iso(r.revoked_at),
      created_at: iso(r.created_at),
    })),
  };
}

export async function createDelegation(input, { actor = 'source', workloadSourceId = null } = {}) {
  const validation = validateCreateDelegation(input);
  if (!validation.ok) throw new DelegationError(validation.error, { status: 422, code: 'invalid_delegation' });

  const id = crypto.randomUUID();
  return withTransaction(async (client) => {
    const agreement = await getAgreementRow(client, input.agreement_id, input.revision);
    if (!agreement) {
      throw new DelegationError('工作约定不存在或版本不存在', { status: 404, code: 'agreement_not_found' });
    }
    if (agreement.source_id !== input.source_id) {
      throw new DelegationError('source_id 与登记的工作约定不一致', { status: 403, code: 'source_mismatch' });
    }
    if (workloadSourceId && workloadSourceId !== input.source_id) {
      throw new DelegationError('工作负载身份与 source_id 不一致', { status: 403, code: 'source_mismatch' });
    }
    const { rules } = parseSnapshotAgreement(agreement);
    const t0 = parseDate(input.occurred_at, 'occurred_at');
    const acceptWithin = Number(rules.accept_within_seconds ?? agreement.snapshot?.accept_within_seconds ?? DEFAULT_ACCEPT_WITHIN_SECONDS);
    const deadline = t0 + acceptWithin * 1000;
    const snapshot = buildDelegationSnapshot({ id, input, agreement, rules, t0, deadline });

    const payloadDigest = digestOf({ ...input, occurred_at: iso(t0) });

    const inserted = await client.query(
      `INSERT INTO dl_delegations
         (id, agreement_id, revision, source_id, object_ref, episode, source_version, mode, t0, deadline, phase, snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'collecting',$11)
       ON CONFLICT (source_id, object_ref, episode) DO NOTHING
       RETURNING *`,
      [id, input.agreement_id, input.revision, input.source_id, input.object_ref, String(input.episode), input.source_version, agreement.mode || 'shadow', new Date(t0), new Date(deadline), JSON.stringify(snapshot)]
    );

    if (inserted.rows.length === 0) {
      // 同一业务轮次重复开单：返回已有委托；若源对象版本不同则视为冲突
      const existing = await client.query(
        'SELECT * FROM dl_delegations WHERE source_id = $1 AND object_ref = $2 AND episode = $3',
        [input.source_id, input.object_ref, String(input.episode)]
      );
      const row = existing.rows[0];
      if (row && row.source_version !== input.source_version) {
        throw new DelegationError('同一业务轮次的 source_version 不一致', { status: 409, code: 'episode_conflict' });
      }
      return { delegation: serializeDelegation(row), duplicate: true };
    }

    await client.query(
      `INSERT INTO dl_inbox (source_id, event_id, delegation_id, sequence, object_ref, episode, payload_digest, payload, processed_at, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),'processed')
       ON CONFLICT (source_id, event_id) DO NOTHING`,
      [input.source_id, input.event_id, id, input.sequence ?? 1, input.object_ref, String(input.episode), payloadDigest, JSON.stringify(input)]
    );

    await client.query(
      `INSERT INTO dl_evidence (delegation_id, source_id, event_id, kind, occurred_at, digest, source_ref, facts)
       VALUES ($1,$2,$3,'transfer_requested',$4,$5,$6,$7)
       ON CONFLICT (source_id, event_id) DO NOTHING`,
      [id, input.source_id, input.event_id, new Date(t0), payloadDigest, null, JSON.stringify({ ...input, kind: 'transfer_requested', occurred_at: iso(t0) })]
    );
    await client.query(
      `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
       VALUES ($1, 1, $2, 'create', NULL, $3, 'source_event')`,
      [id, actor, JSON.stringify({ phase: 'collecting', version: 1 })]
    );
    await client.query(
      `INSERT INTO dl_outbox (dedup_key, kind, payload) VALUES ($1, 'delegation.created', $2)
       ON CONFLICT (dedup_key) DO NOTHING`,
      [`delegation.created:${id}`, JSON.stringify({ delegation_id: id })]
    );
    return { delegation: serializeDelegation(inserted.rows[0]), duplicate: false };
  });
}

export async function getDelegationRow(id) {
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM dl_delegations WHERE id = $1', [id]);
  return rows[0] || null;
}

export async function getDelegation(id) {
  const row = await getDelegationRow(id);
  if (!row) throw new DelegationError('委托不存在', { status: 404, code: 'not_found' });
  const pg = getPostgres();
  const evidence = await pg.query(
    'SELECT event_id, kind, occurred_at, facts FROM dl_evidence WHERE delegation_id = $1 ORDER BY occurred_at, created_at',
    [id]
  );
  return { delegation: serializeDelegation(row), facts: evidenceToFacts(evidence.rows), version: row.version };
}

export async function listDelegations({ phase = null, limit = 30, cursor = null } = {}) {
  const pg = getPostgres();
  const cappedLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const params = [];
  const where = [];
  if (phase) {
    params.push(phase);
    where.push(`phase = $${params.length}`);
  }
  if (cursor) {
    try {
      const [deadline, id] = Buffer.from(String(cursor), 'base64url').toString('utf8').split('|');
      if (deadline && id) {
        params.push(deadline, id);
        where.push(`(deadline, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
      }
    } catch (_) { /* ignore malformed cursor */ }
  }
  params.push(cappedLimit + 1);
  const sql = `SELECT * FROM dl_delegations ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY deadline ASC, id ASC LIMIT $${params.length}`;
  const { rows } = await pg.query(sql, params);
  const hasMore = rows.length > cappedLimit;
  const items = rows.slice(0, cappedLimit);
  const last = items[items.length - 1];
  const nextCursor = hasMore && last ? Buffer.from(`${iso(last.deadline)}|${last.id}`).toString('base64url') : null;
  return { items: items.map(serializeDelegation), next_cursor: nextCursor };
}

function phaseAfterEvaluation(currentPhase, evaluation) {
  if (['qualified', 'unqualified', 'excluded'].includes(evaluation.outcome)) return 'closed';
  if (evaluation.outcome === 'review') return 'review';
  if (evaluation.execution === 'applied') {
    return currentPhase === 'closed' ? 'closed' : 'observing';
  }
  if (currentPhase === 'closed') return 'closed';
  return currentPhase;
}

export async function appendObservation(id, observation, { actor = 'source', workloadSourceId = null } = {}) {
  if (!observation || typeof observation !== 'object') {
    throw new DelegationError('observation 必须是对象', { status: 422, code: 'invalid_observation' });
  }
  const eventId = requireString(observation.event_id ?? observation.id, 'event_id');
  const kind = requireString(observation.kind, 'kind');
  if (observation.occurred_at !== undefined) parseDate(observation.occurred_at, 'occurred_at');

  return withTransaction(async (client) => {
    const rowRes = await client.query('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE', [id]);
    const row = rowRes.rows[0];
    if (!row) throw new DelegationError('委托不存在', { status: 404, code: 'not_found' });
    if (observation.source_id && observation.source_id !== row.source_id) {
      throw new DelegationError('observation 来源与委托来源不一致', { status: 403, code: 'source_mismatch' });
    }
    if (workloadSourceId && workloadSourceId !== row.source_id) {
      throw new DelegationError('工作负载身份与委托来源不一致', { status: 403, code: 'source_mismatch' });
    }
    const sourceId = row.source_id;
    const payloadDigest = digestOf(observation);
    const inbox = await client.query(
      `INSERT INTO dl_inbox (source_id, event_id, delegation_id, payload_digest, payload, processed_at, status)
       VALUES ($1,$2,$3,$4,$5,NOW(),'processed')
       ON CONFLICT (source_id, event_id) DO NOTHING
       RETURNING event_id`,
      [sourceId, eventId, id, payloadDigest, JSON.stringify(observation)]
    );
    if (inbox.rows.length === 0) {
      return { duplicate: true, delegation: serializeDelegation(row), receipt: null };
    }
    await client.query(
      `INSERT INTO dl_evidence (delegation_id, source_id, event_id, kind, occurred_at, digest, source_ref, facts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (source_id, event_id) DO NOTHING`,
      [
        id, sourceId, eventId, kind,
        observation.occurred_at ? new Date(observation.occurred_at) : null,
        payloadDigest, observation.source_ref ?? null,
        JSON.stringify({ ...observation, kind, occurred_at: observation.occurred_at ?? null }),
      ]
    );

    const evidenceRes = await client.query(
      'SELECT event_id, kind, occurred_at, facts FROM dl_evidence WHERE delegation_id = $1 ORDER BY occurred_at NULLS LAST, created_at',
      [id]
    );
    const snapshot = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
    const asOf = new Date().toISOString();
    const evaluation = evaluate(snapshot, evidenceToFacts(evidenceRes.rows), asOf);

    const nextPhase = phaseAfterEvaluation(row.phase, evaluation);
    const nextOutcome = ['qualified', 'unqualified', 'excluded', 'review'].includes(evaluation.outcome)
      ? (evaluation.outcome === 'review' ? row.outcome : evaluation.outcome)
      : row.outcome;
    const nextExecution = evaluation.execution || row.execution;
    const nextVersion = row.version + 1;

    const updated = await client.query(
      `UPDATE dl_delegations
       SET phase = $2, execution = $3, outcome = $4, version = $5, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, nextPhase, nextExecution, nextOutcome, nextVersion]
    );

    const latestReceipt = await client.query(
      'SELECT revision, digest FROM dl_receipts WHERE delegation_id = $1 ORDER BY revision DESC LIMIT 1',
      [id]
    );
    const built = buildReceipt(snapshot, evidenceToFacts(evidenceRes.rows), asOf, {
      revision: (latestReceipt.rows[0]?.revision || 0) + 1,
      previous_digest: latestReceipt.rows[0]?.digest || null,
    });
    let receipt = null;
    if (!latestReceipt.rows[0] || latestReceipt.rows[0].digest !== built.digest) {
      const signing = getSigningConfig();
      const signature = signing ? signReceiptDigest(built.digest, signing.privateKey) : null;
      const signingKeyId = signing ? signing.keyId : null;
      const insertedReceipt = await client.query(
        `INSERT INTO dl_receipts
           (delegation_id, revision, outcome, reason, evidence_refs, rule_digest, previous_digest, digest, signature, signing_key_id, issued_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          id, built.revision, built.outcome, built.reason, JSON.stringify(built.evidence_refs),
          built.rule_digest, built.previous_digest, built.digest, signature, signingKeyId, built.issued_at,
        ]
      );
      receipt = mapReceipt(insertedReceipt.rows[0]);
    }

    const seqRes = await client.query(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM dl_journal WHERE delegation_id = $1',
      [id]
    );
    await client.query(
      `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
       VALUES ($1,$2,$3,'observation',$4,$5,$6)`,
      [
        id, seqRes.rows[0].next_seq, actor,
        JSON.stringify({ phase: row.phase, version: row.version, outcome: row.outcome }),
        JSON.stringify({ phase: nextPhase, version: nextVersion, outcome: nextOutcome }),
        `${kind}:${evaluation.reason}`,
      ]
    );
    return { duplicate: false, delegation: serializeDelegation(updated.rows[0]), receipt };
  });
}

// 由已归档证据重新计算结论/回执（worker inbox 归并、到期巡检、人工核查共用）。
// 传入 client 时复用调用方事务；否则自开事务。
export async function recomputeDelegationFromEvidence(delegationId, { actor = 'worker', client: externalClient = null, reasonCode = 'evidence_recomputed' } = {}) {
  const run = async (client) => {
    const rowRes = await client.query('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE', [delegationId]);
    const row = rowRes.rows[0];
    if (!row) return null;
    const evidenceRes = await client.query(
      'SELECT event_id, kind, occurred_at, facts FROM dl_evidence WHERE delegation_id = $1 ORDER BY occurred_at NULLS LAST, created_at',
      [delegationId]
    );
    const snapshot = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
    const facts = evidenceToFacts(evidenceRes.rows);
    const asOf = new Date().toISOString();
    const evaluation = evaluate(snapshot, facts, asOf);
    const nextPhase = phaseAfterEvaluation(row.phase, evaluation);
    const nextOutcome = ['qualified', 'unqualified', 'excluded', 'review'].includes(evaluation.outcome)
      ? (evaluation.outcome === 'review' ? row.outcome : evaluation.outcome)
      : row.outcome;
    const nextExecution = evaluation.execution || row.execution;
    const latestReceipt = await client.query(
      'SELECT revision, digest FROM dl_receipts WHERE delegation_id = $1 ORDER BY revision DESC LIMIT 1',
      [delegationId]
    );
    const built = buildReceipt(snapshot, facts, asOf, {
      revision: (latestReceipt.rows[0]?.revision || 0) + 1,
      previous_digest: latestReceipt.rows[0]?.digest || null,
    });
    const stateChanged = nextPhase !== row.phase || nextOutcome !== row.outcome || nextExecution !== row.execution;
    const receiptChanged = !latestReceipt.rows[0] || latestReceipt.rows[0].digest !== built.digest;
    if (!stateChanged && !receiptChanged) {
      return { delegation: serializeDelegation(row), receipt: null, evaluation, unchanged: true };
    }
    const nextVersion = row.version + 1;
    const updated = await client.query(
      `UPDATE dl_delegations
       SET phase = $2, execution = $3, outcome = $4, version = $5, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [delegationId, nextPhase, nextExecution, nextOutcome, nextVersion]
    );
    let receipt = null;
    if (receiptChanged) {
      const signing = getSigningConfig();
      const signature = signing ? signReceiptDigest(built.digest, signing.privateKey) : null;
      const signingKeyId = signing ? signing.keyId : null;
      const insertedReceipt = await client.query(
        `INSERT INTO dl_receipts
           (delegation_id, revision, outcome, reason, evidence_refs, rule_digest, previous_digest, digest, signature, signing_key_id, issued_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          delegationId, built.revision, built.outcome, built.reason, JSON.stringify(built.evidence_refs),
          built.rule_digest, built.previous_digest, built.digest, signature, signingKeyId, built.issued_at,
        ]
      );
      receipt = mapReceipt(insertedReceipt.rows[0]);
    }
    const seqRes = await client.query(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM dl_journal WHERE delegation_id = $1',
      [delegationId]
    );
    await client.query(
      `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
       VALUES ($1,$2,$3,'recompute',$4,$5,$6)`,
      [
        delegationId, seqRes.rows[0].next_seq, actor,
        JSON.stringify({ phase: row.phase, version: row.version, outcome: row.outcome }),
        JSON.stringify({ phase: nextPhase, version: nextVersion, outcome: nextOutcome }),
        `${reasonCode}:${evaluation.reason}`,
      ]
    );
    return { delegation: serializeDelegation(updated.rows[0]), receipt, evaluation, unchanged: false };
  };
  if (externalClient) return run(externalClient);
  return withTransaction(run);
}

function mapReceipt(row) {
  if (!row) return null;
  return {
    delegation_id: row.delegation_id,
    revision: row.revision,
    outcome: row.outcome,
    reason: row.reason,
    evidence_refs: typeof row.evidence_refs === 'string' ? JSON.parse(row.evidence_refs) : (row.evidence_refs || []),
    rule_digest: row.rule_digest,
    previous_digest: row.previous_digest,
    digest: row.digest,
    signature: row.signature || null,
    signing_key_id: row.signing_key_id || null,
    issued_at: iso(row.issued_at),
  };
}

export async function getReceipt(id, revision = null) {
  const row = await getDelegationRow(id);
  if (!row) throw new DelegationError('委托不存在', { status: 404, code: 'not_found' });
  const pg = getPostgres();
  let result;
  if (revision !== null && revision !== undefined) {
    result = await pg.query('SELECT * FROM dl_receipts WHERE delegation_id = $1 AND revision = $2', [id, revision]);
  } else {
    result = await pg.query('SELECT * FROM dl_receipts WHERE delegation_id = $1 ORDER BY revision DESC LIMIT 1', [id]);
  }
  if (!result.rows[0]) {
    throw new DelegationError('回执尚未封存', { status: 409, code: 'receipt_not_sealed' });
  }
  return mapReceipt(result.rows[0]);
}

function parseIfMatch(ifMatch) {
  const m = /^"(\d+)"$/.exec(String(ifMatch || ''));
  return m ? Number(m[1]) : null;
}

export async function applyCommand(id, body, { ifMatch = null, actor = 'customer' } = {}) {
  const command = body?.type;
  if (!command || typeof command !== 'string') {
    throw new DelegationError('type 必填', { status: 422, code: 'invalid_command' });
  }
  return withTransaction(async (client) => {
    const rowRes = await client.query('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE', [id]);
    const row = rowRes.rows[0];
    if (!row) throw new DelegationError('委托不存在', { status: 404, code: 'not_found' });
    if (ifMatch !== null && ifMatch !== undefined) {
      const version = parseIfMatch(ifMatch);
      if (version === null) throw new DelegationError('If-Match 必须为强 ETag（"N"）', { status: 400, code: 'invalid_if_match' });
      if (version !== row.version) {
        throw new DelegationError('版本已变化', { status: 412, code: 'precondition_failed', details: { current_version: row.version } });
      }
    }

    const allowed = allowedCommandsFor(row);
    if (!allowed.includes(command)) {
      throw new DelegationError(`当前阶段 ${row.phase} 不允许 ${command}`, { status: 409, code: 'invalid_transition' });
    }

    let next = { ...row, version: row.version + 1 };
    let journalAction = command;
    let reason = null;

    if (command === 'propose') {
      const target = requireString(body.target, 'target');
      const proposalReason = body.reason === undefined ? null : String(body.reason).slice(0, 320);
      const nextIntent = row.intent_version + 1;
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      const paramsDigest = digestOf({ target, source_version: row.source_version, intent_version: nextIntent });
      await client.query(
        `INSERT INTO dl_intents
           (delegation_id, intent_version, proposer, target, source_version, expires_at, params_digest)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, nextIntent, actor, target, row.source_version, expiresAt, paramsDigest]
      );
      next.phase = 'awaiting_approval';
      next.intent_version = nextIntent;
      next.target = target;
      next.proposed_reason = proposalReason;
      reason = proposalReason;
    } else if (command === 'approve') {
      if (row.mode !== 'controlled') {
        throw new DelegationError('shadow 模式不派发、不预扣、不进清单，不能批准写入', { status: 409, code: 'shadow_mode_no_dispatch' });
      }
      const digest = body.intent_digest || body.params_digest;
      const intentRes = await client.query(
        'SELECT params_digest, proposer FROM dl_intents WHERE delegation_id = $1 AND intent_version = $2',
        [id, row.intent_version]
      );
      const intent = intentRes.rows[0];
      if (digest && (!intent || intent.params_digest !== digest)) {
        throw new DelegationError('意图摘要不匹配', { status: 409, code: 'intent_digest_mismatch' });
      }
      if (intent && intent.proposer === actor && actor !== 'admin' && actor !== 'platform-key') {
        throw new DelegationError('提议人不得批准自己的提议', { status: 403, code: 'separation_of_duty_violation' });
      }
      next.phase = 'queued';
    } else if (command === 'reject') {
      next.phase = Date.now() < Date.parse(row.deadline) ? 'collecting' : 'closed';
      if (next.phase === 'closed') next.outcome = 'unqualified';
      reason = body.reason ?? null;
    } else if (command === 'revoke') {
      next.phase = 'closed';
      next.outcome = 'excluded';
      next.revoked_at = new Date().toISOString();
      reason = body.reason ?? 'revoked';
    } else if (command === 'resolve_execution') {
      const conclusion = String(body.conclusion || '');
      if (!['applied', 'not_applied', 'external', 'investigate'].includes(conclusion)) {
        throw new DelegationError('conclusion 值不合法', { status: 422, code: 'invalid_conclusion' });
      }
      await client.query(
        `INSERT INTO dl_reviews (delegation_id, intent_version, reviewer, conclusion, evidence_refs, reason)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, row.intent_version || null, actor, conclusion, JSON.stringify(body.evidence_refs || []), body.reason ?? null]
      );
      if (conclusion === 'applied') { next.execution = 'applied'; next.phase = 'observing'; }
      else if (conclusion === 'not_applied') { next.execution = 'not_applied'; next.phase = 'collecting'; }
      else if (conclusion === 'external') { next.execution = 'external'; next.phase = 'closed'; next.outcome = 'excluded'; }
      else { next.phase = 'review'; }
      reason = body.reason ?? conclusion;
    } else {
      throw new DelegationError('未知命令', { status: 422, code: 'unknown_command' });
    }

    const updated = await client.query(
      `UPDATE dl_delegations
       SET phase = $2, execution = $3, outcome = $4, version = $5, intent_version = $6,
           revoked_at = $7, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, next.phase, next.execution, next.outcome, next.version, next.intent_version ?? row.intent_version, next.revoked_at ?? row.revoked_at]
    );
    // 保留 proposed target/reason 供返回；表结构以 intents 为准
    const updatedRow = { ...updated.rows[0], target: next.target, proposed_reason: next.proposed_reason };
    if (command === 'approve') {
      await client.query(
        `INSERT INTO dl_outbox (dedup_key, kind, payload)
         VALUES ($1, 'delegation.dispatch', $2)
         ON CONFLICT (dedup_key) DO NOTHING`,
        [
          `delegation.dispatch:${id}:${next.version}`,
          JSON.stringify({ delegation_id: id, intent_version: row.intent_version, expected_version: next.version }),
        ]
      );
    }
    const seqRes = await client.query(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM dl_journal WHERE delegation_id = $1',
      [id]
    );
    await client.query(
      `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id, seqRes.rows[0].next_seq, actor, journalAction,
        JSON.stringify({ phase: row.phase, version: row.version, outcome: row.outcome }),
        JSON.stringify({ phase: next.phase, version: next.version, outcome: next.outcome }),
        reason,
      ]
    );
    return { delegation: serializeDelegation(updatedRow), version: next.version };
  });
}

// ============================================
// 对账草稿（先给最小可用的双边确认骨架；服务量与调整行规则继续按 V5 §7）
// ============================================

function mapStatement(row, lines = []) {
  return {
    id: row.id,
    agreement_id: row.agreement_id,
    revision: row.revision,
    period_start: iso(row.period_start),
    period_end: iso(row.period_end),
    version: row.version,
    state: row.state,
    digest: row.digest,
    lines: lines.map((l) => ({
      id: l.id,
      delegation_id: l.delegation_id,
      receipt_revision: l.receipt_revision,
      units: l.units,
      reason: l.reason,
    })),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

export async function createStatement(input) {
  const agreementId = requireString(input?.agreement_id, 'agreement_id');
  const revision = Number(input?.revision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new DelegationError('revision 必须是正整数', { status: 422, code: 'invalid_field' });
  }
  const startMs = parseDate(input?.period_start, 'period_start');
  const endMs = parseDate(input?.period_end, 'period_end');
  if (endMs <= startMs) throw new DelegationError('period_end 必须晚于 period_start', { status: 422, code: 'invalid_period' });

  return withTransaction(async (client) => {
    const agreement = await getAgreementRow(client, agreementId, revision);
    if (!agreement) throw new DelegationError('工作约定不存在', { status: 404, code: 'agreement_not_found' });
    const existing = await client.query(
      `SELECT * FROM dl_statements WHERE agreement_id = $1 AND revision = $2 AND period_start = $3 AND period_end = $4 ORDER BY version DESC LIMIT 1`,
      [agreementId, revision, new Date(startMs), new Date(endMs)]
    );
    if (existing.rows[0] && existing.rows[0].state !== 'superseded') {
      const lines = await client.query('SELECT * FROM dl_lines WHERE statement_id = $1 ORDER BY created_at, id', [existing.rows[0].id]);
      return { statement: mapStatement(existing.rows[0], lines.rows), duplicate: true };
    }
    const delegations = await client.query(
      `SELECT d.id, r.revision AS receipt_revision
       FROM dl_delegations d
       JOIN LATERAL (
         SELECT revision FROM dl_receipts WHERE delegation_id = d.id ORDER BY revision DESC LIMIT 1
       ) r ON TRUE
       WHERE d.agreement_id = $1 AND d.revision = $2 AND d.phase = 'closed' AND d.outcome = 'qualified'
         AND d.mode = 'controlled' AND d.t0 >= $3 AND d.t0 < $4`,
      [agreementId, revision, new Date(startMs), new Date(endMs)]
    );
    const version = (existing.rows[0]?.version || 0) + 1;
    const lineDrafts = delegations.rows.map((d) => ({
      delegation_id: d.id, receipt_revision: d.receipt_revision, units: 1, reason: 'qualified_handoff',
    }));
    const digest = digestOf({ agreement_id: agreementId, revision, period_start: iso(startMs), period_end: iso(endMs), lines: lineDrafts });
    const inserted = await client.query(
      `INSERT INTO dl_statements (agreement_id, revision, period_start, period_end, version, state, digest)
       VALUES ($1,$2,$3,$4,$5,'draft',$6)
       RETURNING *`,
      [agreementId, revision, new Date(startMs), new Date(endMs), version, digest]
    );
    const statement = inserted.rows[0];
    const lines = [];
    for (const line of lineDrafts) {
      const l = await client.query(
        `INSERT INTO dl_lines (statement_id, delegation_id, receipt_revision, units, reason)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [statement.id, line.delegation_id, line.receipt_revision, line.units, line.reason]
      );
      lines.push(l.rows[0]);
    }
    return { statement: mapStatement(statement, lines), duplicate: false };
  });
}

export async function getStatement(id) {
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM dl_statements WHERE id = $1', [id]);
  if (!rows[0]) throw new DelegationError('对账单不存在', { status: 404, code: 'not_found' });
  const lines = await pg.query('SELECT * FROM dl_lines WHERE statement_id = $1 ORDER BY created_at, id', [id]);
  const confirmations = await pg.query('SELECT org_id, digest, principal, created_at FROM dl_confirmations WHERE statement_id = $1', [id]);
  return {
    statement: mapStatement(rows[0], lines.rows),
    confirmations: confirmations.rows.map((c) => ({ ...c, created_at: iso(c.created_at) })),
  };
}

export async function listStatements({ agreement_id = null, limit = 30 } = {}) {
  const pg = getPostgres();
  const capped = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const { rows } = agreement_id
    ? await pg.query('SELECT * FROM dl_statements WHERE agreement_id = $1 ORDER BY created_at DESC LIMIT $2', [agreement_id, capped])
    : await pg.query('SELECT * FROM dl_statements ORDER BY created_at DESC LIMIT $1', [capped]);
  return { items: rows.map((r) => mapStatement(r)) };
}

export async function confirmStatement(id, input, { actor = 'customer', orgId = null } = {}) {
  const body = input || {};
  const org = orgId || body.org_id;
  if (!org) throw new DelegationError('org_id 必填', { status: 422, code: 'invalid_field' });
  const digest = body.digest;
  if (!digest) throw new DelegationError('digest 必填', { status: 422, code: 'invalid_field' });
  return withTransaction(async (client) => {
    const res = await client.query('SELECT * FROM dl_statements WHERE id = $1 FOR UPDATE', [id]);
    const row = res.rows[0];
    if (!row) throw new DelegationError('对账单不存在', { status: 404, code: 'not_found' });
    if (row.digest !== digest) throw new DelegationError('对账单摘要不匹配', { status: 409, code: 'digest_mismatch' });
    if (body.ifMatch && parseIfMatch(body.ifMatch) !== row.version) {
      throw new DelegationError('版本已变化', { status: 412, code: 'precondition_failed' });
    }
    await client.query(
      `INSERT INTO dl_confirmations (statement_id, org_id, digest, principal)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (statement_id, org_id) DO NOTHING`,
      [id, org, digest, actor]
    );
    const agreement = await getAgreementRow(client, row.agreement_id, row.revision);
    const confirmations = await client.query('SELECT org_id FROM dl_confirmations WHERE statement_id = $1', [id]);
    const orgs = new Set(confirmations.rows.map((c) => c.org_id));
    const both = agreement && orgs.has(agreement.customer_org) && orgs.has(agreement.provider_org);
    if (both && row.state === 'draft') {
      await client.query(`UPDATE dl_statements SET state = 'confirmed', updated_at = NOW() WHERE id = $1`, [id]);
    }
    const latest = await client.query('SELECT * FROM dl_statements WHERE id = $1', [id]);
    const lines = await client.query('SELECT * FROM dl_lines WHERE statement_id = $1 ORDER BY created_at, id', [id]);
    return { statement: mapStatement(latest.rows[0], lines.rows), confirmed: both };
  });
}

export async function __resetForTesting() {
  // 预留：与其它 service 测试约定保持一致
  logger.debug?.('[Delegation] reset');
}
