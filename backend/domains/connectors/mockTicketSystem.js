// 内存版模拟客户工单系统（连接器一致性测试/本地演示用）
// 只实现 V5 §4.4 连接器最小契约；不依赖 XClaw 其他模块。
import http from 'node:http';
import crypto from 'node:crypto';

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

export function createMockConnectorServer(options = {}) {
  const token = options.token ?? null;
  const epoch = options.epoch ?? 1;
  const tickets = new Map();
  const requests = new Map();
  const defaultCoverageTo = options.coverageTo || new Date(Date.now() + 2 * 86400 * 1000).toISOString();

  const initialTickets = options.tickets || [
    { object_ref: 'CONFORMANCE-T-1', queue: 'L2', owner: 'unassigned', source_version: 'v36' },
    { object_ref: 'T-1042', queue: 'L2', owner: 'unassigned', source_version: 'v36' },
  ];
  for (const t of initialTickets) {
    tickets.set(t.object_ref, {
      object_ref: t.object_ref,
      ticket_id: t.object_ref,
      queue: t.queue || 'L2',
      owner: t.owner || 'unassigned',
      source_version: t.source_version || 'v36',
      history: [],
    });
  }
  const roster = options.roster || [
    { user: 'U17', queue: 'L2', eligible: true, roster_version: 'roster-v8' },
    { user: 'U18', queue: 'L2', eligible: true, roster_version: 'roster-v8' },
    { user: 'U99', queue: 'L9', eligible: false, roster_version: 'roster-v8' },
  ];

  const server = http.createServer(async (req, res) => {
    if (token && req.headers['x-api-key'] !== token) {
      return json(res, 401, { error: 'invalid connector credential' });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/v1/manifest') {
      return json(res, 200, { name: 'mock-ticket-connector', version: '1.0.0', queue: 'L2', epoch });
    }

    const ticketMatch = path.match(/^\/v1\/tickets\/([^/]+)$/);
    if (req.method === 'GET' && ticketMatch) {
      const t = tickets.get(decodeURIComponent(ticketMatch[1]));
      if (!t) return json(res, 404, { error: 'ticket_not_found' });
      return json(res, 200, t);
    }

    if (req.method === 'GET' && path === '/v1/roster') {
      const queue = url.searchParams.get('queue') || '';
      const members = roster.filter((r) => !queue || r.queue === queue);
      return json(res, 200, { queue, members, roster_version: members[0]?.roster_version || 'roster-v1' });
    }

    const applyMatch = path.match(/^\/v1\/tickets\/([^/]+)\/assignee\/conditional$/);
    if (req.method === 'POST' && applyMatch) {
      const objectRef = decodeURIComponent(applyMatch[1]);
      const t = tickets.get(objectRef);
      if (!t) return json(res, 404, { error: 'ticket_not_found' });
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); } catch (_) { return json(res, 400, { error: 'invalid_json' }); }
      const requestId = String(body.request_id || '');
      const target = String(body.target || '');
      const sourceVersion = String(body.source_version || '');
      if (!requestId || !target || !sourceVersion) {
        return json(res, 422, { error: 'request_id/target/source_version_required' });
      }
      if (Number(body.epoch ?? epoch) !== epoch) {
        return json(res, 409, { error: 'epoch_stale', code: 'epoch_stale' });
      }
      // 幂等：同一 request_id 相同内容返回同一结果；异内容拒绝
      const existing = requests.get(requestId);
      if (existing) {
        if (existing.request_digest !== `${objectRef}:${target}:${sourceVersion}`) {
          return json(res, 409, { error: 'idempotency_conflict', code: 'idempotency_conflict' });
        }
        return json(res, 200, { ...existing.result, replayed: true });
      }
      // 条件写：源对象版本不符必须拒绝
      if (sourceVersion !== t.source_version) {
        return json(res, 409, { error: 'source_version_conflict', code: 'source_version_conflict', current_version: t.source_version });
      }
      const previousOwner = t.owner;
      const previousVersion = t.source_version;
      const nextVersion = /^v(\d+)$/.test(t.source_version)
        ? `v${Number(t.source_version.slice(1)) + 1}`
        : `${t.source_version}-next`;
      t.owner = target;
      t.source_version = nextVersion;
      const changeRef = `CH-${crypto.createHash('sha256').update(`${objectRef}:${requestId}`).digest('hex').slice(0, 8)}`;
      t.history.push({
        event_id: `ev-${t.history.length + 1}`,
        kind: 'change_applied',
        occurred_at: new Date().toISOString(),
        object_ref: objectRef,
        request_id: requestId,
        target,
        previous_owner: previousOwner,
        previous_version: previousVersion,
        source_version: nextVersion,
        change_ref: changeRef,
        epoch,
      });
      const result = {
        object_ref: objectRef,
        request_id: requestId,
        target,
        previous_owner: previousOwner,
        previous_version: previousVersion,
        source_version: nextVersion,
        change_ref: changeRef,
        applied: true,
        epoch,
      };
      requests.set(requestId, { request_digest: `${objectRef}:${target}:${sourceVersion}`, result });
      return json(res, 200, result);
    }

    const reqMatch = path.match(/^\/v1\/requests\/([^/]+)$/);
    if (req.method === 'GET' && reqMatch) {
      const existing = requests.get(decodeURIComponent(reqMatch[1]));
      if (!existing) return json(res, 404, { error: 'request_not_found' });
      return json(res, 200, existing.result);
    }

    if (req.method === 'GET' && path === '/v1/timeline') {
      const objectRef = url.searchParams.get('object_ref') || '';
      const t = tickets.get(objectRef);
      if (!t) return json(res, 404, { error: 'ticket_not_found' });
      return json(res, 200, {
        object_ref: objectRef,
        queue: t.queue,
        source_version: t.source_version,
        events: [
          { event_id: 'ev-0', kind: 'transfer_requested', occurred_at: new Date(Date.now() - 1000).toISOString() },
          ...t.history,
        ],
        coverage: { coverage_to: defaultCoverageTo },
        coverage_to: defaultCoverageTo,
      });
    }

    return json(res, 404, { error: 'not_found', path });
  });

  return {
    server,
    tickets,
    requests,
    get url() {
      if (!server.listening) throw new Error('server not listening');
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    listen(port = 0) {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(this)));
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
