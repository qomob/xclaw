#!/bin/sh
# ============================================
# 容器内备份循环：周期执行加密备份 + 可选异地上传
# 由 docker-compose 的 db-backup 服务（profile: backup）运行。
# 环境变量：
#   BACKUP_INTERVAL_SECONDS  备份间隔秒数（默认 86400 = 每日）
#   BACKUP_UPLOAD_CMD        可选；对加密文件执行的异地上传命令，
#                            以 "$1" = 加密文件路径 调用（如 rclone copy ... / scp ...）
# ============================================
set -eu

# fail-closed：compose 里的 :? 强制插值会让「未启用 backup profile」的部署
# 也无法解析整个 compose 文件（阶段三已记录该缺陷），因此改由脚本自身校验：
# 启用备份却没有密钥时立即失败，绝不用空密钥加密落盘。
if [ -z "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  echo "[backup-loop] FATAL: BACKUP_ENCRYPTION_KEY is empty — refusing to run unencrypted backup" >&2
  exit 1
fi

INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
# 首次备份失败后的重试间隔：每日备份失败要在一小时内暴露，而不是等一整天
RETRY_INTERVAL="${BACKUP_RETRY_SECONDS:-900}"
echo "[backup-loop] started, interval=${INTERVAL}s, retry=${RETRY_INTERVAL}s"

while true; do
  # PG 与 Redis 分开判定：任一失败都要暴露，且都各自写结果摘要文件
  PG_OK=0
  REDIS_OK=0
  if bash ./scripts/backup-cron.sh; then
    PG_OK=1
    LATEST="$(ls -t database/backups/encrypted/*.sql.enc 2>/dev/null | head -1 || true)"
    if [ -n "$LATEST" ] && [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
      echo "[backup-loop] uploading $LATEST"
      if ! sh -c "$BACKUP_UPLOAD_CMD" sh "$LATEST"; then
        echo "[backup-loop] WARN: upload failed (local encrypted copy retained)" >&2
      fi
    elif [ -z "${BACKUP_UPLOAD_CMD:-}" ]; then
      echo "[backup-loop] BACKUP_UPLOAD_CMD not set — encrypted backup kept locally only"
    fi
  else
    echo "[backup-loop] ERROR: postgres backup failed" >&2
  fi

  # Redis 备份：Agent API Key 只存这里，PG 备份救不回来（见 backup-redis.sh 头注释）
  if bash ./scripts/backup-redis.sh; then
    REDIS_OK=1
  else
    echo "[backup-loop] ERROR: redis backup failed" >&2
  fi

  if [ "$PG_OK" = "1" ] && [ "$REDIS_OK" = "1" ]; then
    sleep "$INTERVAL"
  else
    # 备份失败：缩短重试间隔并保持容器 unhealthy。
    # 只 WARN 后继续睡一整天，会让"备份坏了"整整一天无人发现。
    echo "[backup-loop] ERROR: backup incomplete (pg=$PG_OK redis=$REDIS_OK) — retrying in ${RETRY_INTERVAL}s" >&2
    sleep "$RETRY_INTERVAL"
  fi
done
