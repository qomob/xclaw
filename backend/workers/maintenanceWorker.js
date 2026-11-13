// 维护 Worker — 独立进程运行周期性后台任务（声誉重算、关系衰减、数据清理）
// 通过 Redis 分布式锁防止多副本重复执行
import { initPostgres, initRedis, closeConnections, getRedis, getPostgres } from '../core/dependencies.js';
import { ensureReputationTables, batchUpdateReputations } from '../services/reputationService.js';
import { decayRelationships } from '../services/relationshipService.js';
import { applyTrustDecay } from '../services/socialGraphService.js';
import { processVerificationDeadlines } from '../services/taskMarketService.js';
import { runReconciliation } from '../services/reconciliationService.js';
import logger from '../services/loggerService.js';

const INSTANCE_ID = process.env.INSTANCE_ID || 'maintenance';
const LOCK_PREFIX = 'xclaw:maintenance:lock:';
const LOCK_TTL_SECONDS = 600;

const INTERVALS = {
  reputation: parseInt(process.env.MAINT_REPUTATION_INTERVAL || '1800000', 10), // 30min
  decay: parseInt(process.env.MAINT_DECAY_INTERVAL || '3600000', 10),           // 60min
  cleanup: parseInt(process.env.MAINT_CLEANUP_INTERVAL || '86400000', 10),      // 24h
  verification: parseInt(process.env.VERIFICATION_PROCESS_INTERVAL || '60000', 10), // 1min
  reconcile: parseInt(process.env.MAINT_RECONCILE_INTERVAL || '3600000', 10),   // 60min: 账本对账
};

async function acquireLock(task) {
  const redis = getRedis();
  const ok = await redis.set(`${LOCK_PREFIX}${task}`, INSTANCE_ID, 'EX', LOCK_TTL_SECONDS, 'NX');
  return ok === 'OK';
}

async function releaseLock(task) {
  try {
    const redis = getRedis();
    await redis.del(`${LOCK_PREFIX}${task}`);
  } catch (_) {}
}

// 016 阶段三：维护进程心跳 + 每个任务最近一次成功/失败时间。
//
// 之前维护进程只有日志，没有可被外部观测的状态：进程活着但某个任务持续失败
// （或定时器被长时间阻塞）时，从外部完全看不出来。这里把状态写进 Redis：
//   xclaw:maintenance:heartbeat        { instance, at, startedAt, intervals }  TTL 3×最长周期
//   xclaw:maintenance:task:<task>      { at, ok, durationMs, error? }           TTL 3×该任务周期
// 供 /health 与告警读取。写入失败不影响任务本身。
const HEARTBEAT_KEY = 'xclaw:maintenance:heartbeat';
const TASK_KEY_PREFIX = 'xclaw:maintenance:task:';
const STARTED_AT = new Date().toISOString();

function ttlFor(intervalMs) {
  // 保留 3 个周期，足以判断「该跑没跑」；最长不超过 30 天
  return Math.max(Math.min(Math.ceil((intervalMs * 3) / 1000), 30 * 86400), 60);
}

async function recordHeartbeat() {
  try {
    const redis = getRedis();
    await redis.set(
      HEARTBEAT_KEY,
      JSON.stringify({ instance: INSTANCE_ID, at: new Date().toISOString(), startedAt: STARTED_AT, intervals: INTERVALS }),
      'EX',
      300
    );
  } catch (err) {
    logger.warn('[Maintenance] Heartbeat write failed', { error: err.message });
  }
}

async function recordTaskResult(task, ok, durationMs, error) {
  try {
    const redis = getRedis();
    const intervalMs = INTERVALS[task] || 3600000;
    await redis.set(
      `${TASK_KEY_PREFIX}${task}`,
      JSON.stringify({
        at: new Date().toISOString(),
        ok,
        durationMs,
        ...(error ? { error } : {}),
      }),
      'EX',
      ttlFor(intervalMs)
    );
  } catch (err) {
    logger.warn('[Maintenance] Task status write failed', { task, error: err.message });
  }
}

async function runWithLock(task, fn) {
  if (!(await acquireLock(task))) {
    logger.info('[Maintenance] Skipped (locked by another instance)', { task });
    return;
  }
  const startedAt = Date.now();
  try {
    await fn();
    logger.info('[Maintenance] Completed', { task });
    await recordTaskResult(task, true, Date.now() - startedAt, null);
  } catch (err) {
    logger.error('[Maintenance] Failed', { task, error: err.message });
    await recordTaskResult(task, false, Date.now() - startedAt, err.message);
  } finally {
    await releaseLock(task);
  }
}

async function runReputation() {
  await ensureReputationTables();
  const results = await batchUpdateReputations({ batchSize: 100, onlyOnline: true });
  logger.info('[Maintenance] Reputation batch update', {
    total: results.length,
    errors: results.filter(r => r.error).length,
  });
}

async function runDecay() {
  const rel = await decayRelationships();
  const trust = await applyTrustDecay();
  logger.info('[Maintenance] Trust decay applied', { relationships: rel, trust });
}

async function runVerification() {
  const results = await processVerificationDeadlines(100);
  if (results.length > 0) {
    logger.info('[Maintenance] Verification deadlines processed', { count: results.length });
  }
}

async function runReconcile() {
  const report = await runReconciliation();
  if (!report.ok || report.issues.length > 0) {
    logger.warn('[Maintenance] Reconciliation issues found', {
      ok: report.ok,
      issues: report.issues.map(i => ({ type: i.type, severity: i.severity, message: i.message })),
    });
  }
}

async function runCleanup() {
  const pool = getPostgres();
  const cleanup = async (sql, label) => {
    const res = await pool.query(sql);
    logger.info('[Maintenance] Cleanup', { label, removed: res.rowCount });
  };
  const tableExists = async (table) => {
    const res = await pool.query('SELECT to_regclass($1) AS t', [table]);
    return res.rows[0]?.t !== null;
  };
  await cleanup(
    `DELETE FROM webhook_deliveries
      WHERE status IN ('dead', 'failed')
        AND updated_at < NOW() - INTERVAL '30 days'`,
    'webhook_deliveries'
  );
  if (await tableExists('reputation_events')) {
    await cleanup(
      `DELETE FROM reputation_events WHERE processed = TRUE AND created_at < NOW() - INTERVAL '90 days'`,
      'reputation_events'
    );
  }
  await cleanup(
    `DELETE FROM event_log WHERE created_at < NOW() - INTERVAL '30 days'`,
    'event_log'
  );
  await cleanup(
    `DELETE FROM metrics_snapshots WHERE created_at < NOW() - INTERVAL '30 days'`,
    'metrics_snapshots'
  );
  if (await tableExists('oauth_tokens')) {
    await cleanup(
      `DELETE FROM oauth_tokens WHERE expires_at < NOW()`,
      'oauth_tokens'
    );
  }
}

async function main() {
  await initPostgres();
  await initRedis();

  logger.info('[Maintenance] Worker started', { instance: INSTANCE_ID, intervals: INTERVALS });

  // 心跳：启动即写一次，此后每 60s 续期。
  // 用独立定时器而不是在任务里写——某个任务卡住时心跳仍能反映"进程活着但任务没进展"。
  await recordHeartbeat();
  const heartbeatTimer = setInterval(recordHeartbeat, 60000);
  heartbeatTimer.unref?.();

  // 启动后立即执行一轮，之后按周期执行
  await runWithLock('reputation', runReputation);
  await runWithLock('decay', runDecay);
  await runWithLock('cleanup', runCleanup);
  await runWithLock('verification', runVerification);
  await runWithLock('reconcile', runReconcile);

  setInterval(() => runWithLock('reputation', runReputation), INTERVALS.reputation);
  setInterval(() => runWithLock('decay', runDecay), INTERVALS.decay);
  setInterval(() => runWithLock('cleanup', runCleanup), INTERVALS.cleanup);
  setInterval(() => runWithLock('verification', runVerification), INTERVALS.verification);
  setInterval(() => runWithLock('reconcile', runReconcile), INTERVALS.reconcile);
}

async function shutdown() {
  logger.info('[Maintenance] Shutting down');
  await closeConnections();
  process.exit(0);
}

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());

main().catch(err => {
  logger.error('[Maintenance] Fatal', { error: err.message });
  process.exit(1);
});
