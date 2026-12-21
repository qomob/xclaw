// 连接器契约（V5 §4.4）
//
// 客户业务系统只通过这个最小接口暴露事实；XClaw 不要求也不信任上游 CSV/报表。
// 5 个方法：readTicket / readRoster / applyConditional / lookupRequest / readTimeline
// 能力清单：conditional_write / attribution / coverage / roster / request_lookup

export const CONNECTOR_METHODS = Object.freeze([
  'readTicket',
  'readRoster',
  'applyConditional',
  'lookupRequest',
  'readTimeline',
]);

export const CONNECTOR_CAPABILITIES = Object.freeze([
  'conditional_write',
  'attribution',
  'coverage',
  'roster',
  'request_lookup',
]);

export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return ['manifest 必须是对象'];
  }
  if (!manifest.name || typeof manifest.name !== 'string') errors.push('manifest.name 必填');
  if (!manifest.version || typeof manifest.version !== 'string') errors.push('manifest.version 必填');
  if (!Array.isArray(manifest.methods)) {
    errors.push('manifest.methods 必须是数组');
  } else {
    for (const method of CONNECTOR_METHODS) {
      if (!manifest.methods.includes(method)) errors.push(`manifest.methods 缺少 ${method}`);
    }
  }
  if (!Array.isArray(manifest.capabilities)) {
    errors.push('manifest.capabilities 必须是数组');
  } else {
    for (const capability of CONNECTOR_CAPABILITIES) {
      if (!manifest.capabilities.includes(capability)) errors.push(`manifest.capabilities 缺少 ${capability}`);
    }
  }
  return errors;
}

export function assertConnector(connector) {
  const manifestErrors = validateManifest(connector?.manifest?.());
  if (manifestErrors.length > 0) {
    throw new Error(`连接器不符合契约: ${manifestErrors.join('; ')}`);
  }
  for (const method of CONNECTOR_METHODS) {
    if (typeof connector[method] !== 'function') {
      throw new Error(`连接器缺少方法: ${method}`);
    }
  }
  return true;
}

async function parseJsonResponse(res) {
  const text = await res.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch (_) { payload = { raw: text }; }
  if (!res.ok) {
    const err = new Error(payload?.error || `connector HTTP ${res.status}`);
    err.status = res.status;
    err.code = payload?.code || payload?.error || `http_${res.status}`;
    err.payload = payload;
    throw err;
  }
  return payload;
}

/**
 * 通用 HTTP 连接器工厂。具体客户适配器可以覆盖路径，但保持 5 方法语义。
 * @param {object} opts { baseUrl, apiKey, fetchImpl, paths? }
 */
export function createHttpConnector({ baseUrl, apiKey, fetchImpl = fetch, paths = {} } = {}) {
  if (!baseUrl) throw new Error('baseUrl is required');
  const root = String(baseUrl).replace(/\/+$/, '');
  const p = {
    ticket: (id) => `/v1/tickets/${encodeURIComponent(id)}`,
    roster: '/v1/roster',
    applyConditional: (id) => `/v1/tickets/${encodeURIComponent(id)}/assignee/conditional`,
    lookupRequest: (id) => `/v1/requests/${encodeURIComponent(id)}`,
    timeline: (id) => `/v1/timeline?object_ref=${encodeURIComponent(id)}`,
    ...paths,
  };
  const headers = () => ({
    'Content-Type': 'application/json',
    ...(apiKey ? { 'X-API-Key': apiKey } : {}),
  });
  const call = async (url, init = {}) => {
    const res = await fetchImpl(`${root}${url}`, { ...init, headers: { ...headers(), ...(init.headers || {}) } });
    return parseJsonResponse(res);
  };
  return {
    manifest() {
      return {
        name: 'http-ticket-connector',
        version: '1.0.0',
        methods: [...CONNECTOR_METHODS],
        capabilities: [...CONNECTOR_CAPABILITIES],
        paths: p,
      };
    },
    async readTicket(objectRef) {
      return call(p.ticket(objectRef), { method: 'GET' });
    },
    async readRoster(queue) {
      return call(`${p.roster}?queue=${encodeURIComponent(queue ?? '')}`, { method: 'GET' });
    },
    async applyConditional(objectRef, condition) {
      return call(p.applyConditional(objectRef), { method: 'POST', body: JSON.stringify(condition ?? {}) });
    },
    async lookupRequest(requestId) {
      return call(p.lookupRequest(requestId), { method: 'GET' });
    },
    async readTimeline(objectRef) {
      return call(p.timeline(objectRef), { method: 'GET' });
    },
  };
}
