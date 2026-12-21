-- 019: V5 委托核心表（设计对齐 docs/xclaw-v5/development.md §5）
--
-- 独立 dl_ 前缀，不修改 tasks/transactions/pilot 历史表。
-- 第一阶段（只读回执/shadow）只写 dl_agreements / dl_controls / dl_delegations /
-- dl_inbox / dl_evidence / dl_receipts / dl_journal；其余表为受控写入与对账预留。

CREATE TABLE IF NOT EXISTS dl_agreements (
  agreement_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  customer_org TEXT NOT NULL,
  provider_org TEXT NOT NULL,
  workflow TEXT NOT NULL,
  source_id TEXT NOT NULL,
  queue TEXT,
  rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  snapshot JSONB NOT NULL,
  digest TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow', 'controlled')),
  signature TEXT,
  signing_key_id TEXT,
  valid_from TIMESTAMPTZ,
  valid_to TIMESTAMPTZ,
  signed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agreement_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_dl_agreements_source ON dl_agreements (source_id, revision DESC);

CREATE TABLE IF NOT EXISTS dl_controls (
  agreement_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  epoch INTEGER NOT NULL DEFAULT 1,
  revoked_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agreement_id, revision),
  CONSTRAINT fk_dl_controls_agreement FOREIGN KEY (agreement_id, revision)
    REFERENCES dl_agreements (agreement_id, revision) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS dl_delegations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  object_ref TEXT NOT NULL,
  episode TEXT NOT NULL,
  source_version TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow', 'controlled')),
  t0 TIMESTAMPTZ NOT NULL,
  deadline TIMESTAMPTZ NOT NULL,
  phase TEXT NOT NULL DEFAULT 'collecting'
    CHECK (phase IN ('collecting', 'awaiting_approval', 'queued', 'dispatching', 'verifying', 'review', 'observing', 'closed')),
  execution TEXT NOT NULL DEFAULT 'none'
    CHECK (execution IN ('none', 'in_flight', 'unknown', 'applied', 'not_applied', 'external')),
  outcome TEXT NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending', 'qualified', 'unqualified', 'excluded')),
  dispute TEXT NOT NULL DEFAULT 'none' CHECK (dispute IN ('none', 'open', 'resolved')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  intent_version INTEGER NOT NULL DEFAULT 0 CHECK (intent_version >= 0),
  revoked_at TIMESTAMPTZ,
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_dl_delegations_episode UNIQUE (source_id, object_ref, episode),
  CONSTRAINT fk_dl_delegations_agreement FOREIGN KEY (agreement_id, revision)
    REFERENCES dl_agreements (agreement_id, revision) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_dl_delegations_phase_deadline ON dl_delegations (phase, deadline);
CREATE INDEX IF NOT EXISTS idx_dl_delegations_created ON dl_delegations (created_at DESC);

CREATE TABLE IF NOT EXISTS dl_intents (
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  intent_version INTEGER NOT NULL CHECK (intent_version >= 1),
  proposer TEXT NOT NULL,
  target TEXT NOT NULL,
  source_version TEXT NOT NULL,
  roster_version TEXT,
  policy_version TEXT,
  auth_epoch INTEGER NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL,
  params_digest TEXT NOT NULL,
  approval_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (delegation_id, intent_version)
);

CREATE TABLE IF NOT EXISTS dl_effects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  intent_version INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  call_id UUID,
  hold TEXT NOT NULL DEFAULT 'none' CHECK (hold IN ('none', 'held', 'consumed', 'released')),
  reserved_units NUMERIC(16, 4) NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'none'
    CHECK (state IN ('none', 'in_flight', 'unknown', 'applied', 'not_applied', 'external')),
  lease_until TIMESTAMPTZ,
  fence INTEGER NOT NULL DEFAULT 0,
  change_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_dl_effects_request UNIQUE (delegation_id, request_id),
  CONSTRAINT uq_dl_effects_intent UNIQUE (delegation_id, intent_version)
);
-- 每单最多一个尚未查清或已成功的效果
CREATE UNIQUE INDEX IF NOT EXISTS uq_dl_effects_active
  ON dl_effects (delegation_id) WHERE state IN ('in_flight', 'unknown', 'applied');

CREATE TABLE IF NOT EXISTS dl_inbox (
  source_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  delegation_id UUID REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  sequence INTEGER,
  object_ref TEXT,
  episode TEXT,
  payload_digest TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'conflict', 'quarantined')),
  PRIMARY KEY (source_id, event_id)
);

CREATE TABLE IF NOT EXISTS dl_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  occurred_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  digest TEXT,
  source_ref TEXT,
  facts JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_dl_evidence_source_event UNIQUE (source_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_dl_evidence_delegation_time ON dl_evidence (delegation_id, occurred_at);

CREATE TABLE IF NOT EXISTS dl_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  intent_version INTEGER,
  reviewer TEXT,
  conclusion TEXT,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dl_reviews_delegation ON dl_reviews (delegation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dl_receipts (
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('qualified', 'unqualified', 'excluded', 'pending', 'review')),
  reason TEXT NOT NULL,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  rule_digest TEXT,
  previous_digest TEXT,
  digest TEXT NOT NULL,
  signature TEXT,
  signing_key_id TEXT,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (delegation_id, revision)
);

CREATE TABLE IF NOT EXISTS dl_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'confirmed', 'superseded')),
  digest TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_dl_statements_period UNIQUE (agreement_id, revision, period_start, period_end, version)
);

CREATE TABLE IF NOT EXISTS dl_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  statement_id UUID NOT NULL REFERENCES dl_statements (id) ON DELETE RESTRICT,
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  receipt_revision INTEGER,
  units INTEGER NOT NULL DEFAULT 0 CHECK (units IN (-1, 0, 1)),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dl_confirmations (
  statement_id UUID NOT NULL REFERENCES dl_statements (id) ON DELETE RESTRICT,
  org_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  principal TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (statement_id, org_id)
);

CREATE TABLE IF NOT EXISTS dl_commands (
  principal_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  resource_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest TEXT,
  response_ref TEXT,
  result_version INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (principal_id, operation, resource_scope, idempotency_key)
);

CREATE TABLE IF NOT EXISTS dl_journal (
  delegation_id UUID NOT NULL REFERENCES dl_delegations (id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL,
  principal TEXT,
  action TEXT NOT NULL,
  before_state JSONB,
  after_state JSONB,
  reason TEXT,
  correlation_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (delegation_id, seq)
);

CREATE TABLE IF NOT EXISTS dl_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dl_outbox_pending ON dl_outbox (status, next_attempt_at);
