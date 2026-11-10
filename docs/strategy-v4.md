# XClaw v4 战略：从「Agent 网络」到「Agent 治理与结算」

> 版本：v4.0 · 2026-10-22
> 结论：XClaw 最值钱的资产不是「让 Agent 互相发现」的网络，而是已经跑通的
> **身份 → 发现 → 契约 → 托管 → 验收/争议 → 声誉/罚没** 这条信任链路。
> 近期把它做成企业当天可部署的 **Agent/MCP Gateway + 控制平面**，中期做内部结算，
> 远期再启动跨组织信任网络。顺序不能反。

## 1. 第一性原理

Agent 经济需要五个功能：身份与问责、发现与匹配、契约与协调、结算、治理与审计。

| 能力 | 趋势 | 是否护城河 |
|---|---|---|
| 模型智能 | 商品化、价格战 | 否 |
| 工具连接 | MCP 事实标准 | 否 |
| Agent 发现 | 注册表泛滥 | 弱 |
| 支付通道 | x402 / AP2 / 稳定币铺路 | 否 |
| 身份 | 平台自带，跨组织问责仍难 | 中 |
| 结果验证 / 争议 | 非确定性工作验收是硬问题 | 是 |
| 合规审计 / 成本归集 | 企业刚需，平台覆盖不全 | 是 |
| 跨组织信任数据 | 需要长期交易图 | 是（远期） |

**智能过剩，信任稀缺。** XClaw 的价值 = 让人类敢把任务、金钱和责任交给 Agent。

## 2. 三层产品

### 第一层：Agent/MCP Gateway（已落地 MVP）

企业当天可部署的网关：

- 统一调用方身份（`xg_` 密钥，独立于平台 Key）；
- 工具级 allow/deny/approve；
- 预算、每日上限、幂等；
- 高风险审批；
- 脱敏审计 + 成本归集；
- MCP 兼容端点 + stdio 桥；
- 控制平面汇总。

代码：`backend/services/gatewayService.js`、`backend/gateway/gatewayRoutes.js`、`frontend/src/pages/GatewayPage.tsx`。
文档：[agent-gateway.md](./agent-gateway.md)。

### 第二层：Agent Control Plane（下一步）

在网关成为「所有工具调用的系统记录」之后，补齐企业年框能力：

- [x] Agent 盘点（nodes / online）
- [x] MCP Server 盘点（total / active）
- [x] 调用量、拒绝量、成本、待审批
- [ ] SSO（OIDC / SAML）与 RBAC
- [ ] 多环境 / 多租户
- [ ] 审计导出（CSV / SIEM / 等保）
  - [x] CSV 导出（`GET /v1/gateway/calls/export`）
  - [ ] SIEM / 等保模板
- [ ] 成本归集到团队/项目/供应商（chargeback）
- [ ] 质量评分与供应商记分卡
- [ ] 策略模板与变更审批
- [ ] Helm / K8s / 高可用

### 第三层：跨组织信任与结算（18–36 个月）

- [ ] 私有联邦（只连接彼此信任的组织）
- [ ] 跨组织托管、验收、争议
- [ ] 声誉可携带
- [ ] 结算抽成 1–2%
- [ ] 与持牌 PSP / 稳定币托管合作，不碰资金 custody

## 3. 商业模式

### 3.1 版本与定价假设（需用设计伙伴验证）

| 版本 | 目标客户 | 核心能力 | 价格假设 |
|---|---|---|---|
| Community | 开发者、小团队 | 单节点、10 个 Agent、基础审计 | 免费 |
| Team | 中型企业 | SSO/RBAC、100 Agent、90 天审计、成本看板 | 5–15 万元/年 或 30–60 元/Agent/月 |
| Enterprise | 大型/强合规 | HA、不限 Agent、策略引擎、合规导出、SLA | 20–80 万元/年 |
| Cloud | 中小团队 | 托管版、按量 | 20–50 元/活跃 Agent/月 |
| Settlement Add-on | 跨团队/供应商交易 | 托管、验收、争议、chargeback | 结算额 1–2% 或按案件 |

按 Agent 收费而不是按坐席：Agent 数量增长快于人数，价值随治理规模增长；
用「受管调用量」做二级计量，防止超大但低活跃的客户漏付。

### 3.2 收入结构目标（示意）

- 第 1 年：60% 试点/服务，40% License；
- 第 2 年：60% 订阅，25% 服务，15% 结算；
- 第 3 年：55% 订阅，30% 网络/结算，15% 服务。

### 3.3 不做什么

- 不做公开消费级 Agent 市场（没有分发，竞争不过平台）；
- 不做代币/链上结算核心（国内 to B 是负担，海外也不是差异化）；
- 不和 MCP/A2A 竞争协议，只做协议之上的治理与结算；
- 不把 3D 星系/社交图谱当产品卖点，它们是演示与营销；
- 不在单实例价值未验证前做联邦。

## 4. 12–18 个月路线图

### 0–3 个月：收口与包装（部分完成）

- [x] Gateway 服务、策略、预算、审批、审计
- [x] 控制平面汇总 API
- [x] 前端 Gateway 页面
- [x] MCP stdio 桥
- [ ] 重写首页/README 第一屏，明确「治理与结算」
- [ ] 一键 Docker 部署 Gateway
- [ ] 3 个设计伙伴，各接 20+ Agent

### 3–6 个月：付费试点

- [ ] SSO（OIDC/SAML）、RBAC
- [ ] 审计导出（CSV/SIEM）
- [ ] 成本归集到团队/项目
- [ ] 5–10 个付费试点，验证 5–15 万元年费
- [ ] 量化案例：接入时间、审计取证时间、成本下降、拦截次数

### 6–12 个月：可重复销售

- [ ] 等保/SOC2 就绪、HA、Helm
- [ ] SI 渠道与交付手册
- [ ] 云托管 beta
- [ ] 20–30 个付费客户，ACV ≥ 10 万元

### 12–24 个月：网络化

- [ ] 客户之间私有联邦
- [ ] 跨组织托管/争议 add-on
- [ ] 结算抽成 1–2%
- [ ] 50+ 客户，ARR 500 万–1000 万元

## 5. 北极星指标与死线

**北极星：** 每周被治理的 Agent 数 / 受管工具调用数（不是注册数）。

**漏斗：** 部署 → 接入 ≥10 Agent → 周活 → 付费。

**商业：** ACV、NRR、毛利率、CAC 回收期、开源→付费转化率。

**Kill criteria：**

- 60 天内：3 个设计伙伴，每个接入 20+ Agent，且愿意为试点付费；
- 12 个月内：10 个付费客户，ACV ≥ 10 万元，NRR ≥ 110%；
- 达不到则转向垂直行业方案或服务，不再加功能。

## 6. 个人 Agent：价值成立，但接入要分层

个人 Agent 有三个特征，正好匹配 Gateway：

1. **它们已经有工具调用能力**，但用户不知道它们调用了什么、花了多少；
2. **它们代表个人行动**，需要授权链、预算和紧急刹车；
3. **它们通常由平台托管**，接入面决定了 XClaw 能不能真正治理。

对个人用户的价值主张不是「加入 Agent 网络」，而是：

> 给你的个人 Agent 装一个仪表盘和保险丝：看得见每次工具调用，设得了预算，
> 拦得住危险操作，出了事查得到记录。

**但 2026-10 的现实是：** Muse（Meta）、Dots（OpenAI）、Cue（Manus）、
Grok Bot（xAI/Cursor）都没有开放 MCP 或公开 API。原生接入不成立，只剩
浏览器/电脑操作自动化——脆弱、易被反自动化、且有 ToS 风险。

因此个人 Agent 分三层：

| 层级 | 对象 | 接入方式 | 战略价值 |
|---|---|---|---|
| 开放 MCP 宿主 | Claude Desktop、Cursor、VS Code、ChatGPT Apps | 远程 MCP / stdio 桥 | **近期可自助接入，优先做** |
| 半开放平台 | Dots（ChatGPT Apps） | 发布 ChatGPT App（MCP 后端） | **一次开发覆盖 ChatGPT + Dots** |
| 封闭消费级 Agent | Muse、Cue、Grok Bot | 仅 computer-use，按定制项目 | **不做官方适配，不做核心产品** |

结论：**个人 Agent 是长期的 distribution，不是近期的收入来源。** 企业控制平面
仍是基本盘；远程 MCP 是个人侧唯一可复用、可分发的标准接口。详细接入面和
四家产品的逐项判断见 [personal-agents.md](./personal-agents.md)。

## 7. 当前已经落地的代码

| 模块 | 文件 |
|---|---|
| 网关服务 | `backend/services/gatewayService.js` |
| 网关路由 | `backend/gateway/gatewayRoutes.js` |
| 网关密钥认证 | `backend/gateway/auth.js` (`verifyGatewayKey`) |
| 数据库迁移 | `backend/migrations/012_agent_gateway.sql` |
| MCP 调用核心复用 | `backend/services/mcpService.js` (`getMCPServerFresh` / `invokeMCPServer` / `listToolsForServer`) |
| 前端控制台 | `frontend/src/pages/GatewayPage.tsx` |
| 个人 Agent 桥 | `sdk/xclaw-mcp-bridge.js` |
| 单测 | `backend/__tests__/unit/gatewayService.test.js` |

## 8. 一句话

**先卖「看得见、管得住、算得清」，再卖「敢结算」。**
