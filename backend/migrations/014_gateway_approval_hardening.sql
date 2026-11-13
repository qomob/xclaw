-- 014: Gateway 审批加固（工单试点前置）
--
-- 为 gateway_approvals 补三列：
--   expires_at  审批有效期；到期后 decide/call 均拒绝（历史行为是永不过期）
--   params_hash 批准时参数的规范化哈希；重试时参数或目标被替换即拒绝
--   claimed_at  执行端原子领取时间；同一审批并发重放只放行一个执行
-- 旧行三列为 NULL：无有效期、不绑定参数（保持旧行为可回放），新审批一律带值。
-- 与 services/gatewayService.js 内 ensureTables() 的建表语句保持同构，勿单边修改。

ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS params_hash VARCHAR(64);
ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_gateway_approvals_expiry
  ON gateway_approvals (status, expires_at)
  WHERE expires_at IS NOT NULL;
