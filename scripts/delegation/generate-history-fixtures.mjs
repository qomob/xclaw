#!/usr/bin/env node
// 生成 100 张脱敏历史样单（合成数据，固定种子，确定性输出）
//
// 输出：docs/xclaw-v5/samples/historical-100.jsonl
// 用途：0–7 天门禁证据——验证验收规则在 100 张样单上的确定性与分布覆盖。
// 所有标识（工单号/人员/来源）均为合成占位，不含任何真实客户数据或个人数据。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(array, rng) {
  const copy = array.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function deterministicId(seed) {
  const hex = crypto.createHash('sha256').update(`xclaw-historical-sample:${seed}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const CATEGORY_COUNTS = [
  ['qualified', 45],
  ['misroute_returned', 12],
  ['ack_timeout', 10],
  ['not_applied', 8],
  ['external_completion', 7],
  ['observation_coverage_missing', 6],
  ['conflicting_change', 4],
  ['shadow_qualified', 4],
  ['observing_pending', 4],
];

export function generateHistoricalCases(seed = 20261221) {
  const rng = mulberry32(seed);
  const categories = [];
  for (const [name, count] of CATEGORY_COUNTS) {
    for (let i = 0; i < count; i += 1) categories.push(name);
  }
  const shuffled = shuffle(categories, rng);

  const baseMs = Date.parse('2026-11-01T00:00:00Z');
  return shuffled.map((category, index) => {
    const objectRef = `HIST-${String(index + 1).padStart(4, '0')}`;
    const episode = String(1 + (index % 3));
    const sourceId = index % 3 === 0 ? 'helpdesk-b' : 'helpdesk-a';
    const sourceVersion = `v${30 + (index % 7)}`;
    const target = `U${17 + (index % 5)}`;
    const requestId = `req-${index + 1}`;
    const t0 = baseMs + index * 6 * 3600 * 1000 + Math.floor(rng() * 45) * 60 * 1000;
    const changeOffset = (2 + Math.floor(rng() * 4)) * 60 * 1000; // 2–5 min
    const ackOffset = changeOffset + (1 + Math.floor(rng() * 8)) * 60 * 1000; // within 15 min
    const changeAt = t0 + changeOffset;
    const ackAt = t0 + ackOffset;
    const deadline = t0 + 900 * 1000;
    const windowEnd = ackAt + 86400 * 1000;
    const mode = category === 'shadow_qualified' ? 'shadow' : 'controlled';

    const snapshot = {
      id: deterministicId(index),
      agreement_id: 'agr-sample-v5',
      revision: 1,
      source_id: sourceId,
      object_ref: objectRef,
      episode,
      source_version: sourceVersion,
      target,
      request_id: requestId,
      mode,
      t0: iso(t0),
      accept_within_seconds: 900,
      return_window_seconds: 86400,
      max_evidence_lag_seconds: 3600,
    };

    const baseEvent = { source_id: sourceId, object_ref: objectRef, episode };
    const events = [
      { id: `${objectRef}-ev-0`, kind: 'transfer_requested', occurred_at: iso(t0), ...baseEvent },
      {
        id: `${objectRef}-ev-change`, kind: 'change_applied', occurred_at: iso(changeAt),
        ...baseEvent, request_id: requestId, original_version: sourceVersion, target,
        change_ref: `CH-${1000 + index}`,
      },
    ];

    let asOf = windowEnd + 5 * 60 * 1000;
    let coverageTo = windowEnd + 60 * 1000;
    let expect = { outcome: 'qualified', reason: 'attributed_and_acknowledged' };

    if (category === 'misroute_returned') {
      events.push({
        id: `${objectRef}-ev-ack`, kind: 'acknowledged', occurred_at: iso(ackAt),
        ...baseEvent, acknowledged_by: target, target, change_ref: `CH-${1000 + index}`, roster_eligible: true,
      });
      const returnAt = ackAt + (1 + Math.floor(rng() * 20)) * 3600 * 1000;
      events.push({ id: `${objectRef}-ev-return`, kind: 'misroute_returned', occurred_at: iso(returnAt), ...baseEvent });
      expect = { outcome: 'unqualified', reason: 'misroute_returned' };
    } else if (category === 'ack_timeout') {
      coverageTo = deadline + 60 * 1000;
      asOf = deadline + 5 * 60 * 1000;
      expect = { outcome: 'unqualified', reason: 'ack_timeout' };
    } else if (category === 'not_applied') {
      events.length = 1;
      events.push({ id: `${objectRef}-ev-absent`, kind: 'change_absent', occurred_at: iso(t0 + 2 * 60 * 1000), terminal: true });
      coverageTo = deadline + 60 * 1000;
      asOf = deadline + 5 * 60 * 1000;
      expect = { outcome: 'unqualified', reason: 'not_applied' };
    } else if (category === 'external_completion') {
      events.length = 1;
      events.push({
        id: `${objectRef}-ev-ext`, kind: 'change_applied', occurred_at: iso(t0 + 2 * 60 * 1000),
        ...baseEvent, request_id: `other-${index + 1}`, original_version: sourceVersion,
        target: `U${40 + (index % 5)}`, change_ref: `CH-X-${index}`,
      });
      coverageTo = deadline + 60 * 1000;
      asOf = deadline + 5 * 60 * 1000;
      expect = { outcome: 'excluded', reason: 'external_completion' };
    } else if (category === 'observation_coverage_missing') {
      events.push({
        id: `${objectRef}-ev-ack`, kind: 'acknowledged', occurred_at: iso(ackAt),
        ...baseEvent, acknowledged_by: target, target, change_ref: `CH-${1000 + index}`, roster_eligible: true,
      });
      coverageTo = ackAt + 12 * 3600 * 1000;
      asOf = windowEnd + 3600 * 1000;
      expect = { outcome: 'review', reason: 'observation_coverage_missing' };
    } else if (category === 'conflicting_change') {
      events.length = 1;
      events.push({
        id: `${objectRef}-ev-conflict`, kind: 'change_applied', occurred_at: iso(t0 + 3 * 60 * 1000),
        ...baseEvent, request_id: `other-${index + 1}`, original_version: sourceVersion,
        target, change_ref: `CH-C-${index}`,
      });
      coverageTo = deadline + 60 * 1000;
      asOf = deadline + 5 * 60 * 1000;
      expect = { outcome: 'review', reason: 'conflicting_change' };
    } else if (category === 'observing_pending') {
      events.push({
        id: `${objectRef}-ev-ack`, kind: 'acknowledged', occurred_at: iso(ackAt),
        ...baseEvent, acknowledged_by: target, target, change_ref: `CH-${1000 + index}`, roster_eligible: true,
      });
      asOf = ackAt + 12 * 3600 * 1000;
      expect = { outcome: 'pending', reason: 'observing' };
    } else {
      // qualified / shadow_qualified
      events.push({
        id: `${objectRef}-ev-ack`, kind: 'acknowledged', occurred_at: iso(ackAt),
        ...baseEvent, acknowledged_by: target, target, change_ref: `CH-${1000 + index}`, roster_eligible: true,
      });
      if (category === 'shadow_qualified') expect = { outcome: 'qualified', reason: 'attributed_and_acknowledged', would_qualify: true };
    }

    events.push({ id: `${objectRef}-ev-cov`, kind: 'coverage', occurred_at: iso(coverageTo), coverage_to: iso(coverageTo) });

    return {
      id: `hist-${String(index + 1).padStart(3, '0')}-${category}`,
      sample_note: `合成脱敏历史样单（${category}）：${objectRef}`,
      snapshot,
      facts: { events },
      asOf: iso(asOf),
      expect,
    };
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const outPath = process.argv[2] || path.join(repoRoot, 'docs/xclaw-v5/samples/historical-100.jsonl');
  const cases = generateHistoricalCases();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, cases.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(outPath)).digest('hex');
  console.log(JSON.stringify({ written: outPath, count: cases.length, sha256: sha }, null, 2));
}
