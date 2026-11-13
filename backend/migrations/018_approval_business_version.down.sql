-- 018 回滚：移除业务版本绑定列
-- 注意：回滚后旧审批将不再受"业务目标已变化"约束，需人工确认在途审批。
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS target_owner_version;
ALTER TABLE pilot_tickets DROP COLUMN IF EXISTS target_owner_version;
