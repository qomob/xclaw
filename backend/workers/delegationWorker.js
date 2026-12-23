// 委托后台 worker：领取 dl_outbox 待办、归并 dl_inbox 证据、到期巡检，并驱动受控写入执行器
//
// 运行：
//   node backend/workers/delegationWorker.js
// 环境变量：
//   DELEGATION_WORKER_INTERVAL_MS（默认 2000）
//   DELEGATION_WORKER_BATCH（默认 10）
//   DELEGATION_WORKER_HEARTBEAT_FILE（默认 /tmp/xclaw-delegation-worker.heartbeat）
import fs from 'node:fs';
import { getPostgres, initPostgres, closeConnections } from '../core/dependencies.js';
import logger from '../services/loggerService.js';
import { executeDelegation } from '../domains/execution/executor.js';
import { recomputeDelegationFromEvidence } from '../domains/delegation/service.js';

const BACKOFF_MS = [5000, 30000, 120000, 600000];
const MAX_ATTEMPTS = BACKOFF_MS.length;

async function withClientTx(fn) {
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

async function claimOutbox(limit) {
  const pg = getPostgres();
  const { rows } = await pg.query(
    `UPDATE dl_outbox
     SET status = 'claimed', claimed_until = NOW() + INTERVAL '1 minute', updated_at = NOW()
     WHERE id IN (
       SELECT id FROM dl_outbox
       WHERE status = 'pending' AND next_attempt_at <= NOW()
       ORDER BY next_attempt_at ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     RETURNING *`,
    [limit]
  );
  return rows;
}

async function finishOutbox(row, outcome) {
  const pg = getPostgres();
  if (outcome.ok) {
    await pg.query(
      `UPDATE dl_outbox SET status = 'done', last_error = NULL, claimed_until = NULL, updated_at = NOW() WHERE id = $1`,
      [row.id]
    );
    return;
  }
  const attempts = (row.attempts || 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await pg.query(
      `UPDATE dl_outbox SET status = 'failed', attempts = $2, last_error = $3, claimed_until = NULL, updated_at = NOW() WHERE id = $1`,
      [row.id, attempts, outcome.error]
    );
  } else {
    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    await pg.query(
      `UPDATE dl_outbox
       SET status = 'pending', attempts = $2, last_error = $3,
           next_attempt_at = NOW() + ($4::int * INTERVAL '1 millisecond'),
           claimed_until = NULL, updated_at = NOW()
       WHERE id = $1`,
      [row.id, attempts, outcome.error, delay]
    );
  }
}

function parsePayload(value) {
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return {}; }
  }
  return value;
}

/**
 * 归并 dl_inbox 中尚未处理的客户源事件：写入 dl_evidence、重算委托状态/回执。
 * 同源事件摘要冲突 → 标 conflict 并把委托转入 review（不覆盖证据）。
 */
export async function processInboxOnce({ limit = 20 } = {}) {
  const results = [];
  for (let i = 0; i < limit; i += 1) {
    const rowResult = await withClientTx(async (client) => {
      const picked = await client.query(
        `SELECT * FROM dl_inbox
         WHERE status = 'pending' AND delegation_id IS NOT NULL
         ORDER BY received_at ASC, event_id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`
      );
      const row = picked.rows[0];
      if (!row) return null;
      const existing = await client.query(
        'SELECT digest FROM dl_evidence WHERE source_id = $1 AND event_id = $2',
        [row.source_id, row.event_id]
      );
      if (existing.rows[0] && existing.rows[0].digest && row.payload_digest && existing.rows[0].digest !== row.payload_digest) {
        await client.query(
          `UPDATE dl_inbox SET status = 'conflict', processed_at = NOW() WHERE source_id = $1 AND event_id = $2`,
          [row.source_id, row.event_id]
        );
        const d = await client.query('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE', [row.delegation_id]);
        if (d.rows[0] && d.rows[0].phase !== 'closed') {
          const seqRes = await client.query('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM dl_journal WHERE delegation_id = $1', [row.delegation_id]);
          await client.query(
            `UPDATE dl_delegations SET phase = 'review', version = version + 1, updated_at = NOW() WHERE id = $1`,
            [row.delegation_id]
          );
          await client.query(
            `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
             VALUES ($1,$2,'worker','inbox_conflict',$3,$4,$5)`,
            [row.delegation_id, seqRes.rows[0].next_seq, JSON.stringify({ phase: d.rows[0].phase }), JSON.stringify({ phase: 'review' }), 'payload_digest_conflict']
          );
        }
        return { status: 'conflict', delegation_id: row.delegation_id };
      }
      const payload = parsePayload(row.payload);
      const facts = {
        ...payload,
        source_id: payload.source_id || row.source_id,
        event_id: payload.event_id || row.event_id,
        kind: payload.kind || 'unknown',
        occurred_at: payload.occurred_at || null,
      };
      await client.query(
        `INSERT INTO dl_evidence (delegation_id, source_id, event_id, kind, occurred_at, digest, source_ref, facts)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (source_id, event_id) DO NOTHING`,
        [
          row.delegation_id, row.source_id, row.event_id, facts.kind,
          facts.occurred_at ? new Date(facts.occurred_at) : null,
          row.payload_digest, payload.source_ref ?? null, JSON.stringify(facts),
        ]
      );
      await client.query(
        `UPDATE dl_inbox SET status = 'processed', processed_at = NOW() WHERE source_id = $1 AND event_id = $2`,
        [row.source_id, row.event_id]
      );
      const recomputed = await recomputeDelegationFromEvidence(row.delegation_id, {
        client,
        actor: 'worker',
        reasonCode: 'inbox_merged',
      });
      return {
        status: 'processed',
        delegation_id: row.delegation_id,
        outcome: recomputed?.delegation?.outcome || null,
        phase: recomputed?.delegation?.phase || null,
      };
    });
    if (!rowResult) break;
    results.push(rowResult);
  }
  return { processed: results.length, results };
}

/**
 * 到期巡检：对超过截止+容忍时间的未结委托重算结论；
 * 仍 pending 且缺 coverage（awaiting_change/awaiting_ack）的单据转入 review，不自动通过。
 */
export async function sweepDeadlinesOnce({ limit = 20 } = {}) {
  const pg = getPostgres();
  const { rows } = await pg.query(
    `SELECT id FROM dl_delegations
     WHERE phase <> 'closed' AND deadline + INTERVAL '1 hour' < NOW()
     ORDER BY deadline ASC, id ASC
     LIMIT $1`,
    [limit]
  );
  const results = [];
  for (const { id } of rows) {
    const outcome = await withClientTx(async (client) => {
      const recomputed = await recomputeDelegationFromEvidence(id, {
        client,
        actor: 'worker',
        reasonCode: 'deadline_sweep',
      });
      if (!recomputed) return null;
      const evaluation = recomputed.evaluation;
      if (evaluation && evaluation.outcome === 'pending' && ['awaiting_change', 'awaiting_ack'].includes(evaluation.reason)) {
        const d = await client.query('SELECT * FROM dl_delegations WHERE id = $1 FOR UPDATE', [id]);
        const row = d.rows[0];
        if (row && row.phase !== 'closed' && row.phase !== 'review') {
          const seqRes = await client.query('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM dl_journal WHERE delegation_id = $1', [id]);
          await client.query(
            `UPDATE dl_delegations SET phase = 'review', version = version + 1, updated_at = NOW() WHERE id = $1`,
            [id]
          );
          await client.query(
            `INSERT INTO dl_journal (delegation_id, seq, principal, action, before_state, after_state, reason)
             VALUES ($1,$2,'worker','deadline_review',$3,$4,$5)`,
            [id, seqRes.rows[0].next_seq, JSON.stringify({ phase: row.phase }), JSON.stringify({ phase: 'review' }), `${evaluation.reason}:missing_coverage`]
          );
          return { id, phase: 'review', reason: evaluation.reason };
        }
      }
      return { id, phase: recomputed.delegation?.phase || null, outcome: recomputed.delegation?.outcome || null, reason: evaluation?.reason || null };
    });
    if (outcome) results.push(outcome);
  }
  return { checked: rows.length, results };
}

/**
 * 处理一批待办。可注入 executor 便于测试。
 */
export async function runOnce({ limit = 10, inboxLimit = 20, sweepLimit = 20, executor = executeDelegation } = {}) {
  const inbox = await processInboxOnce({ limit: inboxLimit });
  const rows = await claimOutbox(Math.max(1, Math.min(Number(limit) || 10, 100)));
  const results = [];
  for (const row of rows) {
    if (row.kind !== 'delegation.dispatch') {
      await finishOutbox(row, { ok: true });
      results.push({ id: row.id, kind: row.kind, status: 'ignored' });
      continue;
    }
    try {
      const payload = parsePayload(row.payload);
      const outcome = await executor(payload.delegation_id);
      if (outcome?.status === 'skipped' && outcome.reason === 'connector_not_configured') {
        await finishOutbox(row, { ok: false, error: outcome.reason });
        results.push({ id: row.id, status: 'retry', reason: outcome.reason });
      } else {
        await finishOutbox(row, { ok: true });
        results.push({ id: row.id, status: 'done', outcome: outcome?.status || 'skipped', reason: outcome?.reason || null });
      }
    } catch (error) {
      logger.error('[DelegationWorker] dispatch failed', { error: error.message, outboxId: row.id });
      await finishOutbox(row, { ok: false, error: error.message });
      results.push({ id: row.id, status: 'error', error: error.message });
    }
  }
  const sweep = await sweepDeadlinesOnce({ limit: sweepLimit });
  return { claimed: rows.length, results, inbox, sweep };
}

let timer = null;
let running = false;

const HEARTBEAT_FILE = process.env.DELEGATION_WORKER_HEARTBEAT_FILE || '/tmp/xclaw-delegation-worker.heartbeat';

function writeHeartbeat() {
  try {
    fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()));
  } catch (error) {
    logger.warn('[DelegationWorker] heartbeat write failed', { error: error.message });
  }
}

export function startDelegationWorker({ intervalMs = Number(process.env.DELEGATION_WORKER_INTERVAL_MS || 2000) } = {}) {
  if (timer) return timer;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    writeHeartbeat();
    try {
      await runOnce({ limit: Number(process.env.DELEGATION_WORKER_BATCH || 10) });
    } catch (error) {
      logger.error('[DelegationWorker] tick failed', { error: error.message });
    } finally {
      writeHeartbeat();
      running = false;
    }
  }, intervalMs);
  writeHeartbeat();
  return timer;
}

export function stopDelegationWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMain) {
  initPostgres();
  logger.info('[DelegationWorker] starting', { intervalMs: process.env.DELEGATION_WORKER_INTERVAL_MS || 2000 });
  startDelegationWorker();
  const shutdown = async () => {
    stopDelegationWorker();
    await closeConnections();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
