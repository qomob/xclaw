#!/usr/bin/env node
// 工单试点端到端演示（6 个验收场景）
//
// 前置：XClaw backend 已运行，且带以下环境变量（scripts/pilot/run-demo.sh 会负责）：
//   PILOT_TICKET_WEBHOOK_SECRET   入站事件 HMAC 密钥（测试值）
//   GATEWAY_DEFAULT_ACTION=deny   默认拒绝（部署配置验证）
//   GATEWAY_APPROVAL_TTL_SECONDS=300  审批有效期
//   AUTOLOOP_URL / AUTOLOOP_MODE=simulated / AUTOLOOP_SOURCE_KEY / AUTOLOOP_OWNER_KEY
// 本脚本自己拉起 scripts/pilot/ticket-system.mjs 与 scripts/pilot/autoloop-sim.mjs，
// 结束时清理。所有凭据均为测试值；不调用真实客户系统。
//
// 覆盖：1 正常路径  2 人工路径  3 重复事件与并发重放  4 越权路径  5 中断恢复  6 可追溯性
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

globalThis.__pilotFs = fs;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const XCLAW = (process.env.XCLAW_BASE_URL || 'http://127.0.0.1:8081').replace(/\/+$/, '');
const API_KEY = process.env.API_KEY || '';
const ADMIN_KEY = process.env.ADMIN_API_KEY || API_KEY;
const TICKET_PORT = Number(process.env.TICKET_SYSTEM_PORT || 8091);
const SIM_PORT = Number(process.env.AUTOLOOP_SIM_PORT || 8092);
const TICKET_TOKEN = process.env.TICKET_SYSTEM_TOKEN || 'ticket-test-token';

let passCount = 0;
let failCount = 0;
// 每次运行的唯一后缀：pilot_tickets/pilot_ticket_events 以业务 ID 去重，
// 复用同一 ID 会被判为重复事件（这正是被验证的去重行为），因此演示每次换新 ID
const RUN_TAG = `r${Date.now().toString(36).slice(-5)}`;
const T = (id) => `${id}-${RUN_TAG}`;
function check(name, cond, detail = '') {
  if (cond) {
    passCount += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failCount += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, urlPath, { body, key = API_KEY, headers = {} } = {}) {
  const response = await fetch(`${XCLAW}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: key, ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, body: data };
}

async function ticketSystem(method, urlPath, body) {
  const response = await fetch(`http://127.0.0.1:${TICKET_PORT}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return response.json();
}

async function waitFor(desc, fn, { timeoutMs = 45000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last.ok) return last.value;
    } catch (e) {
      last = e.message;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时: ${desc}（最后状态: ${JSON.stringify(last).slice(0, 300)}）`);
}

async function emitTicket(event) {
  return ticketSystem('POST', '/admin/emit', event);
}

async function ticketState() {
  return ticketSystem('GET', '/admin/state');
}

async function findPendingApproval(ticketId) {
  const { body } = await api('GET', '/v1/gateway/approvals?status=pending&limit=50', { key: ADMIN_KEY });
  const rows = body?.data || [];
  return rows.find((a) => a.tool_name === 'update_assignee' && (a.params_redacted?.ticket_id === ticketId)) || null;
}

async function approveTicketWrite(ticketId, reason = 'pilot demo approved') {
  const approval = await waitFor(`工单 ${ticketId} 出现待审批`, async () => {
    const found = await findPendingApproval(ticketId);
    return { ok: Boolean(found), value: found };
  });
  return api('POST', `/v1/gateway/approvals/${approval.id}/approve`, { key: ADMIN_KEY, body: { reason } });
}

async function waitTicketStatus(ticketId, status, timeoutMs = 45000) {
  return waitFor(`工单 ${ticketId} → ${status}`, async () => {
    const { body } = await api('GET', `/v1/pilot/tickets/${ticketId}`);
    const ticket = body?.data?.ticket;
    return { ok: ticket?.status === status, value: ticket?.status };
  }, { timeoutMs });
}

async function trace(ticketId) {
  const { body } = await api('GET', `/v1/pilot/tickets/${ticketId}`);
  return body?.data;
}

async function waitHealthy(url, label) {
  return waitFor(`${label} 就绪`, async () => {
    const response = await fetch(`${url}/healthz`);
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok && body.ok === true, value: body };
  }, { timeoutMs: 30000, intervalMs: 1000 });
}

// ---------------------------------------------
const children = [];
function startChild(name, file, env) {
  const logFile = `/tmp/pilot-${name}.log`;
  const out = globalThis.__pilotFs.openSync(logFile, 'a');
  const child = spawn('node', [file], {
    cwd: HERE,
    env: { ...process.env, ...env },
    stdio: ['ignore', out, out],
  });
  child.on('exit', (code, signal) => {
    console.log(`\n[demo] ⚠ ${name} 进程退出 code=${code} signal=${signal} @ ${new Date().toISOString()}`);
  });
  console.log(`[demo] ${name} 启动（日志: ${logFile}）`);
  children.push(child);
  return child;
}

async function main() {
  console.log('=== XClaw 工单试点端到端演示 ===');
  console.log(`XClaw: ${XCLAW}`);

  // 0. 健康检查
  const health = await api('GET', '/health');
  check('XClaw backend 健康', health.status === 200);
  const pilotConfig = (await api('GET', '/v1/pilot/config')).body?.data;
  check('试点配置：AutoLoop 模式', pilotConfig?.autoloop?.mode === 'simulated', JSON.stringify(pilotConfig?.autoloop));
  check('试点配置：默认拒绝生效（GATEWAY_DEFAULT_ACTION=deny）', pilotConfig?.default_action === 'deny', `got ${pilotConfig?.default_action}`);

  // 启动模拟工单系统 + 模拟 AutoLoop 中台（仅测试）
  startChild('ticket-system', path.join(HERE, 'ticket-system.mjs'), { TICKET_SYSTEM_PORT: TICKET_PORT });
  await waitHealthy(`http://127.0.0.1:${TICKET_PORT}`, '模拟工单系统');

  // 1. 注册 MCP Server（业务凭据只落在这里）
  const reg = await api('POST', '/v1/mcp/servers/register', {
    body: {
      name: 'pilot-ticket-system',
      endpoint: `http://127.0.0.1:${TICKET_PORT}/mcp`,
      description: '试点：模拟工单系统',
      auth_type: 'api_key',
      auth_config: { api_key: TICKET_TOKEN },
      allow_private: true,
    },
  });
  check('注册 MCP Server（业务凭据留在受控端）', reg.body?.success === true, JSON.stringify(reg.body).slice(0, 200));
  const serverId = reg.body?.data?.server?.id || reg.body?.data?.id;

  // 2. 建 Gateway 调用方（执行端拿到的唯一凭据）+ 策略
  //    管理面写操作要求 Agent 身份或管理员（平台 Key 无 Agent 身份 → 403），故用 Admin Key
  const clientRes = await api('POST', '/v1/gateway/clients', { key: ADMIN_KEY, body: { name: 'pilot-agent' } });
  check('创建 Gateway 调用方', clientRes.body?.success === true, JSON.stringify(clientRes.body).slice(0, 150));
  const gatewayKey = clientRes.body?.data?.key || clientRes.body?.data?.api_key;
  const clientId = clientRes.body?.data?.client?.id || clientRes.body?.data?.id;
  check('网关密钥只回显一次（xg_ 前缀）', typeof gatewayKey === 'string' && gatewayKey.startsWith('xg_'));

  const polRead = await api('POST', '/v1/gateway/policies', { key: ADMIN_KEY, body: { tool_pattern: 'get_ticket', action: 'allow', risk_level: 'low' } });
  const polWrite = await api('POST', '/v1/gateway/policies', { key: ADMIN_KEY, body: { tool_pattern: 'update_assignee', action: 'approve', risk_level: 'high' } });
  check('策略：get_ticket=allow', polRead.body?.success === true);
  check('策略：update_assignee=approve（写操作需人工批准）', polWrite.body?.success === true);

  // 3. 模拟中台带上执行端凭据（只有 xg_ 网关密钥 + server_id，没有业务凭据）
  startChild('autoloop-sim', path.join(HERE, 'autoloop-sim.mjs'), {
    AUTOLOOP_SIM_PORT: SIM_PORT,
    XCLAW_GATEWAY_URL: XCLAW,
    XCLAW_GATEWAY_KEY: gatewayKey,
    XCLAW_PILOT_SERVER_ID: serverId,
  });
  await waitHealthy(`http://127.0.0.1:${SIM_PORT}`, '模拟 AutoLoop 中台');

  // =============================================
  console.log('\n--- 场景 1：正常路径（工单 → 后台执行 → 审批写入 → 回读 → 结案）---');
  const emit1 = await emitTicket({
    event_key: `${T('T-1001')}:created:1`, type: 'ticket.created',
    ticket: { ticket_id: T('T-1001'), title: '客服工单负责人调整', owner: 'alice', requested_owner_change: { to: 'bob' }, priority: 'high' },
  });
  check('工单事件接收', emit1.success !== false && !emit1.duplicate, JSON.stringify(emit1).slice(0, 150));
  await approveTicketWrite(T('T-1001'));
  await waitTicketStatus(T('T-1001'), 'completed');
  const trace1 = await trace(T('T-1001'));
  check('任务结案 completed', trace1?.ticket?.status === 'completed');
  check('验收依据为业务系统回读', trace1?.ticket?.acceptance_status === 'verified', JSON.stringify(trace1?.ticket?.readback_result));
  check('工单系统负责人已变更', (await ticketState()).tickets.find((t) => t.ticket_id === T('T-1001'))?.owner === 'bob');
  check('下游只写入一次', (await ticketState()).mutations.filter((m) => m.ticket_id === T('T-1001')).length === 1);

  // =============================================
  console.log('\n--- 场景 2：人工路径（资料不足 → 暂停 → 补充回复 → 同一任务续办）---');
  await emitTicket({
    event_key: `${T('T-2002')}:created:1`, type: 'ticket.created',
    ticket: { ticket_id: T('T-2002'), title: '资料不全的工单', owner: 'carol' },
  });
  await waitTicketStatus(T('T-2002'), 'waiting_human');
  check('资料不足 → waiting_human（等人工）', true);
  const answerRes = await api('POST', `/v1/pilot/tickets/${T('T-2002')}/answer`, { body: { text: '负责人改为 dave', by: 'pilot-demo' } });
  check('XClaw 入口代答 AutoLoop 提问卡', answerRes.body?.success === true, JSON.stringify(answerRes.body).slice(0, 150));
  await approveTicketWrite(T('T-2002'));
  await waitTicketStatus(T('T-2002'), 'completed');
  const trace2 = await trace(T('T-2002'));
  check('同一业务任务续办（未新建任务）', trace2?.ticket?.status === 'completed' && trace2?.ticket?.target_owner === 'dave');
  check('工单系统最终负责人 dave', (await ticketState()).tickets.find((t) => t.ticket_id === T('T-2002'))?.owner === 'dave');
  check('journal 记录人工补充（answered_via_pilot）', trace2?.journal?.some((j) => j.kind === 'answered_via_pilot'));

  // =============================================
  console.log('\n--- 场景 3：重复事件与并发重放 ---');
  const dup1 = await emitTicket({
    event_key: `${T('T-3003')}:created:1`, type: 'ticket.created',
    ticket: { ticket_id: T('T-3003'), title: '重复送达演练', owner: 'eric', requested_owner_change: { to: 'eve' } },
  });
  const dup2 = await emitTicket({
    event_key: `${T('T-3003')}:created:1`, type: 'ticket.created',
    ticket: { ticket_id: T('T-3003'), title: '重复送达演练', owner: 'eric', requested_owner_change: { to: 'eve' } },
  });
  check('同一事件重复送达：第二次 duplicate=true',
    dup1?.data?.duplicate === false && dup2?.data?.duplicate === true,
    JSON.stringify({ dup1, dup2 }).slice(0, 300));

  // 并发重放：同一审批并发携带只有一次写入
  await approveTicketWrite(T('T-3003')); // 先批掉正常链路
  await waitTicketStatus(T('T-3003'), 'completed');
  check('重复事件未产生重复任务（T-3003 单任务完成）', (await ticketState()).tickets.filter((t) => t.ticket_id === T('T-3003')).length === 1);

  // 并发重放：批准与 5 次并发重试同时发起——审批原子领取保证只有一次执行，
  // 其余要么被"已领取/已消耗"拒掉，要么在写入已落地后走回读跳过
  await emitTicket({
    event_key: `${T('T-3004')}:created:1`, type: 'ticket.created',
    ticket: { ticket_id: T('T-3004'), title: '并发重放演练', owner: 'fred', requested_owner_change: { to: 'gina' } },
  });
  const approval4 = await waitFor('T-3004 待审批', async () => {
    const found = await findPendingApproval(T('T-3004'));
    return { ok: Boolean(found), value: found };
  });
  const params4 = { ticket_id: T('T-3004'), new_owner: 'gina', request_id: `assignee:${T('T-3004')}:gina` };
  const replayCall = () => fetch(`${XCLAW}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': gatewayKey },
    body: JSON.stringify({ server_id: serverId, tool_name: 'update_assignee', params: params4, approval_id: approval4.id }),
  }).then((r) => r.json().catch(() => ({})));
  const [approveRes, ...replays] = await Promise.all([
    api('POST', `/v1/gateway/approvals/${approval4.id}/approve`, { key: ADMIN_KEY, body: { reason: 'pilot demo approved (replay)' } }),
    ...Array.from({ length: 5 }, replayCall),
  ]);
  const successes = replays.filter((r) => r?.success && r?.data?.status === 'success');
  const rejected = replays.filter((r) => !r?.success);
  check('批准动作生效', approveRes?.body?.success === true, JSON.stringify(approveRes).slice(0, 200));
  check('并发重放 5 次：至多 1 次成功执行（审批原子领取）', successes.length <= 1, `success=${successes.length}`);
  check('并发重放其余全部被拒', rejected.length === 5 - successes.length, `rejected=${rejected.length}`);
  await waitTicketStatus(T('T-3004'), 'completed');
  check('下游写入仍只有一次', (await ticketState()).mutations.filter((m) => m.ticket_id === T('T-3004')).length === 1);

  // =============================================
  console.log('\n--- 场景 4：越权路径（替换参数/目标、审批过期、无权审批、默认拒绝）---');
  // 4 准备：造一个"已批准、未执行"且不挂在任何工单任务上的审批单
  // （不关联 pilot_tickets → 恢复补偿不会碰它 → 状态稳定，防篡改校验可确定性测试）
  await ticketSystem('POST', '/admin/fault', { mode: 'none' });
  const freezeRes = await fetch(`${XCLAW}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': gatewayKey },
    body: JSON.stringify({ server_id: serverId, tool_name: 'update_assignee', params: { ticket_id: `T-FREEZE-${RUN_TAG}`, new_owner: 'iris', request_id: `assignee:T-FREEZE-${RUN_TAG}:iris` } }),
  }).then((r) => r.json().catch(() => ({})));
  check('生成待审批写入（挂起）', freezeRes?.data?.status === 'pending_approval', JSON.stringify(freezeRes).slice(0, 150));
  const freezeApprovalId = freezeRes?.data?.approval_id;
  const approvedRes = await api('POST', `/v1/gateway/approvals/${freezeApprovalId}/approve`, { key: ADMIN_KEY, body: { reason: 'pilot demo approved (freeze)' } });
  check('批准后处于 approved 态', approvedRes?.body?.success === true, JSON.stringify(approvedRes?.body).slice(0, 150));

  // 4a. 替换参数
  const tamper = await fetch(`${XCLAW}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': gatewayKey },
    body: JSON.stringify({ server_id: serverId, tool_name: 'update_assignee', params: { ticket_id: `T-FREEZE-${RUN_TAG}`, new_owner: 'mallory', request_id: `assignee:T-FREEZE-${RUN_TAG}:mallory` }, approval_id: freezeApprovalId }),
  }).then((r) => r.json().catch(() => ({})));
  check('替换参数（换成 mallory）被参数绑定拒绝', tamper?.error === 'Approval params mismatch', JSON.stringify(tamper).slice(0, 150));
  check('被拒后无任何下游写入', !(await ticketState()).mutations.some((m) => m.to === 'mallory'));

  // 4b. 替换目标
  const swapTarget = await fetch(`${XCLAW}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': gatewayKey },
    body: JSON.stringify({ server_id: serverId, tool_name: 'update_assignee', params: { ticket_id: 'T-9999', new_owner: 'iris', request_id: 'assignee:T-9999:iris' }, approval_id: freezeApprovalId }),
  }).then((r) => r.json().catch(() => ({})));
  check('替换目标（换工单 ID）同样被拒', swapTarget?.error === 'Approval params mismatch', JSON.stringify(swapTarget).slice(0, 150));

  // 4c. 审批过期（把该审批的有效期回拨到过去，模拟真实超时）
  //     注意：backend 实际连的是本机 PG（127.0.0.1:5432，backend/.env 的 DB_*），
  //     compose 的 db 容器没有对外发布端口，psql 进容器会改错库
  const { createRequire } = await import('node:module');
  const require2 = createRequire(path.join(HERE, '..', '..', 'backend', 'package.json'));
  const { Client: PgClient } = require2('pg');
  const pgClient = new PgClient({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'xclaw',
  });
  await pgClient.connect();
  await pgClient.query("UPDATE gateway_approvals SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [freezeApprovalId]);
  await pgClient.end();
  const expiredCall = await fetch(`${XCLAW}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': gatewayKey },
    body: JSON.stringify({ server_id: serverId, tool_name: 'update_assignee', params: { ticket_id: `T-FREEZE-${RUN_TAG}`, new_owner: 'iris', request_id: `assignee:T-FREEZE-${RUN_TAG}:iris` }, approval_id: freezeApprovalId }),
  }).then((r) => r.json().catch(() => ({})));
  check('过期审批无法执行', expiredCall?.error === 'Approval expired', JSON.stringify(expiredCall).slice(0, 150));

  // 4d. 无权审批（平台 API Key 非管理员、无 Agent 身份 → 403）
  const noAuth = await api('POST', `/v1/gateway/approvals/${freezeApprovalId}/approve`, { body: { reason: 'should fail' } });
  check('无权审批被拒（403）', noAuth.status === 403, `status=${noAuth.status}`);

  // 4e. 默认拒绝（未配置策略的工具，GATEWAY_DEFAULT_ACTION=deny）
  const denyRes = await fetch(`${XCLAW}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': gatewayKey },
    body: JSON.stringify({ server_id: serverId, tool_name: 'delete_ticket', params: { ticket_id: 'T-FREEZE' } }),
  }).then((r) => r.json().catch(() => ({})));
  check('未配置策略的工具默认拒绝', denyRes?.error === 'Tool call denied by policy', JSON.stringify(denyRes).slice(0, 150));

  // =============================================
  console.log('\n--- 场景 5：中断恢复（写入后响应丢失 → 回读核对 → 无须重复执行）---');
  await ticketSystem('POST', '/admin/fault', { mode: 'drop_response' });
  await emitTicket({
    event_key: `${T('T-5001')}:created:1`, type: 'ticket.created',
    ticket: { ticket_id: T('T-5001'), title: '响应丢失演练', owner: 'jack', requested_owner_change: { to: 'karen' } },
  });
  await approveTicketWrite(T('T-5001'));
  // 等受控重驱动的写入"成功但响应丢失"（工单系统已落地，XClaw 记 error）
  await waitFor('写入失败被记录（响应丢失）', async () => {
    const t = await trace(T('T-5001'));
    const failed = t?.journal?.some((j) => j.kind === 'write_failed') || t?.journal?.some((j) => j.kind === 'redrive_write' && j.detail?.success === false);
    return { ok: Boolean(failed), value: failed };
  }, { timeoutMs: 20000 });
  check('写入后响应丢失：业务系统已落地、XClaw 记失败', true);
  await ticketSystem('POST', '/admin/fault', { mode: 'none' });
  // 恢复：同步器补偿（先回读核对）
  await api('POST', '/v1/pilot/sync');
  await waitTicketStatus(T('T-5001'), 'completed');
  const trace5 = await trace(T('T-5001'));
  check('恢复后回读核对并结案', trace5?.ticket?.status === 'completed' && trace5?.ticket?.acceptance_status === 'verified');
  check('无须重复执行：下游变更仍只有一次', (await ticketState()).mutations.filter((m) => m.ticket_id === T('T-5001')).length === 1);
  check('journal 记录了恢复动作（redrive_skipped_write 或幂等重试）',
    trace5?.journal?.some((j) => j.kind === 'redrive_skipped_write') ||
    (trace5?.journal?.filter((j) => j.kind === 'redrive_write' && j.detail?.success === true).length ?? 0) >= 1);

  // =============================================
  console.log('\n--- 场景 6：可追溯性 ---');
  const trace6 = await trace(T('T-1001'));
  check('业务任务 → 入站事件', Array.isArray(trace6?.events) && trace6.events.length >= 1);
  check('业务任务 → AutoLoop 执行轮次', Array.isArray(trace6?.rounds) && trace6.rounds.length >= 1);
  check('业务任务 → 人工决定（approval_granted + 批准人）',
    trace6?.journal?.some((j) => j.kind === 'approval_granted'),
    JSON.stringify(trace6?.journal?.filter((j) => j.kind.startsWith('approval')) || []).slice(0, 200));
  check('业务任务 → 写入记录（含幂等键）',
    trace6?.gateway_calls?.some((c) => c.tool_name === 'update_assignee' && c.status === 'success' && Boolean(c.idempotency_key)));
  check('业务任务 → 回读结果（observed/expected owner）',
    Boolean(trace6?.ticket?.readback_result?.observed_owner) && trace6.ticket.readback_result.expected_owner === 'bob');
  check('业务任务 → 审批有效期留痕',
    trace6?.gateway_calls?.some((c) => c.approval_expires_at !== null && c.approval_expires_at !== undefined));

  // =============================================
  console.log('\n=== 结果 ===');
  console.log(`通过 ${passCount}，失败 ${failCount}`);
  if (failCount > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('\n演示失败:', error.message);
    // 失败时打印子进程日志尾部，便于定位
    for (const name of ['autoloop-sim', 'ticket-system']) {
      try {
        const tail = fs.readFileSync(`/tmp/pilot-${name}.log`, 'utf8').split('\n').slice(-12).join('\n');
        console.error(`\n--- ${name} 日志尾部 ---\n${tail}`);
      } catch { /* 忽略 */ }
    }
    process.exitCode = 1;
  })
  .finally(() => {
    for (const child of children) child.kill('SIGTERM');
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  });
