# 部署与恢复加固（016 阶段三）

> 基线：`main` @ `01f12b2` + 阶段一/二提交 `e717a33`
> 执行日期：2026-11-13
> 范围：Node 运行时、候选镜像、pg_dump/PG 版本对齐、就绪探针、维护心跳、告警送达、联合恢复演练
> 授权边界：本地与隔离环境验证。未部署生产、未改动线上数据。

---

## 0. 结论摘要

| 项 | 状态 | 说明 |
|---|---|---|
| Node 运行时 | **已固定，但已 EOL（需升级）** | 20.20.2 是该线最后补丁（2026-03-24），此后无安全更新。CI/.nvmrc/engines 已统一 |
| 候选镜像可构建 | 通过 | `docker compose config` 校验通过；镜像层改动仅新增客户端与健康检查 |
| pg_dump 与 PG 对齐 | **已加防护** | 版本失配会被前置校验拦截，不再产出 0 字节“成功”备份 |
| PG 主版本声明 vs 现网 | **已纳入版本控制** | 现网数据目录是 PG15，compose 声明 pg16；override 钉版此前只是服务器本地未跟踪文件 |
| 就绪探针 | 已补 | `/health?ready=1` 校验迁移完成度，迁移未完成即 503 |
| 维护进程心跳 | 已补 | 每 60s 续期，各任务记录 last-success/failure；容器健康检查改为读心跳 |
| 告警实际送达 | 已验证 | 200 / HTTP 500 / 不可达三种情形均被正确记录并累计失败次数 |
| 联合恢复演练 | **通过** | PostgreSQL + Redis + 加密密钥，恢复后业务层可读 |
| 镜像回滚 | 已梳理 | 见 §6，含 PG 降级不可行的明确说明 |

---

## 1. Node 运行时

### 1.1 现状与事实

- Node 20（Iron）最后补丁 **20.20.2，2026-03-24**；此后该线不再有安全更新。
- 当前 LTS 线：**24（Krypton）**、**26（Lithium）**。
- 结论：生产运行时**已停止维护**，属于需要排期解决的安全债，不是风格问题。

### 1.2 本次已做（不改变运行时，只消除歧义）

| 位置 | 变更 |
|---|---|
| `.nvmrc` | 新增，钉 `20.20.2`（该线最后版本） |
| `.github/workflows/ci.yml` | `node-version: 20` → `20.20.2`，两处 |
| `backend/package.json`、`frontend/package.json` | 新增 `engines: { node: ">=20.0.0" }` |

> Dockerfile 仍用浮动 tag `node:20-slim`。实测 Docker Hub 不保留 EOL 线的精确补丁 tag（`node:20.20.2-slim` 不存在），写死会导致构建失败。精确版本控制交给 `.nvmrc` 与 CI。

> **2026-12-23 已执行升级**：`.nvmrc` → `24`，CI 两处 `node-version` → `24`，两个 `engines` → `>=24.0.0`，`backend/Dockerfile` 与 `frontend/Dockerfile` 构建阶段 → `node:24-slim`（实测为 Debian 12 bookworm，`postgresql-client` 15.20，与现网 PG15 及 `pg_dump` 主版本校验一致）。本地 Node 24 下后端 37 套 / 470 项单测、lint 0 errors，前端类型检查 / 8 项测试 / 构建通过。

### 1.3 Node 运行时升级步骤（Node 24）

升级必须与依赖引擎约束一起做——历史上 `vitest@5` / `jsdom@30` / `undici@8` 都要求 Node ≥22，前端曾因此降级。

1. 本地用 Node 24 跑全量：`cd backend && npm ci && npm run lint && npm test`
2. 前端：`cd frontend && npm ci && npx tsc --noEmit && npm test && npm run build`
3. 逐个修 `npm ci` 报 engines 冲突的依赖（优先升版本，不要用 `--force` 绕过）
4. 改 `.nvmrc`、CI 的 `node-version`、两个 `engines`、两个 Dockerfile 的 `FROM`
5. 在隔离环境跑全栈冷启动 + `scripts/smoke-security.mjs` + `scripts/pilot/run-demo.sh`
6. 观察一轮完整业务（心跳、WS、任务市场）后再上生产

---

## 2. PostgreSQL 主版本：一个必须知道的地雷

### 2.1 事实（实测）

| 项 | 值 |
|---|---|
| 现网数据目录 | `docker exec xclaw-db cat /var/lib/postgresql/data/PG_VERSION` → **15** |
| 现网运行镜像 | `pgvector/pgvector:0.8.6-pg15-bookworm` |
| 仓库 `docker-compose.yml` 声明 | `pgvector/pgvector:pg16` |
| 服务器 `docker-compose.override.yml` | 钉 `0.8.6-pg15-bookworm`（**未纳入 git**） |

### 2.2 风险

用 PG16 镜像启动 PG15 数据目录会被直接拒绝（已实测）：

```
FATAL:  database files are incompatible with server
```

也就是说：**override 文件一旦丢失**（换机、重装、`git clean`、只拷主 compose），
下一次 `docker compose up -d` 就会让 db 容器起不来，全站不可用。

### 2.3 本次修复

把 override **纳入仓库**：根目录新增 `docker-compose.override.yml`，钉 `pg15` 并写明升级步骤。

> 注意：该文件与主 compose 一起生效。若某环境确认已是 PG16 数据目录，应删除或调整此 override，
> 否则会反向失配（PG15 镜像启动 PG16 数据目录，同样拒绝）。

### 2.4 PG15 → PG16 升级步骤（未执行，需停机窗口）

```bash
# 1) 全量导出（用 PG15 客户端，与服务端同主版本）
docker compose exec -T db pg_dumpall -U postgres > /tmp/pg15-full.sql
# 2) 校验导出非空
test -s /tmp/pg15-full.sql && wc -l /tmp/pg15-full.sql

# 3) 停服务、保留旧卷（不要删）
docker compose stop backend maintenance
docker volume create xclaw_pgdata_pg15_backup
# 旧卷改名保留，用于回滚：直接保留原 postgres_data 不动，改用新卷启动

# 4) 新卷 + PG16 初始化
#    修改 override 为空或不使用，或显式指定 volume 为新卷后 up -d db
docker compose up -d db
# 5) 恢复
docker compose exec -T db psql -U postgres -d postgres < /tmp/pg15-full.sql
# 6) 校验：表数量 / 关键表行数 / 扩展版本
docker compose exec -T db psql -U postgres -d xclaw -c "\dt" | wc -l
docker compose exec -T db psql -U postgres -d xclaw -c "SELECT count(*) FROM nodes"
docker compose exec -T db psql -U postgres -d xclaw -c "SELECT extname, extversion FROM pg_extension"
# 7) 起 backend，跑 smoke
docker compose up -d backend maintenance
bash scripts/smoke-self-serve.sh && node scripts/smoke-security.mjs
# 8) 一切正常后再改主 compose 的 db 镜像标签与 override
```

**回滚**：只要旧卷未删，改回 pg15 镜像 + 旧卷即可完全回到升级前。**PG 不支持降级**，所以第 3 步的“保留旧卷”是唯一可靠回滚手段。

---

## 3. 备份链路

### 3.1 修复的三个缺陷

| 缺陷 | 后果 | 修复 |
|---|---|---|
| 镜像装 PG15 客户端，与声明的 PG16 失配 | `pg_dump` 直接中止，留下 **0 字节**文件；健康检查只看“文件存在”，备份明明失败却显示健康 | `backupDatabase.js` 前置比较客户端/服务端主版本；产物为 0 字节即失败并删除；写 `last-backup.json` |
| 备份健康检查判据太弱 | 同上，长期误报健康 | compose healthcheck 改读 `last-backup.json` 的 `ok`/`bytes`/时间 |
| **Redis 完全没有备份流程** | Agent API Key 只存 Redis（`apikey_hash:*`），PG 备份救不回来；Redis 丢失 = 所有 Agent 必须重新注册 | 新增 `scripts/backup-redis.sh`：`redis-cli --rdb` 网络拉取 + 同密钥 AES 加密 + 结果摘要；接入 `backup-loop.sh` |

另：备份失败后原实现只 `WARN` 然后睡满一整天。现改为缩短重试间隔（`BACKUP_RETRY_SECONDS`，默认 900s），并让容器保持 unhealthy。

### 3.2 为什么用 `redis-cli --rdb` 而不是拷 `/data/dump.rdb`

备份进程是独立容器，看不到 redis 容器的文件系统；挂共享卷又要求两边路径一致，部署稍差就静默失效。`--rdb` 通过网络流式传输，由 Redis 自身保证快照一致性。

### 3.3 验收记录（隔离环境实测）

| 场景 | 结果 |
|---|---|
| PG15 客户端 → PG16 服务端 | 拒绝并给出明确提示，**不产出文件**，`ok:false` |
| 不存在的服务端（连接拒绝） | 失败、无产物、`ok:false` |
| 匹配主版本 | 成功，产物 93KB 非空，`ok:true` |
| Redis 备份 | 304 bytes / 2 keys，`ok:true`，含 RDB 魔数校验 |
| 备份失败识别 | `backup-loop.sh` 返回非零、缩短重试 |

---

## 4. 就绪探针与维护心跳

### 4.1 就绪探针

`GET /health` 原有语义保留（DB/Redis 连通），新增：

- `ready`：DB/Redis 通 **且** 迁移全部应用
- `migrations`：`applied` / `expected` / `pending_count` / `pending_sample`
- `GET /health?ready=1`：仅就绪时 200，供编排层判定“能否接流量”
- Dockerfile `HEALTHCHECK` 改用 `?ready=1`，`start-period` 30s→60s（迁移需要时间）

**为什么需要**：原实现迁移没跑完也返回 200。服务能应答但表结构缺列，真实请求才失败——部署流水线会把坏实例当健康实例接流量。

### 4.2 维护进程心跳

原实现**完全不上报状态**，且 compose 健康检查是 `process.exit(0)`——永远健康。进程活着但任务全卡死，从外部看不出来。

新增（`workers/maintenanceWorker.js`）：

- `xclaw:maintenance:heartbeat`：每 60s 续期，含 instance / startedAt / intervals
- `xclaw:maintenance:task:<task>`：每个任务最近一次 `ok` / `durationMs` / `error` / `at`
- `GET /v1/admin/maintenance/status`（管理员）：读心跳与各任务状态，`heartbeat_stale` 在 >5 分钟未续期时为 true
- compose 健康检查改读心跳 + `verification` 任务最近成功

### 4.3 验收记录

| 项 | 结果 |
|---|---|
| 迁移前 `/health`（全新库） | `ready:false`，0/17 |
| 迁移后 | `ready:true`，17/17 |
| 心跳写入 | 真实 Redis 可读，含 intervals |
| 各任务状态 | reputation/decay/verification/reconcile 均 `ok:true` + 耗时 |
| worker 停止后 | 心跳停止续期（38s 后仍未更新），5 分钟后判 stale |

> **实现过程中抓到并修掉一个 bug**：`getMigrationStatus` 的 pending 比对用带 `.sql` 的文件名
> 去匹配不带后缀的 `schema_migrations.name`，导致 pending 恒等于全部、探针**永久误报未就绪**。
> 单元测试（`deployReadiness.test.js`）与真实 PG 复验共同确认修复。

> 顺带发现：`runMigrations()` **不能独立运行**，依赖 `initDatabase()` 先建基线表（否则 `relation "nodes" does not exist`）。
> 恢复演练若只跑 `npm run migrate` 会失败，必须按服务真实启动顺序。

---

## 4.4 维护容器检查顺序问题（部署注意）

`maintenance` 的健康检查依赖 `verification` 任务已成功一次。首次启动时该任务由 `main()` 在
`initPostgres/initRedis` 之后立即执行，`start_period: 180s` 留足余量。若把 `start_period` 调小，
可能出现「任务已跑完但健康检查先判失败」的假阴性。

---

## 5. 告警送达

### 5.1 修复的缺陷

原实现 `safeFetch` 后只 `catch → logger.warn`：

- **不检查响应状态码**：企业微信/钉钉返回 400/500 也算“已发送”
- 失败不落任何状态：外部无法判断“告警通道是否真的通”

### 5.2 改动

- 非 2xx 视为失败
- 成功/失败都写 `xclaw:alerts:delivery`：`ok` / `status` / `error` / `duration_ms` / `consecutive_failures` / 规则名
- 连续失败累加，成功归零
- `POST /v1/admin/alerts/test`（管理员）：**真发一条测试告警**并返回送达结果，用于部署验收
- `GET /v1/admin/alerts/delivery`（管理员）：值班面板读取，`consecutive_failures >= 3` 判 `degraded`
- 新增 `ALERT_WEBHOOK_ALLOW_PRIVATE`：告警接收端在企业内网时显式开启（与 `mcp_servers.allow_private` 同模式，默认不放开 SSRF 防护）

### 5.3 验收记录（本地接收器实测）

| 场景 | 记录结果 |
|---|---|
| 200 接收器 | `ok:true`，`status:200`，`consecutive_failures:0` |
| 500 接收器 | `ok:false`，`status:500`，`consecutive_failures:1` |
| 不可达地址 | `ok:false`，`error:"fetch failed"`，`consecutive_failures:2` |

部署验收时应用 `POST /v1/admin/alerts/test` 对真实通道做一次实证，而不是等故障时才发现通道不通。

---

## 6. 镜像回滚

| 对象 | 回滚手段 | 注意 |
|---|---|---|
| backend / maintenance | `docker compose up -d --build` 前打 tag，回滚 `docker tag` 旧镜像 + `up -d` | 迁移是**前滚**的：016/017 为加列，旧代码可容忍；若未来有破坏性迁移需配套 down 脚本 |
| frontend | 同上（nginx 静态资源，无状态） | — |
| db | **只能回滚到升级前的镜像 + 原数据卷** | PG 不支持降级。升级前必须保留旧卷 |
| 配置 | `.env` 与 compose 变更前先备份 | `docker-compose.override.yml` 现在入库，回滚随代码 |

**结论**：应用层可自由回滚；数据库层回滚的唯一保障是“升级前保留旧卷”，因此 §2.4 第 3 步不可省略。

---

## 7. 联合恢复演练（隔离环境实测通过）

### 7.1 演练内容

三个组件一起恢复，验证**业务可用**而不只是“数据在”。

| 步骤 | 结果 |
|---|---|
| 源库写入基线数据（1 node / 1 gateway client / budget 12.5 / 17 迁移 / pgvector 0.8.7） | 完成 |
| `pg_dump -F c` → AES-256-CBC 加密 → 删除明文 | 92KB → 92KB |
| 全新 PG16 实例 + 解密 + `pg_restore` | **exit 0** |
| 数据比对 | nodes 1 / clients 1 / budget 12.5 / migrations 17 / pgvector 0.8.7 —— **与基线完全一致** |
| 业务层验证 | `gatewayService.listClients` 从恢复库读到 `budget_used: 12.5`；016 三列存在；017 列宽 69 |
| Redis：`--rdb` 备份 → 加密 → 解密 → 全新实例加载 | `apikey_hash` 与心跳完整恢复（2 键） |
| 密钥：同 `ENCRYPTION_KEY` 解密旧密文 | 成功；错误 AAD（跨 Agent）被拒；错误密钥被拒 |

### 7.2 恢复耗时参考

本地隔离环境：PG dump+加密 < 5s（92KB）、restore < 3s、Redis 备份 < 5s。生产数据量（~9MB 加密后）应按比例估算，并**在真实灾备机实测一次**记录到运维日志。

### 7.3 恢复顺序（生产用）

1. 恢复 `backend_keys` 卷（`ENCRYPTION_KEY` / `JWT_SECRET`）——否则加密数据不可解
2. 恢复 PostgreSQL（`pg_restore`），确认迁移表 17 行
3. 恢复 Redis（RDB → `/data/dump.rdb` → 启动加载 AOF/RDB）
4. 起 backend，等 `/health?ready=1` 返回 200
5. 验证：Agent 认证（`apikey_hash` 恢复）、加密消息读取、关键记录抽查、`/v1/admin/maintenance/status`

---

## 8. 复跑命令

```bash
# 就绪与迁移状态（隔离环境）
docker run -d --name pg3v -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=xclaw -p 55931:5432 pgvector/pgvector:pg16
cd backend && DATABASE_URL='postgres://postgres:pw@127.0.0.1:55931/xclaw' node scripts/migrate.js
curl -s 'http://127.0.0.1:8081/health?ready=1' | jq '{ready, migrations}'

# 备份版本防护（客户端低于服务端应拒绝）
cd backend && DATABASE_URL='postgres://postgres:pw@127.0.0.1:55931/xclaw' BACKUP_DIR=/tmp/bk node scripts/backupDatabase.js
cat /tmp/bk/last-backup.json

# Redis 备份
REDIS_HOST=127.0.0.1 REDIS_PORT=6379 REDIS_PASSWORD=pw BACKUP_DIR=/tmp/bk \
  BACKUP_ENCRYPTION_KEY=drill bash backend/scripts/backup-redis.sh

# 告警通道实证（生产验收时执行）
curl -X POST http://127.0.0.1:8081/v1/admin/alerts/test -H "Authorization: $ADMIN_API_KEY" -d '{}'
curl http://127.0.0.1:8081/v1/admin/alerts/delivery -H "Authorization: $ADMIN_API_KEY"

# 维护进程状态
curl http://127.0.0.1:8081/v1/admin/maintenance/status -H "Authorization: $ADMIN_API_KEY"
```

---

## 9. 仍未完成 / 需外部环境

| 项 | 原因 |
|---|---|
| Node 24 升级 | 需与依赖引擎一起改，建议独立变更 + 完整回归 |
| PG15 → PG16 升级 | 需停机窗口，按 §2.4 执行 |
| 生产灾备机实测恢复耗时 | 需真实异地环境 |
| 告警通道对接真实接收端 | 需企业微信/钉钉/PagerDuty 的实际 URL |
| 镜像回滚实操 | 需候选镜像先入库（tag/registry） |
