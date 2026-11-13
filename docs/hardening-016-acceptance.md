# 生产加固 016 — 阶段一（权限边界）+ 阶段二（审批/预算/恢复）验收记录

> 基线：`main` @ `01f12b2`　执行日期：2026-11-13
> 范围：仅阶段一、二（阶段三部署、阶段四/五验收不在本次）
> 授权边界：本地代码/迁移/回归测试/隔离环境验证。未推送、未部署生产、未接真实客户系统、无链上交易。

---

## 0. 结论摘要

| 阶段 | 结论 | 依据 |
|---|---|---|
| 阶段一 权限边界 | **本地通过** | 36 项 HTTP 权限矩阵测试 |
| 阶段二 审批/预算/恢复 | **本地通过** | PostgreSQL 16 上执行实际迁移、Gateway 服务与本地 MCP 请求 |
| 客户试点 Go/No-Go | **有条件 Go** | 代码门禁已过；缺真实工单系统与客户审批身份联调 |
| 真实资金 Go/No-Go | **No-Go** | 赠送额度转化、广播幂等、链上对账未验收（阶段五未执行） |

本轮复跑：后端 **404 项 / 20 套**（含 36 项 HTTP 权限矩阵）、模拟 AutoLoop 端到端 **48 项**、真实 PostgreSQL 回归和前端 **8 项**通过。前端构建成功。真实 PostgreSQL 回归已加入 CI 配置。

### 0.1 本轮新增修复（复验时发现）

| 缺陷 | 根因 | 修复 |
|---|---|---|
| **审批无法写入** | 014 的 `params_hash VARCHAR(64)` 容不下 016 的 `hmac:` 前缀（69 字符） | 017 迁移扩容到 `VARCHAR(69)`；`.down.sql` 保留列宽与已写入 HMAC，避免降级时截断数据 |
| **恢复扫描无法执行** | SQL 参数类型错误 | 改用 `make_interval(secs => $1)`；审批发起的调用从**领取时刻**起算，避免排队久的工单被误判 |
| **审批参数读写不一致** | 加密 AAD 用审批 ID、解密用调用 ID | 加解密统一用**关联调用 ID** 作 AAD；审批列表与决定响应经 `publicApproval` 移除 `params_encrypted` |
| **参数绑定可被 `__proto__` 绕过** | `canonicalize` / `redactParams` 用普通对象累加，`acc["__proto__"]` 是原型赋值而非自有属性，该键被静默丢弃 | 改用 `Object.create(null)` 无原型容器，特殊键名如实保留。此前 `{"api_key":"x","__proto__":{...}}` 与 `{"api_key":"x"}` 哈希相同，可在已批准参数里夹带任意载荷 |
| **试点开关未约束后台 worker** | `pilotSyncService.start()` 不检查 `PILOT_TICKET_ENABLED`，关闭后仍每 5s 轮询 AutoLoop 并写试点表 | `start()` / `syncNow()` 按开关门控；关闭时只保留与试点无关的 Gateway 恢复扫描 |

审批参数、迁移和恢复扫描在隔离 PostgreSQL 上复验。后台开关由定时器回归验证。

---

## 1. 公网实例只读核对（先于改码）

生产部署 `xclaw.network` 停在 `4d1c7b2`（试点提交 `01f12b2` 未部署），因此本次发现的权限缺陷在线上**尚未暴露可利用面**，无需紧急性线上止血。

| 核对项 | 实测 | 判断 |
|---|---|---|
| `GET /api/v1/mcp/servers`、`gateway/clients`、`gateway/policies` | 未认证全部 **401** | 旧 MCP 面无匿名入口 |
| `GET /api/v1/pilot/tickets`、`payment/withdrawals` | **404**（该版本无此路由） | 试点与提现路由未上线 |
| `gateway_clients` / `gateway_policies` / `gateway_calls` | **0 / 0 / 0** | 自助策略面无人使用，无存量提权配置 |
| `mcp_servers` 表 | **不存在** | 无已注册 MCP，无私网 SSRF 面、无凭据回显风险 |
| 提现相关表 | **不存在** | 从未有提现请求 |
| `.env` 中 `WITHDRAWAL_EXECUTOR_URL` | **已配置**（非 dry-run） | 提现派发/确认均需 admin（`verifyApiKey`+`requireAdmin`），未见自助触发面 |
| `GATEWAY_DEFAULT_ACTION` | **未设置**（代码默认 `allow`） | **建议项**：生产应显式设为 `deny` |

**线上可选的预防性动作（本次未执行，需负责人授权）**：在服务器 `.env` 增加 `GATEWAY_DEFAULT_ACTION=deny`。不改变现有行为（无策略命中时 audit 掉所有 Gateway 调用），但能防未来误建宽泛策略。

---

## 2. 已修复缺陷（复现 → 修复 → 证据）

### 2.1 P1-1 普通 Agent 用自助策略绕过管理员审批

**复现**：`selectPolicy` 打分制给 client 专属策略 +4、server +2、精确工具名 +2；管理员全局 `approve`（score 0）永远排在 client `allow`（score 4+）之后，于是 `allow` 胜出，**审批被完全跳过**。

**修复**：管理员全局策略和管理员为指定调用方配置的 `deny` / `approve` 优先于客户端 `allow`。调用方不能删除管理员策略。管理员策略产生的审批记录 `required_by='admin'`，执行时还要满足当前管理员策略。

**证据**：真实 HTTP 演示覆盖普通 Agent 创建自助策略、通过 Gateway Key 发起调用、禁止自批和禁止删除管理员定向策略。真实 PostgreSQL 覆盖管理员收紧策略后旧审批无法执行。

### 2.2 P1-2 旧 MCP 直调面绕过 Gateway

**复现**：`/v1/mcp/servers/:id/invoke` 仅 `verifyApiKey`——任何持有平台系统 Key 的调用方可直调下游工具，**完全绕过策略、预算、审批与审计**。`register` 同权限，可注册内网 endpoint 并置 `allow_private: true`。

**修复**（`mcpRoutes.js`）：`register` / `unregister` / `invoke` / `health` / `logs` 收敛为 `verifyApiKey + requireAdmin`。读接口保留平台 Key，但响应已脱敏。管理员保留运维诊断能力。

**证据**：`authorizationMatrix.test.js` 5 项 + 真实栈验证（平台 Key → 403，admin → 200）。

### 2.3 P1-3 下游凭据回显

**复现**：`registerMCPServer` / `getMCPServer` / `listMCPServers` / `discoverMCPServers` 全部 `SELECT *` 直接返回，`auth_config`（含 `token` / `api_key` / `password` 明文）随响应回显给任何平台 Key 持有者。

**修复**：新增 `mcpService.sanitizeServer`，统一剥离 `auth_config`，只留 `has_auth_config` 布尔；`getMCPInvocationLogs` 增加读侧二次脱敏（兜底 014 之前的历史明文行）。

**证据**：`mcpService.test.js` 新增 4 项（含"register 响应不含 plaintext-key"）。

### 2.4 P1-4 工单越权读取与代答

**复现**：`/v1/pilot/*` 全部用 `verifyApiKeyOrAgent`——任何已登录 Agent 可列出**全部客户工单**、读任一工单完整追溯（含审批与写入参数）、代答任一工单；且代答的 `by` 取自**请求体**，可冒名。

**修复**（`pilotRoutes.js`）：
- 管理面（列表/详情/代答/同步/配置）→ `verifyApiKey + requireAdmin`。
- 代答审计身份改为 `auditActorOf(req)`（服务端认证主体），忽略请求体 `by`。
- 新增 `PILOT_TICKET_ENABLED` **默认关闭**（未开启时含 webhook 在内全部 503）。
- webhook 保持原地 burn：HMAC + 常时比较 + 缺密钥 fail-closed。

**证据**：`authorizationMatrix.test.js` 8 项 + 真实栈（admin 200 / 平台 Key 403 / 匿名 503）。

### 2.5 P2-1 审批绑定不完整（可替换秘密值）

**复现**：014 的 `params_hash` 是**脱敏后**参数的裸 SHA-256。`redactParams` 把 `token`、`api_key` 等键替换为 `[REDACTED]`，因此**批准后把秘密值换成任意值，哈希不变**——审批者看到的与实际执行的不是同一份参数。且 `expires_at` / `params_hash` 为 NULL 的历史行完全跳过校验。

**修复**：
- 绑定升级为 `hmac:<hex>` = HMAC-SHA256(完整规范化参数)，密钥由 `ENCRYPTION_KEY` 派生。秘密值参与绑定，库中哈希也失去暴力破解价值。
- 缺有效期或有效 HMAC 绑定的审批在执行侧与批准侧都拒绝，置 `expired` 并标记调用 `denied`，要求重新发起。
- 017 将 `params_hash` 从 64 字符扩至 69，兼容已应用 016 的环境。回滚保留列宽和已写入的 HMAC。
- 完整参数加密存 `params_encrypted`（AES-256-GCM，AAD 使用关联调用 ID）。受控重驱动可解密，审批列表与审批决定响应移除该字段。

**证据**：`gatewayGovernanceHardening.test.js` 5 项（含"替换 api_key 被拒"）。

### 2.6 P2-2 并发扣费与预算泄漏

**复现**（两处）：
1. **审批路径**：预算预扣发生在审批原子领取**之前**。12 路并发同一 `approval_id` 时，11 路领取失败但**预算已扣且不退**——直接造成预算泄漏。
2. **直通路径**：先 `SELECT` 查幂等键、再 `INSERT`。并发同 key 时全部查空，全部插入 → 唯一索引报错，且失败路径的预算退款与插入不配套。

**修复**：重排为「占位/领取 → 预算」。
- 审批路径：先 `approved → executing` 原子领取（`AND status='approved' AND expires_at > NOW()`），**领取成功后才预扣**；预算不足则退回 `approved` 并置调用 denied。
- 直通路径：先 `INSERT ... ON CONFLICT DO NOTHING` 占位，再预扣；占位败者回读已有行返回（缓存/在途/需核查），预算不重复扣也不泄漏。
- 顺带修掉一处**只会在真实 PG 暴露**的缺陷：`uq_gateway_calls_idempotency` 是**部分唯一索引**（`WHERE idempotency_key IS NOT NULL`），`ON CONFLICT` 必须重复同一谓词，否则 PostgreSQL 直接报 `no unique or exclusion constraint matching`。单测 mock 不会暴露，是端到端验证抓到的。

**证据**：真实 PostgreSQL 上用产品服务发起 12 路并发，同一审批或幂等键都只调用一次本地 MCP、扣费一次，并验证超出预算时拒绝执行。

### 2.7 P2-3 中断后盲目重放

**复现**：`invokeMCPServer` 把超时/连接异常与明确业务失败一视同仁。若下游已写入但响应丢丢，Gateway 记 `error` 并**退回预算、释放审批**，调用方重试就会造成**第二次下游变更**。

**修复**：
- `invokeMCPServer` 返回 `definitive` 标志：拿到可解析响应（成功或明确错误）→ `definitive: true`；超时/连接异常/响应不可解析/内部异常 → `definitive: false`。
- 非 definitive → 调用置 `needs_review`、审批置 `review`、**预算保留**（下游可能已变更），发 `gateway.call.needs_review` 事件，**不重放**。
- 新增 `recoverStaleCalls`：超时 `running` → `needs_review`，超时 `executing` → `review`；启动即扫 + 默认 60s 巡检（`pilotSyncService` 调度，与试点开关无关）。
- 同幂等键遇到 `needs_review` 直接拒绝重放。
- 工单侧补偿：写入已成功但完成事件丢失 → 补一次受控回读收敛验收，不重放写入。

**证据**：真实 PostgreSQL 执行产品的恢复扫描，确认超时记录转入人工核查、预算保留、刚领取的审批调用不会因为排队时间长而被误判。定时器回归覆盖试点关闭时的启动扫描、周期扫描与停止。

### 2.8 真实资金入口默认关闭

新增 `REAL_FUNDS_ENABLED`（默认 `false`）：`/v1/billing/node/:id/withdraw`、`/v1/payment/deposit`、`/v1/payment/withdraw` 返回 503。派发与确认本就 admin-only，未变。

**证据**：实际 Express API 上新增 15 项测试，覆盖三个入口的开关、身份及账户归属。测试隔离数据访问。

---

## 3. 部署与配置补齐

| 项 | 变更 |
|---|---|
| `docker-compose.yml` | 补透传 016 全部开关（`REAL_FUNDS_ENABLED`、`PILOT_TICKET_*`、`GATEWAY_*`、`AUTOLOOP_*`）。**修复** `BACKUP_ENCRYPTION_KEY` 的 `:?` 强制插值——它导致未启用 backup profile 的部署也无法解析整个 compose（阶段三已记录）。 |
| `backup-loop.sh` | 改由脚本自身 fail-closed 校验密钥：启用备份但密钥为空时立即 exit 1，绝不用空密钥加密。 |
| `.env.example` | 模板设置 `GATEWAY_DEFAULT_ACTION=deny`，未配置时沿用 `allow`。工单接口与后台同步默认关闭，`PILOT_SYNC_INTERVAL_MS` 已补说明并透传。 |
| 迁移 | 016 增加 `required_by`、`policy_id` 和 `params_encrypted`，017 扩大 HMAC 字段宽度。 |

**迁移验证**（独立 PostgreSQL 容器）：存量行回填 `required_by='owner'`，重复执行幂等。回滚后 HMAC 值保留，重新应用成功。016 回滚会移除 `params_encrypted` 等三列。

---

## 4. 此前的全栈冷启动验证

| 检查 | 结果 |
|---|---|
| 候选镜像构建 | 成功 |
| 全栈冷启动（backend + db + redis） | 成功，5 容器 healthy |
| 迁移 001–016 全部应用 | 成功（日志逐条确认） |
| 就绪探针 | `/health` → `{"status":"ok","services":{"database":"up","redis":"up"}}` |
| 默认关闭开关（真实栈） | pilot 503 / withdraw 503 / 平台 Key 打 MCP 403 / 匿名 gateway 401 |
| 开启试点后（真实栈） | admin 200 / 平台 Key 403 / 不存在工单 404 |

此前前端测试 8 项通过、构建成功。本轮新增的 017 和 Gateway 服务修复已通过隔离 PostgreSQL 回归。

**未做（阶段三范围）**：异地恢复演练、PG/Redis/密钥恢复验证、告警外发实测、镜像回滚演练、`pg_dump` 版本对齐。

---

## 5. Go / No-Go

### 客户试点：**有条件 Go**

已具备：
- 普通 Agent 无法扩大自身权限（策略单调 + 审批归属）
- 受保护工具只能经 Gateway（旧 MCP 面 admin-only）
- 跨工单读取与代答被拒，代答身份取服务端主体
- 试点与真实资金入口默认关闭，需显式开启
- 并发重放不产生二次下游变更或二次扣费
- 中断后进入可观测人工核查，不盲目重放

仍需外部环境：
1. 真实工单系统（替换模拟中台）联调
2. 客户审批身份接入与角色映射
3. 真实 AutoLoop 在试点开关开启下端到端回归
4. 若沿用 014 时期创建的审批，**必须重新发起**（旧格式会被强制拒绝）

### 真实资金：**No-Go**

阶段五未执行。待修项保持原状：赠送额度经放款/退款/仲裁转为可提现余额、提现回调被通用路由截获、执行器与服务端签名格式统一、广播幂等与链上对账。测试网端到端验收完成前不应开启 `REAL_FUNDS_ENABLED`。

---

## 6. 复跑命令

```bash
cd backend
npm run test:unit -- --runInBand

# HTTP 权限矩阵（自包含，无需外部服务）
npm test -- --runInBand __tests__/integration/authorizationMatrix.test.js

# 在 backend 目录下运行。脚本创建并清理独立 schema。
docker run -d --rm --name xclaw-016-verify-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=xclaw_verify_016 -p 127.0.0.1:55917:5432 postgres:16-alpine
DATABASE_URL='postgresql://postgres:pw@127.0.0.1:55917/xclaw_verify_016' node scripts/verify-016-atomic.mjs
docker stop xclaw-016-verify-pg
```

脚本只接受本机一次性验证库，例如 `xclaw_verify_016`。

---

## 7. 需要负责人决定的事项

1. **生产是否设 `GATEWAY_DEFAULT_ACTION=deny`**（本次只读核对，未改线上）
2. 试点开启时是否需要额外的工单级 ACL（当前是"管理员全可见"）
3. 014 时期是否已存在线上审批记录需清理（本次核对为 0 条，无影响）
4. 阶段三（部署/恢复）与阶段五（真实资金）的排期
