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

let timer = null;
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

export function start() {
  const interval = Math.max(Number(process.env.PILOT_SYNC_INTERVAL_MS) || 5000, 1000);
  subscribe();
  if (timer) return;
  timer = setInterval(() => {
    enqueue(() => pilotTicketService.syncFromAutoloop());
  }, interval);
  timer.unref?.();
  logger.info(`[PilotSync] started (interval=${interval}ms)`);
}

export function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export async function syncNow() {
  subscribe();
  return pilotTicketService.syncFromAutoloop();
}

export async function flush() {
  await queueTail;
}

export default { start, stop, syncNow, flush };
