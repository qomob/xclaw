-- 014 的 VARCHAR(64) 只容纳裸 SHA-256，016 的 hmac: 前缀另占 5 字符。
ALTER TABLE gateway_approvals ALTER COLUMN params_hash TYPE VARCHAR(69);
