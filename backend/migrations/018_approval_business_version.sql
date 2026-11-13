-- 018: 审批绑定业务任务版本（阶段四修复）
--
-- 已复现缺陷：审批绑定了完整参数（params_hash），但没有绑定业务任务的当前状态。
-- 工单原目标 Bob，审批等待期间目标更新为 Carol，旧审批仍把负责人写成 Bob——
-- 批准的动作与「审批人当时看到的目标」不一致。
--
-- target_owner_version 是业务目标版本号：target_owner 每次真实变化即 +1。
--   pilot_tickets.target_owner_version  当前版本
--   gateway_approvals.target_owner_version  审批创建时看到的目标版本（NULL = 历史行）
-- 重驱动前比对：审批版本 < 当前版本 → 审批过期，要求重新审批。
-- 历史行（NULL）不阻断存量流程，但会被记录并在重驱动时提示。
ALTER TABLE pilot_tickets ADD COLUMN IF NOT EXISTS target_owner_version INTEGER NOT NULL DEFAULT 0;

-- 回填：已有 target_owner 的任务视为版本 1，与其审批对齐（避免上线瞬间把所有在途审批判失效）
UPDATE pilot_tickets SET target_owner_version = 1
 WHERE target_owner IS NOT NULL AND target_owner_version = 0;

ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS target_owner_version INTEGER;

-- 回填：把当前 pending/approved 审批对齐到任务当前版本，避免部署后误杀在途审批
UPDATE gateway_approvals a
   SET target_owner_version = t.target_owner_version
  FROM pilot_tickets t
 WHERE t.ticket_id = a.params_redacted->>'ticket_id'
   AND a.target_owner_version IS NULL
   AND a.status IN ('pending', 'approved');
