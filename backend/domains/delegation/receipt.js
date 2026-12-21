// 不可变回执构造与摘要（V5 §4.3 / §7）
import crypto from 'crypto';
import { canonicalize, evaluate, ACCEPTANCE_RULE_VERSION } from './acceptance.js';

export function digestOf(value) {
  const canonical = JSON.stringify(canonicalize(value));
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * 把 evaluate 结果包装成可追加、可复核的回执正文。
 * @param {object} snapshot 委托快照
 * @param {object} facts    客户来源事实
 * @param {string|Date} asOf
 * @param {object} [opts]   { previous_digest, revision }
 */
export function buildReceipt(snapshot, facts, asOf, opts = {}) {
  const evaluation = evaluate(snapshot, facts, asOf);
  const body = {
    delegation_id: snapshot?.id ?? null,
    agreement_id: snapshot?.agreement_id ?? null,
    revision: opts.revision ?? snapshot?.revision ?? 1,
    object_ref: snapshot?.object_ref ?? null,
    source_id: snapshot?.source_id ?? null,
    episode: snapshot?.episode ?? null,
    rule_version: ACCEPTANCE_RULE_VERSION,
    rule_digest: digestOf({
      rule_version: ACCEPTANCE_RULE_VERSION,
      accept_within_seconds: snapshot?.accept_within_seconds ?? 900,
      return_window_seconds: snapshot?.return_window_seconds ?? 86400,
    }),
    outcome: evaluation.outcome,
    reason: evaluation.reason,
    evidence_refs: evaluation.evidence_refs,
    issued_at: new Date(asOf).toISOString(),
    previous_digest: opts.previous_digest ?? null,
    mode: evaluation.mode,
    ...(evaluation.mode === 'shadow' ? { would_qualify: evaluation.would_qualify } : {}),
  };
  return {
    ...body,
    digest: digestOf(body),
  };
}

export function verifyReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || !receipt.digest) return false;
  const { digest, ...body } = receipt;
  return digestOf(body) === digest;
}
