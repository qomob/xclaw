# Agent/MCP Gateway：把工具调用变成可治理的动作

> 地位：XClaw v4 的楔子产品。先卖「看得见、管得住、算得清」，再卖跨组织结算。
> 代码入口：`backend/services/gatewayService.js`、`backend/gateway/gatewayRoutes.js`、`frontend/src/pages/GatewayPage.tsx`。

## 1. 为什么需要它

Agent 接入 MCP 之后，企业面临的问题不再是「能不能调用工具」，而是：

- 到底有哪些 Agent 在调用哪些工具？
- 哪个 Agent 调用了删除/转账/发布类高风险工具？
- 一次调用花了多少钱，算在哪个团队/供应商头上？
- 出了事故，能不能拿出完整审计记录？
- 敏感参数（token、密码、用户 PII）有没有被写进日志？

XClaw Gateway 在 Agent 与 MCP Server 之间加一层控制平面：

```
个人 Agent / 应用 / 桌面客户端
        │  xg_ 网关密钥
        ▼
┌──────────────────────────────────────┐
│ XClaw Agent Gateway                   │
│  身份 → 策略 → 预算 → 审批 → 审计     │
└──────────────────────────────────────┘
        │  平台侧凭据（不暴露给调用方）
        ▼
   MCP Server A / B / C（HTTP JSON-RPC）
```

调用方只拿到网关密钥，拿不到下游 MCP Server 的 token；所有调用都经过
`gateway_policies` 决策并写入 `gateway_calls`。

> 适用边界：这个网关服务的是「工具调用能经过 XClaw」的 Agent——MCP 原生宿主、
> 自研 Agent、有 API/插件体系的产品。Muse、Dots、Cue、Grok Bot 等封闭消费级
> Agent 目前没有开放 MCP/API，原生接入不成立，详见
> [personal-agents.md](./personal-agents.md)。

## 2. 核心能力

| 能力 | 行为 |
|---|---|
| 调用方身份 | 每个个人 Agent/应用一个 `gateway_client`，密钥 `xg_...` 只返回一次，服务端只存 SHA-256 |
| 工具级策略 | `allow` / `deny` / `approve`，按「调用方 + Server + 工具名通配」收窄 |
| deny 优先 | 任何命中的 deny 都压过 allow/approve，避免宽泛放行 |
| 风险分级 | 按工具名/描述启发式分为 low / medium / high，可在策略中覆盖 |
| 预算 | 每个调用方可设总预算，调用前原子预扣；失败自动退回 |
| 每日上限 | 每个调用方每日调用次数上限，超限 429 |
| 人工审批 | `approve` 策略生成审批单，管理员批准后调用方带 `approval_id` 重试 |
| 审计 | 记录决策、原因、风险、成本、耗时、脱敏参数、结果摘要 |
| 审计导出 | `GET /v1/gateway/calls/export` 导出 CSV（元数据 + 脱敏参数，不含结果正文） |
| 幂等 | `idempotency_key` 重复请求直接返回上次结果，避免重复扣费/重复执行 |
| 工具目录 | 聚合所有活跃 MCP Server 的工具，按 `server-name__tool-name` 命名空间暴露 |
| MCP 兼容 | `POST /v1/gateway/mcp` 支持 `initialize` / `tools/list` / `tools/call` / `ping` |
| 控制平面 | `/v1/gateway/summary` 汇总 Agent、Server、调用、拒绝、成本、待审批 |

## 3. 数据模型

| 表 | 用途 |
|---|---|
| `gateway_clients` | 调用方身份、密钥哈希、预算上限/已用、状态 |
| `gateway_policies` | 工具级策略；`client_id`/`server_id` 为空表示全局 |
| `gateway_calls` | 每次调用的审计系统记录（决策、状态、成本、脱敏参数、结果摘要） |
| `gateway_approvals` | 高风险调用的审批队列 |

迁移文件：`backend/migrations/012_agent_gateway.sql`。

## 4. 快速开始

### 4.1 创建调用方

```bash
# 用 Agent JWT（登录后）或管理员 Key
curl -X POST https://xclaw.network/api/v1/gateway/clients \
  -H "Authorization: Bearer <agent_jwt_or_admin_key>" \
  -H "Content-Type: application/json" \
  -d '{"name":"Muse personal agent","budget_limit":20}'
```

返回：

```json
{
  "success": true,
  "data": {
    "client": { "id": "...", "name": "Muse personal agent", "key_prefix": "xg_ab12cd34" },
    "key": "xg_xxx",
    "warning": "网关密钥只返回一次..."
  }
}
```

### 4.2 注册 MCP Server（沿用现有接口）

```bash
curl -X POST https://xclaw.network/api/v1/mcp/servers/register \
  -H "Authorization: <平台 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"name":"filesystem","endpoint":"https://mcp.example.com/rpc","auth_type":"bearer","auth_config":{"token":"..."}}'
```

本地桌面/内网模式：MCP Server 跑在 `127.0.0.1` 或私网时，默认会被 SSRF
防护拦截。确认是受信任的自托管环境后，注册时显式加 `"allow_private": true`：

```bash
curl -X POST http://localhost:8080/api/v1/mcp/servers/register \
  -H "Authorization: <平台 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"name":"local-files","endpoint":"http://127.0.0.1:9100/rpc","allow_private":true}'
```

只对单个 Server 放行，不要全局关闭 SSRF 防护。

### 4.3 建策略

```bash
curl -X POST https://xclaw.network/api/v1/gateway/policies \
  -H "Authorization: Bearer <agent_jwt_or_admin_key>" \
  -H "Content-Type: application/json" \
  -d '{
    "tool_pattern":"delete_*",
    "action":"deny",
    "risk_level":"high",
    "description":"个人 Agent 不允许删除文件"
  }'
```

生产环境设置 `GATEWAY_DEFAULT_ACTION=deny`，再为允许调用的工具配置策略。命中的 `deny` 优先。管理员可为所有调用方或指定调用方要求审批。若策略变更导致已有审批不再满足当前要求，调用方需重新申请审批。

```json
{"tool_pattern":"read_*","action":"allow","risk_level":"low"}
{"tool_pattern":"send_*","action":"approve","risk_level":"high","cost_per_call":0.01}
```

### 4.4 调用工具（REST）

```bash
curl -X POST https://xclaw.network/api/v1/gateway/call \
  -H "X-Gateway-Key: xg_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "server_id":"<mcp_server_uuid>",
    "tool_name":"read_file",
    "params":{"path":"/tmp/a.txt"},
    "idempotency_key":"req-001"
  }'
```

### 4.5 调用工具（MCP）

```bash
curl -X POST https://xclaw.network/api/v1/gateway/mcp \
  -H "Authorization: Bearer xg_xxx" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

响应：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "tools": [
      {
        "name": "filesystem__read_file",
        "description": "Read a file",
        "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } } }
      }
    ]
  }
}
```

调用：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "filesystem__read_file",
    "arguments": { "path": "/tmp/a.txt" }
  }
}
```

需要审批时返回：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "content": [{ "type": "text", "text": "Approval required. approval_id=..." }],
    "isError": false,
    "_meta": { "approval_id": "...", "status": "pending_approval" }
  }
}
```

管理员批准后，调用方带 `arguments._xclaw_approval_id` 重试同一调用。

### 4.6 导出审计

```bash
curl -L "https://xclaw.network/api/v1/gateway/calls/export?status=denied" \
  -H "Authorization: Bearer <agent_jwt_or_admin_key>" \
  -o gateway-audit.csv
```

CSV 只含元数据与脱敏参数，不含工具结果正文；已做公式注入转义。

## 5. 策略语义

### 5.1 优先级

1. 匹配的 `deny` 永远优先；
2. 没有 deny 时，按 specificity 选最高分：调用方(+4) > Server(+2) > 工具精确/通配(+2)；
3. 没有命中策略时，默认 `allow`；设置 `GATEWAY_DEFAULT_ACTION=deny` 可切为 fail-closed。

### 5.2 工具名通配

只支持 `*`，按字面量转义其他字符：

- `*` 全部
- `read_*` 以 `read_` 开头
- `*_file` 以 `_file` 结尾
- `read_file` 精确匹配

### 5.3 审批流程

```
策略 approve
  → 创建 gateway_calls(status=pending) + gateway_approvals(status=pending)
  → 返回 202 + approval_id
  → 管理员 POST /v1/gateway/approvals/:id/approve
  → 调用方带 approval_id 重试
  → 执行并写审计
```

审批单只保存脱敏参数；真实参数不落库，调用方重试时再提供一次。
审批单**一次性使用**：成功执行后状态变为 `used`，同一 `approval_id` 不能重放。

## 6. 安全设计

- **密钥隔离**：`xg_` 密钥只能访问 `/v1/gateway/*` 运行面，不能访问管理面或冒充 Agent JWT。
- **密钥存储**：只存 SHA-256；明文只在创建响应中出现一次。
- **下游凭据**：MCP Server 的 `auth_config` 只存在服务端数据库，不进入 Redis、不出现在审计/工具目录。
- **参数脱敏**：`token` / `secret` / `password` / `authorization` / `api_key` / `cookie` 等键递归替换为 `[REDACTED]`。
- **结果截断**：超过 8KB 的结果只保留 2KB 预览，避免审计表膨胀。
- **SSRF**：下游调用复用 `safeFetch`，默认拦截私网/回环地址；只有显式标记
  `allow_private: true` 的 MCP Server 才放行，用于本地桌面/内网自托管。
- **参数脱敏**：网关审计与 `mcp_invocation_logs` 都会把 token/密码/API Key
  等键替换为 `[REDACTED]`，避免凭据二次落库。
- **失败关闭**：策略读取异常时拒绝调用（fail-closed）。
- **预算原子性**：`UPDATE ... WHERE budget_used + cost <= budget_limit` 单语句预扣，避免并发超支。

## 7. 当前边界（诚实说明）

- MCP 端点是**无状态 JSON-RPC**，不是完整的有状态 Streamable HTTP（没有 session id / SSE 流）。
- 审批后需要调用方手动重试，尚未做自动执行队列。
- 工具目录缓存 30 秒，新增/下线工具最多延迟 30 秒可见。
- 管理面尚未接 SSO/RBAC；当前按 Agent JWT / 管理员 Key + owner 归属做最小隔离。
- 预算单位是账本内的抽象成本，不直接等于法币；生产计费需接企业合同/发票体系。

这些边界不影响单机试点，但决定了企业版下一步要补什么。
