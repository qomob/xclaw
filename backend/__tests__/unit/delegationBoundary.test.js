// 数据边界断言测试
import { describe, test, expect } from '@jest/globals';
import { findBoundaryViolations, assertDataBoundary, FORBIDDEN_KEYS, ALLOWED_RECEIPT_KEYS } from '../../domains/delegation/boundary.js';
import { buildReceipt } from '../../domains/delegation/receipt.js';
import { loadSampleCases } from '../../../scripts/delegation/baseline.mjs';

describe('data boundary', () => {
  test('detects forbidden keys recursively and case-insensitively', () => {
    const bad = {
      ok: 'fine',
      nested: { 'X-API-Key': 'secret', list: [{ prompt: 'hello' }], safe: 1 },
      Ticket_Body: 'customer text',
    };
    const violations = findBoundaryViolations(bad);
    const keys = violations.map((v) => v.key).sort();
    expect(keys).toEqual(['Ticket_Body', 'X-API-Key', 'prompt'].sort());
    expect(() => assertDataBoundary(bad)).toThrow(/data boundary violation/);
  });

  test('allows normal receipt fields and rejects secret leakage', () => {
    const cases = loadSampleCases();
    const receipt = buildReceipt(cases[0].snapshot, cases[0].facts, cases[0].asOf, { revision: 1 });
    for (const key of Object.keys(receipt)) {
      expect(ALLOWED_RECEIPT_KEYS).toContain(key);
    }
    expect(findBoundaryViolations(receipt)).toEqual([]);
    expect(findBoundaryViolations({ ...receipt, api_key: 'leak' }).length).toBe(1);
    expect(FORBIDDEN_KEYS).toContain('private_key');
  });
});
