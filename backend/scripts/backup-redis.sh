#!/usr/bin/env bash
# ============================================
# Redis 备份（016 阶段三补齐）
#
# 为什么必须备份 Redis：
#   Agent API Key 只以 `apikey_hash:<sha256>` 形式存在 Redis 里，PostgreSQL 备份
#   救不回来。Redis 数据一旦彻底丢失，所有 Agent 必须重新注册获取新 Key。
#   此前的备份链路只有 PostgreSQL，Redis 仅靠卷级冷备——那不是可演练的备份。
#
# 为什么用 `redis-cli --rdb` 而不是复制 /data/dump.rdb：
#   备份进程是独立容器，看不到 redis 容器的文件系统；挂载共享卷又要求两边
#   路径一致，部署稍有差异就静默失效。`--rdb` 通过网络流式传输快照，
#   由 Redis 自己保证一致性，不依赖任何共享存储。
#
# 环境变量：
#   REDIS_HOST / REDIS_PORT / REDIS_PASSWORD   连接信息
#   BACKUP_DIR                                 备份根目录（与 PG 共用）
#   BACKUP_ENCRYPTION_KEY                      加密密钥（必填，fail-closed）
# ============================================
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-$(cd "$(dirname "$0")/../.." && pwd)/database/backups}"
ENC_DIR="${BACKUP_DIR}/encrypted"
RESULT_FILE="${BACKUP_DIR}/last-redis-backup.json"
HOST="${REDIS_HOST:-redis}"
PORT="${REDIS_PORT:-6379}"

if [ -z "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  echo "错误: BACKUP_ENCRYPTION_KEY 未设置，拒绝执行未加密备份" >&2
  exit 1
fi

mkdir -p "${ENC_DIR}"

redis_cli() {
  if [ -n "${REDIS_PASSWORD:-}" ]; then
    redis-cli -h "$HOST" -p "$PORT" -a "$REDIS_PASSWORD" --no-auth-warning "$@"
  else
    redis-cli -h "$HOST" -p "$PORT" "$@"
  fi
}

write_result() {
  printf '%s\n' "$1" > "${RESULT_FILE}"
}

now_utc() { date -u +%FT%TZ; }

echo "[redis-backup] 开始 $(date '+%Y-%m-%d %H:%M:%S')"

# 1) 可达性 + 数据量（0 个键也可能是正常空库，但要记录下来）
if ! redis_cli PING 2>/dev/null | grep -q PONG; then
  echo "[redis-backup] 错误: Redis 不可达 (${HOST}:${PORT})" >&2
  write_result "{\"ok\":false,\"stage\":\"ping\",\"at\":\"$(now_utc)\",\"error\":\"redis unreachable\"}"
  exit 1
fi
KEYS="$(redis_cli DBSIZE 2>/dev/null | tr -dc '0-9' || echo 0)"

# 2) 网络流式拉取 RDB（Redis 内部一致快照，不依赖共享文件系统）
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_RDB="${ENC_DIR}/redis_${STAMP}.rdb"
trap 'rm -f "${TMP_RDB}"' EXIT

if ! redis_cli --rdb "$TMP_RDB" >/dev/null 2>&1; then
  echo "[redis-backup] 错误: --rdb 拉取失败" >&2
  write_result "{\"ok\":false,\"stage\":\"rdb_transfer\",\"at\":\"$(now_utc)\",\"error\":\"rdb transfer failed\"}"
  exit 1
fi

# 3) 产物校验：空文件或非 RDB 魔数都视为失败
if [ ! -s "$TMP_RDB" ]; then
  echo "[redis-backup] 错误: RDB 产物为空" >&2
  write_result "{\"ok\":false,\"stage\":\"rdb_empty\",\"at\":\"$(now_utc)\",\"error\":\"rdb empty\"}"
  exit 1
fi
if ! head -c 5 "$TMP_RDB" | grep -q "REDIS"; then
  echo "[redis-backup] 错误: 产物不是合法 RDB（缺少 REDIS 魔数）" >&2
  write_result "{\"ok\":false,\"stage\":\"rdb_magic\",\"at\":\"$(now_utc)\",\"error\":\"not a rdb file\"}"
  exit 1
fi

# 4) 加密落盘（与 PG 备份同一密钥与格式；恢复命令见 docs/backup-restore.md）
OUT="${ENC_DIR}/redis_${STAMP}.rdb.enc"
openssl enc -aes-256-cbc -pbkdf2 -salt -pass "env:BACKUP_ENCRYPTION_KEY" \
  -in "$TMP_RDB" -out "$OUT"

if [ ! -s "$OUT" ]; then
  echo "[redis-backup] 错误: 加密产物为空 ($OUT)" >&2
  rm -f "$OUT"
  write_result "{\"ok\":false,\"stage\":\"encrypt\",\"at\":\"$(now_utc)\",\"error\":\"encrypted empty\"}"
  exit 1
fi

BYTES="$(wc -c < "$OUT" | tr -d ' ')"
rm -f "$TMP_RDB"

# 5) 保留 7 天（与 PG 一致的策略）
find "${ENC_DIR}" -name 'redis_*.rdb.enc' -mtime +7 -delete

write_result "{\"ok\":true,\"stage\":\"completed\",\"at\":\"$(now_utc)\",\"file\":\"$(basename "$OUT")\",\"bytes\":${BYTES},\"keys\":${KEYS}}"
echo "[redis-backup] 完成: ${OUT} (${BYTES} bytes, ${KEYS} keys)"
