// 工单试点服务单元测试：事件去重 / 状态机 / 回读验收 / 追溯
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockPoolQuery = jest.fn();
const mockClientQuery = jest.fn();
const mockEventEmit = jest.fn();
const mockAutoloop = {
  getConfig: jest.fn(() => ({ url: 'http://127.0.0.1:8092', mode: 'simulated', enabled: true, sourceName: 'xclaw', sourceKey: 'k', ownerKey: 'k' })),
  postEvent: jest.fn(),
  queryEvent: jest.fn(),
  fetchOpenCards: jest.fn(),
  answerCard: jest.fn(),
};

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({
    query: mockPoolQuery,
    connect: jest.fn(async () => ({ query: mockClientQuery, release: jest.fn() })),
  })),
}));

jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('../../services/eventBus.js', () => ({
  default: { emit: mockEventEmit, on: jest.fn() },
}));

jest.unstable_mockModule('../../core/httpGuard.js', () => ({
  safeFetch: jest.fn(),
}));

jest.unstable_mockModule('../../services/autoloopAdapter.js', () => mockAutoloop);

jest.unstable_mockModule('../../services/mcpService.js', () => ({
  getMCPServerFresh: jest.fn(),
  invokeMCPServer: jest.fn(),
  listMCPServers: jest.fn(),
  listToolsForServer: jest.fn(),
}));

jest.unstable_mockModule('../../core/utils.js', () => ({
  formatResponse: jest.fn((success, data, error) => ({ success, ...(data && { data }), ...(error && { error }) })),
}));

const { __resetForTesting, recordInboundEvent, transitionTicket, recordReadback, handleGatewayCallCompleted, getTicketTrace } =
  await import('../../services/pilotTicketService.js');

// 试点表路由：维护一个极小的内存投影
function pilotRouter(state) {
  return async (sql, params = []) => {
    if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX') || sql.includes('ALTER TABLE')) return { rows: [] };
    // 入站事件去重
    if (sql.includes('INSERT INTO pilot_ticket_events')) {
      const key = params[1];
      if (state.seenEvents.has(key)) return { rows: [] };
      state.seenEvents.add(key);
      return { rows: [{ id: 'evt-1', ticket_id: params[0], event_key: key, event_type: params[2] }] };
    }
    if (sql.includes('INSERT INTO pilot_tickets')) {
      if (state.tickets.has(params[0])) return { rows: [] };
      state.tickets.set(params[0], {
        ticket_id: params[0], title: params[1], owner: params[2], target_owner: params[3],
        status: 'received', status_reason: null, acceptance_status: 'pending', id: 'task-1',
      });
      return { rows: [state.tickets.get(params[0])] };
    }
    if (sql.includes('UPDATE pilot_tickets SET acceptance_status')) {
      const t = state.tickets.get(params[0]);
      if (t) {
        t.acceptance_status = params[1];
        t.readback_result = JSON.parse(params[2]);
      }
      return { rows: [] };
    }
    if (sql.includes('SELECT status FROM pilot_tickets WHERE ticket_id = $1 FOR UPDATE')) {
      const t = state.tickets.get(params[0]);
      return { rows: t ? [{ status: t.status }] : [] };
    }
    if (sql.includes('UPDATE pilot_tickets SET status = $2, status_reason')) {
      const t = state.tickets.get(params[0]);
      if (t) {
        t.status = params[1];
        t.status_reason = params[2];
      }
      return { rows: [] };
    }
    // 内存投影也要有事务语义，否则回滚后 seenEvents 仍被污染，
    // 后续同一 event_key 会被误判为重复（这正是真实 DB 不会发生的行为）。
    if (sql.startsWith('BEGIN')) {
      state.__snapshot = {
        seenEvents: new Set(state.seenEvents),
        tickets: new Map([...state.tickets].map(([k, v]) => [k, { ...v }])),
        readbackCalls: [...state.readbackCalls],
      };
      return { rows: [] };
    }
    if (sql.startsWith('COMMIT')) {
      delete state.__snapshot;
      return { rows: [] };
    }
    if (sql.startsWith('ROLLBACK')) {
      if (state.__snapshot) {
        state.seenEvents = state.__snapshot.seenEvents;
        state.tickets = state.__snapshot.tickets;
        state.readbackCalls = state.__snapshot.readbackCalls;
        delete state.__snapshot;
      }
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO pilot_ticket_journal')) return { rows: [] };
    if (sql.includes('SELECT * FROM pilot_tickets WHERE ticket_id = $1')) {
      const t = state.tickets.get(params[0]);
      return { rows: t ? [t] : [] };
    }
    if (sql.includes('SELECT * FROM gateway_calls WHERE id = $1')) {
      return { rows: state.gatewayCalls[params[0]] ? [state.gatewayCalls[params[0]]] : [] };
    }
    if (sql.includes("tool_name = 'get_ticket' AND status = 'success'")) {
      return { rows: state.readbackCalls };
    }
    if (sql.includes('FROM gateway_calls c') && sql.includes('params_redacted->>')) return { rows: [] };
    if (sql.includes('FROM pilot_ticket_events')) return { rows: [] };
    if (sql.includes('FROM pilot_ticket_rounds')) return { rows: [] };
    if (sql.includes('FROM pilot_ticket_journal')) return { rows: [] };
    if (sql.includes('UPDATE pilot_ticket_events SET forwarded_event_no')) return { rows: [] };
    if (sql.includes('UPDATE pilot_tickets SET autoloop_event_no')) return { rows: [] };
    // ticket.reply：更新业务字段并按「目标是否真实变化」抬版本（018 契约）
    if (sql.includes('SET title = COALESCE($2, title)')) {
      const t = state.tickets.get(params[0]);
      if (!t) return { rows: [] };
      if (params[1]) t.title = params[1];
      if (params[2]) t.owner = params[2];
      if (params[3]) {
        const changed = String(t.target_owner ?? '') !== String(params[3]);
        t.target_owner = params[3];
        if (changed) t.target_owner_version = (t.target_owner_version || 0) + 1;
      }
      return { rows: [{ target_owner: t.target_owner, target_owner_version: t.target_owner_version || 0 }] };
    }
    // 019：这条 UPDATE 会真正落 gateway_client_id 与 detail.server_id，
    // 验收时需要它们作为"可信来源"的期望值，因此 mock 必须如实写入 state。
    if (sql.includes('gateway_client_id = COALESCE(gateway_client_id, $2)')) {
      const ticketId = params?.[0];
      const clientId = params?.[1];
      const detailPatch = params?.[2] ? JSON.parse(params[2]) : {};
      const ticket = state.tickets.get(ticketId);
      if (ticket) {
        ticket.gateway_client_id = ticket.gateway_client_id || clientId;
        ticket.detail = { ...(ticket.detail || {}), ...detailPatch };
      }
      return { rows: [] };
    }
    if (sql.includes('FROM pilot_tickets') && sql.includes('ORDER BY updated_at DESC')) return { rows: [] };
    // requestReadback 会校验调用方是否 active；返回空表示"没有可用调用方"，跳过回读
    if (sql.includes('FROM gateway_clients WHERE id = $1')) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  };
}

function freshState() {
  return { seenEvents: new Set(), tickets: new Map(), gatewayCalls: {}, readbackCalls: [] };
}

describe('pilotTicketService', () => {
  let state;

  beforeEach(() => {
    __resetForTesting();
    state = freshState();
    mockPoolQuery.mockReset();
    mockClientQuery.mockReset();
    mockAutoloop.postEvent.mockReset();
    mockPoolQuery.mockImplementation(pilotRouter(state));
    mockClientQuery.mockImplementation(pilotRouter(state));
  });

  test('同一 event_key 重复送达只接收一次', async () => {
    const event = { eventKey: 't-T-1001-created-1', eventType: 'ticket.created', ticket: { ticket_id: 'T-1001', title: '权限异常', requested_owner_change: { to: 'bob' } } };
    const first = await recordInboundEvent(event);
    expect(first.data.duplicate).toBe(false);
    const again = await recordInboundEvent(event);
    expect(again.data.duplicate).toBe(true);
    expect(state.tickets.size).toBe(1);
  });

  test('ticket.created 建任务并记录目标负责人', async () => {
    const result = await recordInboundEvent({
      eventKey: 'evt-a', eventType: 'ticket.created',
      ticket: { ticket_id: 'T-1001', title: '负责人待变更', requested_owner_change: { to: 'bob' } },
    });
    expect(result.success).toBe(true);
    expect(result.data.status).toBe('received');
    const ticket = state.tickets.get('T-1001');
    expect(ticket.target_owner).toBe('bob');
  });

  test('同一工单的有效补充事件推进原任务（reply 更新 target_owner，不建新任务）', async () => {
    await recordInboundEvent({ eventKey: 'evt-a', eventType: 'ticket.created', ticket: { ticket_id: 'T-1001', title: '缺资料' } });
    const reply = await recordInboundEvent({ eventKey: 'evt-b', eventType: 'ticket.reply', ticket: { ticket_id: 'T-1001', requested_owner_change: { to: 'carol' } } });
    expect(reply.data.duplicate).toBe(false);
    expect(state.tickets.size).toBe(1);
    expect(state.tickets.get('T-1001').target_owner).toBe('carol');
  });

  test('不认识的事件类型被拒绝', async () => {
    const result = await recordInboundEvent({ eventKey: 'evt-x', eventType: 'ticket.delete', ticket: { ticket_id: 'T-1' } });
    expect(result.success).toBe(false);
  });

  test('状态机终态不可逆：completed 不能回到 executing', async () => {
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'completed', status_reason: null });
    await expect(transitionTicket('T-1001', 'executing', {})).rejects.toThrow(/不允许的状态转换/);
  });

  test('状态机允许 executing → waiting_human → executing', async () => {
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'executing', status_reason: null });
    const toWaiting = await transitionTicket('T-1001', 'waiting_human', { reason: 'need_info' });
    expect(toWaiting.changed).toBe(true);
    const back = await transitionTicket('T-1001', 'executing', { reason: 'answer_received' });
    expect(back.changed).toBe(true);
    expect(state.tickets.get('T-1001').status).toBe('executing');
  });

  test('回读核对：负责人一致且处于 verifying → completed（验收以业务系统为准）', async () => {
    // 019：验收证据必须绑定 server + client（详情与 gateway_client_id 决定期望值）
    state.tickets.set('T-1001', {
      ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed',
      target_owner: 'bob', acceptance_status: 'pending',
      gateway_client_id: 'client-1', detail: { server_id: 'server-1' },
    });
    const evidence = { serverId: 'server-1', clientId: 'client-1' };
    const verified = await recordReadback('T-1001', 'bob', 'call-readback', evidence);
    expect(verified).toBe(true);
    expect(state.tickets.get('T-1001').status).toBe('completed');
  });

  test('回读不一致：记录 mismatch，不结案', async () => {
    state.tickets.set('T-1001', {
      ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed',
      target_owner: 'bob', acceptance_status: 'pending',
      gateway_client_id: 'client-1', detail: { server_id: 'server-1' },
    });
    const verified = await recordReadback('T-1001', 'mallory', 'call-readback', { serverId: 'server-1', clientId: 'client-1' });
    expect(verified).toBe(false);
    expect(state.tickets.get('T-1001').status).toBe('verifying');
    expect(state.tickets.get('T-1001').acceptance_status).toBe('mismatch');
  });

  test('Gateway 写入成功 → verifying；随后回读一致 → completed', async () => {
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'executing', status_reason: null, target_owner: 'bob', acceptance_status: 'pending' });
    state.gatewayCalls['call-write'] = {
      id: 'call-write', tool_name: 'update_assignee', status: 'success',
      server_id: 'server-1', client_id: 'client-1',
      params_redacted: { ticket_id: 'T-1001', new_owner: 'bob' }, idempotency_key: 'T-1001:bob',
    };
    await handleGatewayCallCompleted('call-write');
    expect(state.tickets.get('T-1001').status).toBe('verifying');

    state.gatewayCalls['call-readback'] = {
      id: 'call-readback', tool_name: 'get_ticket', status: 'success',
      server_id: 'server-1', client_id: 'client-1',
      params_redacted: { ticket_id: 'T-1001' },
      result_summary: { full: { ticket_id: 'T-1001', owner: 'bob' } },
    };
    await handleGatewayCallCompleted('call-readback');
    expect(state.tickets.get('T-1001').status).toBe('completed');
  });

  test('伪造来源：另一服务返回相同目标值也不能结案（019）', async () => {
    state.tickets.set('T-1001', {
      ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed',
      target_owner: 'bob', acceptance_status: 'pending',
      gateway_client_id: 'client-1', detail: { server_id: 'server-1' },
    });
    // 另一个已注册服务（server-2）返回同样的目标值
    const verified = await recordReadback('T-1001', 'bob', 'call-forged', {
      serverId: 'server-2', clientId: 'client-1',
    });
    expect(verified).toBe(false);
    expect(state.tickets.get('T-1001').status).toBe('verifying');
    expect(state.tickets.get('T-1001').acceptance_status).toBe('unverified_source');
  });

  test('伪造调用方：同一服务但换调用方也不能结案（019）', async () => {
    state.tickets.set('T-1001', {
      ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed',
      target_owner: 'bob', acceptance_status: 'pending',
      gateway_client_id: 'client-1', detail: { server_id: 'server-1' },
    });
    const verified = await recordReadback('T-1001', 'bob', 'call-forged', {
      serverId: 'server-1', clientId: 'client-evil',
    });
    expect(verified).toBe(false);
    expect(state.tickets.get('T-1001').acceptance_status).toBe('unverified_source');
  });

  test('合法来源 + 目标一致才结案（019 正例）', async () => {
    state.tickets.set('T-1001', {
      ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed',
      target_owner: 'bob', acceptance_status: 'pending',
      gateway_client_id: 'client-1', detail: { server_id: 'server-1' },
    });
    const verified = await recordReadback('T-1001', 'bob', 'call-ok', {
      serverId: 'server-1', clientId: 'client-1',
    });
    expect(verified).toBe(true);
    expect(state.tickets.get('T-1001').status).toBe('completed');
  });

  test('追溯：未知工单返回失败，已知工单返回四路关联数据', async () => {
    const missing = await getTicketTrace('T-404');
    expect(missing.success).toBe(false);
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'completed' });
    const trace = await getTicketTrace('T-1001');
    expect(trace.success).toBe(true);
    expect(trace.data).toHaveProperty('events');
    expect(trace.data).toHaveProperty('rounds');
    expect(trace.data).toHaveProperty('journal');
    expect(trace.data).toHaveProperty('gateway_calls');
  });
});
