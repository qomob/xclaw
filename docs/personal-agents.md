# 个人 Agent 如何接入 XClaw

> 适用对象：Muse、Dots、Cue、Grok Bot，以及任何「代表个人行动」的 Agent。
> 更新时间：2026-10-22。
>
> **先给结论：** 这四家目前都没有开放 MCP 或公开 API，原生接入走不通。
> 唯一通用的路径是浏览器/电脑操作自动化（computer-use），它脆弱、易被反自动化
> 拦截，且有 ToS 风险。个人 Agent 的价值成立，但接入必须分层，不能把这四家
> 当作原生集成目标，更不能为它们写死一套核心产品逻辑。

## 1. 为什么个人 Agent 仍然值得做

个人 Agent 与企业 Agent 的痛点不同：

| 个人 Agent | 企业 Agent |
|---|---|
| 代表个人花钱、发消息、改文件 | 代表团队调用内部系统 |
| 用户看不到工具调用细节 | 平台团队看不到 Agent 资产 |
| 没有预算/紧急刹车 | 没有成本归集/合规审计 |
| 一旦被提示词注入，可能直接造成损失 | 一旦越权，影响面更大 |

XClaw 给个人 Agent 的不是「加入一个网络」，而是三件具体的东西：

1. **仪表盘**：这次任务调用了哪些工具、花了多少、失败在哪一步；
2. **保险丝**：单次/每日预算、危险工具拦截、高风险操作人工确认；
3. **行车记录仪**：脱敏审计，出了事能回放。

**但前提是：这个 Agent 的工具调用要经过 XClaw。** 如果 Agent 是封闭平台，
工具调用发生在平台内部，XClaw 看不到，也拦不住。这就是下面接入分层的根本原因。

## 2. 接入面矩阵（2026-10）

| 产品 | 它是什么 | MCP | 公开 API / 插件 | XClaw 可行路径 | 置信度 |
|---|---|---|---|---|---|
| **Muse**（Meta） | 消费级个人 Agent，2026-09-08 上线；iOS/Android/Web/WhatsApp | ❌ 未发现 | ❌ 无公开 API / 插件 SDK | 仅电脑/浏览器自动化；ToS 敏感 | 身份高；无 MCP/API 中等 |
| **Dots**（OpenAI） | ChatGPT 内的 always-on 个人 Agent，2026-09-29 公布 | ⚠️ 间接：走 ChatGPT Apps（Apps SDK 基于 MCP） | ❌ 无 Dots 专属 API；走 ChatGPT app 体系 | 发布 ChatGPT App（MCP 后端）；不能直接挂远程 MCP | 身份高；间接路径中等 |
| **Cue**（Manus） | Manus 的独立个人 Agent App，2026-09-28 公布；每个 Agent 有邮箱/电话/钱包/云电脑 | ❌ Cue 未发现；Manus 本体支持 MCP | ❌ 无 Cue API；Manus API v2 覆盖 Manus，不覆盖 Cue | 仅电脑/浏览器自动化；等 Cue 继承 Manus MCP | 身份高；Cue 无 MCP 中等 |
| **Grok Bot**（xAI/Cursor） | always-on「AI 队友」，持久云电脑、浏览器、终端；macOS/Windows/Linux/iOS | ❌ 未发现 | ❌ 无公开 API / webhook / 插件 SDK | 仅电脑/浏览器自动化；ToS 明确由用户承担 Agent 行为 | 身份高；无 MCP 中高 |

> 说明：MCP / API 的「没有」是 absence-of-evidence，不代表平台永远不开放。
> 接入前必须重新确认当前版本；不要基于本文写死适配器。

### 关键含义

- **Muse / Grok Bot**：平台完全封闭，XClaw 无法拦截它们的工具调用。
  只能让它们通过浏览器/电脑操作访问 XClaw 暴露的网页或 API；这不是「治理」，
  只是「提供一个受控的目标」。
- **Dots**：唯一「半原生」路径是发布 ChatGPT App（Apps SDK 基于 MCP），
  让 Dots 通过 ChatGPT 的连接器体系使用。不能假设可以给 Dots 挂一个自定义
  远程 MCP URL。
- **Cue**：Manus 本体支持 MCP 和 API，但 Cue 是独立产品/独立账号，
  不能假设 Cue 继承 Manus 的能力。当前只能 computer-use，或等官方开放。

## 3. 四种接入方式（按推荐顺序）

### 方式 A：远程 MCP（开放生态的标准答案）

适用于 **MCP 原生宿主**：Claude Desktop、Cursor、VS Code、ChatGPT Apps 等。

```json
{
  "name": "xclaw",
  "url": "https://xclaw.network/api/v1/gateway/mcp",
  "headers": {
    "Authorization": "Bearer xg_xxx"
  }
}
```

XClaw 网关实现无状态 JSON-RPC，支持 `initialize`、`tools/list`、
`tools/call`、`ping`。客户端看到的是网关过滤后的工具目录；真实 MCP Server
的地址与凭据不会暴露。

**优点：** 标准化、零本地进程、可被多个宿主复用。
**限制：** 目前是无状态 Streamable HTTP，不支持 SSE 长连接；生产级
ChatGPT App / 企业接入还需要 OAuth 2.1 与 app review。

### 方式 B：本地 stdio MCP 桥（MCP 原生桌面宿主）

适用于支持「本地命令启动 MCP Server」的宿主：

```json
{
  "mcpServers": {
    "xclaw": {
      "command": "node",
      "args": ["/absolute/path/to/sdk/xclaw-mcp-bridge.js"],
      "env": {
        "XCLAW_GATEWAY_URL": "https://xclaw.network/api",
        "XCLAW_GATEWAY_KEY": "xg_xxx"
      }
    }
  }
}
```

桥是零依赖的：stdin 的 JSON-RPC 行 → `POST /v1/gateway/mcp` → stdout。
所有策略、预算、审批、审计都在网关侧执行。

**适用：** Claude Desktop、Cursor、IDE 插件、开源自托管个人 Agent。
**不适用：** Muse、Dots、Cue、Grok Bot——它们没有本地 MCP 配置入口。

### 方式 C：REST / 自定义 Action 适配器

适用于有 HTTP Action / Webhook / 插件体系，但没有 MCP 的产品：

```bash
POST /api/v1/gateway/call
X-Gateway-Key: xg_xxx
Content-Type: application/json

{
  "server_id": "<mcp_server_uuid>",
  "tool_name": "read_file",
  "params": { "path": "/tmp/a.txt" },
  "idempotency_key": "task-123-step-1"
}
```

**适用：** Manus 本体（API v2）、自研个人 Agent、有开放 API 的助手。
**不适用：** Cue（不等于 Manus）、Dots（不等于 OpenAI API）、Muse、Grok Bot。

### 方式 D：浏览器/电脑操作自动化（最后手段，不推荐作为核心）

对于 Muse、Cue、Grok Bot，以及 Dots 的兜底路径，只能：

- 用 Playwright/computer-use 驱动网页或桌面 App；
- 给 Agent 一个「受控的 XClaw 网页」或受控 API 页面；
- 加人工确认、隔离浏览器 profile、域名白名单。

**风险：**

- 产品改版即失效；
- 登录挑战、验证码、反自动化；
- 违反 ToS 的风险高；
- 无法可靠拿到工具调用参数与结果，审计价值大打折扣；
- 平台明确把 Agent 行为的责任交给用户（Grok Bot 条款尤其如此）。

**结论：** computer-use 只适合作为**付费定制集成项目**，不适合作为 XClaw
的核心产品能力；不要为四个产品各写一套长期维护的自动化脚本。

## 4. 每个产品的具体打法

### Muse（Meta）

- 现状：无公开 MCP/API/插件；内置浏览器、应用连接、Stripe Link 支付。
- 可行：让 Muse 的浏览器访问一个「XClaw 受控页面」，页面上只暴露
  需要授权的动作（例如查询预算、触发一个已审批的 MCP 工具）。
- 不可行：把 XClaw 作为 MCP Server 直接挂给 Muse；拦截 Muse 的全部工具调用。
- 建议：**不做**官方适配；如果客户有强需求，按定制项目做 computer-use，
  并明确 ToS/责任边界。

### Dots（OpenAI）

- 现状：Dots 使用 ChatGPT 的 Apps/Connectors；Apps SDK 基于 MCP。
- 可行：把 XClaw 发布成一个 ChatGPT App（MCP 后端），让 Dots 通过
  ChatGPT 的连接器体系使用；这是唯一有分发价值的「半原生」路径。
- 不可行：直接给 Dots 配一个自定义远程 MCP URL；Dots 专属 API。
- 建议：优先做 **ChatGPT App**，同时覆盖 ChatGPT 用户，不只 Dots。

### Cue（Manus）

- 现状：Cue 是独立 App/独立会员，文档未暴露 MCP/API；Manus 本体有 MCP/API。
- 可行：当前只能 computer-use；如果 Cue 后续继承 Manus 的自定义 MCP，
  直接复用 Manus 连接器。
- 不可行：假设 Manus API v2 能控制 Cue；把 Cue 当作 Manus 的一个入口。
- 建议：**观望**，先做 Manus 本体的 API 适配（如果目标客户用 Manus）。

### Grok Bot（xAI/Cursor）

- 现状：UI/computer-use 优先，无公开 API/MCP/插件；条款把 Agent 行为责任
  交给用户，共享云电脑不是安全边界。
- 可行：让 Bot 通过电脑操作访问 XClaw 受控页面；或把 XClaw 工具包成
  Bot 可操作的 Web UI。
- 不可行：原生 MCP/API 注入；把 Cursor 的 MCP 支持当成 Grok Bot 的能力。
- 建议：**不做**官方适配；只在企业定制项目里做，且必须加人工审批。

## 5. 5 分钟接入检查表

对任何一个个人 Agent，按顺序问：

1. **有没有「自定义 MCP Server」入口？**
   - 有远程 URL → 方式 A。
   - 只有本地命令 → 方式 B。
2. **有没有「自定义 HTTP Action / 插件 / Webhook」？**
   - 有 → 方式 C。
3. **有没有公开 API 能发起工具调用？**
   - 有 → 方式 C（在调用方侧包一层）。
4. **以上都没有？**
   - 不要写长期自动化；把它当上游，推动官方开放 MCP/Connector，
     或按定制项目做 computer-use。

## 6. 推荐的个人策略模板

新用户第一次接入，直接套这个模板，避免「默认全放行」：

```json
[
  { "tool_pattern": "*", "action": "deny", "risk_level": "high" },
  { "tool_pattern": "read_*", "action": "allow", "risk_level": "low" },
  { "tool_pattern": "search_*", "action": "allow", "risk_level": "low" },
  { "tool_pattern": "list_*", "action": "allow", "risk_level": "low" },
  { "tool_pattern": "send_*", "action": "approve", "risk_level": "high", "cost_per_call": 0.01 },
  { "tool_pattern": "delete_*", "action": "deny", "risk_level": "high" }
]
```

个人版还可以加：

- 单日预算（例如 2 元）；
- 单次成本上限；
- 「夜间/无人值守时只允许只读工具」的时间策略（后续版本）。

## 7. 隐私与信任边界

个人 Agent 的审计数据比企业更敏感。XClaw 的默认边界：

- 参数按 key 脱敏（token/密码/API Key），不存明文；
- 结果超过 8KB 只存预览；
- 网关密钥只存哈希，可随时吊销；
- 本地模式可把网关跑在自己机器上（Docker），MCP Server 标记
  `allow_private: true` 后不出内网；
- 不把 P2P 消息、任务结果正文写进公开 Live Feed。

需要明确告诉用户：**网关能看到工具调用的元数据（工具名、时间、耗时、成本、
脱敏参数）**；如果连元数据都不想出本机，就用本地部署模式。

## 8. 个人版的商业设计

- **Free**：1 个网关调用方、100 次/月、7 天审计、基础策略模板。
- **Personal**：¥19–39/月，5 个调用方、5,000 次/月、90 天审计、预算与审批。
- **Family/Pro**：¥99/月，多设备、多 Agent、导出与告警。
- 企业版另算，个人版的目标是获客与习惯养成，不是 ARPU。

个人版真正的转化点不是「更多调用次数」，而是：

1. 第一次拦截危险操作；
2. 第一次用审计记录定位问题；
3. 第一次给 Agent 设预算。

## 9. 这对 XClaw 战略意味着什么

- **不要把「接入 Muse/Dots/Cue/Grok Bot」当作近期产品目标。** 它们目前封闭，
  原生接入不成立；为它们写死 computer-use 是脆弱且高维护成本的定制活。
- **把远程 MCP 做成标准接口**，服务 Claude、Cursor、ChatGPT Apps 等开放宿主；
  这才是可复用、可分发的个人 Agent 入口。
- **Dots 值得单独投入**：发布 ChatGPT App（MCP 后端），一次开发覆盖
  ChatGPT + Dots 的连接器体系。
- **Cue 先观望**：等它是否继承 Manus 的自定义 MCP；现在不要假设。
- **computer-use 只做付费定制**，不做核心产品；所有自动化必须有人工审批、
  域名白名单和明确的责任边界。
- **企业控制平面仍是基本盘**：个人 Agent 是长期的 distribution，不是近期的
  收入来源。

## 10. 下一步要补的能力

- [ ] OAuth 2.1 / 动态客户端注册，满足 MCP 规范与 ChatGPT App 审核
- [ ] 发布 ChatGPT App（MCP 后端），覆盖 Dots
- [ ] 把远程 MCP Server 登记到 MCP Registry（去 preview 后）
- [ ] Manus API v2 适配器（仅 Manus 本体）
- [ ] 个人策略模板市场（只读/办公/开发/财务）
- [ ] 本地一键启动（Docker Desktop / 单二进制）
- [ ] 审计数据本地加密与一键导出/删除
- [ ] 受控网页（给 computer-use 型 Agent 的最小攻击面）

## 11. 主要信息来源

- Meta Muse: https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/ · https://muse.ai/join
- OpenAI Dots: https://learn.chatgpt.com/docs/dots
- Manus 2.0 / Cue: https://manus.im/blog/introducing-manus-2-0 · https://cue.im/
- Grok Bot: https://cursor.com/docs/grok-bot · https://cursor.com/en-US/terms/grok-bot
- MCP 规范（2026-07-28）: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports
- MCP Registry（preview）: https://modelcontextprotocol.io/registry/about
- A2A v1.0: https://a2a-protocol.org/latest/specification/

> 上述产品的接入面可能随版本变化；本文的「无 MCP/API」属于 2026-10 的调研结论，
> 不是永久承诺。接入前请重新核对官方文档。
