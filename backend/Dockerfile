# 运行时使用的 Node 主版本必须与 CI（24）和 .nvmrc 一致。
# 这里用浮动 tag node:24-slim：精确补丁版本控制由 .nvmrc 与 CI setup-node 负责。
#
# 2026-12-23 已从 EOL 的 Node 20 升级到 Node 24（Krypton LTS）。
# node:24-slim 基于 Debian 12 (bookworm)，apt 安装的 postgresql-client 仍是 15，
# 与线上 PG15 数据目录及 pg_dump 主版本校验匹配。
# 升级记录见 docs/deploy-hardening.md「Node 运行时」。
FROM node:24-slim

# PostgreSQL 客户端来自 Debian 仓库（当前为 postgresql-client-15）。
#
# 为什么不在构建期换 PGDG 源装指定主版本：
#   签名密钥站点 postgresql.org 在国内网络常超时（实测 20s 无响应），
#   给镜像构建引入外部网络依赖会变成新的故障点。
#
# 改为运行期防护（见 scripts/backupDatabase.js 与 backup-cron.sh）：
#   备份前先比较 pg_dump 主版本与服务端主版本，不一致直接失败并给出明确提示，
#   绝不产出 0 字节"成功"备份。db 主版本与客户端不一致时，
#   应显式构建匹配版本或在 compose 中固定匹配镜像（见 docker-compose.override.yml）。
# redis-tools 提供 redis-cli：db-backup 的 Redis 备份脚本依赖 `redis-cli --rdb`。
RUN apt-get update && apt-get install -y --no-install-recommends \
        openssl curl postgresql-client redis-tools \
    && rm -rf /var/lib/apt/lists/* \
    && pg_dump --version \
    && redis-cli --version

WORKDIR /app

COPY package*.json ./

# npm ci + lockfile：可复现构建（勿改回 npm install）
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# /data/keys 供 entrypoint 持久化生成密钥；容器以非 root 的 node 用户运行
# /data/keys 供 entrypoint 持久化生成密钥;/database/backups 供 db-backup 服务写入
# (命名卷首次挂载继承镜像内目录属主,否则 root 属主的空卷使 node 用户无法写入)
RUN chmod +x /app/entrypoint.sh /app/scripts/*.sh && \
    mkdir -p /data/keys /app/logs /database/backups && \
    chown -R node:node /data /app /database

EXPOSE 8081

USER node

# 就绪语义（?ready=1）：DB/Redis 通且迁移已完成才算健康。
# 迁移未完成时容器保持 unhealthy，编排层不会把流量打进来。
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -f "http://localhost:8081/health?ready=1" || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
