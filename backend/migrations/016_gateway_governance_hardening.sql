-- 016: Gateway 治理加固（阶段一/二生产加固）
--
-- 1) required_by：审批的强制来源。管理员全局策略（client_id IS NULL）产生的审批
--    required_by='admin'，只有管理员可批准；资源所有者自助策略产生的为 'owner'。
--    历史行默认 'owner' 保持现状（历史行同时受 014 params_hash/expires_at 约束，
--    缺绑定的旧行在执行侧强制重新审批）。
-- 2) policy_id：产生该审批的策略，用于追溯与 required_by 判定。
-- 3) params_encrypted：审批创建时的完整规范化参数（AES-256-GCM 受控存储，密钥同
--    ENCRYPTION_KEY，AAD 绑定审批 ID）。仅供批准后的受控重驱动使用，
--    任何管理/审计接口不得返回该列。配合 params_hash 升级为
--    'hmac:<hex>'（HMAC-SHA256 完整参数绑定）解决脱敏哈希可被替换秘密值的问题。
ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS required_by VARCHAR(16) NOT NULL DEFAULT 'owner';
ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS policy_id UUID;
ALTER TABLE gateway_approvals ADD COLUMN IF NOT EXISTS params_encrypted TEXT;
