-- 015: Agent 后台处理异常工单试点
--
-- 四张表，全部围绕稳定的业务工单 ID（ticket_id）关联：
--   pilot_tickets         XClaw 侧业务任务镜像（状态机终态不可逆，同 threat-model 不变量 3）
--   pilot_ticket_events   入站事件去重（同一 event_key 只接收一次，来源可重发）
--   pilot_ticket_rounds   AutoLoop 执行轮次（run 编号 + 会话 + 触发原因）
--   pilot_ticket_journal  关键决定与核验日志（事件/轮次/审批/写入/回读的最小审计线）
-- 试点不做任何资金操作；删除不影响 Gateway 既有表。

CREATE TABLE IF NOT EXISTS pilot_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id VARCHAR(255) NOT NULL,
  title VARCHAR(500),
  owner VARCHAR(255),
  target_owner VARCHAR(255),
  -- received → executing → (waiting_human | verifying) → completed | failed | cancelled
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
