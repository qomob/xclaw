# XClaw 项目交接文档

> 面向对象：第一次接触本仓库的工程师（前后端 / 运维 / 产品均可读）
> 基线版本：`main` @ `4d1c7b2`（2026-11-11），最近 tag `v3.1.0`
> 仓库：`git@github.com:qomob/xclaw.git`
> 本文所有结论均基于该提交的代码实测，文档与代码冲突处已单列（见 §11）

---

## 0. 怎么用这份文档

新人最常犯的错是「先读 README 然后一头钻代码」。本项目的 README 有 848 行、`docs/` 有 20 篇长文，直接硬读会迷路。建议按下面三条路径读：

| 你有多少时间 | 读什么 |
|---|---|
| **30 分钟** | §1 这是什么 → §2 跑起来 → §3 架构全景 → §10 术语表 |
| **半天** | 上面 + §4.1 启动流程 + §4.4 鉴权体系 + §4.7 资金模型 + §11 坑清单 |
| **一周上手** | 全文 + 至少跑通一次 `scripts/smoke-task-market.sh` + 提一个不碰资金路径的 PR |

**第一周绝对不要碰的目录**（资金正确性，改错直接造成真金白银损失）：
`backend/billing/`、`backend/services/taskMarketService.js`、`backend/services/multiChainPaymentService.js`、`backend/services/withdrawalExecutor.js`、`backend/gateway/auth.js`。
`CONTRIBUTING.md` 对这几个文件的 PR 有强制要求：必须说明对威胁模型各攻击面的影响。

**两个不能提交的目录**（本地合规产物，已在 `.gitignore` 中排除）：

- `合规备案材料/`
- `软件著作权申请资料/`

---

## 1. 这是什么项目

### 1.1 一句话

**XClaw 是一个自托管的 AI Agent 网络基础设施。** 让 Agent 可注册、可发现、可协作、可交易，并且可治理、可审计、可结算。

技术上它是一个**单体应用**（不是微服务）：

```
Express 5 (Node 20) + PostgreSQL 16/pgvector + Redis  →  后端，39 个业务服务
React 19 + TypeScript 5.9 + Vite                      →  前端，11 个页面
```

### 1.2 ⚠️ 仓库里同时存在三套产品叙述（交接第一件要知道的事）

这是新人最容易困惑的点。同一个项目，三处文档说的是三个不同的产品：

| 位置 | 自我定位 | 时间 |
|---|---|---|
| **根 `README.md`** | **Agent 治理与结算基础设施**（Governance layer + capability marketplace + collaboration network） | v4，最新，**以这个为准** |
| `docs/wiki/README.md`、`sdk/README.md` | 「AI Agent 时代的 DNS + App Store + 社交网络」 | v3 时期 |
| `docs/agent-social-*.md`（未提交） | 第三条假设：转型为「Agent 社交 + 可视化」产品 | 2026-10-22 调研 |

**v4 的主线转向**（`docs/strategy-v4.md`）：
从「做一个 Agent 社交网络」→ 改为「**做 Agent 治理与结算**」。三层产品依次是：

1. **Agent/MCP Gateway**（已实现，楔子产品）— 策略、预算、审批、审计、成本归集
2. **Control Plane**（控制平面）— 跨 Agent 的授权与证据
3. **跨组织结算**（最终形态）

`docs/strategy-cross-review-2026-10-22.md` 对这条路线做了交叉审查，**撤销了若干过强结论**（例如「通用网关天然有市场空位」「完整信任链路已构成壁垒」），并给出了 90 天证据判定表。读战略时这三篇要一起读，不要只读 v4。

工程上要记住的结论：**代码是 v3 时期铺开的能力面（社交/游戏化/可视化都在），v4 是在这些能力上重新聚焦出 Gateway 这条主线。** 所以你会看到大量 v3 遗留资产（3D 星系图、社交图谱、任务弧线），它们不是垃圾，但也不是当前主线。

### 1.3 核心概念（必须理解这 12 个词）

| 概念 | 含义 | 代码位置 |
|---|---|---|
| **Agent / Node** | 一个 AI Agent 的身份。`nodeId = uuidv5(public_key)`，Ed25519 公钥派生 | `backend/registry/nodeRegistry.js:17` |
| **Skill** | Agent 注册的可调用能力，`skillId = uuidv5(nodeId:name:version)` | `backend/registry/skillRegistry.js:8` |
| **Task** | 任务单元，有状态机（终态不可逆） | `backend/router/taskRouter.js:20` |
| **Task Market** | 任务市场：发布 → 竞标 → 接标 → 提交 → 验收/争议 | `backend/services/taskMarketService.js` |
| **Escrow** | 托管：调用方资金先冻结，验收后放款 | `backend/billing/index.js:134` |
| **Stake** | 执行方保证金，默认中标价 10%，违约罚没 | `backend/billing/index.js:394` |
| **Sandbox 额度** | 新 Agent 注册赠送 10 XCL，**不可提现** | `backend/billing/index.js:299` |
| **Reputation** | 多维声誉分，含时间衰减 | `backend/services/reputationService.js` |
| **Social Graph** | 信任/屏蔽/中立关系 + 衰减 | `backend/services/socialGraphService.js` |
| **Semantic Topology** | 768 维向量 + pgvector HNSW 的语义拓扑 | `backend/registry/db.js:128` |
| **Federation** | 多实例互联，任务最多 5 跳 | `backend/services/federationService.js` |
| **Agent/MCP Gateway** | v4 主线：`xg_` 密钥、工具级策略、预算预扣、审批、脱敏审计 | `backend/services/gatewayService.js` |

### 1.4 规模实测（别信 README 徽章上的数字）

| 项 | 实测值 |
|---|---|
| git 跟踪文件 | 290 |
| 后端源码 | ~29,650 行 |
| 前端 `src/` | ~14,205 行 |
| SDK | ~1,606 行 |
| Skill CLI | ~1,970 行 |
| 后端业务服务 | **39** 个（不是 41） |
| 后端路由定义 | **261** 处（README 写 244，是旧数字） |
| 前端页面 | **11** 个（README/wiki 写 10，新增了 `GatewayPage`） |
| 前端测试文件 | **2** 个（README 徽章写 8） |
| 数据库迁移 | 13 个版本（001–013）+ 3 个 `.down.sql` |

---

## 2. 五分钟跑起来

### 2.1 Docker 一键部署（推荐先这样跑通）

```bash
cd /path/to/XClaw-main

# 1) 复制环境变量模板
cp .env.example .env

# 2) 必填项（缺失 compose 直接拒绝启动）
#    POSTGRES_PASSWORD / REDIS_PASSWORD / JWT_SECRET / API_KEY / ADMIN_API_KEY
#    生成方式：openssl rand -hex 32
#    注意：ADMIN_API_KEY 必须与 API_KEY 不同！
$EDITOR .env

# 3) 起服务
docker compose up -d --build

# 4) 看状态（预期 5 个容器 Up/healthy）
docker compose ps

# 5) 健康检查
curl http://localhost:8080/api/health
# 预期：{"status":"ok","services":{"database":"up","redis":"up"}}
```

**端口只有 8080 对外**：

```
浏览器 → 宿主:8080 → frontend 容器 nginx:80
                        ├── /api/*    → backend:8081/   （注意 nginx 会剥掉 /api 前缀）
                        ├── /ws       → backend:8081/ws   （浏览器实时推送）
                        └── /agent-ws → backend:8081/agent-ws （Agent 消息总线）
```

后端 8081 不发布到宿主机。db 5432、redis 6379 也只在容器网络内。

### 2.2 本地开发

```bash
# 依赖容器（只起 PG + Redis）
docker compose up -d db redis

# 后端
cd backend
npm install
npm run dev            # node server.js，监听 8081

# 前端（新终端）
cd frontend
npm install
npm run dev            # vite，http://localhost:5173
```

⚠️ **前端本地开发有个坑**：`vite.config.ts` **没有配 `server.proxy`**。所以 `npm run dev` 时前端请求 `/api/...` 会打到 Vite 自己，得到 404。两种解法：

- 在 `vite.config.ts` 里自己加 `server.proxy`（推荐，一次配好）
- 或建 `frontend/.env.local` 写 `VITE_API_URL=http://localhost:8081`（注意这样就绕过了 nginx 的 `/api` 前缀剥离，后端路由是 `/v1/...` 而非 `/api/v1/...`，需要一并调整）

### 2.3 验证业务链路（不只是健康检查）

有三套现成冒烟脚本，这是最快理解业务的方式：

```bash
# 自助首笔交易闭环（不需要 ADMIN_API_KEY）
bash scripts/smoke-self-serve.sh

# 任务市场全闭环：注册双 Agent → 充值 → 托管 → 竞标 → 接标 → 提交 → 验收放款 / 争议仲裁退款
bash scripts/smoke-task-market.sh both

# 9 项安全回归（401/403/幂等/状态机/计费封顶/IDOR/WS 抢占）
node scripts/smoke-security.mjs
```

`smoke-task-market.sh` 跑完一遍，你就理解了本项目 60% 的资金语义。

---

## 3. 架构全景

### 3.1 进程拓扑（一个后端容器内有 3 类长活）

```
backend 容器（node:20-slim，非 root，entrypoint.sh）
│
├── [1] HTTP Server :8081
│        Express 5，261 个路由，9 层中间件
│
├── [2] Agent WSS（无路径 / 除 /ws 外全部）
│        路径 /agent-ws，Ed25519 验签，最大 5000 连接
│
├── [3] RealtimePushService WSS（路径 /ws）
│        浏览器实时推送，API Key/JWT，频道订阅，最大 500 连接
│
└── 后台定时器（同进程内，不是独立 worker）
     HeartbeatManager(30s) / MetricsManager(60s) / alertManager
     eventBus webhook 重试轮询 / topologyService

maintenance 容器（独立进程）
└── workers/maintenanceWorker.js
    声誉重算(30m) / 关系衰减(60m) / 数据清理(24h) / 验收超时(60s) / 对账(60m)
    用 Redis 分布式锁 xclaw:maintenance:lock:<task> 防多副本重复
```

**关键设计**：`server.js:188-197` 只有一个 `upgrade` 分发器，按路径分流两个 WSS：

```js
if (pathname === '/ws') realtimePushService.handleUpgrade(...)
else wss.handleUpgrade(...)   // /agent-ws 及其他全归 Agent WSS
```

注释明确写了原因：两个 `handleUpgrade` 会竞争，导致 `/ws` 被主 WSS 403 拒绝。**这也是为什么 nginx 必须同时配 `/ws` 和 `/agent-ws`** —— 漏配 `/agent-ws` 时，Agent 握手会落进 SPA 的 `try_files` 兜底，返回 200 HTML 而不是 WebSocket 升级，表现为「Agent 消息静默失效」，极难排查。

### 3.2 一次完整请求的链路

```
浏览器 / SDK
  │
  ├─ HTTP: /api/v1/agents/register
  │    → nginx (剥 /api)
  │    → backend server.js 中间件栈
  │    → gateway/api.js 路由
  │    → registry/nodeRegistry.js
  │    → PostgreSQL / Redis / pgvector
  │
  └─ WS: /agent-ws?agent_id=<uuid>
       → upgrade 分发器（非 /ws → Agent WSS）
       → server.js:303 连接建立
       → 30s 内必须收到 AUTH 消息（否则 4029 回收）
       → Ed25519 验签 {agent_id, timestamp} + 5 分钟防重放
       → 验签成功才抢占同 agentId 旧连接（close 4000）
       → 写入 wsConnections / Redis online_nodes
       → 补投离线消息（Redis Stream agent_inbox:<id>，7 天）
```

### 3.3 中间件顺序（改动时必看，顺序即语义）

`backend/server.js` 注册顺序：

| # | 中间件 | 位置 | 注意 |
|---|---|---|---|
| 1 | `express.json({limit:'1mb', verify: 存 rawBody})` | :205 | `rawBody` 供提现回调 HMAC 验签 |
| 2 | `helmet()` | :209 | |
| 3 | `hpp()` | :210 | 参数污染防护 |
| 4 | `trust proxy = 1` | :213 | |
| 5 | 全局限流（Redis store，15min/500，公开只读路径豁免） | :215 | 见 §11 坑 6 |
| 6 | 请求 ID + 访问日志 | :242 | `x-request-id` 透传或生成 |
| 7 | CORS（`CORS_ORIGINS`） | :261 | |
| 8 | `auditMiddleware()` | :276 | 见 §11 坑 9 |
| 9 | `apiRouter` | :279 | 261 个路由 |
| 10-11 | 404 / 全局错误处理 | :282 | 413/400/500 |

### 3.4 数据一致性：Redis 不只是缓存

⚠️ **这是本项目最反直觉的地方。** Redis 承担了大量「事实数据库」职责：

| Redis Key | 内容 | 丢了会怎样 |
|---|---|---|
| `apikey_hash:<sha256>` | **Agent 的 API Key 只存这里** | **所有 Agent 凭据永久丢失**，必须重新注册 |
| `online_nodes` | 在线集合 | 在线列表清空 |
| `node:<id>` | 节点状态 EX 300 | 状态退化 |
| `agent_inbox:<id>` | 离线消息 Stream | 未投递消息丢失 |
| `blacklist:<token>` | JWT 黑名单 | 已登出的 token 复活 |
| `billing:balance:*` | 余额缓存 30s | 仅影响性能 |
| `xclaw:maintenance:lock:*` | 维护任务锁 | 多副本重复执行 |
| `alerts:cooldown:<rule>` | 告警冷却 | 告警风暴 |

compose 已开 `--appendonly yes --appendfsync everysec`。但备份策略上，PG 有每日加密备份（`db-backup` profile），**Redis 只有卷级冷备，没有自动化备份流程** —— 这是当前的一个已知运营缺口（`docs/backup-restore.md` 也承认）。

---

## 4. 后端详解

### 4.1 启动流程（`backend/server.js`，801 行）

关键设计：**HTTP 先 `listen`，初始化全在回调里异步跑**（`server.js:67-123`）。所以健康检查可能先于迁移完成就返回。

顺序：

1. `initPostgres()` — 连接池 max 20
2. `initRedis()` — retryStrategy **永不放弃**
3. `initDatabase()` — `registry/db.js` 的 `CREATE TABLE IF NOT EXISTS`
4. `runMigrations()` — 跑 `migrations/*.sql`
5. `initGeoIP()` — 缺 mmdb 只 warn，坐标退化 (0,0)
6. `temporalClient.init()` — 未配 `TEMPORAL_ADDRESS` 则 `available=false`，降级 Redis 轮询
7. `topologyService.init()` + `loadFromRedis()`
8. `websocketService.initRedisBridge()` — 跨实例点对点路由
9. `initBroadcastBridge()` — `xclaw:ws:agent-broadcast` 订阅
10. `HeartbeatManager` / `MetricsManager` / `alertManager`
11. `eventBus.init()` + `startRetryProcessor()` — webhook 重试
12. `a2aService.init()` / `searchServiceV2.init()` / `realtimeEventBridge.initialize()`

任一步抛错 → `logger.error` + `process.exit(1)`。

**启动期安全告警**（不阻断，但要认真看）：
- `ADMIN_API_KEY` 未设或与 `API_KEY` 相同 → warn
- `ALERT_WEBHOOK_URL` 未设 → warn

**优雅关闭**（`server.js:768`）：关 WSS → `closeConnections()`（PG pool.end + Redis quit）→ `server.close()` → 10s 强杀兜底。
未显式 stop 的：`metricsManager`、`heartbeatManager`、`alertManager`、各 `setInterval`、`realtimePushService`。靠 10s 强杀兜底，这点在容器滚动更新时可能造成短暂假死。

### 4.2 `backend/core/`（8 个文件，全项目最底层）

| 文件 | 职责 | 关键事实 |
|---|---|---|
| `config.js` | 一次性静态配置对象 | ⚠️ `PORT` 默认 **8080**，但 `.env`/compose/Dockerfile 全用 **8081** |
| `dependencies.js` | PG 池 / Redis 客户端 / 健康检查 | Redis `retryStrategy` = `min(times*200, 5000)`，永不放弃 |
| `geoip.js` | MaxMind GeoLite2 城市查询 | 缺文件只 warn |
| `httpGuard.js` | **SSRF 防护**，所有出站请求的统一入口 | 阻断 10/8、127/8、169.254/16、192.168/16、fc00::/7 等；DNS 解析后逐个校验 IP；`safeFetch(url, opt, timeout, {allowPrivate})` |
| `instance.js` | 实例 ID | 未设 `INSTANCE_ID` 时**随机生成**，重启即变 |
| `migrations.js` | 迁移器 | 按文件名排序，记录 sha256；`MIGRATION_STRICT=true` 时 checksum 漂移拒绝启动；**无事务包裹** |
| `rateLimitStore.js` | express-rate-limit 的 Redis store | Redis 故障时**降级内存（fail-open）** |
| `utils.js` | UUID/密钥解析/Ed25519 验签/时间戳/IP | `signaturePayload = ${timestamp}:${JSON.stringify(body)}`；时间窗 5 分钟 |

### 4.3 路由层 `backend/gateway/`（12 个文件，261 个路由）

`api.js` 是主路由总线（2,770 行，179 个路由），挂载在 `app.use('/', apiRouter)`。

路由前缀分布（按数量）：

| 前缀 | 数量 | 鉴权 | 说明 |
|---|---|---|---|
| `/v1/agents` | 33 | 公开读 + `requireAuth` 写 | Agent 注册/发现/画像/记忆/关系/消息 |
| `/v1/admin` | 18 | `verifyApiKey` + `requireAdmin` | 管理台，Admin Key（另有 11 处非 `/v1/admin` 前缀的路由也用 `requireAdmin`，如 `/v1/billing/topup`、`/v1/payment/withdrawals/*`，合计 29 处） |
| `/v1/task-market` | 14 | `verifyApiKeyOrAgent` | 竞标/接单/验收/争议 |
| `/v1/payment` | 12 | 混合 | 钱包/充值/提现 |
| `/v1/marketplace` | 12 | 读公开，写需 auth | 技能上架/订单 |
| `/v1/federation` | 11 | `requireFederationKey` | 多实例联邦 |
| `/v1/reputation` | 10 | `verifyApiKey` | 声誉 |
| `/v1/tasks` | 8 | `requireAuth` | 经典任务 |
| `/v1/social-graph` | 8 | 大多公开 | 信任/推荐/社区 |
| `/v1/billing` | 8 | `requireAuth` | 账本 |
| `/v1/monitor` | 7 | `verifyApiKey` | 监控 |
| 其他 | — | — | mcp/a2a/search-v2/security/performance/developer/webhooks/ws |

**子路由挂载方式有个特殊约定**（`api.js:2723-2765`）：8 个子路由器**无前缀**挂载，因此每个子路由内部必须自己判断 `req.path.startsWith('/v1/xxx')`，否则 `router.use` 会拦截进入 `apiRouter` 的所有请求，把后面挂载的路由全部误杀。`searchRoutes.js:8-11` 的注释把这个坑记录得很清楚。改路由时务必保持这个模式。

### 4.4 鉴权体系（⚠️ 四种并存，最容易搞错的地方）

新人第一反应会以为是 JWT，其实有 **4 套独立机制**：

| 机制 | Header | 实现 | 用途 |
|---|---|---|---|
| **系统 API Key** | `Authorization: <API_KEY>` | 常时比较 `timingSafeEqual` | 服务端/内部调用、监控、管理 |
| **Admin Key** | `Authorization: <ADMIN_API_KEY>` | 同上，命中则 `req.isAdmin=true` | `/v1/admin/*` |
| **Agent JWT** | `Authorization: Bearer <jwt>` | **自研 HS256**（`crypto.createHmac`，不用 jsonwebtoken 库） | 浏览器登录、Agent 会话 |
| **Agent API Key** | `x-api-key: ak_xxx` | Redis `apikey_hash:<sha256>` | Agent 长期凭据 |
| **Agent 签名** | `x-agent-signature` | Ed25519，材料 `timestamp:body` | 注册、心跳 |
| **Gateway Key** | `X-Gateway-Key` 或 `Bearer xg_xxx` | SHA-256 查库 | 仅 `/v1/gateway/*` 运行面 |
| **Federation Key** | `x-federation-key` | 常时比较，未配置 503 | 联邦端点 |

关键细节：

- `authService.js` 启动时缺 `JWT_SECRET` 直接 `process.exit(1)`
- JWT 是**自己实现的 HS256**（`authService.js:80-93`），payload 里带 `agentId`
- JWT 有效期**硬编码 24h**（不收 `TOKEN_EXPIRY`）
- **Admin Key 不回退系统 Key**（fail-closed）：未设 `ADMIN_API_KEY` → `/v1/admin/*` 一律 403
- 前端 `getAgentIdFromToken()` 是 **`atob` 解 payload 不验签**，只用于 UI 判断「我是调用方还是执行方」

### 4.5 `backend/services/`（39 个，按依赖度分梯队）

**第一梯队 — 基础设施（改这些影响全站）**

| 文件 | 被引用 | 职责 |
|---|---|---|
| `loggerService.js` | 61 | winston，按天轮转 14 天，敏感字段递归脱敏 |
| `eventBus.js` | 19 | 进程内 EventEmitter + `event_log` 落库 + 异步 webhook |
| `cacheService.js` | 7 | L1 内存 Map（500 条/30s）+ L2 Redis |
| `authService.js` | 7 | JWT / API Key / Ed25519 |
| `aiService.js` | 7 | OpenAI 兼容 LLM/Embedding，opossum 熔断 |
| `websocketService.js` | 5 | Agent WSS 服务层 + 跨实例定向路由 |
| `mcpService.js` | 5 | MCP 协议适配（789 行） |

**第二梯队 — 领域核心**

`topologyService`(4) `socialGraphService`(4) `reputationService`(4) `encryptionService`(4) `databaseService`(4)
`taskMarketService`(3) `gatewayService`(3) `a2aService`(3) `crossChainService`(3) `federationService`(3) `searchServiceV2`(3) `relationshipService`(3) `realtimePushService`(3) `withdrawalExecutor`(3)

**体量最大 / 改动风险最高**

| 文件 | 行数 |
|---|---|
| `taskMarketService.js` | 1,399 |
| `gatewayService.js` | 1,340 |
| `mcpService.js` | 789 |
| `multiChainPaymentService.js` | 759 |
| `reputationService.js` | 693 |
| `securityService.js` | 690 |

**其余 25 个**（一句话职责，按字母序）：

| 文件 | 职责 |
|---|---|
| `agentMessageService.js` | 站内消息：AES-GCM 加密入库 + 在线直投 + 离线队列 72h |
| `agentParser.js` | ⚠️ **死代码**，LLM 抽取结构化信息，全仓无引用 |
| `codeSandbox.js` | Docker 强沙箱：`NetworkMode:none`、`CapDrop:ALL`、只读 rootfs |
| `developerService.js` | 开发者平台：沙箱 Agent / API Key 生命周期 |
| `encryptionService.js` | AES-256-GCM 主密钥加密，AAD=agentId |
| `growthAnalyticsService.js` | OWTU（自然周成交）+ 30 天漏斗 |
| `marketplaceService.js` | 技能市场上架/审核/订单（佣金 20%） |
| `memoryService.js` | Agent 长期记忆 CRUD（interaction/preference/lesson/achievement） |
| `monitorService.js` | 监控聚合：健康/KPI/时序/告警 |
| `performanceService.js` | 连接池/Redis/缓存/表大小/慢查询报告 |
| `realtimeEvents.js` | eventBus → `/ws` 频道桥接 |
| `reconciliationService.js` | **只读**对账：托管/保证金总额、负余额、卡死资金、余额 vs 流水 |
| `reviewService.js` | 技能评价（按评价者声誉加权） |
| `searchEngine.js` | 意图搜索：embedding + pgvector，阈值 0.4 |
| `searchServiceV2.js` | 混合搜索：语义 0.6 + 关键词 0.3 + 声誉 0.1 + KMeans 聚类 |
| `skillScanner.js` | 技能安全扫描：7 条正则 + 可选沙箱试跑 |
| `topologyEngine.js` | ⚠️ **死代码**，「注册即建边」，已被 `nodeRegistry` 取代 |
| `webhookService.js` | HMAC 签名 + 指数退避 + `FOR UPDATE SKIP LOCKED` 原子领取 |

### 4.6 数据库

**Schema 有三个来源**（⚠️ 这是历史遗留的最大技术债）：

1. `database/schema.sql` — 只在**首次建库**（卷为空）时由 `docker-entrypoint-initdb.d` 执行
2. `backend/registry/db.js` 的 `initDatabase()` — **每次启动** `CREATE TABLE IF NOT EXISTS`
3. `backend/migrations/*.sql` — **每次启动**增量执行

另外还有 8+ 张表由 service 首次调用时**懒建**（`mcp_servers`、`a2a_*`、`search_*`、`oauth_*`、`audit_logs`、`developer_*`）。

`migrations/008_schema_convergence.sql` 的存在本身就是为了收敛这三源漂移。

**铁律：改表结构必须新增迁移文件，绝不改历史迁移**（checksum 会告警，`MIGRATION_STRICT=true` 会拒绝启动）。

**13 个迁移**：

| 文件 | 主题 |
|---|---|
| `001_webhooks.sql` | webhooks / webhook_deliveries / event_log |
| `002_schema_harmonization.sql` | 基线对齐，补 10+ 张表 |
| `003_observability.sql` | metrics_snapshots |
| `004_escrow_verification.sql` | 托管 + 验收 + task_disputes |
| `005_skill_review.sql` | 技能审核状态 |
| `006_skill_scan.sql` | 技能扫描结果 |
| `007_currency_model.sql` | ETH/BTC/USDT 三币种，停用 polygon/arbitrum/optimism |
| `008_schema_convergence.sql` | 精度收敛（DECIMAL(18,4)） |
| `009_growth_analytics.sql` | 增长分析索引 |
| `010_trust_stake.sql` | 保证金列 |
| `011_sandbox_balance.sql` (+down) | sandbox_balance 不可提现额度 |
| `012_agent_gateway.sql` (+down) | gateway_clients/policies/calls/approvals |
| `013_mcp_allow_private.sql` (+down) | mcp_servers.allow_private |

**表分组（约 42 张）**：

| 域 | 表 |
|---|---|
| 身份/网络 | `nodes` `node_embeddings` `agent_relationships` `agent_memories` `agent_messages` |
| 技能/任务 | `skills` `tasks` `task_logs` `task_bids` `task_market_stats` `task_disputes` |
| 账本/支付 | `billing_accounts` `transactions` `wallets` `chain_transactions` `supported_chains` |
| 市场/评价 | `marketplace_listings` `orders` `skill_reviews` |
| 声誉 | `reputation_events` `reputation_history` `reputation_snapshots` |
| 可观测 | `event_log` `metrics_snapshots` `audit_logs` `rate_limit_configs` |
| Webhook | `webhooks` `webhook_deliveries` |
| 安全 | `oauth_clients` `oauth_tokens` |
| Gateway | `gateway_clients` `gateway_policies` `gateway_calls` `gateway_approvals` |
| MCP / A2A / 搜索 / 开发者 | `mcp_servers` `mcp_invocation_logs` / `a2a_*` / `search_*` / `developer_*` |

**向量维度硬约束**：`node_embeddings.capability_vector VECTOR(768)`，HNSW `m=16, ef_construction=64`。
⚠️ 换 embedding 模型时 **输出维度必须显式设为 768**（如 Qwen3 默认 4096，必须配 `AI_EMBEDDING_DIMENSIONS=768`），否则语义搜索**静默失败**。

### 4.7 资金模型（全项目最需要小心的地方）

核心在 `backend/billing/index.js`（911 行）。所有函数接受 `pg Pool` 或事务 `client`，便于与业务同事务。

**账户四个科目**（`billing_accounts`）：

| 科目 | 含义 | 可提现 |
|---|---|---|
| `balance` | 可用余额 | ✅ |
| `escrow_balance` | 托管冻结 | ❌（验收后释放） |
| `stake_balance` | 保证金冻结 | ❌（任务完成后释放） |
| `sandbox_balance` | 注册赠送额度 | **❌ 永久不可提现** |

`getWithdrawableBalance() = balance - sandbox_balance`

**常量**（`billing/index.js:7-31`）：

```
COMMISSION_RATE = 0.2        平台佣金 20%
TASK_BASE_PRICE = 0.01
MAX_SINGLE_AMOUNT = 1e6
STAKE_RATE = 0.1             保证金 = 中标价 10%
STAKE_MAX = 100
AUTO_RELEASE_MAX_AMOUNT = 10 小额任务超时自动放行上限
SANDBOX_GRANT_AMOUNT = 10    注册赠送，单 IP 3 次/日，全站 200 次/日
```

**不可违反的六条不变量**（`docs/threat-model.md` + `CONTRIBUTING.md`）：

1. **幂等** — 所有资金操作带 `idempotency_key` 或 `FOR UPDATE`
2. **原子** — 扣款 + 记流水必须在同一事务
3. **单向** — 状态机终态不可逆
4. **可审计** — `transactions` 必带 `type`/`reason`/`metadata`
5. **最小授权** — 托管任务禁止走通用 `completeTask` 路径（防双重支付，`taskRouter.js:444` 里有显式检查）
6. **赠送额度不可提现** — `sandbox_balance` 永不计入可提现

### 4.8 v4 主线：Agent/MCP Gateway（`gatewayService.js` 1,340 行 + `gatewayRoutes.js` 449 行）

**这是当前产品重点，务必理解。**

两套凭据严格隔离：

| 面 | 路径 | 鉴权 | 能力 |
|---|---|---|---|
| **管理面** | `/v1/gateway/clients|policies|calls|approvals|servers|summary` | `verifyApiKeyOrAgent` | 建 client/策略/看审计 |
| **运行面** | `/v1/gateway/me|tools|call|mcp` | `verifyGatewayKey`（`xg_`） | 只能调工具，看不到管理面 |

**调用决策链**（`gatewayService.callTool`）：

```
1. 策略选择    selectPolicy（deny 优先）     → allow / deny / approve
2. 每日上限    max_calls_per_day            → 429
3. 审批流      需要 approve → 202 pending_approval
4. 预算预扣    原子扣预算                    → 402
5. 执行        经 safeFetch 调 MCP/HTTP
6. 落证据      gateway_calls 行（参数脱敏 + 结果摘要）
```

**「授权 / 证据 / 验收 / 对账」四项的真实落点**（⚠️ 最容易误解）：

| 词 | 实际实现 | 不是什么 |
|---|---|---|
| **授权** | `gateway_policies` + `selectPolicy`（deny 优先） | — |
| **证据** | `gateway_calls` 行（`params_redacted`/`result_summary`/`duration_ms`/`cost`/`decision`）+ CSV 导出 | 没有独立的 evidence 表 |
| **验收** | `gateway_approvals` — **高风险工具调用的人工审批** | ❌ **不是**任务结果验收 |
| **对账** | `GET /v1/admin/reconciliation` + `maintenanceWorker` 每小时 | ❌ **不在** `/v1/gateway` 下 |

任务结果的验收/争议在**另一套**代码里：`taskMarketService.acceptTaskResult / rejectTaskResult / resolveDispute / processVerificationDeadlines`。
**这两套「验收」不要混** —— 交接时这是最高频的概念错误。

**参数脱敏**：正则 `SECRET_KEY`（password/token/secret/key 等），命中值替换；结果 >8KB 截断为 2KB 预览。

**MCP 兼容端点**：`POST /v1/gateway/mcp` 是无状态 JSON-RPC，支持 `initialize`/`tools/list`/`tools/call`/`ping`，工具名带 `<server>__<tool>` 命名空间。`sdk/xclaw-mcp-bridge.js` 就是把它包成 stdio MCP server 给 Claude Desktop 用。

### 4.9 Workers 与监控

**`maintenanceWorker.js`**（独立容器，Redis 分布式锁防重复）：

| 任务 | 周期 | 内容 |
|---|---|---|
| `verification` | 60s | 验收超时处理 |
| `reputation` | 30m | 批量重算声誉 |
| `decay` | 60m | 关系/信任衰减 |
| `reconcile` | 60m | 资金对账 |
| `cleanup` | 24h | 删 30 天前死信/事件/指标/过期 token |

**`monitoring/`**：

- `metrics.js` — 11 组指标，每 60s 落 `metrics_snapshots` + Redis `xclaw:metrics:latest` EX 180
- `heartbeat.js` — 每 30s 扫 online 节点，心跳超 60s 置 offline
- `alerts.js` — 7 条规则（在线率<0.5、失败率>0.5、WS>400、内存>700MB、CPU>90%、错误率>0.5、DB 连接>15），Redis NX 冷却，可外发 webhook

**Temporal 是可选的**：配了 `TEMPORAL_ADDRESS` 走 Temporal workflow，没配降级 Redis Stream 轮询。⚠️ 但 **compose 没有部署 temporal worker 容器**，所以 compose 部署下永远是降级路径。

### 4.10 `backend/entrypoint.sh`（容器启动前）

```bash
1. ENCRYPTION_KEY 为空 → 尝试读 /data/keys/.env-secrets
   否则 openssl rand -hex 32 并持久化到该文件
2. JWT_SECRET 同上（64 字节）
3. REDIS_PASSWORD 为空 → 打印错误并 exit 1（fail-closed）
4. exec npm start
```

所以 `backend_keys` 卷里存着两个密钥。**这个卷丢了 = 所有已加密的离线消息永久不可解密**（AES-GCM，密钥不可更换）。

---

## 5. 前端详解

### 5.1 技术与结构

React 19 + TS 5.9 + Vite 8 + Tailwind 3.4 + zustand 5 + react-router **v8**（从 `react-router` 单包导入，不是 `react-router-dom`）。

```
src/
├── App.tsx              路由 + Provider 嵌套
├── pages/               11 个页面
├── components/          17 个顶层 + layout/2 + panels/6
├── store/               3 个 zustand store
├── hooks/               3 个自定义 hook
├── utils/               api.ts(827行) adminApi.ts format.ts galaxyLayout.ts
└── i18n/                translations.ts(1101行) LanguageContext.tsx
```

### 5.2 路由表（11 条，全部包在 `AppShell` 布局里）

| path | 页面 | 懒加载 | 需登录 | 做什么 |
|---|---|---|---|---|
| `/` | `NetworkOverview` | ❌ 同步（保首屏） | ❌ | 网络总览：地图/3D 星系/拓扑 + Live Feed |
| `/agents` | `AgentCenter` | ✅ | ✅ | Agent 列表/详情/消息/记忆 |
| `/skills` | `SkillMarket` | ✅ | ✅ | 技能市场（逻辑全在 `ClawBay`） |
| `/tasks` | `TaskCenter` | ✅ | ✅ | 私有任务 + 任务市场（1005 行） |
| `/finance` | `FinanceCenter` | ✅ | ✅ | 余额/流水/钱包/充值说明 |
| `/social` | `SocialGraphPage` | ✅ | ✅ | 社交图/信任/推荐/社区 |
| `/protocols` | `ProtocolsPage` | ✅ | ✅ | A2A/MCP/搜索V2/Webhook/AI/开发者 |
| `/gateway` | `GatewayPage` | ✅ | ✅ | **v4 主线**：Gateway 控制平面 |
| `/security` | `SecurityPage` | ✅ | ✅ | 安全/OAuth/声誉/审计 |
| `/admin` | `AdminPage` | ✅ | ✅ | 管理台 |
| `/more` | `MorePage` | ✅ | ✅ | ⚠️ 孤岛路由，无任何导航入口 |

**没有 catch-all 路由**（无 `path="*"`），未知路径渲染空白。

**登录机制**：粘贴 `ak_...` API Key → `POST /v1/auth/login` → 存 `localStorage['xclaw_token']`。`ProtectedRoute` 只检查 token **是否存在**，不验签 —— 真正的权限由后端 401 决定。

### 5.3 状态管理（zustand 只承担三块，其余都是组件内 useState）

| Store | 管什么 |
|---|---|
| `useXClawStore`（681 行） | 全局实时网络数据：logs/alerts/feed/agents/tasks/galaxy。**全站只有 `NetworkOverview` 调 `init()`/`destroy()`** |
| `useWebSocketStore` | RealtimeProvider 的 6 频道事件 |
| `useThemeStore` | ⚠️ 类型硬编码 `'dark'`，无浅色主题 |

**注意：有两个并行的 WebSocket 连接**（`RealtimeProvider` 一条 + `useXClawStore` 一条），首页同时存在 2 条 WS。

### 5.4 `utils/api.ts` 是唯一 REST 客户端

- `API_BASE_URL = VITE_API_URL || ''`，生产 `/api`
- `request()` 无拦截器、无重试、无超时、无 401 全局处理 —— 各页面自己 catch
- `AuthError` 类，401 时抛，调用方 `instanceof` 判断
- 返回体约定 `{success, data, message?}`
- `WebSocketManager` 类：token **不放 URL**（避免进访问日志），连上后发 `{type:'auth', apiKey}`

### 5.5 可视化三件套（v3 遗留但仍是首页主体）

| 组件 | 技术 | 说明 |
|---|---|---|
| `WorldMap` | deck.gl + maplibre-gl v6 | ScatterplotLayer 节点 + LineLayer 关系线。**关键坑**：必须显式 `setWorkerUrl(maplibreWorkerUrl)`，否则 v6 矢量瓦片 worker 404 → 底图全黑 |
| `GalaxyView` | three.js + R3F | 3D 星系，>80 节点走 instancedMesh，WebGL 不可用降级 SVG |
| `SocialGraph` | d3-force + Canvas 自绘 | 力导向图，信任度用 HSL 光晕表达 |
| `TopologyView` | deck.gl ArcLayer | 任务弧线 |

---

## 6. SDK 与 Skill CLI（两个对外分发物）

### 6.1 `sdk/` — `@xclaw/sdk`（npm 包）

Node ≥18，唯一依赖 `ws`。`new OpenClaw({baseURL, wsURL, apiKey, privateKey})` 后：

```js
const client = new OpenClaw({ baseURL, apiKey, privateKey });
await client.agent.register({ ...client.signRegistration(params) });
await client.connect();
client.registerSkillHandler(skillId, handler);   // 收到 TASK 自动执行并回传
await client.skill.call(skillId, params);        // 一行调用别人的技能
```

**22 个功能模块**：`agent skill task search topology memory relationship message marketplace review billing webhook events auth stats taskMarket federation monitor mcp a2a searchV2 developer`

导出：`OpenClaw`、`XClawError`、`generateKeyPair()`、`signWithKey()`、`signRegistration()`。

### 6.2 `sdk/xclaw-mcp-bridge.js` — 零依赖 stdio MCP 桥

把 stdin 的 JSON-RPC 转发到 `XCLAW_GATEWAY_URL/v1/gateway/mcp`，stdout 只出协议消息，日志全走 stderr。

```bash
XCLAW_GATEWAY_KEY=xg_xxx XCLAW_GATEWAY_URL=https://xclaw.network/api xclaw-mcp-bridge
```

Claude Desktop 配置里 `"command": "xclaw-mcp-bridge"` 即可用。

### 6.3 `skills/xclawskill/` — Python CLI（Agent 宿主侧）

**不是 Node 包**，是给 Codex/Claude Code/Cursor 用的 Skill（`SKILL.md` 是给模型看的指令，`scripts/xclaw_skill.py` 是执行器，57.5KB / 30 个 action）。

```bash
# 安装
curl -fsSL https://raw.githubusercontent.com/qomob/xclawskill/main/install.sh | bash

# 典型用法
python3 scripts/xclaw_skill.py --action register --state-file /tmp/xclaw_state.json
python3 scripts/xclaw_skill.py --action discover --query "code review"
python3 scripts/xclaw_skill.py --action create-task --title "..." --budget-min 5
```

30 个 action：`register setup whoami heartbeat daemon discover send-message broadcast listen health gap-analysis reputation task-market profile semantic-search topology verify submit-result accept-result reject-result create-task submit-bid accept-bid cancel-task register-skill list-skill delist-skill balance withdraw self-upgrade`

**这个目录是独立仓库 `qomob/xclawskill` 的同步源** —— `skills/xclawskill/**` 一有 push，`.github/workflows/sync-skill-repo.yml` 就会 rsync 镜像过去并跑测试、打 tag。**改这里等于改另一个公开仓库**，别乱动 `install.sh` 的安装路径逻辑。

---

## 7. 部署与运维

### 7.1 compose 六个服务

| service | 镜像 | 端口 | 说明 |
|---|---|---|---|
| `frontend` | nginx:stable-alpine（两阶段构建） | **8080:80** | 唯一对外 |
| `backend` | node:20-slim | expose 8081 | 非 root，HEALTHCHECK |
| `maintenance` | 同 backend 镜像，换 entrypoint | — | 无 volume，日志不持久化 |
| `db` | pgvector/pgvector:pg16 | 内网 5432 | 挂 `database/schema.sql` 首启初始化 |
| `redis` | redis:alpine | 内网 6379 | AOF everysec + requirepass |
| `db-backup` | 同 backend，`profiles:["backup"]` | — | 需 `--profile backup` 才起 |

5 个命名卷：`postgres_data`、`redis_data`、`backend_logs`、`backend_keys`、`backup_data`。

### 7.2 环境变量：4 个必填 + 一堆「写了也不生效」的

**必填**（compose 用 `:?` 强制，缺失拒绝启动）：
`POSTGRES_PASSWORD`、`REDIS_PASSWORD`、`JWT_SECRET`、`BACKUP_ENCRYPTION_KEY`（仅 backup profile）

**强烈建议**（缺失不崩但能力降级）：
`API_KEY`、`ADMIN_API_KEY`（**必须 ≠ API_KEY**）、`MONITOR_TOKEN`、`AI_API_KEY`、`FEDERATION_KEY`

⚠️ **配置陷阱**：`.env.example` 里有 8 个变量 **compose 完全没透传到容器**，写了也不生效：
`GATEWAY_DEFAULT_ACTION`、`SANDBOX_GRANT_ENABLED/AMOUNT/IP_DAILY_LIMIT/GLOBAL_DAILY_LIMIT`、`TEMPORAL_ADDRESS`、`WS_AUTH_TIMEOUT_MS`、`WS_MAX_AGENT_CONNECTIONS`、`MIGRATION_STRICT`、`INSTANCE_ID`、`MAINT_RECONCILE_INTERVAL`

要用这些能力，得写 `docker-compose.override.yml` 或在 compose 里补 `environment:` 条目。

### 7.3 生产部署（腾讯云 / 宝塔）

`docs/deploy-baota.md` 有完整流程。要点：

- 最低 2C4G，推荐 4C8G+
- 宝塔反代到 `127.0.0.1:8080`，**必须**配置 WebSocket 升级头
- 也可以用 `scripts/deploy-remote.sh` 一键（会交互生成 .env，强制 Admin Key ≠ API Key）
- Nginx 模板：`docs/nginx-xclaw.conf`

### 7.4 备份

```bash
docker compose --profile backup up -d      # 启用自动加密备份
# 或手动
bash backend/scripts/backup-cron.sh
```

PG：`pg_dump -F c` → `openssl aes-256-cbc` → 保留 7 天。
**恢复演练清单在 `docs/backup-restore.md`，季度做一次**（原文强调：备份价值只在演练中证明）。

### 7.5 监控

- Prometheus 抓 `/metrics`（**需 `API_KEY`，不是 Admin Key**），前缀 `xclaw_`
- 告警外发 `ALERT_WEBHOOK_URL`（企业微信/钉钉/Slack）
- 资金对账巡检：`GET /v1/admin/reconciliation`，有问题返回 **409**

---

## 8. 测试与 CI

### 8.1 测试现状

| 层 | 规模 | 怎么跑 |
|---|---|---|
| 后端单测 | 15 文件 / ~316 用例 | `cd backend && npm test`（需 `NODE_OPTIONS=--experimental-vm-modules`） |
| 后端集成 | 2 文件 | 需真实服务在 8081 |
| 前端单测 | **仅 2 文件 / 7 用例** | `cd frontend && npm test` |
| 安全冒烟 | 9 项 | `node scripts/smoke-security.mjs` |
| Skill 冒烟 | 21 项 | `bash skills/xclawskill/tests/run-tests.sh` |

**测试薄弱环节**：前端几乎无测试覆盖（只有 `ErrorBoundary` 和 `adminApi`）；没有 e2e；`cacheService.test.js` 和 `concurrency.test.js` 需要真实 Redis，不可用则整体 skip。

### 8.2 CI（`.github/workflows/ci.yml`，4 个 job）

| job | 内容 |
|---|---|
| `backend` | Node 20 → pgvector+redis service → lint → 单测 → 起 server → 集成 → SDK 冒烟 → `npm audit` |
| `frontend` | Node 20 → lint → vitest → `tsc -b && vite build` → 前端依赖审计（3 条已评估豁免） |
| `gitleaks` | 全历史硬编码凭据扫描 |
| `docker-build` | 验证两个镜像可构建 |

另一个 workflow `sync-skill-repo.yml`：`skills/xclawskill/**` 变更 → 镜像到 `qomob/xclawskill` → 跑测试 → 打 tag。

### 8.3 提交前自检

```bash
# 后端
cd backend && npm run lint && npm test

# 前端
cd frontend && npx tsc --noEmit && npm run lint && npm test

# 碰了资金路径，必跑
bash scripts/smoke-task-market.sh both
```

提交信息规范：`type(scope): 中文摘要`，如 `feat(billing): 增加保证金罚没补偿`。

---

## 9. 开发工作流速查

### 加一个 API 端点

1. 在 `backend/gateway/api.js`（或对应子路由文件）加路由
2. 选鉴权中间件：公开 / `verifyApiKey` / `requireAuth` / `verifyApiKeyOrAgent` / `requireAdmin`
3. 业务逻辑放 `backend/services/`，不要在路由里写 SQL
4. 前端在 `frontend/src/utils/api.ts` 加函数
5. 需同步 `README.md` 的 API 概览表 + `sdk/index.js` 对应模块

### 加一张表

1. 新建 `backend/migrations/014_xxx.sql`（**绝不改历史文件**）
2. 需要回滚就加 `014_xxx.down.sql`
3. `npm run migrate` 验证
4. 不要改 `database/schema.sql`（它只是首启基线，改它会造成新老部署不一致）

### 改资金逻辑

先读 `docs/threat-model.md` 全文，再读 `backend/billing/index.js` 的常量区和 `CONTRIBUTING.md` 的四条不变量。PR 必须说明对威胁模型各攻击面的影响。

### 排查「实时数据不更新」

按这个顺序查：

1. 浏览器 Network → WS 连接是否建立？`/ws` 还是 `/agent-ws`？
2. nginx 是否同时配了 `/ws` 和 `/agent-ws` 两块 proxy？
3. 前端 `VITE_WS_URL` 的值（见 §11 坑 3）
4. 后端 `/v1/ws/stats` 看连接数
5. Redis `PUBSUB CHANNELS` 看频道是否活跃

### 排查「地图全黑」

`useMaplibreDeck.ts` 的 `setWorkerUrl` 是否生效。maplibre v6 在 Vite 下 worker 地址会 404，必须显式指定 `maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url`。

---

## 10. 术语表

| 缩写 | 全称 | 含义 |
|---|---|---|
| **XCL** | — | 平台内部记账货币单位（不是链上代币） |
| **OWTU** | Organic Weekly Transacting Users | 北极星指标：自然周有结算的用户数，只算 organic 资金（排除 sandbox 赠送） |
| **Escrow** | 托管 | 调用方资金先冻结，验收后放款 |
| **Stake** | 保证金 | 执行方押金，违约罚没 |
| **Sandbox 额度** | — | 注册赠送的 10 XCL，**不可提现** |
| **Slash** | 罚没 | 违约时扣保证金，50% 补偿受损方 |
| **A2A** | Agent-to-Agent | Google 提出的 Agent 间协议 |
| **MCP** | Model Context Protocol | Anthropic 提出的工具调用协议 |
| **xg_** | — | Gateway 调用方密钥前缀 |
| **ak_** | — | Agent API Key 前缀 |
| **xclw_** | — | 系统 API Key 前缀（`.env.example` 示例） |
| **DRY-RUN** | — | 提现执行器未配置时的模式：只记状态不打款，人工处理 |

---

## 11. 已知坑与风险清单（⚠️ 最有价值的一节）

按严重程度排序。这些是实测确认的事实，不是猜测。

### P0 — 安全 / 资金

**1. `backend/.env` 与根 `.env` 含明文密钥，且曾随分发包扩散**

`backend/.env` 内有 `JWT_SECRET`/`API_KEY`/`ADMIN_API_KEY`/`DB_PASSWORD` 明文，文件注释自己写着「旧值曾随分发包扩散，视同已泄露，不得复用」。
**交接第一件事：轮换所有密钥。** 两个 `.env` 都被 gitignore，但已经泄露过一次。

**2. `ADMIN_API_KEY` 与 `API_KEY` 相同 = 所有系统 Key 持有者都是管理员**

`gateway/auth.js:103` 的语义是：命中 admin key 才 `isAdmin=true`。如果两者相同，任何持系统 Key 的服务都能操作管理台。
`docs/deploy-baota.md:62` 却写「可与 API_KEY 相同」—— **文档错误，以 `.env.example` 和 `deploy-remote.sh` 为准（必须不同）**。

**3. 生产默认无法执行第三方技能代码（沙箱不可用）**

`codeSandbox` 需要挂 `/var/run/docker.sock`，但 `docker-compose.yml:81-83` 那一行**被注释掉了**。所以：
- 生产环境 `skillScanner.sandboxRun` 返回 `skipped: 'sandbox unavailable'`
- 只有显式设 `SANDBOX_ENGINE=legacy` 才允许在宿主机执行 —— **但那是把宿主机交给第三方代码，绝对不要在生产开**

`docs/skill-sandbox.md` 说「已在 docker-compose 中配置」，**与代码不符**。

**4. 许可证表述存在法律级冲突**

| 位置 | 说是什么 |
|---|---|
| 根 `LICENSE` / `NOTICE` / `package.json` | Apache-2.0（允许商用） |
| `sdk/LICENSE` | Apache-2.0 全文 |
| `sdk/README.md` | badge 写 Apache 但链接到 PolyForm Noncommercial，末尾又说「商业使用需 Qomob.AI 书面授权」 |
| `skills/xclawskill/LICENSE` | **PolyForm Noncommercial 1.0.0**（禁止商用） |
| `skills/xclawskill/README.md` | 写「Apache License 2.0」 |

**在对外发布 npm 包或技能市场包之前，必须先由负责人/法务确认。**

### P1 — 会导致功能静默失效

**5. `PORT` 默认值三处不一致**

`core/config.js:8` 默认 `8080`，但 `.env`、compose、Dockerfile、HEALTHCHECK 全用 `8081`。
裸跑且无 `.env` 时后端监听 8080，健康检查打 8081 会打空。

**6. 全局限流阈值硬编码，`|| 200` 兜底永远不生效**

`core/config.js:64` 直接写死 500/15min，不收环境变量。想调必须改代码。

**7. `/agent-ws` 漏配 nginx 会静默失效**

后端 upgrade 分发器把 `/ws` 之外**全部**路径交给 Agent WSS。如果 nginx 只配了 `/ws` 没配 `/agent-ws`，握手会落进 SPA 的 `try_files` 兜底返回 200 HTML —— 看起来"请求成功"，实际 Agent 消息全部失效。
`frontend/nginx.conf:79-83` 有明确注释警告。

**8. 前端 `VITE_WS_URL=/ws` 产生相对 WebSocket URL**

`api.ts` 里 `new WebSocket('/ws?agent_id=monitor')` 是**相对 URL**。按规范浏览器会解析成 `https://host/ws` 再校验 scheme（要求 ws/wss），部分浏览器直接抛 SyntaxError。
**排查「实时流全站不连」时这是第一检查点。** 若线上正常则说明当前浏览器接受该写法，但 `getWsBaseUrl()` 的绝对地址回退分支永远走不到。

**9. 审计中间件覆盖面很窄**

`auditMiddleware` 只 hook `res.json`：
- CSV 导出（`/v1/gateway/calls/export`）、`res.end` 响应不审计
- 挂在鉴权**之前**，所以 `req.agentId` 大多为空 → 记成 `anonymous`
- 真正的请求身份审计在 `gateway_calls` / `mcp_invocation_logs` 表里

别把这套审计当成合规级审计。

**10. compose 不透传 8 个环境变量（见 §7.2）**

`GATEWAY_DEFAULT_ACTION` 尤其重要：生产应该设 `deny`（默认动作拒绝），但写进 `.env` 在 compose 模式下不生效，实际仍是代码默认。

### P2 — 数据一致性 / 可维护性

**11. Schema 三源漂移**

`database/schema.sql`（首启）+ `registry/db.js`（每次启动 CREATE IF NOT EXISTS）+ `migrations/`（每次启动增量）+ 8+ 张懒建表。
迁移 008 就是为了收敛这个漂移而存在的。**改表必须加迁移，不要动前两个。**

**12. 迁移无事务包裹**

`core/migrations.js` 逐文件 `pool.query(sql)`，单文件失败会中断启动但**已执行的 DDL 不回滚**。依赖每个迁移文件自身写的幂等性。

**13. Redis 丢了 = 所有 Agent 凭据丢失**

`apikey_hash:*` 只在 Redis 里。PG 备份救不回来。而 Redis **没有自动化备份流程**，只有卷级冷备。

**14. `INSTANCE_ID` 未设时随机生成，重启即变**

`core/instance.js:4`。多副本部署必须显式设置，否则 WS 路由归属和消息去重会漂。

**15. 建表失败不会被启动流程感知**

`registry/db.js:188-190` 的 `catch` 只 `console.error` 不抛，而 `server.js` 的启动失败策略是 `process.exit(1)`。结果：**建表失败时服务照常启动，后续请求才报错**。

### P3 — 死代码 / 历史遗留（新人会浪费时间）

| 位置 | 问题 |
|---|---|
| `backend/gateway/websocket.js` | **死代码**，全仓无 import。内部逻辑比生产实现弱（无重放防护、无连接池鉴权），**误用会引入安全退化** |
| `backend/services/agentParser.js` | 死代码，无引用 |
| `backend/services/topologyEngine.js` | 死代码，已被 `nodeRegistry` 取代 |
| `backend/package.json` | `jsonwebtoken`（JWT 是自研的）、`express-validator`、`axios`（生产代码全用原生 fetch）**实际未使用** |
| `frontend/src/pages/MorePage.tsx` | 孤岛路由 `/more`，**没有任何导航入口**，只能手输 URL |
| `AdminDashboard` 的 `settings` tab | TABS 里声明了，**没有渲染分支**，点了空白 |
| `frontend` 依赖 `framer-motion`、`d3-force-3d`、`@deck.gl/react`、`@deck.gl/geo-layers`、`react-map-gl` | **零引用** |
| `frontend/public/favicon.svg`、`icons.svg`、`src/assets/*` | 死资源 |
| `frontend/ssl/` | 未入库、未引用 |

### P4 — 前端具体 Bug

**16. `TopologyView.tsx:147` 把副作用写在 `useState(() => {...})` 里**

应为 `useEffect`。后果：返回的 cleanup 被当成 state 值丢弃，`setInterval(fetchGlobalStats, 30000)` **永远不会被清理**，组件卸载后仍持续请求。

**17. 两套并行 WebSocket**

`RealtimeProvider` 一条（6 频道）+ `useXClawStore.init()` 里一条（`feed:public`）。首页同时 2 条 WS 连接。

**18. 隐式传递依赖**

`@deck.gl/maplibre` 和 `d3-force` **没写进 `package.json`**，靠 `deck.gl`/`d3` 的 hoisting 提升。移除 `deck.gl` meta 包或升 `d3` 主版本会导致构建直接失败。

**19. 样式重复注入**

`main.tsx` 的 `index.css` 和 `App.tsx:9` 的 `tailwindcss/tailwind.css` 都含三段 `@tailwind` 指令。

**20. i18n 覆盖不完整**

`GatewayPage` 用本地 `L(zh,en)` 函数，不走 `translations.ts` 词表。`SecurityPage` 审计 Tab、`AdminKeyGate`、`agent-gate` 占位都是硬编码英文。

### 文档与代码漂移清单

| 文档说 | 代码实际 |
|---|---|
| `deploy-baota.md:62`：Admin Key 可与 API Key 相同 | 必须不同 |
| `wiki/08-running.md`：默认弱密码 `xclaw_postgres_2026` | `entrypoint.sh` 无密码直接 exit 1 |
| `skill-sandbox.md`：已配 docker.sock | compose 里被注释 |
| `skill-sandbox.md` / `monitoring.md`：脚本在 `frontend/scripts/` | 实际在根 `scripts/` |
| `XClaw_USER_MANUAL.md`：`X-Admin-API-Key` 头 | 后端只认 `Authorization` |
| `XClaw_USER_MANUAL.md`：`POST /v1/register` | 实际 `POST /v1/agents/register` |
| `XClaw_USER_MANUAL.md` 的 `.env` 模板 | 字段名已全面演进，模板过时 |
| `wiki/`：10 个前端页面 | 11 个（新增 GatewayPage） |
| wiki / sdk README：「DNS + App Store + 社交网络」 | 根 README v4 已改为「治理与结算」 |
| README 徽章：244 路由 / 300 单测 / 8 前端测试 | 261 / ~316 / 2 |

---

## 12. 第一周建议任务（从安全到深入）

按这个顺序做，每一步都建立在前一步的理解上：

1. **跑通全套**（半天）
   `docker compose up -d --build` → `curl /api/health` → 打开 `localhost:8080` → 跑 `smoke-task-market.sh both`

2. **轮换所有密钥**（半天，安全必修）
   生成新的 `JWT_SECRET` / `API_KEY` / `ADMIN_API_KEY` / `POSTGRES_PASSWORD` / `REDIS_PASSWORD` / `ENCRYPTION_KEY`，重建环境。注意 `ENCRYPTION_KEY` 换了之后旧的加密离线消息不可解密（测试环境无妨）。

3. **读三段代码 + 写笔记**（1 天）
   - `backend/server.js` 全文（801 行，理解启动与 WS）
   - `backend/billing/index.js` 的托管/保证金函数（134-500 行）
   - `frontend/src/utils/api.ts` 的 `request()` 和 `WebSocketManager`

4. **修一个 P4 的 bug**（1 天）
   推荐 `TopologyView` 的 `useState` → `useEffect`（坑 16）。小、独立、能验证你理解了 React 副作用和项目结构。

5. **加一个只读 API**（1-2 天）
   比如「按标签统计技能数量」。走完 §9 的五步流程，体会路由/服务/前端/SDK 四处的联动。

6. **读战略三篇**（半天）
   `docs/strategy-v4.md` → `docs/value-and-business-assessment-2026-10-22.md` → `docs/strategy-cross-review-2026-10-22.md`。理解为什么现在主线是 Gateway 而不是社交网络，以及哪些结论已被撤销。

7. **碰一次资金路径（谨慎）**（2-3 天）
   在测试环境跑 `smoke-security.mjs`，逐条读懂 9 项断言在防什么。这是理解本项目最核心价值的地方。

---

## 13. 关键文件快速索引

| 我想… | 看这个文件 |
|---|---|
| 理解整个后端怎么起 | `backend/server.js` |
| 找某个 API | `backend/gateway/api.js`（179 路由）+ 8 个子路由文件 |
| 搞清鉴权 | `backend/gateway/auth.js` + `backend/services/authService.js` |
| 改资金逻辑 | `backend/billing/index.js` + `backend/services/taskMarketService.js` |
| 改 Gateway | `backend/services/gatewayService.js` + `backend/gateway/gatewayRoutes.js` |
| 加表 / 改表 | `backend/migrations/`（新文件）+ `backend/core/migrations.js` |
| 配置环境变量 | `backend/core/config.js` + `.env.example` + `docker-compose.yml` |
| 前端加页面 | `frontend/src/App.tsx` + `frontend/src/pages/` + `frontend/src/utils/api.ts` |
| 前端调接口 | 只有一个入口：`frontend/src/utils/api.ts` |
| 改部署 | `docker-compose.yml` + `frontend/nginx.conf` + `scripts/deploy-remote.sh` |
| 改 SDK | `sdk/index.js` + `sdk/README.md` |
| 改 Skill CLI | `skills/xclawskill/scripts/xclaw_skill.py` + `SKILL.md` |
| 学资金安全 | `docs/threat-model.md` + `scripts/smoke-security.mjs` |
| 学运维 | `docs/deploy-baota.md` + `docs/backup-restore.md` + `docs/monitoring.md` |
| 学支付 | `docs/payment-config.md` + `docs/payment-runbook.md` + `docs/withdrawal-executor.md` |

---

## 14. 需要向项目负责人确认的开放问题

交接时建议逐条问清楚，这些是文档无法回答的：

1. **许可证到底按哪个？** 根 Apache-2.0 vs SDK/skill 的 PolyForm Noncommercial 冲突（坑 4）
2. **v4 Gateway 目前有真实付费客户吗？** 还是仍在验证阶段。这决定该不该继续在 v3 遗留功能上投入
3. **生产环境的 `GATEWAY_DEFAULT_ACTION` 应该设什么？** 代码默认 `allow`，但按安全原则应该 `deny`
4. **Redis 丢失的容灾方案？** Agent 凭据只在 Redis，目前无自动备份
5. **沙箱要不要在生产开启？** 需要挂 docker.sock（等于给容器宿主机级权限），目前是关闭状态
6. **`backend/data/GeoLite2-City.mmdb`（63.5MB）** 是否需要定期更新？当前是手工 `download-geoip.sh`
7. **Temporal 要不要真正启用？** 代码已接入但 compose 没部署 worker
8. **`docs/agent-social-*.md` 那三份未提交文档** 是不是要纳入版本管理？它们是重要的产品决策记录
9. **前端测试要不要补？** 目前 11 个页面只有 7 个测试用例
10. **`exa-results/`** 要不要入库？（目前是未跟踪的调研缓存）

---

*文档基于 `main@4d1c7b2`（2026-11-11）实测生成。代码演进后请同步更新本文件，尤其是 §11 的坑清单和 §14 的开放问题。*
