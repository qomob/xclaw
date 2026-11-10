-- 012: Agent/MCP Gateway（控制平面最小闭环）
--
-- 目标：把"Agent 调用工具"变成可治理的动作：
--   gateway_clients   调用方身份（个人 Agent / 应用），独立于平台 API Key
--   gateway_policies  工具级 allow / deny / approve，按调用方与 MCP Server 收窄
--   gateway_calls     每次调用的决策、成本、耗时与脱敏参数（审计系统记录）
--   gateway_approvals 高风险工具的人工审批队列
--
-- 注意：mcp_servers 由 mcpService 懒创建，迁移可能先于它执行，
-- 因此 server_id 只存 UUID，不加外键，避免启动顺序耦合。

CREATE TABLE IF NOT EXISTS gateway_clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  owner_id UUID,
  key_hash VARCHAR(64) NOT NULL,
  key_prefix VARCHAR(24) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  budget_limit DECIMAL(16, 4) NOT NULL DEFAULT 0,
  budget_used DECIMAL(16, 4) NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}',
  last_seen_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_gateway_clients_key_hash
  ON gateway_clients(key_hash);
CREATE INDEX IF NOT EXISTS idx_gateway_clients_owner
  ON gateway_clients(owner_id);

CREATE TABLE IF NOT EXISTS gateway_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID REFERENCES gateway_clients(id) ON DELETE CASCADE,
  server_id UUID,
  tool_pattern VARCHAR(255) NOT NULL DEFAULT '*',
  action VARCHAR(20) NOT NULL DEFAULT 'allow',
  risk_level VARCHAR(20) NOT NULL DEFAULT 'low',
  cost_per_call DECIMAL(16, 4) NOT NULL DEFAULT 0,
  max_calls_per_day INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  created_by UUID,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gateway_policies_client
  ON gateway_policies(client_id);
CREATE INDEX IF NOT EXISTS idx_gateway_policies_server
  ON gateway_policies(server_id);
CREATE INDEX IF NOT EXISTS idx_gateway_policies_created
  ON gateway_policies(created_at DESC);

CREATE TABLE IF NOT EXISTS gateway_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES gateway_clients(id) ON DELETE CASCADE,
  server_id UUID,
  tool_name VARCHAR(255) NOT NULL,
  decision VARCHAR(20) NOT NULL DEFAULT 'allow',
  reason VARCHAR(255),
  risk_level VARCHAR(20) NOT NULL DEFAULT 'low',
  status VARCHAR(20) NOT NULL DEFAULT 'running',
  params_redacted JSONB NOT NULL DEFAULT '{}',
  result_summary JSONB,
  duration_ms INTEGER,
  cost DECIMAL(16, 4) NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(255),
  approval_id UUID,
  created_at TIMESTAMP DEFAULT NOW(),
  completed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gateway_calls_client_created
  ON gateway_calls(client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_calls_created
  ON gateway_calls(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_calls_status
  ON gateway_calls(status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gateway_calls_idempotency
  ON gateway_calls(client_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS gateway_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID REFERENCES gateway_calls(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES gateway_clients(id) ON DELETE CASCADE,
  server_id UUID,
  tool_name VARCHAR(255) NOT NULL,
  params_redacted JSONB NOT NULL DEFAULT '{}',
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  requested_at TIMESTAMP DEFAULT NOW(),
  decided_at TIMESTAMP,
  decided_by UUID,
  reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_gateway_approvals_status
  ON gateway_approvals(status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_approvals_client
  ON gateway_approvals(client_id, requested_at DESC);
