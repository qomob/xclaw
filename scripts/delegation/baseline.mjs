#!/usr/bin/env node
// 确定性回执回放基线（0–7 天门禁证据）
//
// 读取 100 张脱敏历史样单 + 10 个 acceptance.yaml 用例，运行纯函数验收与回执摘要，
// 生成 docs/xclaw-v5/replay-baseline.json；--check 时逐字节比对当前结果与基线。
//
// 用法：
//   node scripts/delegation/baseline.mjs --write
//   node scripts/delegation/baseline.mjs --check
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { evaluate, ACCEPTANCE_RULE_VERSION } from '../../backend/domains/delegation/acceptance.js';
import { buildReceipt, verifyReceipt } from '../../backend/domains/delegation/receipt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
export const SAMPLE_PATH = path.join(repoRoot, 'docs/xclaw-v5/samples/historical-100.jsonl');
export const ACCEPTANCE_PATH = path.join(repoRoot, 'docs/xclaw-v5/acceptance.yaml');
export const BASELINE_PATH = path.join(repoRoot, 'docs/xclaw-v5/replay-baseline.json');

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function loadSampleCases(filePath = SAMPLE_PATH) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) return JSON.parse(raw);
  return raw.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function countBy(items, key) {
  const out = {};
  for (const item of items) {
    const value = item[key];
    out[value] = (out[value] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function evaluateCase(testCase) {
  const evaluation = evaluate(testCase.snapshot, testCase.facts, testCase.asOf);
  const receipt = buildReceipt(testCase.snapshot, testCase.facts, testCase.asOf, { revision: 1 });
  const expect = testCase.expect || {};
  const failures = [];
  if (expect.outcome !== undefined && evaluation.outcome !== expect.outcome) failures.push(`outcome expected ${expect.outcome}, got ${evaluation.outcome}`);
  if (expect.reason !== undefined && evaluation.reason !== expect.reason) failures.push(`reason expected ${expect.reason}, got ${evaluation.reason}`);
  if (expect.would_qualify !== undefined && evaluation.would_qualify !== expect.would_qualify) failures.push(`would_qualify expected ${expect.would_qualify}, got ${evaluation.would_qualify}`);
  if (!verifyReceipt(receipt)) failures.push('receipt digest verification failed');
  return { id: testCase.id, outcome: evaluation.outcome, reason: evaluation.reason, receipt_digest: receipt.digest, failures };
}

export function computeBaseline({ samplePath = SAMPLE_PATH, acceptancePath = ACCEPTANCE_PATH } = {}) {
  const sampleRaw = fs.readFileSync(samplePath, 'utf8');
  const samples = loadSampleCases(samplePath);
  const sampleResults = samples.map(evaluateCase);
  const sampleFailures = sampleResults.flatMap((r) => r.failures.map((f) => `${r.id}: ${f}`));

  const acceptanceParsed = JSON.parse(fs.readFileSync(acceptancePath, 'utf8'));
  const acceptanceCases = acceptanceParsed.cases || [];
  const acceptanceResults = acceptanceCases.map(evaluateCase);
  const acceptanceFailures = acceptanceResults.flatMap((r) => r.failures.map((f) => `${r.id}: ${f}`));

  const receiptStream = sampleResults.map((r) => `${r.id}:${r.receipt_digest}`).join('\n') + '\n';
  return {
    spec_version: 'xclaw-replay-baseline-1',
    rule_version: ACCEPTANCE_RULE_VERSION,
    generated_by: 'scripts/delegation/baseline.mjs',
    sample_file: 'docs/xclaw-v5/samples/historical-100.jsonl',
    sample_count: samples.length,
    sample_sha256: sha256(sampleRaw),
    acceptance_file: 'docs/xclaw-v5/acceptance.yaml',
    acceptance_count: acceptanceCases.length,
    acceptance_sha256: sha256(fs.readFileSync(acceptancePath, 'utf8')),
    receipt_stream_sha256: sha256(receiptStream),
    outcomes: countBy(sampleResults, 'outcome'),
    reasons: countBy(sampleResults, 'reason'),
    acceptance_outcomes: countBy(acceptanceResults, 'outcome'),
    acceptance_reasons: countBy(acceptanceResults, 'reason'),
    cases: sampleResults.map(({ id, outcome, reason, receipt_digest }) => ({ id, outcome, reason, receipt_digest })),
    failures: [...sampleFailures, ...acceptanceFailures],
  };
}

export function baselineMatches(expected, actual) {
  return JSON.stringify(expected) === JSON.stringify(actual);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const baseline = computeBaseline();
  if (baseline.failures.length > 0) {
    console.error(`FAILED: ${baseline.failures.length} case failures`);
    for (const f of baseline.failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  if (args.has('--write')) {
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ written: BASELINE_PATH, sample_count: baseline.sample_count, acceptance_count: baseline.acceptance_count, receipt_stream_sha256: baseline.receipt_stream_sha256, outcomes: baseline.outcomes }, null, 2));
  } else if (args.has('--check')) {
    if (!fs.existsSync(BASELINE_PATH)) {
      console.error(`baseline missing: ${BASELINE_PATH}; run with --write first`);
      process.exit(1);
    }
    const existing = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    if (!baselineMatches(existing, baseline)) {
      console.error('BASELINE MISMATCH: docs/xclaw-v5/replay-baseline.json 与当前 100 张样单回放结果不一致');
      console.error(`existing stream: ${existing.receipt_stream_sha256}`);
      console.error(`actual   stream: ${baseline.receipt_stream_sha256}`);
      process.exit(1);
    }
    console.log(JSON.stringify({ baseline: 'ok', sample_count: baseline.sample_count, acceptance_count: baseline.acceptance_count, receipt_stream_sha256: baseline.receipt_stream_sha256 }, null, 2));
  } else {
    console.log(JSON.stringify(baseline, null, 2));
  }
}
