// 0–7 天门禁证据：100 张脱敏历史样单的确定性回执回放基线
import { describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import {
  computeBaseline,
  baselineMatches,
  loadSampleCases,
  SAMPLE_PATH,
  BASELINE_PATH,
  ACCEPTANCE_PATH,
} from '../../../scripts/delegation/baseline.mjs';
import { buildReceipt, verifyReceipt } from '../../domains/delegation/receipt.js';
import { assertDataBoundary, findBoundaryViolations } from '../../domains/delegation/boundary.js';
import { generateHistoricalCases } from '../../../scripts/delegation/generate-history-fixtures.mjs';

describe('historical-100 replay baseline', () => {
  test('sample file contains exactly 100 unique synthetic cases', () => {
    const cases = loadSampleCases(SAMPLE_PATH);
    expect(cases.length).toBe(100);
    expect(new Set(cases.map((c) => c.id)).size).toBe(100);
    expect(new Set(cases.map((c) => c.snapshot.object_ref)).size).toBe(100);
    expect(cases.every((c) => c.sample_note && c.sample_note.includes('合成脱敏'))).toBe(true);
  });

  test('generator is deterministic with fixed seed', () => {
    const a = JSON.stringify(generateHistoricalCases());
    const b = JSON.stringify(generateHistoricalCases());
    expect(a).toBe(b);
    const regenerated = generateHistoricalCases();
    expect(regenerated.length).toBe(100);
  });

  test('all 100 cases match expected outcomes and produce verifiable receipts', () => {
    const cases = loadSampleCases(SAMPLE_PATH);
    for (const c of cases) {
      const receipt = buildReceipt(c.snapshot, c.facts, c.asOf, { revision: 1 });
      expect(verifyReceipt(receipt)).toBe(true);
      expect(receipt.outcome).toBe(c.expect.outcome);
      expect(receipt.reason).toBe(c.expect.reason);
      if (c.expect.would_qualify !== undefined) expect(receipt.would_qualify).toBe(c.expect.would_qualify);
    }
  });

  test('committed baseline matches current 100-case replay byte-for-byte', () => {
    expect(fs.existsSync(BASELINE_PATH)).toBe(true);
    expect(fs.existsSync(ACCEPTANCE_PATH)).toBe(true);
    const computed = computeBaseline();
    const stored = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    expect(computed.failures).toEqual([]);
    expect(computed.sample_count).toBe(100);
    expect(computed.acceptance_count).toBe(10);
    expect(baselineMatches(stored, computed)).toBe(true);
    expect(computed.receipt_stream_sha256).toMatch(/^[a-f0-9]{64}$/);
    const total = Object.values(computed.outcomes).reduce((a, b) => a + b, 0);
    expect(total).toBe(100);
  });

  test('receipts stay within data boundary whitelist', () => {
    const cases = loadSampleCases(SAMPLE_PATH);
    for (const c of cases) {
      const receipt = buildReceipt(c.snapshot, c.facts, c.asOf, { revision: 1 });
      expect(findBoundaryViolations(receipt)).toEqual([]);
      expect(assertDataBoundary(receipt)).toBe(true);
    }
  });
});
