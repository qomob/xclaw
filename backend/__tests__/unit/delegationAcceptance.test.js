// 委托验收纯函数 / 回执 / 回放用例（V5 §4.3）
import { describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, ACCEPTANCE_RULE_VERSION } from '../../domains/delegation/acceptance.js';
import { buildReceipt, verifyReceipt, digestOf } from '../../domains/delegation/receipt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

function baseSnapshot(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    agreement_id: 'agr-a-s',
    revision: 1,
    source_id: 'helpdesk-a',
    object_ref: 'T-1042',
    episode: '3',
    source_version: 'v36',
    target: 'U17',
    request_id: 'req-1042-1',
    mode: 'controlled',
    t0: '2026-12-01T09:00:00Z',
    accept_within_seconds: 900,
    return_window_seconds: 86400,
    ...overrides,
  };
}

function baseEvents() {
  return [
    { id: 'ev-change', kind: 'change_applied', occurred_at: '2026-12-01T09:05:00Z', source_id: 'helpdesk-a', object_ref: 'T-1042', episode: '3', request_id: 'req-1042-1', original_version: 'v36', target: 'U17', change_ref: 'CH-82' },
    { id: 'ev-ack', kind: 'acknowledged', occurred_at: '2026-12-01T09:11:00Z', source_id: 'helpdesk-a', object_ref: 'T-1042', episode: '3', acknowledged_by: 'U17', target: 'U17', change_ref: 'CH-82', roster_eligible: true },
    { id: 'ev-cov', kind: 'coverage', occurred_at: '2026-12-02T09:12:00Z', coverage_to: '2026-12-02T09:12:00Z' },
  ];
}

const ASOF = '2026-12-02T09:15:00Z';

describe('delegation acceptance (pure)', () => {
  test('qualified path is deterministic and matches acceptance.yaml case', () => {
    const a = evaluate(baseSnapshot(), { events: baseEvents() }, ASOF);
    const b = evaluate(baseSnapshot(), { events: baseEvents() }, ASOF);
    expect(a.outcome).toBe('qualified');
    expect(a.reason).toBe('attributed_and_acknowledged');
    expect(a.evidence_refs).toEqual(['ev-ack', 'ev-change', 'ev-cov']);
    expect(a.rule_version).toBe(ACCEPTANCE_RULE_VERSION);
    expect(a).toEqual(b);
  });

  test('does not depend on event order', () => {
    const events = baseEvents().reverse();
    expect(evaluate(baseSnapshot(), { events }, ASOF).outcome).toBe('qualified');
  });

  test('misroute returned within [A, A+24h) makes unqualified', () => {
    const events = baseEvents().concat({ id: 'ev-ret', kind: 'misroute_returned', occurred_at: '2026-12-01T15:00:00Z', source_id: 'helpdesk-a', object_ref: 'T-1042', episode: '3' });
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('unqualified');
    expect(r.reason).toBe('misroute_returned');
  });

  test('return exactly at right boundary is outside window', () => {
    const events = baseEvents().concat({ id: 'ev-ret', kind: 'misroute_returned', occurred_at: '2026-12-02T09:11:00Z', source_id: 'helpdesk-a', object_ref: 'T-1042', episode: '3' });
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('qualified');
  });

  test('ineligible roster acknowledgement does not count', () => {
    const events = baseEvents().map((e) => e.id === 'ev-ack' ? { ...e, roster_eligible: false } : e);
    events.push({ id: 'ev-cov2', kind: 'coverage', occurred_at: '2026-12-01T09:16:00Z', coverage_to: '2026-12-01T09:16:00Z' });
    const r = evaluate(baseSnapshot(), { events }, '2026-12-01T09:20:00Z');
    expect(r.outcome).toBe('unqualified');
    expect(r.reason).toBe('ack_timeout');
  });

  test('ack after deadline does not count (ack_timeout)', () => {
    const events = baseEvents().map((e) => e.id === 'ev-ack' ? { ...e, occurred_at: '2026-12-01T09:16:00Z' } : e);
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('unqualified');
    expect(r.reason).toBe('ack_timeout');
  });

  test('ack before change goes to review', () => {
    const events = baseEvents().map((e) => e.id === 'ev-ack' ? { ...e, occurred_at: '2026-12-01T09:04:00Z' } : e);
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('review');
    expect(r.reason).toBe('ack_before_change');
  });

  test('change before t0 goes to review', () => {
    const events = baseEvents().map((e) => e.id === 'ev-change' ? { ...e, occurred_at: '2026-12-01T08:59:00Z' } : e);
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('review');
    expect(r.reason).toBe('change_before_t0');
  });

  test('change after deadline is unqualified even if acknowledged', () => {
    const events = baseEvents().map((e) => e.id === 'ev-change' ? { ...e, occurred_at: '2026-12-01T09:20:00Z' } : e);
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('unqualified');
    expect(r.reason).toBe('changed_after_deadline');
  });

  test('awaiting change is pending until coverage passes deadline', () => {
    const r1 = evaluate(baseSnapshot(), { events: [] }, '2026-12-01T09:01:00Z');
    expect(r1.outcome).toBe('pending');
    expect(r1.reason).toBe('awaiting_change');
    const events = [{ id: 'ev-cov', kind: 'coverage', occurred_at: '2026-12-01T09:16:00Z', coverage_to: '2026-12-01T09:16:00Z' }];
    const r2 = evaluate(baseSnapshot(), { events }, '2026-12-01T09:20:00Z');
    expect(r2.outcome).toBe('unqualified');
    expect(r2.reason).toBe('write_timeout');
  });

  test('observing is pending before window end even with future coverage', () => {
    const r = evaluate(baseSnapshot(), { events: baseEvents() }, '2026-12-01T10:00:00Z');
    expect(r.outcome).toBe('pending');
    expect(r.reason).toBe('observing');
  });

  test('missing coverage after window enters review, not auto-qualified', () => {
    const events = baseEvents().filter((e) => e.kind !== 'coverage');
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('review');
    expect(r.reason).toBe('observation_coverage_missing');
  });

  test('change with matching request but wrong target is conflict, not attributed', () => {
    const events = baseEvents().map((e) => e.id === 'ev-change' ? { ...e, target: 'U18' } : e);
    const r = evaluate(baseSnapshot(), { events }, ASOF);
    expect(r.outcome).toBe('review');
    expect(r.reason).toBe('conflicting_change');
  });

  test('shadow mode reports would_qualify separately', () => {
    const r = evaluate(baseSnapshot({ mode: 'shadow' }), { events: baseEvents() }, ASOF);
    expect(r.outcome).toBe('qualified');
    expect(r.would_qualify).toBe(true);
    expect(r.mode).toBe('shadow');
  });

  test('invalid snapshot and future events fail closed', () => {
    expect(evaluate({}, { events: [] }, ASOF).outcome).toBe('review');
    const events = baseEvents().concat({ id: 'ev-future', kind: 'acknowledged', occurred_at: '2026-12-03T00:00:00Z', acknowledged_by: 'U17', target: 'U17', change_ref: 'CH-82' });
    expect(evaluate(baseSnapshot(), { events }, ASOF).reason).toBe('future_event');
  });

  test('all cases in docs/xclaw-v5/acceptance.yaml pass', () => {
    const file = path.join(repoRoot, 'docs/xclaw-v5/acceptance.yaml');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.cases.length).toBeGreaterThanOrEqual(10);
    for (const testCase of parsed.cases) {
      const r = evaluate(testCase.snapshot, testCase.facts, testCase.asOf);
      if (testCase.expect?.outcome) expect({ id: testCase.id, out: r.outcome }).toEqual({ id: testCase.id, out: testCase.expect.outcome });
      if (testCase.expect?.reason) expect({ id: testCase.id, reason: r.reason }).toEqual({ id: testCase.id, reason: testCase.expect.reason });
      if (testCase.expect?.would_qualify !== undefined) expect(r.would_qualify).toBe(testCase.expect.would_qualify);
    }
  });
});

describe('delegation receipt', () => {
  test('buildReceipt produces verifiable immutable digest', () => {
    const receipt = buildReceipt(baseSnapshot(), { events: baseEvents() }, ASOF, { revision: 2, previous_digest: 'abc' });
    expect(receipt.outcome).toBe('qualified');
    expect(receipt.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyReceipt(receipt)).toBe(true);
    expect(verifyReceipt({ ...receipt, outcome: 'unqualified' })).toBe(false);
    expect(receipt.previous_digest).toBe('abc');
  });

  test('canonical digest ignores key order', () => {
    expect(digestOf({ b: 1, a: { y: 2, x: 1 } })).toBe(digestOf({ a: { x: 1, y: 2 }, b: 1 }));
  });
});
