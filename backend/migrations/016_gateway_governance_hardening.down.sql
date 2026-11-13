-- 016 回滚：移除治理加固列（不可逆数据：params_encrypted 内容将丢失）
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS params_encrypted;
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS policy_id;
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS required_by;
