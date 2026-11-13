#!/usr/bin/env bash
# 工单试点一键演示（本地隔离环境，全部测试凭据）
#
# 用法：bash scripts/pilot/run-demo.sh
#
# 做什么：
#   1. 起 db + redis（docker compose，凭据取自根 .env；若未运行）
#   2. 以试点环境变量启动 XClaw backend（凭据取自 backend/.env，试点变量叠加其上）
#   3. 跑 scripts/pilot/demo-e2e.mjs（内部再拉起模拟工单系统 + 模拟 AutoLoop）
#   4. 结束时停掉 backend
#
# 端口占用：backend 8081；demo 再用 8091/8092。已在运行的同端口进程会冲突。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

# ---- 1. 仓库既有凭据：根 .env 供 compose，backend/.env 供 backend；不改任何值 ----
# 逐行解析（dotenv 兼容）：去引号、去 CR；`set -a; . file` 会把引号带进值里导致密钥比对失败
loadenv() {
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac
    key=${line%%=*}
    val=${line#*=}
    val=${val%$'\r'}
    val=${val#\"}; val=${val%\"}
    val=${val#\'}; val=${val%\'}
    [ -n "$key" ] && export "$key=$val"
  done < "$1"
}
if [ -f .env ]; then loadenv .env; fi
if [ -f backend/.env ]; then loadenv backend/.env; fi
if [ -z "${POSTGRES_PASSWORD:-}" ]; then
  echo "错误：根 .env 缺 POSTGRES_PASSWORD（compose db 需要）" >&2
  exit 1
fi
# backend 以本机进程直连 compose 的 db/redis：把容器内主机名改回 127.0.0.1
export DATABASE_URL="postgres://postgres:${POSTGRES_PASSWORD}@127.0.0.1:5432/xclaw"
export REDIS_HOST="127.0.0.1"
export REDIS_PORT="${REDIS_PORT:-6379}"

# ---- 2. 试点专用变量（只叠加，不碰凭据）----
export PILOT_TICKET_ENABLED=true
export PILOT_TICKET_WEBHOOK_SECRET="pilot-test-webhook-secret"
export TICKET_SYSTEM_TOKEN="ticket-test-token"
export AUTOLOOP_URL="http://127.0.0.1:8092"
export AUTOLOOP_MODE="simulated"
export AUTOLOOP_SOURCE_KEY="sim-source-key"
export AUTOLOOP_OWNER_KEY="sim-owner-key"
export GATEWAY_DEFAULT_ACTION="deny"
export GATEWAY_APPROVAL_TTL_SECONDS="300"
export PILOT_SYNC_INTERVAL_MS="2000"

BACKEND_PID=""
cleanup() {
  [ -n "$BACKEND_PID" ] && kill "$BACKEND_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# ---- 3. db + redis ----
if command -v docker >/dev/null 2>&1; then
  docker compose up -d db redis >/dev/null 2>&1 || echo "（docker compose 不可用或已在运行，继续）"
  echo "等待 db/redis 就绪..."
  for _ in $(seq 1 60); do
    PONG=$(docker compose exec -T redis redis-cli ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} --no-auth-warning ping 2>/dev/null || true)
    [ "$PONG" = "PONG" ] && break
    sleep 1
  done
  if [ "$PONG" != "PONG" ]; then
    echo "redis 未就绪" >&2
    exit 1
  fi
else
  echo "⚠ 未找到 docker：请自备 PostgreSQL(5432) 与 Redis(6379)"
fi

# ---- 4. backend ----
echo "启动 XClaw backend（:8081，试点环境变量）..."
(cd backend && npm run dev >/tmp/xclaw-pilot-backend.log 2>&1) &
BACKEND_PID=$!

for _ in $(seq 1 90); do
  if curl -sf http://127.0.0.1:8081/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if ! curl -sf http://127.0.0.1:8081/health >/dev/null 2>&1; then
  echo "backend 未就绪，日志尾部：" >&2
  tail -40 /tmp/xclaw-pilot-backend.log >&2 || true
  exit 1
fi
# /health 在异步初始化完成前就可能返回（HTTP 先 listen，初始化在回调里跑）。
# 事件订阅在初始化末尾才挂上——等 "All services initialized" 再开跑，避免启动窗口丢事件。
for _ in $(seq 1 60); do
  grep -q "All services initialized successfully" /tmp/xclaw-pilot-backend.log 2>/dev/null && break
  sleep 1
done
grep -q "All services initialized successfully" /tmp/xclaw-pilot-backend.log 2>/dev/null || {
  echo "backend 初始化未完成，日志尾部：" >&2
  tail -40 /tmp/xclaw-pilot-backend.log >&2 || true
  exit 1
}
echo "backend 就绪。"

# ---- 5. 演示 ----
node scripts/pilot/demo-e2e.mjs
