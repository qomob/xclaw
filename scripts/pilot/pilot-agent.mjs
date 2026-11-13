#!/usr/bin/env node
// 试点 Agent（确定性脚本，无需 LLM）— 可同时被真实 AutoLoop（use:"command"）与模拟中台拉起
//
// 输入：提示词（argv[2] 或 AGENT_AUTOLOOP_PROMPT 或 stdin），资料文件（AGENT_AUTOLOOP_CONTEXT 或 --context）。
// 输出：最后一条消息（第一行结论 + 可选 agent-autoloop 回执代码块）——协议约定，见 docs/protocol.md。
//
// 执行端只持 XClaw Gateway 凭据（XCLAW_GATEWAY_KEY，xg_ 前缀）；
// 工单系统的业务凭据留在 XClaw 的 mcp_servers.auth_config，Agent 永远拿不到。
// 业务写操作由 XClaw 策略判定：需要批准时进入审批队列，由 XClaw 在批准后受控重驱动。
import { readFileSync } from 'node:fs';

const GATEWAY_URL = (process.env.XCLAW_GATEWAY_URL || 'http://127.0.0.1:8081').replace(/\/+$/, '');
const GATEWAY_KEY = process.env.XCLAW_GATEWAY_KEY || '';
const SERVER_ID = process.env.XCLAW_PILOT_SERVER_ID || '';

function contextFile() {
  const flagIdx = process.argv.indexOf('--context');
  if (flagIdx > 0) return process.argv[flagIdx + 1];
  if (process.env.AGENT_AUTOLOOP_CONTEXT) return process.env.AGENT_AUTOLOOP_CONTEXT;
  return null;
}

function readContext() {
  const file = contextFile();
  if (!file) return { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] };
  return JSON.parse(readFileSync(file, 'utf8'));
}

const said = process.argv[2] || process.env.AGENT_AUTOLOOP_PROMPT || readFileSync(0, 'utf8');

// 从回答里提取目标负责人：约定写法「负责人改为 xxx」
function ownerFromAnswers(answers) {
  for (const answer of (answers || []).slice().reverse()) {
    const text = answer.text || answer.chosen || '';
    const match = /负责人(?:改为|改成|→|[:：])?\s*([A-Za-z0-9_.@-]+)/.exec(String(text));
    if (match) return match[1];
  }
  return null;
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function gatewayCall({ toolName, params, idempotencyKey, approvalId = null }) {
  const response = await fetch(`${GATEWAY_URL}/v1/gateway/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': GATEWAY_KEY },
    body: JSON.stringify({
      server_id: SERVER_ID,
      tool_name: toolName,
      params,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      ...(approvalId ? { approval_id: approvalId } : {}),
    }),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function main() {
  const context = readContext();
  const event = (context.events || []).slice().reverse().find((e) => e.type?.startsWith('ticket.'));
  // 回答续办轮可能没有新事件（真实 AutoLoop 的 use:command 资料文件同理）：
  // 从提问卡的 about/title 里恢复工单编号
  let ticketId = null;
  if (event) {
    const detail = safeParse(event.detail) || {};
    ticketId = detail.ticket_id || event.subject?.replace(/^#/, '') || null;
  } else {
    for (const answer of (context.answers || []).slice().reverse()) {
      const text = `${answer.about || ''} ${answer.title || ''}`;
      ticketId = /工单\s*#?([A-Za-z0-9_.@-]+)/.exec(text)?.[1] || ticketId;
      if (ticketId) break;
    }
  }
  if (!ticketId) {
    process.stdout.write('没事可做：没有工单事件\n');
    return;
  }
  const detail = event ? (safeParse(event.detail) || {}) : {};

  // 目标负责人：事件资料优先，其次人工回答
  const targetOwner = detail.requested_owner_change || ownerFromAnswers(context.answers);

  if (!targetOwner) {
    // 资料不足：交 ask、结束本轮，回答后中台会续派（回执 key 固定，事项内不重复提问）
    process.stdout.write([
      '待你处理：工单缺少目标负责人',
      '',
      '```agent-autoloop',
      JSON.stringify({
        ask: [{
          title: `工单 ${ticketId} 需要补充负责人`,
          text: '请回复"负责人改为 <姓名>"，我会继续把负责人变更做完。',
          options: [`回复：负责人改为 <姓名>`, '转人工处理，不走 Agent'],
          recommend: 0,
          about: `收到回答后仅执行剩余步骤：把工单 ${ticketId} 的负责人改为回复里的人，然后回读确认。`,
          key: `assignee-${ticketId}`,
        }],
      }, null, 2),
      '```',
    ].join('\n'));
    return;
  }

  // 读当前状态：若负责人已是目标值，无须写入（防重复；AutoLoop 是至少一次系统）
  const current = await gatewayCall({ toolName: 'get_ticket', params: { ticket_id: ticketId } });
  const currentResult = current.body?.success ? safeParse(current.body?.data?.result?.content?.[0]?.text) : null;
  if (currentResult?.owner === targetOwner) {
    process.stdout.write([
      `没事可做：工单 ${ticketId} 负责人已经是 ${targetOwner}`,
      '',
      '```agent-autoloop',
      JSON.stringify({ notice: [{ title: `工单 ${ticketId} 无需变更`, text: `负责人已是 ${targetOwner}，未执行写入。`, fyi: true }] }, null, 2),
      '```',
    ].join('\n'));
    return;
  }

  // 业务写入（经 XClaw Gateway：策略/审批/审计都在 XClaw 侧）
  const result = await gatewayCall({
    toolName: 'update_assignee',
    params: { ticket_id: ticketId, new_owner: targetOwner, request_id: `assignee:${ticketId}:${targetOwner}` },
    idempotencyKey: `${ticketId}:${targetOwner}:a${(detail.write_attempts || 0) + 1}`,
  });

  if (result.status === 202 || result.body?.data?.status === 'pending_approval') {
    // 进入人工审批：本轮结束，XClaw 批准后受控重驱动（不重试、不轮询）
    process.stdout.write([
      `已提交审批：工单 ${ticketId} 负责人变更为 ${targetOwner} 等待批准`,
      '',
      '```agent-autoloop',
      JSON.stringify({
        notice: [{ title: `工单 ${ticketId} 变更待审批`, text: `负责人改为 ${targetOwner} 的写入已在 XClaw 审批队列，批准后自动执行。`, fyi: true }],
      }, null, 2),
      '```',
    ].join('\n'));
    return;
  }
  if (result.body?.success && result.body?.data?.status === 'success') {
    process.stdout.write([
      `已完成：工单 ${ticketId} 负责人变更为 ${targetOwner}`,
      '',
      '```agent-autoloop',
      JSON.stringify({
        events: [{ id: `ticket-${ticketId}-progress-${targetOwner}`, type: 'ticket.progress', subject: `#${ticketId}`, summary: `负责人已变更为 ${targetOwner}` }],
      }, null, 2),
      '```',
    ].join('\n'));
    return;
  }
  if (result.body?.data?.status === 'approved') {
    // 审批已存在但尚未执行成功，交回 failed 让中台稍后重派
    process.stdout.write(`没跑成：工单 ${ticketId} 的写入审批已通过但执行未完成\n`);
    return;
  }
  process.stdout.write(`没跑成：Gateway 写入失败 ${result.status} ${JSON.stringify(result.body?.error || result.body).slice(0, 200)}\n`);
}

main().catch((error) => {
  process.stdout.write(`没跑成：${error.message}\n`);
});
