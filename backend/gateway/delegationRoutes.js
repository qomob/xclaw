// V5 委托接口（对齐 docs/xclaw-v5/openapi.yaml 的最小可运行切片）
//
// 当前身份适配：session/平台密钥由 verifyApiKeyOrAgent 承担（过渡方案）；
// 客户源工作负载身份与 OIDC 适配器在后续迭代接入。
import { Router } from 'express';
import crypto from 'node:crypto';
import { verifyApiKey } from './auth.js';
import {
  delegationAuthMiddleware,
  requireCommandRole,
  requireSourceOrAdmin,
  requireWorkloadSourceMatchesBody,
  requireAccountantOrAdmin,
} from './delegationAuth.js';
import logger from '../services/loggerService.js';
import * as service from '../domains/delegation/service.js';

const router = Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateUUIDParam(paramName) {
  return (req, res, next) => {
    const val = req.params[paramName];
    if (val && !UUID_REGEX.test(val)) {
      return res.status(400).json({ code: 'invalid_uuid', message: `${paramName} 必须是有效的 UUID`, trace_id: req.requestId || 'req' });
    }
    next();
  };
}

function requireIdempotency(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key || typeof key !== 'string' || key.length > 128) {
    return res.status(400).json({ code: 'missing_idempotency_key', message: '缺少 Idempotency-Key 请求头', trace_id: req.requestId || 'req' });
  }
  next();
}

function requireIfMatch(req, res, next) {
  if (!req.headers['if-match']) {
    return res.status(428).json({ code: 'precondition_required', message: '缺少 If-Match 请求头', trace_id: req.requestId || 'req' });
  }
  next();
}

function requireAdminKey(req, res, next) {
  if (!req.isAdmin) {
    return res.status(403).json({ code: 'forbidden', message: '需要管理员密钥', trace_id: req.requestId || 'req' });
  }
  next();
}

function sendError(req, res, error) {
  if (error instanceof service.DelegationError) {
    return res.status(error.status).json({
      code: error.code,
      message: error.message,
      trace_id: req.requestId || crypto.randomUUID(),
      ...(error.details ? { details: error.details } : {}),
    });
  }
  if (error?.code === '22P02') {
    return res.status(400).json({ code: 'invalid_uuid', message: '参数格式错误', trace_id: req.requestId || crypto.randomUUID() });
  }
  logger.error('[Delegation] request failed', { error: error?.message, path: req.path });
  return res.status(500).json({ code: 'internal_error', message: '内部错误，按原键查询', trace_id: req.requestId || crypto.randomUUID() });
}

function actorOf(req) {
  return req.delegationPrincipal?.principal_id || req.agentId || (req.isAdmin ? 'admin' : 'platform-key');
}

// ---- 工作约定（部署时受控导入；首版不做编辑器） ----
router.get('/v1/admin/delegation/agreements', verifyApiKey, requireAdminKey, async (req, res) => {
  try {
    const agreements = await service.listAgreements();
    res.json(agreements);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.put('/v1/admin/delegation/agreements', verifyApiKey, requireAdminKey, async (req, res) => {
  try {
    const agreement = await service.putAgreement(req.body || {});
    res.json(agreement);
  } catch (error) {
    sendError(req, res, error);
  }
});

// ---- 委托 ----
router.post('/v1/delegations', delegationAuthMiddleware, requireSourceOrAdmin, requireWorkloadSourceMatchesBody, requireIdempotency, async (req, res) => {
  try {
    const result = await service.createDelegation(req.body || {}, {
      actor: actorOf(req),
      workloadSourceId: req.delegationWorkload?.source_id || null,
    });
    res.setHeader('ETag', service.etagForVersion(result.delegation.version));
    res.status(200).json(result.delegation);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get('/v1/delegations', delegationAuthMiddleware, async (req, res) => {
  try {
    const result = await service.listDelegations({
      phase: req.query.phase || null,
      limit: req.query.limit,
      cursor: req.query.cursor || null,
    });
    res.json(result);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get('/v1/delegations/:id', validateUUIDParam('id'), delegationAuthMiddleware, async (req, res) => {
  try {
    const result = await service.getDelegation(req.params.id);
    res.setHeader('ETag', service.etagForVersion(result.version));
    res.json(result.delegation);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.post('/v1/delegations/:id', validateUUIDParam('id'), delegationAuthMiddleware, requireCommandRole, requireIdempotency, requireIfMatch, async (req, res) => {
  try {
    const result = await service.applyCommand(req.params.id, req.body || {}, {
      ifMatch: req.headers['if-match'],
      actor: actorOf(req),
    });
    res.setHeader('ETag', service.etagForVersion(result.version));
    res.json(result.delegation);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.post('/v1/delegations/:id/observations', validateUUIDParam('id'), delegationAuthMiddleware, requireSourceOrAdmin, requireIdempotency, async (req, res) => {
  try {
    const result = await service.appendObservation(req.params.id, req.body || {}, {
      actor: actorOf(req),
      workloadSourceId: req.delegationWorkload?.source_id || null,
    });
    res.status(202).json(result);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get('/v1/delegations/:id/observations', validateUUIDParam('id'), delegationAuthMiddleware, async (req, res) => {
  try {
    const result = await service.getDelegation(req.params.id);
    res.json({ facts: result.facts });
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get('/v1/delegations/:id/receipt', validateUUIDParam('id'), delegationAuthMiddleware, async (req, res) => {
  try {
    const revision = req.query.revision !== undefined ? Number(req.query.revision) : null;
    const receipt = await service.getReceipt(req.params.id, Number.isInteger(revision) ? revision : null);
    const delegation = await service.getDelegationRow(req.params.id);
    res.json({
      body: receipt,
      digest: receipt.digest,
      dispute: delegation?.dispute || 'none',
      current: true,
    });
  } catch (error) {
    sendError(req, res, error);
  }
});

// ---- 对账单 ----
function periodToRange(period) {
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return null;
  const [y, m] = period.split('-').map(Number);
  return {
    period_start: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
    period_end: new Date(Date.UTC(y, m, 1)).toISOString(),
  };
}

router.post('/v1/statements', delegationAuthMiddleware, requireAccountantOrAdmin, requireIdempotency, async (req, res) => {
  try {
    const body = req.body || {};
    let range = null;
    if (body.period) {
      range = periodToRange(body.period);
      if (!range) {
        return res.status(422).json({ code: 'invalid_period', message: 'period 必须为 YYYY-MM', trace_id: req.requestId || 'req' });
      }
    } else if (body.period_start && body.period_end) {
      range = { period_start: body.period_start, period_end: body.period_end };
    }
    if (!range) {
      return res.status(422).json({ code: 'invalid_period', message: '缺少 period 或 period_start/period_end', trace_id: req.requestId || 'req' });
    }
    const result = await service.createStatement({
      agreement_id: body.agreement_id,
      revision: body.revision,
      ...range,
    });
    res.setHeader('ETag', service.etagForVersion(result.statement.version));
    res.status(200).json(result.statement);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get('/v1/statements', delegationAuthMiddleware, async (req, res) => {
  try {
    const result = await service.listStatements({ agreement_id: req.query.agreement_id || null, limit: req.query.limit });
    res.json(result);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.get('/v1/statements/:id', validateUUIDParam('id'), delegationAuthMiddleware, async (req, res) => {
  try {
    const result = await service.getStatement(req.params.id);
    res.setHeader('ETag', service.etagForVersion(result.statement.version));
    res.json(result);
  } catch (error) {
    sendError(req, res, error);
  }
});

router.post('/v1/statements/:id', validateUUIDParam('id'), delegationAuthMiddleware, requireAccountantOrAdmin, requireIdempotency, requireIfMatch, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await service.confirmStatement(req.params.id, {
      digest: body.statement_digest || body.digest,
      org_id: body.org_id,
      ifMatch: req.headers['if-match'],
    }, { actor: actorOf(req), orgId: body.org_id || null });
    res.setHeader('ETag', service.etagForVersion(result.statement.version));
    res.json(result.statement);
  } catch (error) {
    sendError(req, res, error);
  }
});

export default router;
