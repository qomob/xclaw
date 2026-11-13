// 工单试点路由（Agent 后台处理异常工单）
//
//   POST /v1/pilot/webhook            入站工单事件（模拟工单系统，HMAC 签名，fail-closed）
//   GET  /v1/pilot/tickets            任务列表（管理面）
//   GET  /v1/pilot/tickets/:ticketId  单任务追溯（事件/轮次/审批/写入/回读）
//   POST /v1/pilot/tickets/:ticketId/answer  代答 AutoLoop 提问卡（补充资料）
//   POST /v1/pilot/sync               强制对账（AutoLoop 轮次 + 未转发事件补偿）
//   GET  /v1/pilot/config             试点配置快照（模式/审批有效期/默认动作）
//
// 016 权限收敛：
//   1) 服务端总开关 PILOT_TICKET_ENABLED（默认关闭）：未显式开启时所有端点 503，
//      包括直连 API 调用——试点整体默认不暴露。
//   2) 管理面（列表/详情/代答/同步/配置）仅 ADMIN_API_KEY 可用（verifyApiKey+requireAdmin），
//      普通 Agent JWT / 平台系统 Key 一律 403——工单内容是客户数据，不属于自助面。
//   3) 代答的审计身份取服务端认证主体，不接受请求体传入（防代答冒名）。
// 写入口只有一个：HMAC 签名的 webhook（同 withdrawal callback 先例：rawBody + 常时比较 + fail-closed）。
// 真正的业务写动作一律走 Gateway 运行面。
import { Router } from 'express';
import crypto from 'crypto';
import { verifyApiKey, requireAdmin } from './auth.js';
import * as pilotTicketService from '../services/pilotTicketService.js';
import * as pilotSyncService from '../services/pilotSyncService.js';
import logger from '../services/loggerService.js';

const router = Router();

// 试点总开关：默认关闭（fail-closed）。PILOT_TICKET_ENABLED=true 显式开启后才可用。
function pilotEnabled() {
  return process.env.PILOT_TICKET_ENABLED === 'true';
}

function requirePilotEnabled(_req, res, next) {
  if (!pilotEnabled()) {
    return res.status(503).json({ success: false, error: 'Pilot ticket feature is disabled (PILOT_TICKET_ENABLED!=true)' });
  }
  next();
}

// 管理面：仅管理员
const adminOnly = [verifyApiKey, requireAdmin];

// 服务端认证主体 → 代答审计身份（不接受请求体传入的 by）
function auditActorOf(req) {
  if (req.agentId) return String(req.agentId);
  return 'admin';
}

// 入站事件验签：sha256(rawBody) HMAC，密钥未配置时 fail-closed（同 verifyWithdrawalCallback）
function verifyPilotWebhook(req, res, next) {
  const secret = process.env.PILOT_TICKET_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ success: false, error: 'Pilot webhook disabled (PILOT_TICKET_WEBHOOK_SECRET not set)' });
  }
  const raw = req.rawBody;
  if (!raw) {
    return res.status(400).json({ success: false, error: 'raw body required' });
  }
  const header = req.headers['x-pilot-signature'] || '';
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, error: 'invalid webhook signature' });
  }
  next();
}

// 入站工单事件：去重 → 建任务/并资料 → 转发 AutoLoop（失败由同步器补偿）
router.post('/v1/pilot/webhook', requirePilotEnabled, verifyPilotWebhook, async (req, res) => {
  try {
    const { event_key, type, ticket } = req.body || {};
    const recorded = await pilotTicketService.recordInboundEvent({ eventKey: event_key, eventType: type, ticket });
    if (!recorded.success) {
      return res.status(400).json(recorded);
    }
    let forwarded = null;
    if (!recorded.data.duplicate) {
      const results = await pilotTicketService.forwardPendingEvents(ticket?.ticket_id);
      forwarded = results.find((r) => r.event_key === String(event_key)) || null;
    }
    res.json({ success: true, data: { ...recorded.data, forwarded: forwarded?.forwarded ?? null, forward_error: forwarded?.error ?? null } });
  } catch (error) {
    logger.error('[Pilot] webhook error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/v1/pilot/tickets', requirePilotEnabled, ...adminOnly, async (req, res) => {
  try {
    const rows = await pilotTicketService.listTickets({
      status: req.query.status || null,
      limit: req.query.limit || 50,
      offset: req.query.offset || 0,
    });
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/v1/pilot/tickets/:ticketId', requirePilotEnabled, ...adminOnly, async (req, res) => {
  try {
    const result = await pilotTicketService.getTicketTrace(req.params.ticketId);
    if (!result.success) return res.status(404).json(result);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/v1/pilot/tickets/:ticketId/answer', requirePilotEnabled, ...adminOnly, async (req, res) => {
  try {
    const result = await pilotTicketService.answerWaitingCard(req.params.ticketId, {
      text: req.body?.text,
      by: auditActorOf(req),
    });
    if (!result.success) return res.status(result.error?.includes('不存在') ? 404 : 400).json(result);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/v1/pilot/sync', requirePilotEnabled, ...adminOnly, async (req, res) => {
  try {
    const result = await pilotSyncService.syncNow();
    const forwarded = await pilotTicketService.forwardPendingEvents();
    res.json({ success: true, data: { sync: result, forwarded } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/v1/pilot/config', requirePilotEnabled, ...adminOnly, async (req, res) => {
  try {
    res.json({ success: true, data: await pilotTicketService.getConfigSnapshot() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
