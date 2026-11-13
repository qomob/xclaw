// AutoLoop 适配器 — XClaw ↔ Agent 自动化中台（https://github.com/KKKKhazix/agent-autoloop）
//
// XClaw 在协议里扮演「来源」：把工单事件 POST /v1/events 交给中台派活；
// 用同一把来源密钥 GET /v1/events/:no 回查事件的轮次进展；
// 用「本人」密钥 GET /v1/state 看未收尾的提问卡片（资料不足 → waiting_human）。
// 协议版本钉在 docs/pilot-ticket-autoloop.md（upstream commit 439be64，/v1 接口向前兼容）。
//
// AUTOLOOP_MODE：real（真实中台）| simulated（scripts/pilot/autoloop-sim.mjs 同协议模拟，仅测试）
// | off（禁用，仅记录事件不转发）。未配置 URL 时视为 off。
// AUTOLOOP_URL 是运维显式配置的内网依赖（同 DATABASE_URL），出站走 safeFetch 但允许私网地址。
import { safeFetch } from '../core/httpGuard.js';
import logger from './loggerService.js';

const REQUEST_TIMEOUT_MS = 5000;

function readConfig() {
  const url = (process.env.AUTOLOOP_URL || '').replace(/\/+$/, '');
  const mode = (process.env.AUTOLOOP_MODE || 'auto').toLowerCase();
  return {
    url,
    mode,
    sourceName: process.env.AUTOLOOP_SOURCE_NAME || 'xclaw',
    sourceKey: process.env.AUTOLOOP_SOURCE_KEY || '',
    ownerKey: process.env.AUTOLOOP_OWNER_KEY || '',
  };
}

export function getConfig() {
  const cfg = readConfig();
  const explicitOff = cfg.mode === 'off';
  return {
    ...cfg,
    enabled: Boolean(cfg.url && cfg.sourceKey) && !explicitOff,
    mode: explicitOff || !cfg.url ? 'off' : cfg.mode,
  };
}

function fail(message) {
  return { success: false, error: message };
}

async function request(path, { method = 'GET', key, body } = {}) {
  const cfg = readConfig();
  if (!cfg.url) return fail('AUTOLOOP_URL not configured');
  let response;
  try {
    response = await safeFetch(`${cfg.url}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, REQUEST_TIMEOUT_MS, { allowPrivate: true });
  } catch (error) {
    logger.warn(`[AutoLoop] request failed ${method} ${cfg.url}${path}: ${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`);
    return fail(error.message);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return fail(`non-JSON response (HTTP ${response.status})`);
  }
  if (!response.ok || payload === null) {
    return fail(`HTTP ${response.status}: ${JSON.stringify(payload).slice(0, 300)}`);
  }
  return { success: true, data: payload };
}

// 来源发事件：同一来源同一 id 只记一次，可放心重发
export async function postEvent({ id, type, subject, summary, detail, link } = {}) {
  const cfg = getConfig();
  if (!cfg.enabled) return { success: false, error: 'AutoLoop disabled', disabled: true };
  const result = await request('/v1/events', {
    method: 'POST',
    key: cfg.sourceKey,
    body: {
      id: String(id).slice(0, 200),
      type: String(type).slice(0, 64),
      ...(subject ? { subject: String(subject).slice(0, 100) } : {}),
      ...(summary ? { summary: String(summary).slice(0, 200) } : {}),
      ...(detail ? { detail: String(detail).slice(0, 4000) } : {}),
      ...(link ? { link: String(link).slice(0, 500) } : {}),
    },
  });
  if (result.success) {
    return { success: true, eventNo: result.data.event, duplicate: Boolean(result.data.duplicate), routed: result.data.routed };
  }
  return result;
}

// 来源回查自己发的事件：runs 是事件所在的每一轮（state/summary/轮次号）
export async function queryEvent(eventNo) {
  const cfg = getConfig();
  if (!cfg.enabled) return fail('AutoLoop disabled');
  return request(`/v1/events/${encodeURIComponent(eventNo)}`, { key: cfg.sourceKey });
}

// 本人视角：未收尾卡片（lane=事项对象=工单 ID），用于 waiting_human 判定
export async function fetchOpenCards() {
  const cfg = getConfig();
  if (!cfg.enabled || !cfg.ownerKey) return { success: false, error: 'AutoLoop owner key not configured' };
  const result = await request('/v1/state', { key: cfg.ownerKey });
  if (!result.success) return result;
  const cards = Array.isArray(result.data?.cards) ? result.data.cards : [];
  return { success: true, cards: cards.filter((card) => card && card.state === 'open') };
}

// 本人代答卡片（试点入口的「补充资料」按钮走这里；by 记录回答人）
export async function answerCard(cardId, { choice = null, text = null, by = 'xclaw-pilot' } = {}) {
  const cfg = getConfig();
  if (!cfg.enabled || !cfg.ownerKey) return fail('AutoLoop owner key not configured');
  return request(`/v1/cards/${encodeURIComponent(cardId)}/answer`, {
    method: 'POST',
    key: cfg.ownerKey,
    body: {
      ...(choice !== null && choice !== undefined ? { choice } : {}),
      ...(text ? { text } : {}),
      by,
    },
  });
}

export async function health() {
  const cfg = readConfig();
  if (!cfg.url) return { success: false, error: 'AUTOLOOP_URL not configured' };
  try {
    const response = await safeFetch(`${cfg.url}/healthz`, { method: 'GET' }, 3000, { allowPrivate: true });
    const body = await response.json();
    return { success: response.ok && body?.ok === true, data: body };
  } catch (error) {
    return { success: false, error: error.message };
  }
}
