-- 019 down: 删除 V5 委托核心表（按依赖逆序）
DROP TABLE IF EXISTS dl_outbox;
DROP TABLE IF EXISTS dl_journal;
DROP TABLE IF EXISTS dl_commands;
DROP TABLE IF EXISTS dl_confirmations;
DROP TABLE IF EXISTS dl_lines;
DROP TABLE IF EXISTS dl_statements;
DROP TABLE IF EXISTS dl_receipts;
DROP TABLE IF EXISTS dl_reviews;
DROP TABLE IF EXISTS dl_evidence;
DROP TABLE IF EXISTS dl_inbox;
DROP TABLE IF EXISTS dl_effects;
DROP TABLE IF EXISTS dl_intents;
DROP TABLE IF EXISTS dl_delegations;
DROP TABLE IF EXISTS dl_controls;
DROP TABLE IF EXISTS dl_agreements;
