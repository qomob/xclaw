-- 回滚 014：Gateway 审批加固
DROP INDEX IF EXISTS idx_gateway_approvals_expiry;
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS claimed_at;
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS params_hash;
ALTER TABLE gateway_approvals DROP COLUMN IF EXISTS expires_at;
