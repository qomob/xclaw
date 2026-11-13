# 阶段四验收记录：受控执行与可信验收加固

> 基线：`hardening/gateway-approvals-pilot-authz` @ `2b05c32`（叠加在 `e717a33` 之上）
> 执行日期：2026-11-13
> 范围：四个已复现缺陷 + 入站事件事务一致性 + 集成测试隔离
> 授权边界：本地代码、迁移、回归测试、隔离 PostgreSQL 验证。未部署、未接真实客户系统。

---

## 0. 结论

| # | 缺陷 | 状态 | 验证方式 |
|---|---|---|---|
| 1 | 默认拒绝可被调用方自己的 allow 策略打开 | **已修** | 单元测试 5 项：default=deny 下自助 allow 被拒、需管理员 allow 才放行 |
| 2 | MCP `result.isError=true` 被记为成功并消耗审批 | **已修** | 单元测试 7 项：isError 判失败且 definitive，正常返回不误伤 |
| 3 | 业务目标变化后旧审批仍可执行 | **已修** | 真实 PostgreSQL 端到端：目标 bob→carol，旧审批 expired / `business_target_changed` |
| 4 | 回读证据未绑定业务系统与调用方 | **已修** | 单元测试 3 项：伪造 server / 伪造 client 均无法结案 |
| 5 | 入站事件跨表写入无事务 | **已修** | 单事务包裹 + 失败明确返回；mock 增加事务语义 |
| 6 | 集成测试直接打 `localhost:8081`，写真实环境 | **已修** | 默认 skip，需显式 `XCLAW_INTEGRATION_BASE_URL` |

测试总量：后端 **426 项 / 22 套**通过，lint 0 errors。

---

## 1. 默认拒绝不能被自助策略打开

### 复现
`GATEWAY_DEFAULT_ACTION=deny` 时，`selectPolicy` 只在「没有任何策略命中」才看默认动作。普通注册 Agent 给自己建一条 client 级 `allow`，命中后直接放行——默认拒绝退化成「没配策略时拒绝」。

更严重的一层：若管理员配了全局 `read_*` allow，该调用方还能用 Gateway 保存的下游共享凭据读取任意工单编号。

### 修复（`gatewayService.selectPolicy`）
默认动作从「兜底分支」提升为「参与最终裁决的 floor」：

1. 任何 `deny` 最高优先级（管理员 deny 与自助 deny 都是明确禁止）
2. `approve` 优先于 `allow`（更严的约束先生效）——**注意顺序：approve 必须在默认拒绝之前判定**，否则管理员要求审批的工具会被 default=deny 直接拒掉（这个顺序 bug 在实现中被测试抓到）
3. `default=deny` 且只有自助 allow（无管理员 allow）→ 拒绝，`reason='default_deny_until_admin_allow'`
4. 其余取评分最高者

新增 `reason` 字段让拒绝原因可追溯。

### 验证
| 场景 | 结果 |
|---|---|
| default=deny + 仅自助 allow | 拒绝，reason 明确 |
| default=deny + 管理员显式 allow（工具匹配） | 放行 |
| default=deny + 管理员 allow 但工具不匹配 | 拒绝 |
| default=allow + 自助 allow | 放行（不回归） |
| default=deny + 管理员 approve | 审批，`required_by=admin` |

---

## 2. MCP 工具错误不能再算成功

### 复现
MCP 规范用 `result.isError=true` 表示工具执行失败，而 `invokeMCPServer` 只看 `responseBody.error`（JSON-RPC 层）。于是：
- Gateway 记为 `success`
- 审批被消耗
- 工单进入验收流程
- 而下游**没有执行任何写入**

### 修复（`mcpService.invokeMCPServer`）
- 识别 `result.isError === true`（同时兼容顶层 `isError`）
- 判定为失败，`definitive: true`（下游已明确应答失败，未执行）
- 从 `result.content[].text` 提取错误文本（多条合并，兜底提示）

### 连带修正（同一处的旧缺陷）
JSON-RPC error 路径返回 `formatResponse(false, ...)`，**没有 `definitive` 字段** → `!undefined === true` → 被 Gateway 判为「结果不确定」→ 所有正常业务错误都堆进人工核查队列。现已显式返回 `definitive: true`。

### 验证
| 场景 | 期望 | 结果 |
|---|---|---|
| isError=true + content 文本 | 失败、definitive、tool_error | ✓ |
| isError=false | 成功 | ✓ |
| 无 isError 字段 | 成功 | ✓ |
| isError=true 多段 content | 合并文本 | ✓ |
| isError=true 无 content | 兜底错误信息 | ✓ |
| JSON-RPC error | 失败 + definitive | ✓ |
| 网络异常 | 失败 + **non**-definitive（进人工核查） | ✓ |

---

## 3. 业务目标变化使旧审批失效

### 复现
审批绑定了完整参数（HMAC），但没绑定**业务任务的当前状态**。工单原目标 Bob，审批等待期间目标更新为 Carol，旧审批仍把负责人写成 Bob——批准的动作与审批人当时看到的目标不一致。

### 修复
- 迁移 `018_approval_business_version.sql`：`pilot_tickets.target_owner_version`、`gateway_approvals.target_owner_version`
- `target_owner` **真实变化**时版本 +1（`IS DISTINCT FROM` 比较，重发同一目标不抬版本）
- 入站补充事件与人工代答改目标两条路径都抬版本
- 审批创建时把工单当前版本钉到审批上（`handleApprovalRequested`）
- 重驱动前比对：审批版本 ≠ 工单当前版本 → 审批置 `expired`、调用置 `denied`，`journal` 记 `approval_stale_target`

### 迁移回填策略
- 存量有 `target_owner` 的工单 → 版本置 1
- 在途 `pending`/`approved` 审批对齐到工单当前版本

**目的**：避免部署瞬间把所有在途审批判失效（那会造成一次全量重批）。

### 验证（真实 PostgreSQL 16）
```
初始:        target=bob   ver=1
目标变化后:  target=carol ver=2
旧审批最终:  status=expired  reason=business_target_changed
journal:     有 approval_stale_target
```
迁移幂等（重复应用只有 NOTICE）、`.down.sql` 回滚干净（列数归零）。

---

## 4. 回读证据必须绑定业务系统与调用方

### 复现
工单关联只依赖 `ticket_id` 与工具名。让另一个已注册的 MCP 服务返回匹配的工单 ID 与目标值，工单即进入 `completed`，而真实业务系统里的负责人没变。

### 修复（`pilotTicketService.recordReadback`）
新增证据来源校验，fail-closed：
- 回读调用的 `server_id` 必须等于本工单写入时用的 `server_id`
- 回读调用的 `client_id` 必须等于本工单的 `gateway_client_id`
- 任一项缺失或不匹配 → 验收不通过，`acceptance_status='unverified_source'`，journal 记 `readback_untrusted_source`

三处调用点（Gateway 完成事件、受控重驱动、回读补偿）都传入真实来源。

### 验证
| 场景 | 结果 |
|---|---|
| 另一服务返回相同目标值 | 不结案，`unverified_source` |
| 同一服务但换调用方 | 不结案，`unverified_source` |
| 来源合法 + 目标一致 | 结案 |
| 目标不一致 | `mismatch`（原有行为） |

---

## 5. 入站事件事务一致性

### 复现
`recordInboundEvent` 三步各自提交：插入去重记录 → 创建/更新任务 → 写 journal。中途失败后事件已落库，重试被判 `duplicate`，任务却从未创建——**事件永久丢失且无记录**。

### 修复
- 三步包进单事务（`BEGIN/COMMIT/ROLLBACK`）
- `journal` 支持传入事务 client
- 补充事件先于创建事件到达时**明确失败**（而非静默更新 0 行），让上游重试

### 测试侧
内存 mock 增加真实事务语义（BEGIN 快照 / ROLLBACK 还原）。此前 mock 的 `seenEvents` 不随回滚还原，会掩盖真实行为。

---

## 6. 集成测试隔离（测试污染生产数据）

### 事故
`api.test.js` 与 `full_flow.test.js` 硬编码 `http://localhost:8081`，无任何守卫。在开发机执行 `npm run test:integration` 会直接打到本地正在运行的服务，**注册真实节点并触发真实赠送额度入账**。

实测本地库中残留 3 个 `IntegrationTestAgent` 节点（2026-09-21 两个无账本、2026-11-13 一个带 `sandbox_grant` 10 XCL 流水）。此外 GPU embedding 请求返回 404，说明注册链路在测试环境下本就不完整。

### 修复
新增 `__tests__/integration/guard.js`：
- 必须显式设置 `XCLAW_INTEGRATION_BASE_URL`，否则整套 skip
- 拒绝指向已知生产域名，需 `XCLAW_INTEGRATION_ALLOW_ANY=1` 才绕过

两个套件改用 `describeIntegration(...)`，默认不跑。

**注意**：CI 中这两个套件从「打 localhost:8081」变为「默认 skip」。CI 若要跑，需显式注入隔离实例地址。

### 遗留数据（未删除，待负责人决定）
本地库中 3 个 `IntegrationTestAgent` 节点仍在：`084874c9`、`1dc0c4ce`（2026-09-21，无账本无流水）、`f24a02d4`（2026-11-13，balance 10 = sandbox 10，1 条 `sandbox_grant` 流水）。

删除需要同时处理 `nodes` + `billing_accounts` + `transactions` 以保持一致，本次未擅自操作。

---

## 7. 复跑命令

```bash
cd backend

# 全量（含 HTTP 权限矩阵），期望 426 项通过
NODE_OPTIONS=--experimental-vm-modules npx jest __tests__/unit/ __tests__/integration/authorizationMatrix.test.js

# 集成测试默认跳过（需显式指定隔离实例）
NODE_OPTIONS=--experimental-vm-modules npx jest __tests__/integration/api.test.js
XCLAW_INTEGRATION_BASE_URL=http://127.0.0.1:18081 NODE_OPTIONS=--experimental-vm-modules npx jest __tests__/integration/api.test.js

# 018 迁移（隔离库）
docker run -d --name pg4v -e POSTGRES_PASSWORD=v4 -e POSTGRES_DB=xclaw -p 55941:5432 pgvector/pgvector:pg16
cd backend && DATABASE_URL='postgres://postgres:v4@127.0.0.1:55941/xclaw' node scripts/migrate.js
```

---

## 8. 仍未做

| 项 | 说明 |
|---|---|
| 真实业务系统接入 | 需客户工单系统与真实审批身份 |
| 真实 AutoLoop 复跑 | 本次未复跑（仅模拟中台） |
| 待核查（`needs_review`）人工处置闭环 | 仍缺人工核查与预算结清的操作路径（评审建议第 2 项，未在本次范围） |
| 客户级审批人身份 | 当前管理面仍是共享 `ADMIN_API_KEY` |
| 试点遗留测试数据清理 | 需负责人确认后处理 |
