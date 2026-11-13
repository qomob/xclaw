# 交付说明：Agent 后台处理异常工单（可运行试点）

> 日期：2026-11-13
> 范围：一条可重复运行的集成链路——工单事件进入 XClaw → Agent 经 AutoLoop 在后台接手 → 资料不足请人补充 → 收到回复续办 → 业务写入经 XClaw 审批 → 写入后回读业务系统确认 → 结案。
> AutoLoop 版本：**upstream commit `439be64`**（2026-11-12，`/v1` 协议按 `docs/protocol.md` 钉死；`/v1` 接口向前兼容）。

---

## 1. 架构与职责边界

```
模拟工单系统 scripts/pilot/ticket-system.mjs (:8091)
  ├─ MCP JSON-RPC：get_ticket / update_assignee（业务幂等键 request_id，故障注入 drop_response/error）
  ├─ 业务凭据（X-API-Key）只配置在 XClaw 的 mcp_servers.auth_config —— 执行端永远拿不到
  └─ 业务事件 → HMAC 签名 → POST /v1/pilot/webhook
XClaw backend
  ├─ pilotRoutes        入站 webhook（HMAC fail-closed）/ 任务追溯 / 代答 / 对账
  ├─ pilotTicketService 工单状态机 + 事件去重 + Gateway 证据归并 + 受控重驱动 + 回读验收
  ├─ autoloopAdapter    只讲 AutoLoop /v1 协议（发事件/回查轮次/看卡片/代答）
  ├─ pilotSyncService   eventBus 订阅（审批/写入证据 → 状态）+ 2s 对账补偿
  ├─ gatewayService     审批有效期 / 完整参数 HMAC / 原子领取（迁移 014、016、017）
  └─ 015 迁移           pilot_tickets / pilot_ticket_events / pilot_ticket_rounds / pilot_ticket_journal
AutoLoop（真实 439be64，或 scripts/pilot/autoloop-sim.mjs 同协议模拟，仅测试）
  └─ 规则 ticket.* → pilot-agent（确定性脚本，只持 xg_ 网关凭据）
```

| 职责 | 归属 |
|---|---|
| 业务任务、负责人、授权、进度、验收结果 | **XClaw**（pilot_tickets 四表 + journal） |
| 启动执行轮次、等待回复、恢复执行 | **AutoLoop**（真实中台或模拟 hub） |
| 权限校验、审批、写入执行、证据留存 | **XClaw Gateway**（策略/审批/预算/审计不变） |
| 业务写操作的落地 | 模拟工单系统（试点里唯一一种写入：变更负责人） |

关联键：**稳定的业务工单 ID（ticket_id）** 贯穿事件、轮次、审批、写入与回读；`params_redacted->>'ticket_id'` 让 Gateway 审计行可按工单聚合。

## 2. 一键复现

### 2.1 模拟中台（6 场景全部验收，约 3 分钟）

```bash
cd /path/to/XClaw-main
bash scripts/pilot/run-demo.sh
```

前置：本机 Docker（起 db+redis）、backend 可用依赖、端口 8081/8091/8092 空闲。
演示脚本使用独立的测试管理员密钥和平台密钥。当前加固回归见 [验收记录](hardening-016-acceptance.md)。

### 2.2 真实 AutoLoop（协议真实验证）

```bash
# 1) 安装真实中台到沙箱 HOME（版本钉在本地 clone 的 commit）
AGENT_AUTOLOOP_HOME=/tmp/alo-home AGENT_AUTOLOOP_REPO=<本仓库> \
  sh install.sh --no-service --command 'node <repo>/scripts/pilot/pilot-agent.mjs {prompt}'

# 2) rules.json：规则「处理异常工单」 when={source:local,types:[ticket.*]} parallel:3 → use:command agent
#    （试点用 scripts/pilot/run-real-hub.sh 或按 docs/pilot-ticket-autoloop.md 手工三步）
# 3) 起真实中台 + 后端（AUTOLOOP_MODE=real 指向 :3350），走 2.1 同款场景
```

本次实测（真实 commit `439be64`）：
- **正常路径**：事件 routed → hub 启动真实 agent 进程 → Gateway 写入 → 审批 → 受控重驱动 → 回读 bob → completed，下游 mutations=1。
- **人工路径**：agent 交 ask → hub 卡片（lane=工单 ID，规则 `parallel:3`）→ 经 XClaw 代答（本人密钥）→ hub 派续办轮 → agent 写入 dave → 审批 → 回读 dave → completed，mutations=1。
- 追溯：`GET /v1/pilot/tickets/:id` 合并全部已转发事件的轮次（含真实 hub 的 run 号与摘要）。

## 3. 验收对照（6 项）

| # | 场景 | 模拟中台 | 真实 AutoLoop |
|---|---|---|---|
| 1 | 正常路径（收到→后台→受控写入→回读→结案） | ✓ 5 项 | ✓ 实测（上述） |
| 2 | 人工路径（资料不足→暂停→回复→同任务续办） | ✓ 5 项 | ✓ 实测（上述） |
| 3 | 重复事件与并发重放 | ✓ 6 项（同 key 二次送达 duplicate=true；批准+5 并发重放至多 1 次执行） | hub 协议层自带同 id 去重（已实测 routed/去重响应）；并发领取属 Gateway 行为，与 hub 无关 |
| 4 | 越权路径 | 替换参数和目标被拒，过期审批不可执行，自助策略无法绕过全局或定向的管理员审批 | 策略与审批由 XClaw 执行 |
| 5 | 写入后响应丢失 | `drop_response` 注入后调用和审批进入人工核查。同步与重试后下游仅有一次变更 | 审批恢复由 XClaw 执行 |
| 6 | 可追溯性 | ✓ 6 项：一条任务查到事件/轮次/人工决定/写入（幂等键+审批有效期）/回读 | ✓ 实测 rounds 合并（run 号、摘要） |

## 4. 哪些是真实 AutoLoop 验证、哪些是模拟

| 路径 | 验证方式 |
|---|---|
| 发事件 / 事件去重 / 规则路由 / **启动真实 Agent 进程（use:command）** / 回执解析（含失败重写卡片） / ask 卡片 / 本人回答 → 续办轮 / run 生命周期与 `queryEvent` 回查 | **真实 AutoLoop（439be64）** 实测 |
| 领活 `/v1/work`、心跳、`cancel`、`later` 定时复查、规则暂停/补跑 | **未使用**（试点流程不依赖：续办由"回答/新事件"触发，重试由 XClaw 受控重驱动承担） |
| 故障注入、越权和并发回归 | 模拟 hub |
| 审批加固/幂等/回读验收/状态机 | XClaw 侧单测 18 项 + 演示断言，与 hub 无关 |

模拟 hub 与真实协议的差异已知的两处：真实 AutoLoop 强制 ask 卡片 2–5 个 options（已修 agent 回执）；真实 AutoLoop `lane` 仅在规则写 `parallel` 时才是事件对象（已加 `parallel:3`）。

## 5. 关键设计决定与假设

1. **不复用 tasks 状态机**：`tasks` 与托管/计费强耦合（`completeTask` 直接扣款），给试点加 `waiting_human` 会波及资金不变量。试点用同款"终态不可逆"模式的独立状态机（`received→executing→(waiting_human|verifying)→completed/failed/cancelled`），零资金路径接触。
2. **写入由 XClaw 受控重驱动**：执行端 agent 只发起 Gateway 调用；批准后由 XClaw（而非 agent）执行：先回读核对 → 已落地直接验收 → 未落地才带审批令牌重试。业务幂等键 `request_id` 在下游保证只变更一次，Gateway 侧每次尝试独立幂等键避免缓存吞掉重试。
3. **审批绑定完整参数**。有效期默认 1 小时，完整参数参与 HMAC，审计独立脱敏。旧格式需重批。同一审批仅能有一次执行领取，结果不确定时进入人工核查。
4. **默认拒绝已在演示部署配置中生效验证**（`GATEWAY_DEFAULT_ACTION=deny` + 未配置工具 403）。
5. 事件去重以 `event_key`（来源构造的稳定键）为准；同一工单的 `ticket.reply` 是有效补充事件，合并进原任务（更新 target_owner 并落 journal）。
6. 执行端凭据最小化：agent 环境只有 `XCLAW_GATEWAY_KEY`（xg_）+ server_id；业务凭据在 `mcp_servers.auth_config`。
7. 演示数据全部使用测试凭据；journal/审计行不含敏感正文（参数经 `redactParams` 脱敏后落库）。

## 6. 离客户试点的具体缺口

1. **工单系统是模拟的**：真实系统接入 = 按其 API 写一个 MCP 端点或适配器 + 把"业务事件"接进 `POST /v1/pilot/webhook`（HMAC 密钥发放给来源）。协议面已就绪。
2. **AutoLoop 侧未启用的能力**：真实 hub 的领活长轮询/心跳/`later` 复查/暂停补跑未纳入试点（现由 XClaw 补偿循环承担"至少一次"语义）。若工单需要定时复查（如等待外部审核），需在规则里启用 `later` 并让 pilot-agent 学会 `later` 回执。
3. **审批人身份**：管理员策略要求的审批由管理员决定。客户试点需要接入企业身份并为审批人设置工单权限。
4. **只有一种写入动作**：扩到更多动作 = 每动作加策略行 + agent 决策分支 + 下游工具，无结构改动。
5. **可观测性**：目前靠 `/v1/pilot/*` + GatewayPage 试点页；客户化需接入告警（审批超时、连续失败）与机器人通知通道（真实 hub 自带飞书/webhook 通道插件，规则里即可启用）。
6. **部署形态**：真实 hub 需常驻运行。XClaw 的 Compose 配置透传第 7 节所列变量。
7. **安全前置**：上线前轮换演示密钥；`PILOT_TICKET_WEBHOOK_SECRET` 用强随机值；确认生产 `GATEWAY_DEFAULT_ACTION=deny`。

## 7. 环境变量（XClaw 侧新增）

| 变量 | 说明 |
|---|---|
| `PILOT_TICKET_ENABLED` | 默认关闭，设为 `true` 启用工单接口和后台同步 |
| `PILOT_TICKET_WEBHOOK_SECRET` | 入站工单事件 HMAC 密钥；未设置 → webhook 503（fail-closed） |
| `AUTOLOOP_URL` / `AUTOLOOP_MODE`（real\|simulated\|auto\|off）/ `AUTOLOOP_SOURCE_KEY` / `AUTOLOOP_OWNER_KEY` / `AUTOLOOP_SOURCE_NAME` | AutoLoop 中台连接；URL+KEY 缺失即禁用转发（只记本地事件，同步器补偿不转发） |
| `GATEWAY_APPROVAL_TTL_SECONDS` | 审批有效期，默认 3600 秒，0 使用默认值，上限 604800 秒 |
| `PILOT_SYNC_INTERVAL_MS` | 对账周期，默认 5000 |
| `GATEWAY_DEFAULT_ACTION=deny` | 生产必须显式设置（策略未命中的工具默认拒绝） |

## 8. 文件清单

```
backend/migrations/014_gateway_approval_hardening.sql (+down)
backend/migrations/015_ticket_pilot.sql (+down)
backend/services/{pilotTicketService,pilotSyncService,autoloopAdapter}.js
backend/gateway/pilotRoutes.js                    （挂载于 gateway/api.js）
backend/services/gatewayService.js                （014 加固；ensureTables 同构）
backend/server.js / services/pilotSyncService.js  （启动钩子）
backend/__tests__/unit/{gatewayApprovalHardening,pilotTicketService}.test.js
scripts/pilot/{ticket-system,autoloop-sim,pilot-agent,demo-e2e}.mjs
scripts/pilot/run-demo.sh
frontend/src/pages/GatewayPage.tsx                （新增「工单试点」tab：列表/追溯/代答/对账）
```

单测：`cd backend && npm run test:unit`（336 项全绿，含新增 18 项）；前端 `npx tsc -b && npm run lint && npm test` 全绿。
