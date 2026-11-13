// 工单试点 — XClaw 侧业务任务（Agent 后台处理异常工单）
//
// 职责边界（见 docs/pilot-ticket-autoloop.md）：
//   XClaw   保存业务任务、负责人、授权、进度、验收结果（本文件）
//   AutoLoop 启动执行轮次、等待回复、恢复执行（autoloopAdapter.js）
//   Gateway  校验权限与授权，写操作经审批后落到模拟工单系统（gatewayService.js）
// 关联键：稳定的业务工单 ID（ticket_id）贯穿事件、轮次、审批、写入与回读。
//
// 状态机（终态不可逆，同 threat-model 不变量 3；不复用 tasks 状态机的原因见交付文档）：
//   received → executing → (waiting_human | verifying) → completed | failed | cancelled
import crypto from 'crypto';
import { getPostgres } from '../core/dependencies.js';
import { formatResponse } from '../core/utils.js';
import logger from './loggerService.js';
import * as autoloopAdapter from './autoloopAdapter.js';
import * as gatewayService from './gatewayService.js';

let _tablesInitialized = false;

export function __resetForTesting() {
  _tablesInitialized = false;
}

async function ensureTables() {
  if (_tablesInitialized) return;
  const pg = getPostgres();
  await pg.query(`
    CREATE TABLE IF NOT EXISTS pilot_tickets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      ticket_id VARCHAR(255) NOT NULL,
      title VARCHAR(500),
      owner VARCHAR(255),
      target_owner VARCHAR(255),
      -- 018：业务目标版本号，target_owner 每次真实变化 +1；审批绑定此版本
      target_owner_version INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(30) NOT NULL DEFAULT 'received',
      status_reason VARCHAR(120),
      detail JSONB DEFAULT '{}',
      gateway_client_id UUID,
      autoloop_event_no INTEGER,
      autoloop_session VARCHAR(255),
      acceptance_status VARCHAR(30) DEFAULT 'pending',
      readback_result JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_tickets_ticket_id ON pilot_tickets (ticket_id);
    CREATE INDEX IF NOT EXISTS idx_pilot_tickets_status ON pilot_tickets (status, updated_at DESC);
    -- 018：与迁移同构，保证既有库在服务启动时也补齐该列
    ALTER TABLE pilot_tickets ADD COLUMN IF NOT EXISTS target_owner_version INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS pilot_ticket_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      ticket_id VARCHAR(255) NOT NULL,
      event_key VARCHAR(320) NOT NULL,
      event_type VARCHAR(64) NOT NULL,
      payload_digest VARCHAR(64),
      forwarded_event_no INTEGER,
      received_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_ticket_events_key ON pilot_ticket_events (event_key);
    CREATE INDEX IF NOT EXISTS idx_pilot_ticket_events_ticket ON pilot_ticket_events (ticket_id, received_at DESC);

    CREATE TABLE IF NOT EXISTS pilot_ticket_rounds (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      ticket_id VARCHAR(255) NOT NULL,
      run_no INTEGER NOT NULL,
      rule_name VARCHAR(255),
      state VARCHAR(30),
      trigger_kind VARCHAR(30),
      outcome_summary TEXT,
      session VARCHAR(255),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_ticket_rounds_run ON pilot_ticket_rounds (ticket_id, run_no);
    CREATE INDEX IF NOT EXISTS idx_pilot_ticket_rounds_ticket ON pilot_ticket_rounds (ticket_id, run_no);

    CREATE TABLE IF NOT EXISTS pilot_ticket_journal (
      id BIGSERIAL PRIMARY KEY,
      ticket_id VARCHAR(255) NOT NULL,
      kind VARCHAR(40) NOT NULL,
      detail JSONB DEFAULT '{}',
      actor VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pilot_ticket_journal_ticket ON pilot_ticket_journal (ticket_id, created_at);
  `);
  _tablesInitialized = true;
}

// ============================================
// 状态机
// ============================================
export const PILOT_TICKET_TRANSITIONS = {
  received: ['executing', 'verifying', 'failed', 'cancelled'],
  executing: ['waiting_human', 'verifying', 'failed', 'cancelled'],
  waiting_human: ['executing', 'verifying', 'failed', 'cancelled'],
  verifying: ['completed', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
};

export function isTerminalTicketStatus(status) {
  return ['completed', 'failed', 'cancelled'].includes(status);
}

// subject 只允许 AutoLoop 事件协议字符（字母数字 # . _ : / @ -），其余替换，保证可进提示词
function sanitizeSubject(ticketId) {
  return String(ticketId).replace(/[^A-Za-z0-9#._:/@-]/g, '-').slice(0, 100);
}

// journal 支持传入事务 client：入站事件的三步写入必须同事务，
// 否则中途失败会让事件已落库、任务却从未创建，而重试又被判为重复。
async function journal(ticketId, kind, detail = {}, actor = null, client = null) {
  const runner = client || getPostgres();
  await runner.query(
    'INSERT INTO pilot_ticket_journal (ticket_id, kind, detail, actor) VALUES ($1, $2, $3, $4)',
    [ticketId, kind, JSON.stringify(detail), actor]
  );
}

// 终态不可逆：行锁 + 转换表白名单，同 taskRouter.updateTaskStatus 的模式
export async function transitionTicket(ticketId, toStatus, { reason = null, actor = null, journalDetail = {} } = {}) {
  const pg = getPostgres();
  const client = await pg.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT status FROM pilot_tickets WHERE ticket_id = $1 FOR UPDATE',
      [ticketId]
    );
    if (rows.length === 0) throw new Error(`工单任务不存在: ${ticketId}`);
    const from = rows[0].status;
    if (from === toStatus) {
      await client.query('COMMIT');
      return { changed: false, from, to: toStatus };
    }
    if (!PILOT_TICKET_TRANSITIONS[from]?.includes(toStatus)) {
      throw new Error(`不允许的状态转换: ${from} → ${toStatus}`);
    }
    await client.query(
      'UPDATE pilot_tickets SET status = $2, status_reason = $3, updated_at = NOW() WHERE ticket_id = $1',
      [ticketId, toStatus, reason]
    );
    await client.query('COMMIT');
    await journal(ticketId, 'status_changed', { from, to: toStatus, reason, ...journalDetail }, actor);
    return { changed: true, from, to: toStatus };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ============================================
// 入站事件（同一事件只接收一次；同一工单的有效补充事件推进原任务）
// ============================================
function digestOf(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex');
}

function requestedOwnerChange(ticket = {}) {
  const to = ticket.requested_owner_change?.to ?? ticket.requested_owner ?? null;
  return to ? String(to).slice(0, 255) : null;
}

/**
 * 记录入站工单事件。event_key 已存在 → 只接收一次，返回 duplicate。
 * ticket.created 建任务；ticket.reply 合并补充资料（target_owner 更新）推进同一任务。
 */
export async function recordInboundEvent({ eventKey, eventType, ticket = {} }) {
  await ensureTables();
  const pg = getPostgres();
  const ticketId = String(ticket.ticket_id || '').trim();
  if (!eventKey || !ticketId) {
    return formatResponse(false, null, 'event_key and ticket.ticket_id are required');
  }
  if (!['ticket.created', 'ticket.reply'].includes(eventType)) {
    return formatResponse(false, null, `unsupported event type: ${eventType}`);
  }

  // 020：事件写入 + 任务创建/更新 + 审计日志必须同事务。
  // 此前三步各自提交：中途失败会让事件已落库（重试被判 duplicate），
  // 而任务从未创建——事件永久丢失且无任何记录。
  const client = await pg.connect();
  let rows;
  let duplicateHandled = false;
  try {
    await client.query('BEGIN');

    ({ rows } = await client.query(
      `INSERT INTO pilot_ticket_events (ticket_id, event_key, event_type, payload_digest)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_key) DO NOTHING
       RETURNING *`,
      [ticketId, String(eventKey).slice(0, 320), eventType, digestOf(ticket)]
    ));

    if (rows.length === 0) {
      // 重复送达：不产生新任务、不转发、不推进
      await journal(ticketId, 'event_duplicate_ignored', { event_key: eventKey }, null, client);
      duplicateHandled = true;
      await client.query('COMMIT');
    } else {
      const targetOwner = requestedOwnerChange(ticket);
      const detailSnapshot = {
        source: 'ticket-webhook',
        event_type: eventType,
        title: ticket.title ? String(ticket.title).slice(0, 500) : null,
        owner: ticket.owner ? String(ticket.owner).slice(0, 255) : null,
        requested_owner_change: targetOwner,
        priority: ticket.priority ? String(ticket.priority).slice(0, 40) : null,
      };

      if (eventType === 'ticket.created') {
        const inserted = await client.query(
          `INSERT INTO pilot_tickets (ticket_id, title, owner, target_owner, detail, status)
           VALUES ($1, $2, $3, $4, $5, 'received')
           ON CONFLICT (ticket_id) DO NOTHING
           RETURNING *`,
          [ticketId, detailSnapshot.title, detailSnapshot.owner, targetOwner, JSON.stringify(detailSnapshot)]
        );
        if (inserted.rows.length > 0) {
          await journal(ticketId, 'task_created', { task_id: inserted.rows[0].id, event_key: eventKey }, null, client);
        }
      } else {
        // 有效补充事件推进原任务：更新业务字段，状态不动（仍由轮次驱动）。
        // 018：target_owner 真实变化时 version +1，使此前基于旧目标创建的审批失效。
        // 用 IS DISTINCT FROM 比较，避免"重发同一目标"也抬版本（那不是业务变化）。
        const updated = await client.query(
          `UPDATE pilot_tickets
           SET title = COALESCE($2, title),
               owner = COALESCE($3, owner),
               target_owner = COALESCE($4, target_owner),
               target_owner_version = target_owner_version
                 + CASE WHEN COALESCE($4, target_owner) IS DISTINCT FROM target_owner THEN 1 ELSE 0 END,
               detail = detail || $5::jsonb,
               updated_at = NOW()
           WHERE ticket_id = $1
           RETURNING target_owner, target_owner_version`,
          [ticketId, detailSnapshot.title, detailSnapshot.owner, targetOwner, JSON.stringify({ last_reply_event: eventKey })]
        );
        const row = updated.rows[0];
        if (!row) {
          // 补充事件先于创建事件到达：明确失败，让上游重试（而不是静默更新 0 行）
          throw new Error(`工单不存在，无法合并补充资料: ${ticketId}`);
        }
        if (targetOwner) {
          await journal(ticketId, 'info_updated', {
            event_key: eventKey,
            target_owner_set: true,
            target_owner: row.target_owner,
            target_owner_version: row.target_owner_version,
          }, null, client);
        }
      }
      await journal(ticketId, 'event_received', { event_key: eventKey, event_type: eventType }, null, client);
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('[Pilot] recordInboundEvent failed, rolled back', { ticketId, eventKey, error: error.message });
    return formatResponse(false, null, `inbound event failed: ${error.message}`);
  } finally {
    // 唯一释放点：成功（已 COMMIT）与失败（已 ROLLBACK）都走这里
    client.release();
  }

  if (duplicateHandled) {
    return formatResponse(true, { duplicate: true, ticket_id: ticketId });
  }

  const ticketRow = await getTicket(ticketId);
  return formatResponse(true, {
    duplicate: false,
    ticket_id: ticketId,
    task_id: ticketRow?.id || null,
    status: ticketRow?.status || null,
    event_id: rows[0].id,
  });
}

// ============================================
// 转发 AutoLoop（失败不阻塞接收；未转发的由同步器补偿重试）
// ============================================
export async function forwardPendingEvents(ticketId = null) {
  await ensureTables();
  const pg = getPostgres();
  const conditions = ['e.forwarded_event_no IS NULL'];
  const values = [];
  if (ticketId) {
    values.push(ticketId);
    conditions.push(`e.ticket_id = $${values.length}`);
  }
  const { rows } = await pg.query(
    `SELECT e.*, t.title, t.target_owner, t.status AS ticket_status
     FROM pilot_ticket_events e
     LEFT JOIN pilot_tickets t ON t.ticket_id = e.ticket_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY e.received_at
     LIMIT 50`,
    values
  );  const results = [];
  for (const row of rows) {
    const payload = {
      id: row.event_key,
      type: row.event_type,
      subject: sanitizeSubject(row.ticket_id),
      summary: row.event_type === 'ticket.created'
        ? `工单待处理：${row.title || row.ticket_id}`
        : `工单补充资料：${row.title || row.ticket_id}`,
      detail: JSON.stringify({
        ticket_id: row.ticket_id,
        title: row.title || null,
        requested_owner_change: row.target_owner || null,
        info_sufficient: Boolean(row.target_owner),
      }),
    };
    const result = await autoloopAdapter.postEvent(payload);
    if (result.success) {
      await pg.query('UPDATE pilot_ticket_events SET forwarded_event_no = $2 WHERE id = $1', [row.id, result.eventNo]);
      await pg.query('UPDATE pilot_tickets SET autoloop_event_no = $2, updated_at = NOW() WHERE ticket_id = $1', [row.ticket_id, result.eventNo]);
      await journal(row.ticket_id, 'forwarded', { event_key: row.event_key, autoloop_event_no: result.eventNo, duplicate: result.duplicate });
      results.push({ event_key: row.event_key, forwarded: result.eventNo });
    } else {
      await journal(row.ticket_id, 'forward_failed', { event_key: row.event_key, error: result.error });
      results.push({ event_key: row.event_key, error: result.error });
    }
  }
  return results;
}

// ============================================
// 同步：AutoLoop 轮次 / 未收尾卡片 → 任务状态
// ============================================
const ACTIVE_RUN_STATES = ['queued', 'claimed', 'unknown'];

function upsertRound(pg, ticketId, run) {
  return pg.query(
    `INSERT INTO pilot_ticket_rounds
       (ticket_id, run_no, rule_name, state, outcome_summary, session, started_at, finished_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
     ON CONFLICT (ticket_id, run_no) DO UPDATE SET
       state = EXCLUDED.state,
       outcome_summary = COALESCE(EXCLUDED.outcome_summary, pilot_ticket_rounds.outcome_summary),
       session = COALESCE(EXCLUDED.session, pilot_ticket_rounds.session),
       finished_at = COALESCE(EXCLUDED.finished_at, pilot_ticket_rounds.finished_at),
       updated_at = NOW()`,
    [
      ticketId,
      run.run,
      run.rule || null,
      run.state || null,
      run.summary || null,
      run.session || null,
      run.startedAt ? new Date(run.startedAt) : null,
      run.finishedAt ? new Date(run.finishedAt) : null,
    ]
  );
}

async function syncTicket(ticket, openCards) {
  const pg = getPostgres();
  const ticketId = ticket.ticket_id;
  let rounds = [];
  if (ticket.autoloop_event_no) {
    const state = await autoloopAdapter.queryEvent(ticket.autoloop_event_no);
    if (state.success && Array.isArray(state.data?.runs)) {
      rounds = state.data.runs;
      for (const run of rounds) {
        await upsertRound(pg, ticketId, run);
      }
    }
  }

  const askCard = openCards.find((card) => card.lane === sanitizeSubject(ticketId) || card.lane === ticketId);
  const hasActiveRun = rounds.some((run) => ACTIVE_RUN_STATES.includes(run.state));

  if (ticket.status === 'received' && (hasActiveRun || rounds.length > 0)) {
    await transitionTicket(ticketId, 'executing', { reason: 'round_claimed' });
    ticket.status = 'executing';
  }

  if (ticket.status === 'executing' && askCard) {
    await transitionTicket(ticketId, 'waiting_human', { reason: 'need_info' });
    await journal(ticketId, 'ask_open', { card: askCard.id, title: askCard.title });
    ticket.status = 'waiting_human';
    return ticket;
  }

  if (ticket.status === 'waiting_human' && ticket.status_reason === 'need_info') {
    // 回答/结案后：提问卡已收尾 → 回到执行中（续办轮次由 AutoLoop 派发）
    if (!askCard) {
      await transitionTicket(ticketId, 'executing', { reason: 'ask_closed' });
      await journal(ticketId, 'ask_closed', {});
      ticket.status = 'executing';
    }
  }

  // verifying 兜底：回读证据已齐但事件处理器未完成的（例如重启后补偿）
  if (ticket.status === 'verifying') {
    await checkReadbackAndComplete(ticketId);
    ticket = (await getTicket(ticketId)) || ticket;
  }
  return ticket;
}

export async function syncFromAutoloop() {
  await ensureTables();
  const recovered = await syncRecoveries();
  const cfg = autoloopAdapter.getConfig();
  if (!cfg.enabled) return { skipped: true, reason: 'AutoLoop disabled', recovered };
  const pg = getPostgres();
  const { rows } = await pg.query(
    `SELECT * FROM pilot_tickets
     WHERE status IN ('received', 'executing', 'waiting_human', 'verifying')
        OR updated_at > NOW() - INTERVAL '10 minutes'
     ORDER BY updated_at DESC
     LIMIT 100`
  );
  if (rows.length === 0) return { synced: 0, recovered };
  const cardsResult = await autoloopAdapter.fetchOpenCards();
  const openCards = cardsResult.success ? cardsResult.cards : [];
  let synced = 0;
  for (const ticket of rows) {
    try {
      await syncTicket(ticket, openCards);
      await forwardPendingEvents(ticket.ticket_id);
      synced += 1;
    } catch (error) {
      logger.warn(`[Pilot] sync failed for ${ticket.ticket_id}:`, error.message);
    }
  }
  return { synced, recovered };
}

// 中断恢复补偿：已批准但未成功执行的写入审批（如响应丢失后停在 error）
// → 先回读核对，已落地直接验收，未落地才带审批令牌重试。
// 016 补充：写入已成功但完成事件丢失（收到结果后落库前宕机 / 重启窗口）的工单
// → 直接补一次受控回读，以业务系统状态收敛验收，不重放写入。
export async function syncRecoveries() {
  await ensureTables();
  const pg = getPostgres();
  const { rows } = await pg.query(
    `SELECT a.id AS approval_id, c.params_redacted->>'ticket_id' AS ticket_id
     FROM gateway_approvals a
     JOIN gateway_calls c ON c.id = a.call_id
     JOIN pilot_tickets t ON t.ticket_id = c.params_redacted->>'ticket_id'
     WHERE a.status = 'approved'
       AND a.tool_name = 'update_assignee'
       AND t.status NOT IN ('completed', 'failed', 'cancelled')
     ORDER BY a.decided_at
     LIMIT 20`
  );
  let recovered = 0;
  for (const row of rows) {
    try {
      await redriveApprovedWrite(row.ticket_id, row.approval_id);
      recovered += 1;
    } catch (error) {
      logger.warn(`[Pilot] recovery failed for ${row.ticket_id}:`, error.message);
    }
  }

  // 016：写入已成功但验收未收敛（completed 事件丢失）→ 补回读
  const { rows: writtenRows } = await pg.query(
    `SELECT DISTINCT c.params_redacted->>'ticket_id' AS ticket_id
     FROM gateway_calls c
     JOIN pilot_tickets t ON t.ticket_id = c.params_redacted->>'ticket_id'
     WHERE c.tool_name = 'update_assignee'
       AND c.status = 'success'
       AND c.created_at > NOW() - INTERVAL '2 hours'
       AND t.status NOT IN ('completed', 'failed', 'cancelled')
     LIMIT 20`
  );
  for (const row of writtenRows) {
    try {
      const ticket = await getTicket(row.ticket_id);
      if (!ticket || !ticket.target_owner || !ticket.gateway_client_id) continue;
      await requestReadback(row.ticket_id);
      recovered += 1;
    } catch (error) {
      logger.warn(`[Pilot] readback recovery failed for ${row.ticket_id}:`, error.message);
    }
  }
  return recovered;
}

// ============================================
// Gateway 证据 → 验收（写入后以业务系统回读为完成依据）
// ============================================
function ticketIdFromCall(callRow) {
  const params = callRow?.params_redacted;
  if (!params || typeof params !== 'object') return null;
  return params.ticket_id || params.arguments?.ticket_id || null;
}

function readbackOwnerFromCall(callRow) {
  const summary = callRow?.result_summary;
  if (!summary || typeof summary !== 'object') return null;
  const full = summary.full ?? summary;
  if (!full || typeof full !== 'object') return null;
  // MCP 结果载荷在 content[0].text（JSON 字符串）里；解析出 owner
  const text = full.content?.[0]?.text;
  if (typeof text === 'string') {
    try {
      const parsed = JSON.parse(text);
      return parsed?.owner ?? parsed?.ticket?.owner ?? null;
    } catch {
      return null;
    }
  }
  return full.owner ?? full.ticket?.owner ?? null;
}

export async function handleGatewayCallCompleted(callId) {
  await ensureTables();
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM gateway_calls WHERE id = $1', [callId]);
  if (rows.length === 0) return;
  const call = rows[0];
  const ticketId = ticketIdFromCall(call);
  if (!ticketId) return;
  const ticket = await getTicket(ticketId);
  if (!ticket) return;

  if (call.tool_name === 'update_assignee' && call.status === 'success') {
    const newOwner = call.params_redacted?.new_owner || null;
    // 首次把 Gateway 调用方与 MCP Server 落到任务上（无审批直通路径也要能回读）
    await pg.query(
      `UPDATE pilot_tickets
       SET gateway_client_id = COALESCE(gateway_client_id, $2),
           detail = detail || $3::jsonb,
           updated_at = NOW()
       WHERE ticket_id = $1`,
      [ticketId, call.client_id, JSON.stringify({ server_id: call.server_id })]
    );
    if (['received', 'executing', 'waiting_human'].includes(ticket.status)) {
      await transitionTicket(ticketId, 'verifying', { reason: 'write_executed' });
    }
    await journal(ticketId, 'write_executed', { call_id: call.id, new_owner: newOwner, idempotency_key: call.idempotency_key });
    await requestReadback(ticketId);
  } else if (call.tool_name === 'update_assignee' && call.status === 'error') {
    await journal(ticketId, 'write_failed', { call_id: call.id, error: call.result_summary?.full?.error || call.result_summary?.preview || null });
  } else if (call.tool_name === 'get_ticket' && call.status === 'success') {
    if (ticket.status === 'verifying' || ticket.status === 'executing') {
      await recordReadback(ticketId, readbackOwnerFromCall(call), call.id, {
        serverId: call.server_id,
        clientId: call.client_id,
      });
    }
  }
}

// 受控回读：走 Gateway 调 get_ticket（读策略 allow），结果由 handleGatewayCallCompleted 归并验收
export async function requestReadback(ticketId) {
  const pg = getPostgres();
  const ticket = await getTicket(ticketId);
  if (!ticket || !ticket.target_owner || !ticket.gateway_client_id) return;
  const { rows } = await pg.query('SELECT * FROM gateway_clients WHERE id = $1 AND status = $2', [ticket.gateway_client_id, 'active']);
  if (rows.length === 0) return;
  const result = await gatewayService.callTool(rows[0], {
    serverId: ticket.detail?.server_id,
    toolName: 'get_ticket',
    params: { ticket_id: ticketId },
    idempotencyKey: `readback:${ticketId}:${ticket.updated_at ? new Date(ticket.updated_at).getTime() : ''}`,
  });
  if (!result.success) {
    await journal(ticketId, 'readback_failed', { error: result.error || null });
  }
}

export async function handleApprovalDecided(payload) {
  await ensureTables();
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM gateway_calls WHERE id = $1', [payload.call_id]);
  if (rows.length === 0) return;
  const call = rows[0];
  const ticketId = ticketIdFromCall(call);
  if (!ticketId) return;
  const kind = payload.status === 'approved' ? 'approval_granted' : payload.status === 'expired' ? 'approval_expired' : 'approval_rejected';
  await journal(ticketId, kind, { approval_id: payload.approval_id, decided_by: payload.decided_by, tool: payload.tool_name }, payload.decided_by);
  if (payload.status !== 'approved') return;

  const ticket = await getTicket(ticketId);
  if (!ticket) return;
  if (ticket.status === 'waiting_human') {
    await transitionTicket(ticketId, 'executing', { reason: 'approval_granted' });
  }
  // XClaw 受控重驱动：批准后由控制平面（而非执行端）执行写入。
  // 先回读核对（若下游已写入但响应丢失，确认状态后无须重复执行），未落地才带审批令牌重试。
  await redriveApprovedWrite(ticketId, payload.approval_id);
}

// 批准后的受控执行：先回读 → 已落地即验收 → 未落地才写入（业务幂等键保证下游只变更一次）
export async function redriveApprovedWrite(ticketId, approvalId) {
  const pg = getPostgres();
  const ticket = await getTicket(ticketId);
  if (!ticket || isTerminalTicketStatus(ticket.status)) return;
  if (!ticket.target_owner) {
    await journal(ticketId, 'redrive_blocked', { reason: 'target_owner_missing' });
    return;
  }
  // 调用方与 Server 直接取自审批单（不依赖事件处理先行落库——事件可能在启动窗口丢失）
  const { rows: approvalRows } = await pg.query('SELECT * FROM gateway_approvals WHERE id = $1', [approvalId]);
  if (approvalRows.length === 0 || approvalRows[0].status !== 'approved') {
    await journal(ticketId, 'redrive_blocked', { reason: `approval_${approvalRows[0]?.status || 'missing'}` });
    return;
  }
  const approval = approvalRows[0];

  // 018：审批必须与「审批时看到的业务目标」一致。
  // 参数绑定（HMAC）只保护审批单里的参数不被替换，保护不了业务目标在等待期间被改掉：
  // 工单原目标 Bob → 等待中改为 Carol → 旧审批仍把负责人写成 Bob。
  // 因此比较审批记录的 target_owner_version 与工单当前版本，落后即拒绝执行并要求重新审批。
  const approvalVersion = approval.target_owner_version;
  const currentVersion = ticket.target_owner_version ?? 0;
  if (approvalVersion !== null && approvalVersion !== undefined && Number(approvalVersion) !== Number(currentVersion)) {
    await pg.query(
      `UPDATE gateway_approvals
       SET status = 'expired', reason = COALESCE(reason, 'business_target_changed')
       WHERE id = $1 AND status = 'approved'`,
      [approvalId]
    );
    await pg.query(
      `UPDATE gateway_calls
       SET status = 'denied', decision = 'deny', reason = 'business_target_changed', completed_at = NOW()
       WHERE id = $1 AND status IN ('approved', 'pending', 'running')`,
      [approval.call_id]
    );
    await journal(ticketId, 'approval_stale_target', {
      approval_id: approvalId,
      approval_version: Number(approvalVersion),
      current_version: Number(currentVersion),
      current_target_owner: ticket.target_owner,
    });
    logger.warn('[Pilot] Approval invalidated: business target changed', {
      ticketId, approvalId, approvalVersion, currentVersion,
    });
    return;
  }

  const { rows: clientRows } = await pg.query('SELECT * FROM gateway_clients WHERE id = $1 AND status = $2', [approval.client_id, 'active']);
  if (clientRows.length === 0) {
    await journal(ticketId, 'redrive_blocked', { reason: 'gateway_client_missing' });
    return;
  }
  const client = clientRows[0];
  const serverId = approval.server_id || ticket.detail?.server_id;
  // 016：重驱动参数取受控存储的完整参数（AES-GCM 解密）；历史行回退脱敏参数。
  // 执行侧的 HMAC 全参数绑定保证这里的参数与批准时一致。
  const redriveParams = await gatewayService.getApprovalRedriveParams(approvalId)
    || approval.params_redacted || {};

  // 1) 回读核对：目标负责人已落地 → 跳过写入，直接验收
  //    幂等键带尝试序号：恢复路径拿到"当下"的回读，而不是上次失败尝试的缓存
  const attempt = (ticket.detail?.write_attempts || 0) + 1;
  const readback = await gatewayService.callTool(client, {
    serverId,
    toolName: 'get_ticket',
    params: { ticket_id: ticketId },
    idempotencyKey: `readback:${ticketId}:before-redrive:${attempt}`,
  });
  if (readback.success) {
    const observed = readback?.data?.result?.content?.[0]?.text ? safeParse(readback.data.result.content[0].text) : readback.data.result;
    const observedOwner = observed?.ticket?.owner ?? observed?.owner ?? null;
    if (observedOwner && String(observedOwner) === String(ticket.target_owner)) {
      if (['executing', 'waiting_human', 'received'].includes(ticket.status)) {
        await transitionTicket(ticketId, 'verifying', { reason: 'write_already_applied' });
      }
      await journal(ticketId, 'redrive_skipped_write', { observed_owner: observedOwner, reason: 'already_applied' });
      await recordReadback(ticketId, observedOwner, readback.data.call_id, {
        serverId,
        clientId: client.id,
      });
      return;
    }
  }

  // 2) 未落地：带审批令牌重试写入（审批参数绑定保证目标/参数未被替换）
  await pg.query(
    `UPDATE pilot_tickets SET detail = detail || $2::jsonb, updated_at = NOW() WHERE ticket_id = $1`,
    [ticketId, JSON.stringify({ write_attempts: attempt, server_id: serverId })]
  );
  const result = await gatewayService.callTool(client, {
    serverId,
    toolName: approval.tool_name,
    params: redriveParams,
    approvalId,
    idempotencyKey: `${ticketId}:${ticket.target_owner}:attempt${attempt}`,
  });
  await journal(ticketId, 'redrive_write', { attempt, call_id: result.data?.call_id || null, success: result.success, error: result.error || null });
  if (!result.success) {
    logger.warn(`[Pilot] redrive write failed for ${ticketId}: ${result.error}`);
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function handleApprovalRequested(payload) {
  await ensureTables();
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM gateway_calls WHERE id = $1', [payload.call_id]);
  if (rows.length === 0) return;
  const call = rows[0];
  const ticketId = ticketIdFromCall(call);
  if (!ticketId) return;
  // 首次把 Gateway 调用方与 MCP Server 落到任务上（受控重驱动要用）
  await pg.query(
    `UPDATE pilot_tickets
     SET gateway_client_id = COALESCE(gateway_client_id, $2),
         detail = detail || $3::jsonb,
         updated_at = NOW()
     WHERE ticket_id = $1`,
    [ticketId, call.client_id, JSON.stringify({ server_id: call.server_id })]
  );
  await journal(ticketId, 'approval_requested', { approval_id: payload.approval_id, tool: payload.tool_name, risk: payload.risk_level });

  // 018：把工单当前的目标版本钉到审批上——这就是"审批人看到的目标"。
  // 之后目标一变，版本落后，重驱动前会被判失效并要求重新审批。
  // 事件可能晚于目标变更到达时，这里取的是事件处理时刻的版本，与审批人实际看到的一致。
  const versionRow = await pg.query(
    'SELECT target_owner_version FROM pilot_tickets WHERE ticket_id = $1',
    [ticketId]
  );
  if (versionRow.rows.length > 0 && versionRow.rows[0].target_owner_version !== null) {
    await pg.query(
      `UPDATE gateway_approvals SET target_owner_version = $2
       WHERE id = $1 AND target_owner_version IS NULL`,
      [payload.approval_id, versionRow.rows[0].target_owner_version]
    );
  }

  const ticket = await getTicket(ticketId);
  if (!ticket || isTerminalTicketStatus(ticket.status)) return;
  if (ticket.status === 'received') {
    await transitionTicket(ticketId, 'executing', { reason: 'write_requested' });
  }
  const current = await getTicket(ticketId);
  if (current.status === 'executing') {
    await transitionTicket(ticketId, 'waiting_human', { reason: 'approval_pending' });
  }
}

export async function handleApprovalParamsMismatch(payload) {
  await ensureTables();
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM gateway_calls WHERE id = $1', [payload.call_id]);
  if (rows.length === 0) return;
  const ticketId = ticketIdFromCall(rows[0]);
  if (!ticketId) return;
  await journal(ticketId, 'tamper_blocked', { approval_id: payload.approval_id, tool: payload.tool_name });
}

// 回读核对：业务系统里的负责人 == 任务目标 → 验收通过 → completed
//
// 019（阶段四）加固：验收证据必须绑定「哪个业务系统 + 哪个调用方」。
// 此前只看 ticket_id 与工具名，任何已注册的 MCP 服务只要返回匹配的 ticket_id 与目标值
// 就能让工单结案——而真实业务系统里的负责人根本没变。
// 现在要求：
//   - 回读调用的 server_id 必须等于本工单做写入时使用的 server_id
//   - 回读调用的 client_id 必须等于本工单的 gateway_client_id
// 两者不一致时拒绝验收（记 mismatch 并写 journal），而不是静默通过。
export async function recordReadback(ticketId, observedOwner, callId = null, evidence = null) {
  const ticket = await getTicket(ticketId);
  if (!ticket) return null;
  const target = ticket.target_owner;
  const pg = getPostgres();

  // 证据来源校验：拿不到来源信息时不允许验收通过（fail-closed）
  let sourceOk = false;
  let sourceDetail = { reason: 'no_evidence_source' };
  if (evidence && evidence.serverId && evidence.clientId) {
    const expectedServer = ticket.detail?.server_id || null;
    const expectedClient = ticket.gateway_client_id || null;
    const serverMatches = expectedServer ? String(evidence.serverId) === String(expectedServer) : true;
    const clientMatches = expectedClient ? String(evidence.clientId) === String(expectedClient) : true;
    sourceOk = Boolean(expectedServer) && Boolean(expectedClient) && serverMatches && clientMatches;
    sourceDetail = {
      evidence_server_id: evidence.serverId,
      evidence_client_id: evidence.clientId,
      expected_server_id: expectedServer,
      expected_client_id: expectedClient,
      server_matches: serverMatches,
      client_matches: clientMatches,
      reason: sourceOk ? 'bound' : 'source_mismatch',
    };
  }

  const ownerMatches = Boolean(target) && String(observedOwner) === String(target);
  const verified = ownerMatches && sourceOk;

  await pg.query(
    'UPDATE pilot_tickets SET acceptance_status = $2, readback_result = $3, updated_at = NOW() WHERE ticket_id = $1',
    [
      ticketId,
      verified ? 'verified' : (ownerMatches ? 'unverified_source' : 'mismatch'),
      JSON.stringify({
        observed_owner: observedOwner,
        expected_owner: target,
        call_id: callId,
        source: sourceDetail,
        at: new Date().toISOString(),
      }),
    ]
  );
  await journal(
    ticketId,
    verified ? 'readback_verified' : (ownerMatches ? 'readback_untrusted_source' : 'readback_mismatch'),
    { observed_owner: observedOwner, expected_owner: target, call_id: callId, source: sourceDetail }
  );
  if (verified) {
    const current = await getTicket(ticketId);
    if (current.status === 'verifying') {
      await transitionTicket(ticketId, 'completed', { reason: 'readback_verified' });
      await journal(ticketId, 'completed', { acceptance: 'verified' });
    }
  }
  return verified;
}

async function checkReadbackAndComplete(ticketId) {
  const pg = getPostgres();
  const { rows } = await pg.query(
    `SELECT * FROM gateway_calls
     WHERE params_redacted->>'ticket_id' = $1 AND tool_name = 'get_ticket' AND status = 'success'
     ORDER BY created_at DESC LIMIT 1`,
    [ticketId]
  );
  if (rows.length > 0) {
    await recordReadback(ticketId, readbackOwnerFromCall(rows[0]), rows[0].id, {
      serverId: rows[0].server_id,
      clientId: rows[0].client_id,
    });
  }
}

// ============================================
// 查询 / 追溯 / 代答
// ============================================
export async function getTicket(ticketId) {
  const pg = getPostgres();
  const { rows } = await pg.query('SELECT * FROM pilot_tickets WHERE ticket_id = $1', [ticketId]);
  return rows[0] || null;
}

export async function listTickets({ status = null, limit = 50, offset = 0 } = {}) {
  await ensureTables();
  const pg = getPostgres();
  const conditions = [];
  const values = [];
  if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  values.push(Math.min(Math.max(Number(limit) || 50, 1), 200));
  values.push(Math.max(Number(offset) || 0, 0));
  const { rows } = await pg.query(
    `SELECT * FROM pilot_tickets
     ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
     ORDER BY updated_at DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return rows;
}

// 可追溯性：一条业务任务 → 事件、执行轮次、人工决定、写入与回读
export async function getTicketTrace(ticketId) {
  await ensureTables();
  const pg = getPostgres();
  const ticket = await getTicket(ticketId);
  if (!ticket) return formatResponse(false, null, '工单任务不存在');
  const [events, rounds, journalRows, calls] = await Promise.all([
    pg.query('SELECT * FROM pilot_ticket_events WHERE ticket_id = $1 ORDER BY received_at', [ticketId]),
    pg.query('SELECT * FROM pilot_ticket_rounds WHERE ticket_id = $1 ORDER BY run_no', [ticketId]),
    pg.query('SELECT * FROM pilot_ticket_journal WHERE ticket_id = $1 ORDER BY created_at, id', [ticketId]),
    pg.query(
      `SELECT c.id, c.tool_name, c.decision, c.status, c.reason, c.risk_level, c.params_redacted,
              c.result_summary, c.duration_ms, c.idempotency_key, c.created_at, c.completed_at,
              a.id AS approval_id, a.status AS approval_status, a.expires_at AS approval_expires_at,
              a.decided_by, a.decided_at, a.reason AS approval_reason
       FROM gateway_calls c
       LEFT JOIN gateway_approvals a ON a.call_id = c.id
       WHERE c.params_redacted->>'ticket_id' = $1
       ORDER BY c.created_at, c.id`,
      [ticketId]
    ),
  ]);
  // 轮次以 AutoLoop 实时回查为准（同步器对"生命周期短于同步间隔"的轮次可能漏采）。
  // 一个工单可能转发过多个事件，合并所有已转发事件的轮次
  let liveRounds = [];
  const forwardedNos = [...new Set([
    ...(ticket.autoloop_event_no ? [ticket.autoloop_event_no] : []),
    ...events.rows.map((e) => e.forwarded_event_no).filter((n) => n != null),
  ])];
  for (const eventNo of forwardedNos) {
    const state = await autoloopAdapter.queryEvent(eventNo);
    if (state.success && Array.isArray(state.data?.runs)) {
      liveRounds.push(...state.data.runs.map((run) => ({
        ticket_id: ticketId,
        run_no: run.run,
        rule_name: run.rule || null,
        state: run.state || null,
        outcome_summary: run.summary || null,
        session: run.session || null,
        started_at: run.startedAt ? new Date(run.startedAt) : null,
        finished_at: run.finishedAt ? new Date(run.finishedAt) : null,
        updated_at: run.finishedAt ? new Date(run.finishedAt) : new Date(),
      })));
      // 顺手补录（不阻塞追溯）
      for (const run of state.data.runs) {
        upsertRound(pg, ticketId, run).catch(() => {});
      }
    }
  }
  const liveByNo = new Map(liveRounds.map((r) => [r.run_no, r]));
  const mergedRounds = rounds.rows.map((r) => liveByNo.get(r.run_no) || r);
  for (const live of liveRounds) {
    if (!mergedRounds.some((r) => r.run_no === live.run_no)) mergedRounds.push(live);
  }
  mergedRounds.sort((a, b) => a.run_no - b.run_no);

  return formatResponse(true, {
    ticket,
    events: events.rows,
    rounds: mergedRounds,
    journal: journalRows.rows,
    gateway_calls: calls.rows,
  });
}

// 试点入口代答 AutoLoop 提问卡（人工在 XClaw 页面补充资料）
export async function answerWaitingCard(ticketId, { text, by = 'xclaw-pilot' } = {}) {
  await ensureTables();
  const ticket = await getTicket(ticketId);
  if (!ticket) return formatResponse(false, null, '工单任务不存在');
  if (!text) return formatResponse(false, null, 'text is required');
  const cfg = autoloopAdapter.getConfig();
  if (!cfg.enabled || !cfg.ownerKey) return formatResponse(false, null, 'AutoLoop owner key not configured');
  const cardsResult = await autoloopAdapter.fetchOpenCards();
  if (!cardsResult.success) return formatResponse(false, null, cardsResult.error);
  const subject = sanitizeSubject(ticketId);
  const card = cardsResult.cards.find((c) => c.lane === subject || c.lane === ticketId);
  if (!card) return formatResponse(false, null, '该工单没有待回答的提问卡片');
  const result = await autoloopAdapter.answerCard(card.id, { text, by });
  if (!result.success) return formatResponse(false, null, result.error);
  // 人工补充的资料落到业务任务上：约定写法「负责人改为 xxx」
  const answeredOwner = /负责人(?:改为|改成|→|[:：])?\s*([A-Za-z0-9_.@-]+)/.exec(String(text))?.[1] || null;
  if (answeredOwner) {
    const pg = getPostgres();
    // 018：人工代答改目标同样要抬版本（与入站事件一致），
    // 否则代答之后旧审批仍会按旧目标执行。
    const updated = await pg.query(
      `UPDATE pilot_tickets
       SET target_owner = $2,
           target_owner_version = target_owner_version + CASE WHEN target_owner IS DISTINCT FROM $2 THEN 1 ELSE 0 END,
           updated_at = NOW()
       WHERE ticket_id = $1
       RETURNING target_owner_version`,
      [ticketId, answeredOwner]
    );
    await journal(ticketId, 'info_updated', {
      event_key: null,
      target_owner_set: true,
      source: 'pilot_answer',
      by,
      target_owner_version: updated.rows[0]?.target_owner_version,
    });
  }
  await journal(ticketId, 'answered_via_pilot', { card: card.id, by });
  return formatResponse(true, { card_id: card.id, answered: true, target_owner_set: answeredOwner });
}

export async function getConfigSnapshot() {
  const cfg = autoloopAdapter.getConfig();
  return {
    autoloop: { url: cfg.url, mode: cfg.mode, enabled: cfg.enabled, source: cfg.sourceName, owner_key_configured: Boolean(cfg.ownerKey) },
    approval_ttl_seconds: gatewayService.getApprovalTtlSeconds(),
    default_action: process.env.GATEWAY_DEFAULT_ACTION === 'deny' ? 'deny' : 'allow',
  };
}
