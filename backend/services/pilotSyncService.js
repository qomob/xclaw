// 工单试点同步器 — 把 Gateway 证据与 AutoLoop 轮次进展归并到业务任务状态
//
// 触发源：
//   1. eventBus 事件（gateway.call.approval_required / gateway.approval.decided /
//      gateway.approval.params_mismatch / gateway.call.completed）→ 立即归并（串行队列，保证写入顺序）
//   2. 定时器（PILOT_SYNC_INTERVAL_MS，默认 5s）→ syncFromAutoloop 轮次/卡片对账 + 未转发事件补偿
// 只写试点表，不碰资金路径；AutoLoop 不可达时降级为仅本地记录。
import eventBus from './eventBus.js';
import logger from './loggerService.js';
import * as pilotTicketService from './pilotTicketService.js';
import * as gatewayService from './gatewayService.js';

let timer = null;
let sweepTimer = null;
let queueTail = Promise.resolve();
let subscribed = false;

function enqueue(fn) {
  queueTail = queueTail
    .then(() => fn())
    .catch((error) => logger.warn('[PilotSync] handler failed:', error.message));
  return queueTail;
}

function subscribe() {
  if (subscribed) return;
  subscribed = true;
  // eventBus 广播的是信封 {eventType, payload, sourceId, ...}，取 payload
  eventBus.on('gateway.call.approval_required', (envelope) => {
    const payload = envelope?.payload;
    if (payload?.approval_id) enqueue(() => pilotTicketService.handleApprovalRequested(payload));
  });
  eventBus.on('gateway.approval.decided', (envelope) => {
    const payload = envelope?.payload;
    if (payload?.approval_id) enqueue(() => pilotTicketService.handleApprovalDecided(payload));
  });
  eventBus.on('gateway.approval.params_mismatch', (envelope) => {
    const payload = envelope?.payload;
    if (payload?.approval_id) enqueue(() => pilotTicketService.handleApprovalParamsMismatch(payload));
  });
  eventBus.on('gateway.call.completed', (envelope) => {
    const payload = envelope?.payload;
    if (payload?.call_id) enqueue(() => pilotTicketService.handleGatewayCallCompleted(payload.call_id));
  });
}

// 试点总开关（与 pilotRoutes 同一判定）：关闭时不订阅事件、不轮询 AutoLoop。
// HTTP 面已 503，后台同样不应继续读客户工单或写试点表。
function pilotEnabled() {
  return process.env.PILOT_TICKET_ENABLED === 'true';
}

export function start() {
  // 016：Gateway 中断恢复扫描（通用能力，与试点开关无关）。
  // 崩溃窗口留下的 running 调用 / executing 审批转入 needs_review/review，
  // 不盲目重放。启动即扫一次，此后按 GATEWAY_RECOVERY_SWEEP_MS（默认 60s）巡检。
  // 幂等：重复调用 start() 不会重复启动定时器，也不会重复触发初始扫描。
  const sweepInterval = Math.max(Number(process.env.GATEWAY_RECOVERY_SWEEP_MS) || 60000, 10000);
  if (!sweepTimer) {
    enqueue(() => gatewayService.recoverStaleCalls());
    sweepTimer = setInterval(() => {
      enqueue(() => gatewayService.recoverStaleCalls());
    }, sweepInterval);
    sweepTimer.unref?.();
  }

  const pilotOn = pilotEnabled();
  if (pilotOn) {
    const interval = Math.max(Number(process.env.PILOT_SYNC_INTERVAL_MS) || 5000, 1000);
    subscribe();
    if (!timer) {
      timer = setInterval(() => {
        enqueue(() => pilotTicketService.syncFromAutoloop());
      }, interval);
      timer.unref?.();
    }
    logger.info(`[PilotSync] started (pilot=on, interval=${interval}ms, recoverySweep=${sweepInterval}ms)`);
    return;
  }

  logger.info(`[PilotSync] started (pilot=off, recoverySweep=${sweepInterval}ms)`);
}

export function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

export async function syncNow() {
  // 手动对账由路由层保证（admin + PILOT_TICKET_ENABLED）；
  // 关闭状态下直接短路，避免误触发 AutoLoop 读取。
  if (!pilotEnabled()) return { skipped: true, reason: 'Pilot disabled' };
  subscribe();
  return pilotTicketService.syncFromAutoloop();
}

export async function flush() {
  await queueTail;
}

export default { start, stop, syncNow, flush };
