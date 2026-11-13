#!/usr/bin/env bash
# 真实 AutoLoop 中台接入试点（版本钉在本地 clone；不作为发布产物）
#
# 用法：
#   bash scripts/pilot/run-real-hub.sh [autoLoopRepoDir]
#   （缺省用 /tmp/agent-autoloop-clone；没有则先 git clone --depth 1
#     https://github.com/KKKKhazix/agent-autoloop /tmp/agent-autoloop-clone）
#
# 做什么：
#   1. 安装真实中台到沙箱 HOME（/tmp/alo-home），agent = scripts/pilot/pilot-agent.mjs（use:command）
#   2. 写 rules.json：规则「处理异常工单」 when={source:local,types:[ticket.*]} parallel:3
#      （parallel 让卡片 lane = 工单 ID，XClaw 代答按 lane 匹配）
#   3. 起模拟工单系统 + 后端（AUTOLOOP_MODE=real 指向 :3350）+ 真实中台
#   4. 结束时清理（Ctrl-C 触发 trap）
#
# 验证步骤（另开终端，凭据见脚本输出）：
#   1. 发工单（正常路径）：
#      curl -s -X POST http://127.0.0.1:8091/admin/emit -H 'Content-Type: application/json' \
#        -d '{"event_key":"R1:created:1","type":"ticket.created","ticket":{"ticket_id":"R1","title":"演练","owner":"alice","requested_owner_change":{"to":"bob"}}}'
#      → GET /v1/gateway/approvals?status=pending 找到审批 → POST /v1/gateway/approvals/<id>/approve（管理员）
#      → GET /v1/pilot/tickets/R1 应为 completed / acceptance=verified
#   2. 发缺资料工单（人工路径）：
#      ... -d '{"event_key":"R2:created:1","type":"ticket.created","ticket":{"ticket_id":"R2","title":"演练2","owner":"carol"}}'
#      → 等待 Human → POST /v1/pilot/tickets/R2/answer {"text":"负责人改为 dave"} → 审批 → completed
#   3. 追溯：GET /v1/pilot/tickets/R1
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
REPO="${1:-/tmp/agent-autoloop-clone}"
ALO_HOME="${ALO_HOME:-/tmp/alo-home}"

if [ ! -d "$REPO/.git" ]; then
  git clone --depth 1 https://github.com/KKKKhazix/agent-autoloop "$REPO"
fi

# ---- 凭据（与 run-demo.sh 同源）----
loadenv() {
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac
    key=${line%%=*}; val=${line#*=}; val=${val%$'\r'}; val=${val#\"}; val=${val%\"}
    [ -n "$key" ] && export "$key=$val"
  done < "$1"
}
[ -f .env ] && loadenv .env
[ -f backend/.env ] && loadenv backend/.env
export DATABASE_URL="postgres://postgres:${POSTGRES_PASSWORD:-}@127.0.0.1:5432/xclaw" REDIS_HOST="${REDIS_HOST:-127.0.0.1}"
export PILOT_TICKET_ENABLED=true
export PILOT_TICKET_WEBHOOK_SECRET="${PILOT_TICKET_WEBHOOK_SECRET:-pilot-test-webhook-secret}"
export TICKET_SYSTEM_TOKEN="${TICKET_SYSTEM_TOKEN:-ticket-test-token}"
export GATEWAY_DEFAULT_ACTION="${GATEWAY_DEFAULT_ACTION:-deny}"
export GATEWAY_APPROVAL_TTL_SECONDS="${GATEWAY_APPROVAL_TTL_SECONDS:-300}"
export PILOT_SYNC_INTERVAL_MS="${PILOT_SYNC_INTERVAL_MS:-2000}"

# ---- 1. 安装真实中台 ----
AGENT_AUTOLOOP_HOME="$ALO_HOME" AGENT_AUTOLOOP_REPO="$REPO" \
  sh "$REPO/install.sh" --no-service --command "node $ROOT/scripts/pilot/pilot-agent.mjs {prompt}" >/dev/null

# ---- 2. 配置规则（parallel:3 → 卡片 lane = 工单 ID）----
node -e "
const fs = require('fs');
const config = JSON.parse(fs.readFileSync('$ALO_HOME/config.json','utf8'));
const rules = {
  timezone: 'Asia/Shanghai',
  sources: { local: { name: 'XClaw 工单系统' } },
  agents: {
    agent: {
      name: 'Pilot Agent',
      worker: config.worker.name,
      use: 'command',
      command: ['node', '$ROOT/scripts/pilot/pilot-agent.mjs', '{prompt}'],
    },
  },
  rules: [{
    name: '处理异常工单',
    when: { source: 'local', types: ['ticket.*'] },
    to: 'agent',
    cwd: '$ALO_HOME/pilot',
    prompt: '处理工单：读资料里的 ticket_id、requested_owner_change 与 info_sufficient，按 pilot-agent 的确定性逻辑执行。业务写入通过 XClaw Gateway（凭据在环境变量，业务凭据不在你手里）。',
    emits: { source: 'local', types: ['ticket.*'] },
    parallel: 3,
  }],
};
fs.mkdirSync('$ALO_HOME/pilot', { recursive: true });
fs.writeFileSync('$ALO_HOME/rules.json', JSON.stringify(rules, null, 2));
console.log('rules.json 写好（source key len', config.source.key.length + ')');
"

# ---- 3. 起模拟工单系统 + 后端 + 真实中台 ----
docker compose up -d db redis >/dev/null 2>&1 || true
(cd scripts/pilot && TICKET_SYSTEM_PORT=8091 PILOT_TICKET_WEBHOOK_SECRET="$PILOT_TICKET_WEBHOOK_SECRET" XCLAW_BASE_URL=http://127.0.0.1:8081 node ticket-system.mjs > /tmp/pilot-ticket-system.log 2>&1) &
TS_PID=$!
SRC_KEY=$(node -e "console.log(require('$ALO_HOME/config.json').source.key)")
OWN_KEY=$(node -e "console.log(require('$ALO_HOME/config.json').owner)")
export AUTOLOOP_URL="http://127.0.0.1:3350" AUTOLOOP_MODE="real" AUTOLOOP_SOURCE_KEY="$SRC_KEY" AUTOLOOP_OWNER_KEY="$OWN_KEY"
(cd backend && node server.js > /tmp/xclaw-real-hub.log 2>&1) &
BE_PID=$!
for _ in $(seq 1 60); do grep -q "All services initialized" /tmp/xclaw-real-hub.log 2>/dev/null && break; sleep 1; done

# 执行端凭据：只给网关密钥 + server_id（经中台进程环境传给 agent）
GW_KEY=$(curl -s -X POST http://127.0.0.1:8081/v1/gateway/clients -H "Authorization: ${ADMIN_API_KEY:?需要 ADMIN_API_KEY}" \
  -H 'Content-Type: application/json' -d '{"name":"real-autoloop-agent"}' \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).data?.key||''))")
SRV_ID=$(curl -s "http://127.0.0.1:8081/v1/mcp/servers" -H "Authorization: ${ADMIN_API_KEY}" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const l=j.data?.servers||j.data||[];console.log(l.find(x=>x.name==='pilot-ticket-system')?.id||'')})")

(cd "$ALO_HOME/app" && XCLAW_GATEWAY_URL="http://127.0.0.1:8081" XCLAW_GATEWAY_KEY="$GW_KEY" \
  XCLAW_PILOT_SERVER_ID="$SRV_ID" AGENT_AUTOLOOP_HOME="$ALO_HOME" node bin/agent-autoloop.ts up > /tmp/alo-hub.log 2>&1) &
HUB_PID=$!

cleanup() {
  kill "$HUB_PID" "$BE_PID" "$TS_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

sleep 4
curl -s http://127.0.0.1:3350/healthz
echo
echo "真实中台已启动（commit 见 healthz）。验证步骤见本脚本头部注释。"
echo "  管理密钥: \$ADMIN_API_KEY（backend/.env）"
echo "  日志: /tmp/alo-hub.log /tmp/xclaw-real-hub.log /tmp/pilot-ticket-system.log"
wait
