#!/usr/bin/env node
// 委托验收回放 CLI（不依赖数据库、Agent 运行器或模型）
//
// 用法：
//   node scripts/delegation/replay.mjs [file] [--check] [--pretty]
// 默认 file = docs/xclaw-v5/acceptance.yaml（JSON 是 YAML 1.2 子集，直接 JSON.parse）
//
// 输入两种形式：
//   1) { cases: [...] }（acceptance.yaml）
//   2) JSONL：每行一个 { id, snapshot, facts, asOf, expect? }
// 每个 case 输出 { id, outcome, reason, evidence_refs, would_qualify? }；
// --check 时如 outcome/reason/would_qualify 与 expect 不一致则退出码 1。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, ACCEPTANCE_RULE_VERSION } from '../../backend/domains/delegation/acceptance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function parseArgs(argv) {
  const args = { file: null, check: false, pretty: false };
  for (const arg of argv) {
    if (arg === '--check') args.check = true;
    else if (arg === '--pretty') args.pretty = true;
    else if (!arg.startsWith('-')) args.file = arg;
  }
  if (!args.file) args.file = path.join(repoRoot, 'docs/xclaw-v5/acceptance.yaml');
  return args;
}

function loadCases(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.cases)) return parsed.cases;
      if (parsed.snapshot && parsed.facts) return [parsed];
    } catch (_) {
      // 落到 JSONL 解析
    }
  }
  return raw.split(/\r?\n/).filter((l) => l.trim()).map((line) => JSON.parse(line));
}

export function runReplay(cases) {
  return cases.map((testCase) => {
    const evaluation = evaluate(testCase.snapshot, testCase.facts, testCase.asOf);
    return {
      id: testCase.id,
      outcome: evaluation.outcome,
      reason: evaluation.reason,
      evidence_refs: evaluation.evidence_refs,
      ...(evaluation.mode === 'shadow' ? { would_qualify: evaluation.would_qualify } : {}),
      ...(testCase.expect ? { expect: testCase.expect } : {}),
    };
  });
}

function failedExpectations(result) {
  if (!result.expect) return [];
  const diffs = [];
  for (const key of ['outcome', 'reason', 'would_qualify']) {
    if (result.expect[key] !== undefined && result[key] !== result.expect[key]) {
      diffs.push(`${key}: expected ${JSON.stringify(result.expect[key])}, got ${JSON.stringify(result[key])}`);
    }
  }
  if (Array.isArray(result.expect.evidence_refs)) {
    const got = [...result.evidence_refs].sort().join(',');
    const want = [...result.expect.evidence_refs].sort().join(',');
    if (got !== want) diffs.push(`evidence_refs: expected ${want}, got ${got}`);
  }
  return diffs;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const cases = loadCases(args.file);
  const results = runReplay(cases);
  const failures = results.flatMap((r) => failedExpectations(r).map((d) => `${r.id}: ${d}`));

  if (args.pretty) {
    for (const r of results) {
      console.log(`${r.id}: ${r.outcome} (${r.reason})${r.would_qualify !== undefined ? ` would_qualify=${r.would_qualify}` : ''}`);
    }
    console.log(`\n${results.length} cases, rule ${ACCEPTANCE_RULE_VERSION}, failures=${failures.length}`);
  } else {
    console.log(JSON.stringify(results, null, 2));
  }
  if (args.check && failures.length > 0) {
    console.error('\nFAILED expectations:\n' + failures.map((f) => `  - ${f}`).join('\n'));
    process.exit(1);
  }
  if (args.check) process.exit(0);
}
