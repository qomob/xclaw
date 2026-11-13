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
    if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX')) return { rows: [] };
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
    if (sql.includes('target_owner = COALESCE($4, target_owner)')) {
      const t = state.tickets.get(params[0]);
      if (t) {
        if (params[3]) t.target_owner = params[3];
      }
      return { rows: [] };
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
    if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK')) return { rows: [] };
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
    if (sql.includes('gateway_client_id = COALESCE(gateway_client_id, $2)')) return { rows: [] };
    if (sql.includes('FROM pilot_tickets') && sql.includes('ORDER BY updated_at DESC')) return { rows: [] };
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
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed', target_owner: 'bob', acceptance_status: 'pending' });
    const verified = await recordReadback('T-1001', 'bob', 'call-readback');
    expect(verified).toBe(true);
    expect(state.tickets.get('T-1001').status).toBe('completed');
  });

  test('回读不一致：记录 mismatch，不结案', async () => {
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'verifying', status_reason: 'write_executed', target_owner: 'bob', acceptance_status: 'pending' });
    const verified = await recordReadback('T-1001', 'mallory', 'call-readback');
    expect(verified).toBe(false);
    expect(state.tickets.get('T-1001').status).toBe('verifying');
    expect(state.tickets.get('T-1001').acceptance_status).toBe('mismatch');
  });

  test('Gateway 写入成功 → verifying；随后回读一致 → completed', async () => {
    state.tickets.set('T-1001', { ticket_id: 'T-1001', status: 'executing', status_reason: null, target_owner: 'bob', acceptance_status: 'pending' });
    state.gatewayCalls['call-write'] = {
      id: 'call-write', tool_name: 'update_assignee', status: 'success',
      params_redacted: { ticket_id: 'T-1001', new_owner: 'bob' }, idempotency_key: 'T-1001:bob',
    };
    await handleGatewayCallCompleted('call-write');
    expect(state.tickets.get('T-1001').status).toBe('verifying');

    state.gatewayCalls['call-readback'] = {
      id: 'call-readback', tool_name: 'get_ticket', status: 'success',
      params_redacted: { ticket_id: 'T-1001' },
      result_summary: { full: { ticket_id: 'T-1001', owner: 'bob' } },
    };
    await handleGatewayCallCompleted('call-readback');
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
