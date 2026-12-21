#!/usr/bin/env node
// 连接器一致性测试 CLI
// 用法：node scripts/delegation/conformance.mjs <baseUrl> [--api-key <key>] [--object <ref>] [--target U17] [--queue L2]
import { createHttpConnector } from '../../backend/domains/connectors/sdk.js';
import { runConformance, conformancePassed } from '../../backend/domains/connectors/conformance.js';

const args = process.argv.slice(2);
const positional = [];
let apiKey = null;
let objectRef = 'CONFORMANCE-T-1';
let target = 'U17';
let queue = 'L2';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--api-key') apiKey = args[++i];
  else if (args[i] === '--object') objectRef = args[++i];
  else if (args[i] === '--target') target = args[++i];
  else if (args[i] === '--queue') queue = args[++i];
  else positional.push(args[i]);
}
const baseUrl = positional[0] || process.env.CONNECTOR_URL;
if (!baseUrl) {
  console.error('usage: node scripts/delegation/conformance.mjs <baseUrl> [--api-key <key>] [--object <ref>] [--target U17] [--queue L2]');
  process.exit(2);
}

const connector = createHttpConnector({ baseUrl, apiKey });
const results = await runConformance(connector, { queue, objectRef, target });
console.log(JSON.stringify({ passed: conformancePassed(results), results }, null, 2));
process.exit(conformancePassed(results) ? 0 : 1);
