// 使用真实迁移、Gateway 服务和 PostgreSQL。仅接受本机的一次性验证库。
// MCP 用本地 HTTP 服务模拟，事件投递关闭。测试表位于独立 schema。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';

const connection = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid');
assert(
  ['postgres:', 'postgresql:'].includes(connection.protocol)
    && ['127.0.0.1', 'localhost', '[::1]'].includes(connection.hostname)
    && /^\/xclaw_(verify|test|016)(_[a-z0-9]+)*$/.test(connection.pathname),
  'DATABASE_URL must point to a disposable local database (e.g. xclaw_verify_016)',
);

const schema = `verify_016_${randomUUID().replaceAll('-', '')}`;
connection.search = '';
const adminPool = new pg.Pool({ connectionString: connection.href });
connection.searchParams.set('options', `-c search_path=${schema}`);
process.env.DATABASE_URL = connection.href;
process.env.ENCRYPTION_KEY = 'e'.repeat(64);
process.env.GATEWAY_APPROVAL_TTL_SECONDS = '0';
process.env.GATEWAY_DEFAULT_ACTION = 'deny';

const { getPostgres, closeConnections } = await import('../core/dependencies.js');
const gateway = await import('../services/gatewayService.js');
const { getMCPServerFresh } = await import('../services/mcpService.js');
const { default: eventBus } = await import('../services/eventBus.js');
eventBus.emit = async () => {};

let invokes = 0;
const mcp = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  invokes += 1;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { applied: true } }));
});

const db = getPostgres();
async function migrate(filename) {
  await db.query(await readFile(new URL(`../migrations/${filename}`, import.meta.url), 'utf8'));
}

async function balance(clientId) {
  const { rows: [client] } = await db.query('SELECT budget_used FROM gateway_clients WHERE id = $1', [clientId]);
  return Number(client.budget_used);
}

let schemaCreated = false;
try {
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  await migrate('012_agent_gateway.sql');
  await migrate('014_gateway_approval_hardening.sql');

  const { rows: [client] } = await db.query(
    "INSERT INTO gateway_clients (name, key_hash, key_prefix, budget_limit) VALUES ('verify', 'verify', 'xg_', 1) RETURNING *"
  );
  const legacyHash = gateway.canonicalParamsHash({});
  const { rows: [legacy] } = await db.query(
    "INSERT INTO gateway_approvals (client_id, tool_name, params_hash) VALUES ($1, 'legacy', $2) RETURNING id",
    [client.id, legacyHash]
  );
  await migrate('016_gateway_governance_hardening.sql');
  await migrate('016_gateway_governance_hardening.sql');
  await migrate('017_gateway_approval_hash_width.sql');
  await migrate('017_gateway_approval_hash_width.sql');
  const { rows: [upgraded] } = await db.query(
    'SELECT params_hash, required_by FROM gateway_approvals WHERE id = $1', [legacy.id]
  );
  assert.deepEqual(upgraded, { params_hash: legacyHash, required_by: 'owner' });

  mcp.listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  await getMCPServerFresh(randomUUID()); // 使用 MCP 服务自己的表初始化。
  const { rows: [server] } = await db.query(
    "INSERT INTO mcp_servers (name, endpoint, allow_private) VALUES ('local fixture', $1, true) RETURNING id",
    [`http://127.0.0.1:${mcp.address().port}`]
  );
  await db.query(`
    INSERT INTO gateway_policies (tool_pattern, action, cost_per_call) VALUES
      ('write_ticket', 'approve', 0.25), ('read_ticket', 'allow', 0.5), ('budget_check', 'allow', 0.3)
  `);

  const approvalRequest = { serverId: server.id, toolName: 'write_ticket', params: { api_key: 'synthetic-secret' } };
  const created = await gateway.callTool(client, approvalRequest);
  assert.equal(created.data?.status, 'pending_approval', JSON.stringify(created));
  const approvalId = created.data.approval_id;
  const { rows: [saved] } = await db.query('SELECT * FROM gateway_approvals WHERE id = $1', [approvalId]);
  assert.match(saved.params_hash, /^hmac:[0-9a-f]{64}$/);
  assert(saved.expires_at.getTime() > Date.now());
  assert(saved.params_encrypted);
  assert.deepEqual(await gateway.getApprovalRedriveParams(approvalId), approvalRequest.params);

  const listed = await gateway.listApprovals({ isAdmin: true });
  const visible = listed.data.find((row) => row.id === approvalId);
  assert(visible && !Object.hasOwn(visible, 'params_encrypted'));
  const approved = await gateway.decideApproval(approvalId, { approve: true, isAdmin: true });
  assert.equal(approved.data?.status, 'approved', JSON.stringify(approved));
  assert(!Object.hasOwn(approved.data, 'params_encrypted'));
  const tampered = await gateway.callTool(client, { ...approvalRequest, approvalId, params: { api_key: 'replacement' } });
  assert.equal(tampered.error, 'Approval params mismatch', `tampered=${JSON.stringify(tampered)}`);
  const injectedProperty = await gateway.callTool(client, {
    ...approvalRequest,
    approvalId,
    params: JSON.parse('{"api_key":"synthetic-secret","__proto__":{"role":"admin"}}'),
  });
  assert.equal(injectedProperty.error, 'Approval params mismatch');
  assert.equal(invokes, 0);

  const attempts = await Promise.all(Array.from({ length: 12 }, () => gateway.callTool(client, { ...approvalRequest, approvalId })));
  assert.equal(attempts.filter((result) => result.success).length, 1, JSON.stringify(attempts));
  assert.equal(invokes, 1);
  assert.equal(await balance(client.id), 0.25);
  console.log('PASS 016–017 迁移、HMAC 审批、参数解密与脱敏、审批并发领取');

  const request = { serverId: server.id, toolName: 'read_ticket', idempotencyKey: 'same-key' };
  const duplicates = await Promise.all(Array.from({ length: 12 }, () => gateway.callTool(client, request)));
  assert(duplicates.some((result) => result.success), JSON.stringify(duplicates));
  assert.equal(invokes, 2);
  assert.equal(await balance(client.id), 0.75);
  const { rowCount } = await db.query('SELECT id FROM gateway_calls WHERE idempotency_key = $1', [request.idempotencyKey]);
  assert.equal(rowCount, 1);
  const overBudget = await gateway.callTool(client, { serverId: server.id, toolName: 'budget_check' });
  assert.equal(overBudget.error, 'Gateway budget exceeded');
  assert.equal(invokes, 2);
  assert.equal(await balance(client.id), 0.75);
  console.log('PASS 同幂等键并发与预算上限');

  const owner = randomUUID();
  await db.query('UPDATE gateway_clients SET owner_id = $1 WHERE id = $2', [owner, client.id]);
  await gateway.createPolicy({ clientId: client.id, toolPattern: 'write_restricted', action: 'approve' }, owner);
  const originalCall = { serverId: server.id, toolName: 'write_restricted', params: { value: 'fixture' } };
  const ownerRequest = await gateway.callTool(client, originalCall);
  const ownerApprovalId = ownerRequest.data.approval_id;
  assert.equal((await gateway.decideApproval(ownerApprovalId, { approve: true, ownerId: owner, actorId: owner })).success, true);
  const adminPolicy = await gateway.createPolicy({ serverId: server.id, toolPattern: 'write_restricted', action: 'approve' });
  assert.equal(adminPolicy.success, true);
  const staleGrant = await gateway.callTool(client, { ...originalCall, approvalId: ownerApprovalId });
  assert.equal(staleGrant.error, 'Approval policy changed — re-request approval');
  assert.equal(invokes, 2);
  const freshRequest = await gateway.callTool(client, { ...originalCall, serverId: server.id.toUpperCase() });
  assert.equal(freshRequest.data.status, 'pending_approval');
  assert.equal((await gateway.decideApproval(freshRequest.data.approval_id, { approve: true, ownerId: owner, actorId: owner })).success, false);
  assert.equal((await gateway.decideApproval(freshRequest.data.approval_id, { approve: true, isAdmin: true })).success, true);
  console.log('PASS 管理员收紧策略后，旧的自助审批不能再执行');

  const { rows: [staleCall, freshCall, recentlyClaimedCall] } = await db.query(`
    INSERT INTO gateway_calls (client_id, tool_name, status, created_at) VALUES
      ($1, 'stale', 'running', NOW() - INTERVAL '30 minutes'),
      ($1, 'fresh', 'running', NOW()),
      ($1, 'just_approved', 'running', NOW() - INTERVAL '30 minutes') RETURNING id
  `, [client.id]);
  const { rows: [staleApproval, freshApproval] } = await db.query(`
    INSERT INTO gateway_approvals (client_id, call_id, tool_name, status, claimed_at)
    VALUES ($1, $2, 'stale', 'executing', NOW() - INTERVAL '30 minutes'),
           ($1, $3, 'just_approved', 'executing', NOW()) RETURNING id
  `, [client.id, staleCall.id, recentlyClaimedCall.id]);
  await db.query('UPDATE gateway_calls SET approval_id = $1 WHERE id = $2', [staleApproval.id, staleCall.id]);
  await db.query('UPDATE gateway_calls SET approval_id = $1 WHERE id = $2', [freshApproval.id, recentlyClaimedCall.id]);
  const recovery = await gateway.recoverStaleCalls({ staleSeconds: 60 });
  assert.deepEqual(recovery.data, { calls_reviewed: 1, approvals_reviewed: 1, stale_seconds: 60 }, JSON.stringify(recovery));
  const { rows: calls } = await db.query('SELECT id, status FROM gateway_calls WHERE id = ANY($1)', [
    [staleCall.id, freshCall.id, recentlyClaimedCall.id],
  ]);
  assert.equal(calls.find((row) => row.id === staleCall.id).status, 'needs_review');
  assert.equal(calls.find((row) => row.id === freshCall.id).status, 'running');
  assert.equal(calls.find((row) => row.id === recentlyClaimedCall.id).status, 'running');
  const { rows: [review] } = await db.query('SELECT status FROM gateway_approvals WHERE id = $1', [staleApproval.id]);
  assert.equal(review.status, 'review');
  const replay = await gateway.callTool(client, { ...approvalRequest, approvalId: staleApproval.id });
  assert.equal(replay.error, 'Approval is review');
  assert.equal(await balance(client.id), 0.75);
  assert.equal(invokes, 2);
  console.log('PASS 实际恢复扫描，保留预算与新鲜调用状态');

  await migrate('017_gateway_approval_hash_width.down.sql');
  await migrate('016_gateway_governance_hardening.down.sql');
  const { rows: [preserved] } = await db.query('SELECT * FROM gateway_approvals WHERE id = $1', [approvalId]);
  assert.equal(preserved.params_hash, saved.params_hash);
  for (const column of ['params_encrypted', 'required_by', 'policy_id']) {
    assert(!Object.hasOwn(preserved, column));
  }
  await migrate('016_gateway_governance_hardening.sql');
  await migrate('017_gateway_approval_hash_width.sql');
  console.log('PASS 回滚保留 HMAC，重新应用迁移成功');
} finally {
  if (mcp.listening) await new Promise((resolve) => mcp.close(resolve));
  try {
    if (schemaCreated) await adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
  } finally {
    await adminPool.end();
    closeConnections();
  }
}
