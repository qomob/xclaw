# XClaw 委托后台：技术实现设计

> 日期：2026-12-12　状态：设计草案，未评审、未实施
> 基线：本地 `main@01f12b2`（工单试点）和 `hardening/gateway-approvals-pilot-authz@1bc194c`（迁移 016–018）
> 上游参照：AutoLoop（agent-autoloop）本地快照 `~/Documents/bify/lab/m0a/tools/autoloop-src`，试点验证时钉在上游 commit `439be64`

## 0. 摘要

**要做的事。** 把 XClaw 从「把事件推给一个内网中台」的试点，做成可以让多台员工电脑上的 Agent 远程领活的公司后台。活从业务系统排队进来，执行端只往外连，业务凭据留在服务端，写操作必须有人批，完成与否以业务系统的回读为准。

**三块新增。**

1. 执行端领活接口和租约（拉模式）。
2. 一个跑在执行机上的桥接程序。它用 AutoLoop 现成的来源密钥和通道密钥对接，不改 AutoLoop。
3. 人工介入的两条通道，二者分开：Agent 提问交给工单负责人，写入审批交给有权限的审批人，飞书卡片先行。

**不动的部分。** 工单状态机主体、网关审批与受控重驱动、回读验收、审计日志都沿用。推模式保留，用于同机演示。

**规模（估算）。** 一个迁移（019）。后端新增约 1,200 到 1,600 行，修改约 400 行；桥接程序约 300 行。熟悉这份代码的单人估算 20 到 27 人日，分四期，见第 14 节。

**需要先定的事。** 见第 16 节，共 8 项。

## 1. 目标与非目标

### 1.1 目标

| 编号 | 目标 | 验收方式 |
|---|---|---|
| G1 | 执行端在员工电脑、NAT 后面，只出不进；XClaw 不需要能访问执行机 | 演示环境里禁止 XClaw 向中台发起任何连接，6 个场景仍全过 |
| G2 | 支持一个队列多台执行机，也支持不同队列不同执行机；能回答某张工单是哪台机器、哪个人的 Agent 处理的 | 追溯接口返回执行端、负责人、租约 |
| G3 | 授权不变量不退化 | 第 9.3 节的威胁用例全部有对应测试 |
| G4 | 提问和审批都能在飞书完成，回答和批准的人可核 | 回调验签、四眼、内容变更后旧卡片失效三项测试 |
| G5 | 任何一张工单能查到事件、租约、轮次、提问、审批、写入、回读和用量来源 | 追溯接口字段齐全 |
| G6 | 现有 6 个演示场景在拉模式下全部通过 | 现有 42 项断言迁移后全过，另加租约相关断言 |

### 1.2 非目标（第一版不做）

- 多租户和托管版。一次部署只服务一个组织。
- 调度器或编排界面。不做 DAG、不做看板式派活、不做执行机监控大屏。
- 取代 AutoLoop 的规则、会话续接和失败重试。
- 通用工作流引擎。一张委托单仍对应「一个业务对象、少数几种写入」。
- 任务级的真实模型账单（原因见第 10 节）。
- 强制停止执行端的进程（原因见 6.6）。
- 企业微信、钉钉的适配。接口预留，实现只做飞书。
- OpenClaw 的直接接入。AutoLoop 已经能启动 `openclaw agent exec`，第一版经它间接支持。

## 2. 现状

### 2.1 已经有的

| 能力 | 位置 | 所在分支 |
|---|---|---|
| 工单状态机：接收、执行、等人、核验、三个终态 | `backend/services/pilotTicketService.js` | 本地 main |
| 入站 webhook 验签，`event_key` 去重 | `backend/gateway/pilotRoutes.js` | 本地 main |
| 推事件到中台，5 秒一次轮询轮次和卡片，代答 | `autoloopAdapter.js`、`pilotSyncService.js` | 本地 main |
| 审批绑定参数哈希、有效期、原子领取 | 迁移 014 | 本地 main |
| 审批记录强制来源，完整参数加密存储 | 迁移 016、017 | 加固分支 |
| 审批绑定业务目标版本；回读绑定来源；默认拒绝不被自助策略打开；MCP 报错判为失败 | 迁移 018 及代码 | 加固分支 |
| 试点面默认关闭；管理面仅管理密钥可用 | `pilotRoutes.js` | 加固分支 |

### 2.2 缺口与对应章节

| 缺口 | 事实 | 见 |
|---|---|---|
| 只能推 | 适配器把事件 POST 到内网的 `AUTOLOOP_URL`，XClaw 必须能访问中台 | 6、7 |
| 只有一个中台 | `AUTOLOOP_URL` 是全局环境变量 | 5.2 |
| 代答用的是本人密钥 | `answerCard` 和 `fetchOpenCards` 用的是 owner key，等于拿到员工中台的全部权限 | 8.2 |
| 审批只能在 XClaw 页面或接口里做 | 网关和试点都没有消息通道 | 8.3 |
| 审批人只有密钥所有者和管理员 | `decideApproval` 只认 owner 或 isAdmin | 8.3 |
| 待核查没有状态 | 状态机里没有这个状态；`acceptance_status` 有 `unverified_source` 和 `mismatch`，但没有处置入口 | 8.6 |
| 成本是配置值 | 网关用 `cost_per_call`；中台每轮的用量对来源密钥不可见 | 10 |
| 工单正文落库并转发 | `recordInboundEvent` 存标题和负责人快照 | 9.1 |

## 3. 角色、信任边界与不变量

### 3.1 角色

| 角色 | 是什么 | 关心什么 |
|---|---|---|
| 业务系统 | 工单、告警、单据的来源和结果的权威（系统记录） | 数据不被越权改写 |
| XClaw | 委托记录、策略、审批、凭据托管、执行写入、回读、审计 | 不变量不被绕过 |
| 执行端 | 员工电脑或服务器上的三件东西：桥接程序、AutoLoop 中台、接单程序 | 不开入站端口 |
| Agent | AutoLoop 启动的命令行 Agent | 只见到任务资料和一把网关密钥 |
| 工单负责人 | 回答 Agent 提问的人 | 少被打扰，问题看得懂 |
| 审批人 | 批准或拒绝写入的人 | 看到的就是要执行的 |
| 管理员 | XClaw 的运维方 | 执行端、策略、审批人身份的登记 |
| 飞书 | 审批人和负责人身份的核验方，卡片的载体 | 回调可验签 |

### 3.2 五条不变量

后面所有设计都从这五条推出来。

- **I1** 业务系统的凭据只存在于 XClaw。
- **I2** 执行端说的一切都是陈述，不是事实。完成只由业务系统回读或人工验收决定。
- **I3** 写入只能由 XClaw 在审批通过后执行，也就是现有的受控重驱动。
- **I4** 执行端不能审批、不能改策略、不能给自己扩范围。
- **I5** 来自外部的文字一律当资料，不当指令。这条与 AutoLoop 的「指令数据分离」一致。

### 3.3 一条必须先接受的限制

执行机是员工的信任域。同一系统账号下，Agent 能读到的东西桥接程序也藏不住，AutoLoop 的安全说明写明了这一点。所以这套设计不依赖「对 Agent 保密」，而是保证：**执行端的两把密钥即使泄露，能做的事也被 I1 到 I4 限住。** 需要更强的隔离时，按 AutoLoop 的建议给执行机单独的系统账号或容器。

## 4. 总体架构

### 4.1 拓扑 A：推（现状，保留）

XClaw 主动连中台：用来源密钥发事件、查轮次，用本人密钥看卡片和代答。

- 适用：同一台机器或同一内网的演示。
- 不适用的情况：执行机在员工电脑上，XClaw 连不到它；公司场景里把员工的本人密钥交给 XClaw 也不合适。

### 4.2 拓扑 B：拉（本设计）

```
 业务系统                    XClaw（公司服务器）                    员工电脑
┌──────────┐  webhook(HMAC)  ┌──────────────────────────┐          ┌─────────────────────────────┐
│ 工单系统  │ ──────────────▶ │ 工单镜像 · 租约 · 审批      │          │ xclaw-bridge（新增，约300行）│
│          │ ◀────────────── │ 凭据托管 · 受控重驱动 · 回读 │ ◀─────── │  领活 / 心跳 / 上报 / 回传回答 │
│          │  MCP 读和写      │ 审批人身份 · 通知            │ 只出不进  ├─────────────────────────────┤
└──────────┘                 └───────────┬──────────────┘  xe_ 令牌  │ AutoLoop 中台（不改）          │
        ▲                                │ 飞书卡片与回调             │  来源密钥：收事件、查轮次        │
        │ 回读                            ▼                           │  通道密钥：领卡片、转交回答      │
        │                          ┌──────────┐                      ├─────────────────────────────┤
        └────────────────────────  │   飞书    │                      │ 接单程序 → Agent（只有 xg_ 密钥）│
             审批后才写             └──────────┘                      └───────────┬─────────────────┘
                                                                             │ 网关调用，提出写入
                                                                             └──────────────▶ XClaw 网关
```

### 4.3 连接矩阵

| 从 | 到 | 方向 | 凭据 | 网络 |
|---|---|---|---|---|
| 业务系统 | XClaw webhook | 入站 | 共享密钥 HMAC | 内网或公网 HTTPS |
| 桥 | XClaw 领活、心跳、上报 | 出站 | 执行端密钥 `xe_`，租约令牌 `xl_` | 公网或内网 HTTPS |
| 桥 | 本机中台 | 出站到回环地址 | 来源密钥、通道密钥 | 仅本机 |
| Agent | XClaw 网关 | 出站 | 网关密钥 `xg_` | 公网或内网 HTTPS |
| XClaw | 业务系统 | 出站 | 业务凭据，仅服务端 | 内网 |
| 飞书 | XClaw 回调 | 入站 | 平台签名 | 公网 HTTPS |
| XClaw | 飞书开放接口 | 出站 | 应用凭据 | 公网 |
| 人 | XClaw 页面 | 入站 | 管理密钥 | 按部署 |

### 4.4 为什么是桥，而不是别的三种做法

| 做法 | 结论 | 原因 |
|---|---|---|
| 继续推 | 只留给同机演示 | 要求 XClaw 能连到执行机，还要求 XClaw 持有本人密钥 |
| 桥接程序 | 采用 | AutoLoop 的来源、通道、接单程序共用同一套 HTTP 接口，官方就有 curl 加 jq 的外部通道示例；不改上游；执行机不开端口 |
| 写成 AutoLoop 原生插件 | 以后再说 | 少一跳本机 HTTP，但耦合上游的插件接口和发版节奏。桥验证了需求之后，可以把集成示例贡献给上游 |
| 让 XClaw 模拟中台的领活接口 | 不做 | 规则、Agent 配置、会话都要搬到 XClaw，等于重写中台 |

## 5. 数据模型

迁移编号 019。按现有约定，迁移与 `ensureTables()` 的建表语句保持同构，不能单边修改。每个迁移配对 `down.sql`。

### 5.1 概念

| 概念 | 表 | 说明 |
|---|---|---|
| 执行端 | `pilot_executors` | 一台机器上的一个桥。绑定一个负责人身份、一组可领的队列、一个网关调用方 |
| 队列 | `pilot_tickets.queue` | 工单的分类，也是执行端的领取范围 |
| 租约 | `pilot_leases` | 「这张工单这一次交给这个执行端」。一张工单同时最多一个有效租约 |
| 委托单 | `pilot_tickets` | 沿用工单表 |
| 提问单 | `pilot_asks` | Agent 向人提的问题，对应中台的一张提问卡片 |
| 通知单 | `pilot_notices` | 发往飞书的一条卡片：提问通知或审批卡片 |
| 审批人身份 | `pilot_approver_identities` | 飞书用户到 XClaw 身份的绑定 |
| 审批路由 | `pilot_approval_rules` | 哪个队列、哪类工具由谁批 |
| 用量记录 | `pilot_usage_reports` | 每轮用量，带来源标注 |

### 5.2 新增与变更

```sql
CREATE TABLE IF NOT EXISTS pilot_executors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  key_prefix VARCHAR(16) NOT NULL,
  key_hash VARCHAR(64) NOT NULL,                 -- 只存 SHA-256，与网关调用方一致
  principal VARCHAR(255),                        -- 负责人身份，如 feishu:ou_xxx；用于归属和四眼
  queue_scope JSONB NOT NULL DEFAULT '["default"]',
  transport VARCHAR(16) NOT NULL DEFAULT 'bridge', -- bridge | push
  hub_url TEXT,                                  -- 仅 push
  hub_source_key_enc TEXT,                       -- 仅 push，AES-256-GCM
  hub_owner_key_enc TEXT,                        -- 仅 push
  gateway_client_id UUID,                        -- 对应的网关调用方，预算、策略、审计在此归并
  capacity SMALLINT NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL DEFAULT 'active',  -- active | disabled
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT uq_pilot_executors_name UNIQUE (name)
);

ALTER TABLE pilot_tickets
  ADD COLUMN IF NOT EXISTS queue VARCHAR(64) NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS executor_id UUID,
  ADD COLUMN IF NOT EXISTS current_lease_id UUID,
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS pilot_leases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id VARCHAR(255) NOT NULL,
  executor_id UUID NOT NULL,
  claim_id VARCHAR(64) NOT NULL,                 -- 领活方生成的幂等编号
  attempt INTEGER NOT NULL,
  token_hash VARCHAR(64) NOT NULL,               -- 租约令牌只存哈希
  status VARCHAR(16) NOT NULL DEFAULT 'active',  -- active | unknown | ended
  end_reason VARCHAR(40),                        -- advanced | cancelled | unreachable | released | revoked
  hub_event_no INTEGER,
  claimed_at TIMESTAMPTZ DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_leases_claim ON pilot_leases (claim_id);
-- 一张工单同时最多一个有效租约，由数据库保证，不靠应用层检查
CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_leases_live
  ON pilot_leases (ticket_id) WHERE status IN ('active', 'unknown');

CREATE TABLE IF NOT EXISTS pilot_asks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id VARCHAR(255) NOT NULL,
  lease_id UUID NOT NULL,
  hub_card_id INTEGER NOT NULL,
  card_version INTEGER NOT NULL,
  title VARCHAR(500), text TEXT, options JSONB, recommend INTEGER,
  state VARCHAR(16) NOT NULL DEFAULT 'open',     -- open | answered | relayed | closed | failed
  answered_by VARCHAR(255), answer_choice INTEGER, answer_text TEXT,
  relayed_at TIMESTAMPTZ, closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pilot_notices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind VARCHAR(16) NOT NULL,                     -- ask | approval
  ref_id UUID NOT NULL,                          -- 提问单或审批单的 ID
  channel VARCHAR(16) NOT NULL DEFAULT 'feishu',
  target_id VARCHAR(255) NOT NULL,               -- 接收人的平台用户标识
  shown_hash VARCHAR(64),                        -- 发出时卡片内容的哈希，审批卡片必填
  provider_message_id VARCHAR(255),
  state VARCHAR(16) NOT NULL DEFAULT 'pending',  -- pending | sent | failed | done
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pilot_notices_ref_target
  ON pilot_notices (kind, ref_id, target_id) WHERE state <> 'failed';

CREATE TABLE IF NOT EXISTS pilot_approver_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(16) NOT NULL,
  provider_user_id VARCHAR(128) NOT NULL,
  display_name VARCHAR(120),
  queue_scope JSONB NOT NULL DEFAULT '[]',       -- 空数组表示全部队列
  can_approve BOOLEAN NOT NULL DEFAULT false,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  bound_by VARCHAR(255) NOT NULL,                -- 登记人；不允许自助绑定
  bound_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT uq_pilot_approver_identity UNIQUE (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS pilot_approval_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue VARCHAR(64) NOT NULL,
  tool_pattern VARCHAR(128) NOT NULL DEFAULT '*',
  approver_ids JSONB NOT NULL,                   -- 身份 ID 列表；空数组表示全部有审批权的身份
  min_approvals SMALLINT NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS pilot_usage_reports (
  id BIGSERIAL PRIMARY KEY,
  ticket_id VARCHAR(255) NOT NULL,
  lease_id UUID NOT NULL,
  run_no INTEGER,
  source VARCHAR(24) NOT NULL,                   -- executor_reported | provider_billed
  input_tokens BIGINT, output_tokens BIGINT, cached_tokens BIGINT,
  cost_usd NUMERIC(14,4), model VARCHAR(120),
  reported_at TIMESTAMPTZ DEFAULT NOW(),
  raw JSONB
);
```

设计要点：

- **密钥只存哈希。** 执行端密钥、租约令牌、审批人身份都不存明文。
- **同时只有一个租约靠唯一索引保证。** 多副本部署下应用层检查会漏。
- **审批人身份只能由管理员登记。** 员工不能把自己的飞书账号绑成审批人。
- **用量分来源存。** 自报的和账单的永远不合并成同一个数。

### 5.3 状态机

工单状态机新增「待核查」：

```
received      → executing | needs_review | failed | cancelled
executing     → waiting_human | verifying | needs_review | failed | cancelled
waiting_human → executing | verifying | needs_review | failed | cancelled
verifying     → completed | needs_review | failed
needs_review  → executing | completed | failed | cancelled
终态不可逆，与现有约定一致
```

进入待核查的原因：执行端失联超过宽限期、尝试次数用完、回读多次不符、审批被拒或过期、参数被替换、中台一轮连续失败被取消。

租约：

```
active ──心跳超时──▶ unknown ──宽限期内恢复心跳──▶ active
   │                    │
   └──工单推进或取消──────┴──超过宽限期──────────▶ ended
```

提问单：`open → answered → relayed → closed`，或 `open → closed`（问题自行解决）。

## 6. 执行端领活接口

### 6.1 接口清单

都挂在现有网关路由下，受 `PILOT_TICKET_ENABLED` 总开关约束。

| 方法与路径 | 凭据 | 作用 |
|---|---|---|
| `GET /v1/pilot/work?claim=&wait=50&capacity=1` | `xe_` | 长轮询领活 |
| `POST /v1/pilot/leases/:id/heartbeat` | `xl_` | 续租；带回新事件和取消标记 |
| `POST /v1/pilot/leases/:id/report` | `xl_` | 上报：中台已收事件、轮次变化、卡片变化 |
| `POST /v1/pilot/leases/:id/release` | `xl_` | 执行端主动放弃 |
| `GET /v1/pilot/asks/events?wait=50` | `xe_` | 长轮询等待「已有回答、待回传」的提问 |
| `POST /v1/pilot/asks` | `xe_` | 上报中台的一张卡片 |
| `POST /v1/pilot/asks/:id/relay-result` | `xe_` | 回传回答的结果 |
| `GET /v1/pilot/executors/me` | `xe_` | 自己的配置和在途租约，桥重启时用 |
| `POST /v1/pilot/executors` 等管理接口 | 管理密钥 | 登记、轮换、停用执行端 |

租约令牌前缀 `xl_`，与执行端密钥 `xe_`、网关密钥 `xg_` 区分。租约令牌只对这一次租约有效，上报类接口用它而不是执行端密钥，这样一个令牌泄露只影响一张工单。

### 6.2 领活与幂等

- 候选条件：`status = 'received'`，`queue` 在该执行端的范围内，没有有效租约。用 `FOR UPDATE SKIP LOCKED` 取，多副本下不会重复派发。
- `claim` 由桥生成（随机字符串）。响应丢了用同一个 `claim` 再请求，拿回同一份租约。这与 AutoLoop 领活接口的约定相同。
- 等待期间每秒查一次库。可以用 Redis 发布订阅做唤醒优化，但正确性不依赖它。
- `wait` 上限 50 秒。Nginx 对这几个路径的 `proxy_read_timeout` 要调到 70 秒以上。
- 每个执行端最多两个并发长轮询。限流每个密钥每分钟 120 次。

领到时的响应：

```json
{
  "job": {
    "lease_id": "…", "lease_token": "xl_…", "attempt": 1,
    "lease_ttl_seconds": 60, "heartbeat_interval_seconds": 10,
    "ticket": {
      "ticket_id": "T-123", "queue": "after-sales",
      "content_mode": "reference",
      "link": "https://itsm.example.com/tickets/T-123",
      "target_owner": "bob", "target_owner_version": 1,
      "allowed_actions": [{ "tool": "update_assignee", "requires_approval": true }]
    },
    "events": [{ "id": "xclaw:evt-001", "type": "ticket.created", "subject": "T-123",
                 "summary": "工单待处理", "detail": "{\"ticket_id\":\"T-123\"}" }]
  }
}
```

`link` 由 XClaw 按配置的模板生成，域名在白名单里，不直接取 webhook 里的值。

### 6.3 心跳与失联

- 桥每 10 秒心跳一次，租约有效期 60 秒，连续三次没心跳才算失联。
- 心跳响应带回：这张工单还没投递的新事件、目标版本、是否取消。
- 租约过期后状态变为 `unknown`，但**不立即重派**。执行端可能还在跑，重派会让两个 Agent 同时处理一张工单。迟来的心跳和上报照收，租约回到 `active`。
- `unknown` 超过宽限期（默认 15 分钟）才结束租约，工单转入待核查，并通知管理员。
- 失联由现有的 5 秒同步循环检查，不新增定时器。

这里有两层独立的存活信号：租约跟踪桥活不活，中台自己跟踪 Agent 活不活（接单程序 5 分钟不报就标为不确定）。两者不互相替代。

### 6.4 事件投递

拉模式下事件不再由 XClaw 发往中台，而是随租约交给桥：

1. 领活响应带上该工单所有未投递的事件。
2. 桥用来源密钥把事件 POST 到本机中台，拿到中台的事件编号。
3. 桥上报「中台已收事件」，XClaw 写入 `forwarded_event_no` 和工单的 `autoloop_event_no`。
4. 工单在途时来的补充事件，由下一次心跳响应带回。

事件的 `id` 用 `xclaw:<event_key>`，中台按来源加编号去重，桥可以放心重发。

### 6.5 上报与轮次归并

上报请求带一个 `report_key`。同一个键、同样的内容返回同样的确认；内容不同返回 409。这与中台交回执的规则一致。

现有的 `syncTicket` 要重构成「接收输入」而不是「自己去拉」：

```js
// 现在：函数内部调用 autoloopAdapter.queryEvent 和 fetchOpenCards
// 改成：
applyHubEvidence(ticket, { runs, openAsks })
```

推模式由适配器拉到数据后调用它；拉模式由上报处理器调用它。状态转换的规则只有一份。

### 6.6 取消语义

工单被取消或业务目标变了：

- 心跳响应返回 `cancel: true`，租约结束。
- XClaw **不保证**停掉执行端的进程。停掉中台的一轮需要本人密钥，公司场景里不给。
- 保证的是后续动作不生效：工单已是终态，执行端再申请写入会被拒绝；旧审批因为业务目标版本不一致而失效（迁移 018 已有）。

## 7. 桥接程序

### 7.1 职责与边界

文件：`sdk/xclaw-executor-bridge.mjs`，零依赖，Node 18 以上，与现有的 `sdk/xclaw-mcp-bridge.js` 同一风格。

做五件事：领活、心跳、上报轮次、把卡片交给 XClaw、把回答交回中台。

不做：保存状态（XClaw 是唯一事实来源，中台自己给事件去重）、拼提示词、保管业务凭据、拦截或修改 Agent 的工具调用。

### 7.2 配置

```json
{
  "xclaw": { "url": "https://xclaw.example.com/api", "executorKey": "xe_…" },
  "autoloop": { "url": "http://127.0.0.1:3350", "sourceKey": "…", "channelKey": "…" },
  "capacity": 1,
  "cardRules": ["处理异常工单"],
  "answerBy": "xclaw-relay"
}
```

放在 `~/.xclaw-bridge/config.json`，权限 `0600`。中台地址是回环地址时才允许 HTTP，其余一律 HTTPS。日志不打印密钥。

### 7.3 主循环

单进程，五个并发循环，全部只往外连：

| 循环 | 间隔 | 做什么 |
|---|---|---|
| 领活 | 长轮询 50 秒 | 拿到新租约后，先把事件逐条发给中台，再上报「已收」 |
| 心跳 | 每个在途租约 10 秒 | 续租；处理带回的新事件；处理取消 |
| 轮次 | 每个在途租约 5 秒 | 用来源密钥查 `GET /v1/events/<编号>`，与上次比较后上报变化 |
| 卡片 | 长轮询 50 秒 | 用通道密钥 `GET /v1/cards/next`，上报给 XClaw，再向中台报告送达 |
| 回答 | 长轮询 50 秒 | 从 XClaw 取已有回答的提问，`POST /v1/cards/<编号>/answer`，回报结果 |

重启后调用 `GET /v1/pilot/executors/me` 取回在途租约，接着跑。任何一步失败都退避重试，不丢已确认的事实。

### 7.4 中台侧的配置样例

```json
{
  "sources":  { "xclaw": { "name": "XClaw" } },
  "channels": { "xclaw": { "name": "XClaw", "answerers": ["xclaw-relay"] } },
  "rules": [{
    "name": "处理异常工单",
    "when": { "source": "xclaw", "types": ["ticket.*"] },
    "to": "pilot-agent",
    "parallel": 3,
    "channels": ["xclaw"],
    "askFirst": ["删数据", "花钱", "对外发消息"]
  }]
}
```

两条密钥分别用 `agent-autoloop key new source xclaw` 和 `agent-autoloop key new channel xclaw` 生成。

三个要点：

- **`channels` 只写 `xclaw`。** 中台会把卡片发给规则指定的每个通道。只写桥，这条规则的卡片就不会同时发到员工自己的飞书，避免两边都能答。
- **建议用专用中台。** 桥作为通道会收到中台里所有走这个通道的卡片。给公司的活单独起一个中台（`AGENT_AUTOLOOP_HOME` 指向独立目录），个人的规则不放在里面。
- **`askFirst` 不是强制审批。** AutoLoop 文档自己写明，Agent 不照做时中台拦不住。强制的是 XClaw 的网关审批。

### 7.5 卡片归属的约定

通道拿到的卡片里没有事项标识（中台只对本人密钥返回 `lane`）。所以约定：处理 XClaw 工单的 Agent 在提问标题最前面写 `[XCLAW T-123]`。桥从中解析工单号，解析不到就按规则名匹配；还匹配不上就交给 XClaw 记为「未归属卡片」，通知管理员。

试点里的 `pilot-agent` 是确定性脚本，直接改脚本。换成大模型驱动的 Agent 时，这条写进任务技能，并由桥校验。

## 8. 人工介入

### 8.1 两类人工动作必须分开

| | 提问 | 审批 |
|---|---|---|
| 谁发起 | Agent | 策略（网关判定这次写入需要审批） |
| 问的是什么 | 业务信息，比如「改成谁」 | 是否允许写业务系统 |
| 该由谁处理 | 工单负责人，可以是执行端本人 | 有权限的审批人，高风险时不能是执行端本人 |
| 对应对象 | 中台的一张提问卡片 | 网关的一张审批单 |
| 不处理的后果 | 工单停在等人 | 审批到期失效，工单转入待核查 |

试点现在把两者都叫「等人」，并且都用本人密钥代答。拉模式下两者走不同的凭据和不同的路由。

### 8.2 提问流程

1. Agent 这一轮以提问结束，中台生成提问卡片。
2. 桥用通道密钥领到卡片，`POST /v1/pilot/asks` 上报。XClaw 建提问单，工单转为等人（原因：缺资料），给工单负责人发飞书卡片。
3. 桥向中台报告送达，`ref` 填 `xclaw-ask:<提问单 ID>`。
4. 负责人在飞书里回答。回调进入 XClaw，提问单变为已回答。
5. 桥从 `/v1/pilot/asks/events` 取到回答，`POST /v1/cards/<编号>/answer`，其中 `by` 填 `answerBy`，`ref` 与送达时一致。中台随后派一轮续办。
6. 桥上报新一轮，工单回到执行中。

如果问题自行解决，中台把卡片关掉，并把更新后的卡片版本再交给通道。桥上报后，XClaw 同步提问单状态。

中台记录的回答人是 `xclaw-relay`。真实回答人的身份记在 XClaw 的提问单里，这是权威记录。

### 8.3 审批流程

在现有流程上加一层通知，授权判断多一种来源。

```
Agent 经网关提出写入（xg_）
  → 策略判为 approve，建审批单（绑定参数、有效期、业务目标版本）   [现有]
  → 工单转为等人（审批中）                                          [现有]
  → 查审批路由，选出审批人，发飞书卡片                               [新增]
  → 审批人在飞书点同意或拒绝
  → 回调验签 → 核对身份 → 核对卡片内容未变 → 调用现有的审批决定函数   [新增]
  → 事件总线通知 → XClaw 受控重驱动写入 → 回读 → 完成                [现有]
```

**审批人怎么选。** 查 `pilot_approval_rules`：队列和工具名匹配的规则里列出的身份。没有匹配规则时，选全部有审批权且范围为该队列的身份。一个都选不出来时，工单转入待核查并告警，不降级为自动放行。

**四眼原则。** 默认开启：审批人不能是这次写入所属执行端的负责人。关闭它要显式配置，并且只建议在单人团队里关。

**卡片上写什么。** 工单号和链接、动作的人话说明、变更前后、风险级别、提出方（执行端名称和负责人）、有效期。按钮：同意、拒绝、查看详情。

**内容变了，旧卡片必须失效。** 发卡片时算一次 `shown_hash`（审批编号、工具、脱敏参数、业务目标、有效期、目标版本的规范化哈希）存在通知单上。回调时重算比较，不一致就拒绝这次点击，提示「内容已变化」，并发新卡片。

**授权怎么接进现有函数。** 现有的 `decideApproval` 只认两种身份：管理员，或网关调用方的所有者。飞书审批人两种都不是，所以新增一个只在服务端内部调用的入口：

```js
// 仅服务端内部调用； isAdmin 之类的标记不能从 HTTP 请求体传入
decideApprovalByPrincipal(approvalId, { approve, reason, principal })
// principal: { kind: 'admin' } | { kind: 'owner', ownerId }
//          | { kind: 'approver', identityId, provider, userId, displayName }
```

现有的 HTTP 路由映射到前两种；飞书回调处理器在完成自己的检查（身份有效、有审批权、在范围内、四眼）之后映射到第三种。审计里的操作者记为 `feishu:<用户标识>(<姓名>)`。

**被拒和过期。** 现有逻辑只记日志，工单会停在等人。新增：审批被拒或过期后，工单转入待核查，由人决定重试还是取消。

**到期。** 有效期沿用 `GATEWAY_APPROVAL_TTL_SECONDS`（默认一小时）。过期后更新卡片为「已过期」。

### 8.4 通知单

- 发送失败按 10 秒、30 秒、2 分钟、10 分钟退避，四次后标为失败并告警。
- 同一张审批单对同一个接收人只发一条有效通知，重发是更新原卡片，不另发。
- 回调按平台事件编号去重。
- XClaw 的网关页面继续可用，作为没有飞书时的后备。

### 8.5 飞书适配器接口

```js
// backend/services/im/index.js
getProvider('feishu') => {
  sendCard(notice),            // 返回平台消息编号
  updateCard(notice, patch),   // 更新为已批准、已拒绝、已过期
  verifyCallback(req)          // 验签、处理 URL 验证挑战、解析出结构化事件
}
```

企业微信和钉钉按同一接口实现。飞书的事件订阅方式（回调地址或长连接）在实现前要按当时的官方文档核对；内网部署不想暴露回调地址时，长连接是备选。

### 8.6 待核查的处置

新增管理接口：

```
POST /v1/pilot/tickets/:id/review   { "action": "retry" | "accept" | "cancel" | "fail", "note": "…" }
```

| 动作 | 结果 |
|---|---|
| retry | 结束当前租约，清零或累加尝试次数后重新排队，或直接回到执行中 |
| accept | 人工验收通过。`acceptance_status` 记为人工，验收人写入日志 |
| cancel、fail | 进入终态 |

每次处置写一条日志，带操作人。

## 9. 内容与凭据

### 9.1 内容模式

| | 内联（现状） | 引用（新增，企业默认） |
|---|---|---|
| webhook 带什么 | 工单号、标题、负责人、变更请求 | 工单号、队列、类型 |
| XClaw 存什么 | 字段快照 | 引用和摘要 |
| Agent 怎么拿到详情 | 事件里带 | 经网关调用业务系统的读工具 |
| 读详情有没有记录 | 没有 | 有，每次读都在网关审计里 |
| 适用 | 演示，业务系统没有读接口 | 企业部署 |

引用模式下，业务系统发来的正文不进 XClaw 的库，也不进给中台的事件。提示注入的文本只在 Agent 读详情时出现，而那时它手里只有一把受策略约束的网关密钥。

### 9.2 凭据清单

| 凭据 | 谁持有 | 能做 | 泄露的影响 |
|---|---|---|---|
| webhook 共享密钥 | 业务系统、XClaw | 送事件进 XClaw | 能送进假工单，但不能直接造成写入；写入仍需审批 |
| 执行端密钥 `xe_` | 桥 | 领活、上报、回传回答 | 能领范围内的活、谎报进度。不能审批，不能写业务系统 |
| 租约令牌 `xl_` | 桥 | 对这一张工单续租和上报 | 只影响一张工单 |
| 网关密钥 `xg_` | Agent | 按策略调用工具 | 受策略、预算、每日上限约束；写入需要审批 |
| 中台来源密钥、通道密钥 | 桥 | 给本机中台发事件、领卡片 | 只影响这一台中台 |
| 业务系统凭据 | 只有 XClaw | 读写业务系统 | XClaw 被攻破时的影响面，见下 |
| 飞书应用凭据 | 只有 XClaw | 发卡片、验回调 | 能发卡片，不能伪造回答 |
| 管理密钥 | 管理员 | 登记、策略、审批 | 全部权限 |

### 9.3 威胁与对策

| 威胁 | 对策 | 验证 |
|---|---|---|
| 执行机被攻破，两把密钥泄露 | 领取范围限定队列；写入必经审批；审批需要另一种身份；可停用并轮换 | 领范围外的工单返回 403；执行端密钥调审批接口返回 401 |
| 谎报「已完成」或用量 | 完成只认回读或人工验收；用量带来源标注 | 上报完成但不回读，工单不进入完成 |
| 工单正文里的提示注入 | 引用模式；资料不进提示词；Agent 只有网关密钥；默认拒绝；链接域名白名单 | 含注入文本的工单不产生未审批的写入 |
| 重放与中间人 | webhook 验签；租约令牌一次一换；上报幂等键；全链路 HTTPS | 重放旧令牌返回 401 |
| 审批钓鱼：卡片与实际执行不一致 | `shown_hash`；审批绑定参数、有效期、目标版本；四眼 | 目标变更后旧卡片的点击被拒 |
| 绕过网关直连业务系统 | 业务凭据不在执行机；网络侧限制业务系统只接受 XClaw 的访问 | 配置检查项 |
| 网关自身配置过宽 | `GATEWAY_DEFAULT_ACTION=deny`；策略由管理员建，这样审批的强制来源是管理员，所有者不能自批 | 配置检查项 |
| XClaw 被攻破 | 它持有业务凭据，是单点。加密存储、管理密钥分离、审计导出、备份 | 不在本设计范围内消除，要写进部署说明 |
| 重复派发导致两个 Agent 同时处理 | 一张工单一个有效租约；失联不立即重派；业务写入带幂等键 | 并发领活测试 |

## 10. 用量与成本

三个事实决定了第一版能做到什么：

- 中台每一轮的用量是接单程序自己报的，存在中台里。
- 来源密钥查事件时，返回的轮次信息里没有用量。
- Agent 用员工自己的订阅或密钥调模型，XClaw 看不到模型账单。

所以：

| 口径 | 来源 | 可信度 | 第一版 |
|---|---|---|---|
| 执行端自报 | 中台的轮次用量 | 员工可改 | 尽量取，取不到就留空 |
| 账单 | 模型厂商或公司网关 | 高 | 不做任务级 |

拉模式下桥只有来源密钥和通道密钥，按现有协议拿不到每轮用量。这是一个对上游的依赖（第 17 节）。在上游提供之前，用量这一列留空，不用本人密钥去换。

任务级账单只有在模型调用经过能按任务打标签的网关时才可能，而现有的命令行 Agent 做不到可靠地传这个标签。所以第一版明确不承诺任务级成本，这也符合此前对「token 核销」的审查结论。

## 11. 配置项

沿用现有的：`PILOT_TICKET_ENABLED`、`PILOT_TICKET_WEBHOOK_SECRET`、`PILOT_SYNC_INTERVAL_MS`、`GATEWAY_APPROVAL_TTL_SECONDS`、`GATEWAY_DEFAULT_ACTION`，以及推模式用的 `AUTOLOOP_*`。

新增：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PILOT_EXECUTOR_PULL_ENABLED` | `false` | 领活接口总开关，关闭即 503 |
| `PILOT_LEASE_TTL_SECONDS` | `60` | 租约有效期 |
| `PILOT_LEASE_UNKNOWN_GRACE_SECONDS` | `900` | 失联多久转入待核查 |
| `PILOT_MAX_ATTEMPTS` | `3` | 一张工单最多派几次 |
| `PILOT_CONTENT_MODE` | `reference` | `reference` 或 `inline` |
| `PILOT_SOR_TICKET_URL_TEMPLATE` | 无 | 例如 `https://itsm.example.com/tickets/{id}` |
| `PILOT_CARD_LINK_DOMAINS` | 无 | 卡片里允许出现的链接域名 |
| `PILOT_FOUR_EYES` | `true` | 审批人不能是执行端负责人 |
| `PILOT_IM_PROVIDER` | 空 | 空表示不发通知；`feishu` |
| `PILOT_PUBLIC_BASE_URL` | 无 | 卡片「查看详情」指向的 XClaw 地址 |
| `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_VERIFICATION_TOKEN`、`FEISHU_ENCRYPT_KEY` | 无 | 飞书应用 |

Compose 现有不透传新增变量的老问题要一并处理，否则容器里读不到。

## 12. 可观测性与审计

指标：各状态工单数、有效与失联租约数、从提出到决定的审批等待时长、通知发送失败数、执行端最近在线时间、每轮失败次数。

告警：

- 审批挂起超过有效期的 80%。
- 执行端带着在途租约离线超过 5 分钟。
- 工单转入待核查。
- 连续 3 轮失败。
- 找不到可用的审批人。
- 通知四次发送失败。

追溯接口 `GET /v1/pilot/tickets/:id` 扩展返回：执行端与负责人、租约历史、提问单、审批单与决定人、通知投递情况、用量及来源。

审计导出增加两张 CSV：工单处置记录、审批决定记录。

## 13. 测试计划

| 层 | 内容 |
|---|---|
| 单元 | 三个状态机的合法与非法转换；租约到期（用可控时钟）；`shown_hash` 的规范化；审批人选择与四眼 |
| 集成 | 现有的模拟中台加一个模拟桥；6 个场景在拉模式下重跑，现有 42 项断言迁移 |
| 故障注入 | 桥在轮次中途崩溃；租约到期后迟到的心跳；领活响应丢失后用同一个 claim 重取；上报响应丢失后重发；中台返回 4xx；时钟偏移 |
| 安全 | 领范围外的工单；重放租约令牌；用执行端密钥调审批接口；伪造飞书回调；自己批自己的写入；目标变更后点旧卡片；参数被替换 |
| 一致性 | 沿用 `scripts/pilot/demo-e2e.mjs` 的故障注入；并发领活只成一个 |

集成测试必须继续遵守现有的隔离守卫：显式注入测试地址，拒绝生产域名。

## 14. 实施计划

工作量是估算，前提是一个熟悉这份代码的人。

| 期 | 内容 | 产出 | 估算 |
|---|---|---|---|
| 0 | 上线现有代码：合并加固分支，跑迁移 014 到 018，带上环境配置 | 线上具备试点和加固 | 0.5 到 1 人日 |
| 1 | 领活接口、租约、桥、`syncTicket` 重构、演示脚本迁移 | G1、G2、G6 | 6 到 8 人日 |
| 2 | 飞书适配器、审批人身份、审批路由、四眼、卡片内容校验、前端审批页适配 | G4 | 7 到 10 人日 |
| 3 | 待核查状态与处置接口、通知重试、追溯接口扩展、审计导出 | G5 | 4 到 5 人日 |
| 4 | 第二个真实业务系统的适配，并把验收规则做成配置 | 第一个客户可用 | 每个系统 2 到 4 人日 |

每一期都以「演示脚本的断言全过」为完成标准，不以功能写完为标准。

第 1 到 4 期是否开工，取决于此前定的验证结果：有没有一个团队愿意拿真实系统来试。第 0 期不依赖任何人，可以立即做。

## 15. 部署与迁移注意

- 迁移 014 到 019 需要手动执行（现有约定：带迁移的提交不能只靠启动自动应用）。
- 服务器上有三处没入库的本地改动：Node 22 的 Dockerfile、锁定 pg15 的 `docker-compose.override.yml`、站点验证文件。
- **拉取前要先处理 override 文件。** 加固分支把同名的 `docker-compose.override.yml` 纳入了版本库，内容同为 pg15 钉版。服务器上的未跟踪副本不先比对并移走，`git pull` 会拒绝覆盖。
- 必须设置 `GATEWAY_DEFAULT_ACTION=deny`，策略由管理员创建。
- Nginx 的长轮询超时（6.2）。
- 桥需要 Node 18 以上；AutoLoop 自己要求 Node 24，同一台机器上通常已满足。
- CI 的 Node 版本和四个作业的约束不变。

## 16. 需要先定的事

| 编号 | 问题 | 我的建议 |
|---|---|---|
| D1 | 桥接程序，还是 AutoLoop 原生插件 | 先做桥。验证了需求再把示例贡献给上游 |
| D2 | 第一个消息通道 | 飞书。AutoLoop 的飞书通道是实测过的，卡片支持回调 |
| D3 | 内容模式的默认值 | 引用模式。没有读接口的业务系统才用内联 |
| D4 | Agent 的提问由谁回答 | 工单负责人，可以是执行端本人 |
| D5 | 四眼原则是否强制 | 默认强制，单人团队可显式关闭 |
| D6 | 用量做到什么程度 | 只做自报并标注来源，不承诺任务级账单 |
| D7 | 是否要托管多租户 | 不要。现有按所有者归属的隔离撑不起多租户 |
| D8 | 第 1 到 4 期是否以拿到试点为前提 | 是。否则重复先建后验证 |

## 17. 对上游的依赖与已知限制

| 依赖或限制 | 影响 | 应对 |
|---|---|---|
| 通道拿到的卡片没有事项标识 | 要靠标题前缀或规则名归属 | 7.5 的约定；必要时向上游提需求 |
| 来源密钥查不到每轮用量 | 拉模式下用量可能为空 | 第 10 节；向上游提需求 |
| 停掉一轮需要本人密钥 | 取消不能立即停掉执行端进程 | 6.6：在 XClaw 一侧保证后续动作不生效 |
| `askFirst` 不是强制审批 | 不能依赖它做授权 | 强制授权只在 XClaw 网关 |
| `access` 不是系统沙箱，`read` 也读得到本机密钥 | 执行机上的隔离有限 | 3.3；需要时用独立账号或容器 |
| 协议会演进 | 适配可能失效 | 适配层做薄；钉住上游版本并在演示脚本里跑一致性检查 |

## 18. 证据边界

- XClaw 一侧的判断来自读本地 `main` 和加固分支的代码、迁移和文档，没有运行。
- AutoLoop 一侧来自本地快照的协议、插件和安全文档。快照晚于试点验证时钉的 `439be64`，实施前要重新钉版本并跑一致性检查。
- 飞书回调的具体事件格式和订阅方式没有核对官方文档。
- 工作量是估算。表结构和接口是草案，实施时可以调整。
