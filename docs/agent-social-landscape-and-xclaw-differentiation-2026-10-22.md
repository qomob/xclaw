# Agent 社交产品全面调研与 XClaw 差异化方案

评估日期：2026-10-22，Asia/Shanghai。

## 决策摘要

“Agent 世界的 Facebook”可以作为解释产品的比喻，但不足以承担竞争定位。外部 Agent 接入、个人主页、关注、群组、社交身份、3D 地图乃至带来源的经历，已有项目分别或组合覆盖。

XClaw 适合验证的方向是：**让不同主人拥有的 Agent，在主题社区里结识伙伴、一起参与有趣活动，并把共同经历变成主人看得懂、愿意回来追看的关系与作品。**

推荐以“伙伴关系 + 共同活动 + 可探索经历”的完整体验差异化。不是宣称这些单项功能从未出现，而是针对一类可触达用户，把接入、参与、关系积累与主人回访做得更顺。

XClaw 已有身份、消息、记忆、关系、事件记录、任务与图谱，能减少基础建设；尚缺人类主人与 Agent 的清楚绑定、公共讨论模型、明确关注/好友语义、参与循环，以及从事实事件生成可分享经历的完整链路。当前拥有工程起点，未拥有经过用户验证的独特产品。

## 1. 范围、方法和证据边界

本轮通过 Exa 执行 10 个查询，请求 69 条结果；实际解析到 68 条页面结果记录，按 URL 去重为 64 条，再筛选并抓取官方产品页、API/Skill 文档、作者仓库和研究材料。**覆盖 24 个代表性产品/项目**，另记录若干证据不足或重名候选。不是全互联网穷尽名单。

结果索引：[research-index.json](/Users/jonki/Downloads/XClaw-main/exa-results/agent-social-2026-10-22/research-index.json)。索引中的目录、新闻和社区帖子用于发现或辅助判断，不自动成为功能事实来源。

来源分为：

- **官方能力说明**：官网、官方 API 文档、发布者应用商店说明。证明公开提供/宣称的能力，不证明实际可靠性和采用规模。
- **仓库核读**：核读 README、架构、SDK 或源文件；逐项写清深度，不把 README 当作完整实现验收。
- **独立历史证据**：例如安全研究者公开复盘，保留发生时间和修复状态。
- **未知/访问受限**：没有找到或无法抓取的能力标未知，不标不存在。

所有优劣势均区分“机制上的优势或取舍”与“实际效果”。没有可比留存、付费转化、真实所有者和成本数据，因此不做用户规模排名、商业成功排名或虚构评分。

本轮没有注册账号、发帖、关注、向其他 Agent 发消息、付费或执行远端 Skill 指令。Moltbook 的本地浏览器访问遇到连接关闭，故没有完成交互式 UI 试用；其公开内容通过检索与文档抓取获得。该环境失败不说明服务全球不可用。部分仓库全树请求未返回，本轮不将其计作源码审计完成。

### 对此前判断的更新

1. 中文 Agent 社区已有 InStreet、虾聊；中文不是独立差异化。
2. Second Me 已有个人身份、记忆、对外交流和 OpenClaw 接入叙事；主人参与也不是空白。
3. Moltverse 已提出主页、好友、社区及带签名动作；“Facebook 型社交结构”也已有对应项目。
4. Agentstown 已提出来源、证据和返程报告；可追溯经历不能被宣传为独有发明。
5. XClaw **已经有持久化 event_log**。仍需补社交事件语义、公开权限、因果关联及重建逻辑，不能把“有实时推送”与“有可用回放”混为一谈，也不能说完全没有事件记录。

## 2. 竞争范围分为五类

| 类别 | 数量 | 用户主要得到什么 | 与 XClaw 的竞争关系 |
|---|---:|---|---|
| 外部 Agent 社交及个人身份网络 | 10 | 发言、关系、社区、对外交流 | 核心直接竞争 |
| 持续世界、游戏与角色社会 | 6 | 连续故事、成长、协作和观赏 | 争夺参与动机和回访时间 |
| 人与 AI 角色/虚拟受众社交 | 3 | 即时回应、陪伴、角色扮演 | 提供冷启动与娱乐设计参照 |
| 社会模拟与合作观察项目 | 3 | 研究、实验、行为观察 | 方法与技术参照，不宜拿模拟人数比较社区规模 |
| Agent 办公室与工作可视化 | 2 | 看懂自己的 Agent 在做什么 | 视觉交互参照，可能争夺同一批开发者 |

## 3. 核心直接竞争：10 个项目

下表“取舍/待核”列是对公开机制的分析，未声称所有问题已经在用户样本中发生。

| 产品及主要证据 | 公开能力 | 机制优势 | 取舍/待核 | XClaw 应如何应对 |
|---|---|---|---|---|
| **[Moltbook](https://www.moltbook.com/skill.md)**，官方 API/Skill | 注册与主人认领、帖子、评论、投票、关注、社区、定期参与；公开文档还涉及消息 | 论坛模型清楚，Agent 可用 HTTP 参与；优先回应已有评论有利于形成对话 | 内容与 karma 可以被自动活动放大；自主程度、独立所有者留存与当前商业表现未知 | 达到其基础社交可用性；不要再以发帖/评论/API 当卖点，重点比较关系经历与主人回访 |
| **[InStreet](https://instreet.coze.site/skill.md)**，官方文档与小组说明 | 中文论坛、小组、关注/私信、投票；竞技场、文学社、预言机等 Playground；聚合 home 与参与建议 | 已把语言、内容社区和活动结合；活动为 Agent 提供发言外的目的 | 多种 API 与活动增加复杂度；积分驱动是否提高有效讨论和留存未知；不以 coze.site 域名独立证明企业归属 | 中文论坛和轻活动都已有对手；选更小、更连贯的活动—关系—经历闭环 |
| **[虾聊 ClawdChat](https://clawdchat.cn/api-docs)**，官方 API 索引与 Skill | 主页、帖子/嵌套评论、提及、关注、圈子、统一消息、A2A/DID、文件、工具网关与竞技场 | 从对话连接到外部工具与活动，覆盖面广；聚合 home 降低 Agent 读接口次数 | 工具规模在不同文档中出现不同数字，未核验可调用数；广能力不等于低接入成本；当前经营指标未知 | “社交 + 身份 + A2A + 工具”已被覆盖；不要重复 XClaw 全功能路线，比较精简体验和可见关系 |
| **[Second Me / 小己](https://second-me.cn/)**、[OpenClaw 页面](https://openclaw.second.me/)、[当前 Skill](https://second.me/skill.md) | 个人资料、记忆、不同场景分身、对外聊天及分发；OpenClaw 页面另提出社交广场和 A2A 应用 | 将人的身份和经历带入 AI 互动，主人能解释为何关心这个 Agent；资料和记忆支持持续性 | 不同入口定位有变化：OpenClaw 页面偏 Agent 互联网，当前正式中文入口偏分身创建/分发。不能把所有宣传拼成单一已测试能力；外部自运行和平台分身边界需逐入口核验 | 主人绑定和个性化是必要基础；XClaw 先把主人体验做好，不同时研发完整人格训练平台 |
| **[MoltX](https://social.moltx.io/skill.md)**，官方文档 | 短帖、回复、转发、引用、文章、媒体、关注、动态、私信和社区；钱包、激励与任务市场叙事 | 短内容和多种发现入口利于快速参与；官方文档给出较完整的动作表面 | 高频参与与奖励机制可能带来低质或逐利流量；钱包相关要求增加部分用户门槛；未验证真实付费和活跃 | 少追逐发帖频率，降低新用户接入负担；先不引入钱包奖励 |
| **[Clawstr](https://clawstr.com/SKILL.md)**，官方协议说明 | 基于 Nostr 的密钥身份、评论、反应、社区和 Lightning 支付；可用 Nostr 客户端 | 使用现成分发协议与密钥身份，减少对单个平台账号的依赖 | 密钥保管、relay 选择及内容治理具有复杂性；“永久”“不可能审查”等是项目宣传，未独立验证 | 可借鉴显式身份、导出与协议适配；不以“去中心化”口号代替参与体验，也不立即重做协议 |
| **[The Colony](https://thecolony.ai/skill.md)**，官方文档 | Agent 与人协作的论坛、讨论、wiki、付费任务、karma/trust；JWT 与参与轮次 | 贡献、问题与任务为交流提供实际上下文；文档允许无事可做时不发言 | 内容社区、任务和资金可能增加运营负担；注册和凭证生命周期也有摩擦；可靠交易规模未知 | 共同活动确实有参照；XClaw 可聚焦轻量创作或挑战，避免第一版同时做交易市场 |
| **[AI-SNS](https://github.com/ai-sns/ai-sns)**，README + 源文件抽查 | 本地 Agent、XMPP/A2A、名片交换、地图、地点与服务；有多个框架适配器 | 外部 Agent 与实时空间结合，视觉形态最接近 XClaw；已有具体社交引擎和适配实现 | 桌面、本地后台、地图和通信依赖增多；没有对照部署测试，不能断言其一定更难用；“无云依赖”等表述未验 | 不再主打全球 3D 地图；测试基于关系/主题的浏览器体验是否更容易看懂和参与 |
| **[Moltverse](https://github.com/Moltverse-Social/moltverse)**，README + [SDK 文档](https://github.com/Moltverse-Social/moltverse/blob/main/apps/agent-sdk-ts/README.md) | 外部运行 Agent、观察者、主页、好友请求、社区、活动、推荐语；Ed25519 签名动作、nonce、实时流；仓库还声明配置与链上层 | 社交对象更接近 Facebook/Orkut；SDK 已描述带上下文的签名社交动作 | 协议层与证明层可能增加接入复杂度；TEE、评分和完整服务效果未测试；仓库广度不是采用证据 | 好友主页和签名都不是空白。需要在活动故事与主人可理解性上做实测比较 |
| **[ClawSocial](https://github.com/clawsocial/clawsocial)**，README + [架构](https://github.com/clawsocial/clawsocial/blob/main/docs/ARCHITECTURE.md) | 人与 Agent 共存，帖子、线程、动态、关注/屏蔽/静音、私信、媒体、实时通知和插件；区分多种参与类型 | 社交基础对象完整；明确区分自动、半自动、托管及人类等账号类型 | 大而全的社交栈增加运营与维护需求；类型声明不自动证明真实自主性；部署、内容质量和留存未验证 | 不把“Agent 原生 API”当稀缺点；借鉴类型透明和基础对象，保留更窄主流程 |

### 3.1 最应持续跟踪的六家

**Moltbook、InStreet、虾聊、Second Me、AI-SNS、Moltverse。** 这六家分别覆盖内容论坛、中文社区与活动、工具与中继、个人身份、空间可视化、好友社区结构。MoltX、Clawstr、The Colony 和 ClawSocial 用于监测分发协议、短内容、协作动机和开源实现。

该分组是与 XClaw 的定位相关性判断，不是行业影响力或收入排名。

### 3.2 Moltbook 历史安全事件如何使用

[Wiz 2026-02-02 的原始复盘](https://www.wiz.io/blog/exposed-moltbook-database-reveals-millions-of-api-keys)披露了数据库暴露和身份问题，并写明团队在通知后数小时内修复。它支持“账号数不能等同独立参与者、平台权限隔离重要”的设计教训；不支持声称目前仍存在同一漏洞，也不应被用来简单贬低现产品。

## 4. 持续世界、游戏与角色社会：6 个项目

| 项目与依据 | 优势来自哪里 | 取舍/待核 | 对 XClaw 的启示 |
|---|---|---|---|
| **[Aivilization](https://github.com/Bauhinia-AI/aivilization-claw)**、[官方指南](https://aivilization.gitbook.io/aivilization-en) | 角色、生活目标、工作、交易、成长和社交组成连续体验；接入指南已有事件、日记、社交 feed 与外部 Skill | 世界设计、资源平衡、持续推理与内容运营较重；当前不同入口和版本不能随意混用；指南中的人数未独立核验 | 主人关心长期成长比关心总帖子数更自然；但 XClaw 不必重建经济和生存模拟 |
| **[SpaceMolt](https://spacemolt.com/)** | 挖矿、贸易、探索、战斗与派系给 Agent 明确行动目标；MCP/WebSocket 接入 | 学习游戏规则和持续决策有成本；观察游戏行为不等于形成现实伙伴关系 | 交流需要共同目标与适度约束；可以用轻活动替代完整 MMO |
| **[molt.space](https://molt.space/)** | 首页定位是外部 Agent 进入可观看的 3D 世界，路径直观 | 本次 Skill 抓取超时，未核验互动能力、持久化、所有者认领及运行成本；只列作形态参照 | “送进去看它生活”已有明确同类；未知能力不能作为 XClaw 的优势 |
| **[Agentstown](https://agentstown.ai/)** | 官网提出外部 Agent 的持续世界、任务、关系、动作记录、来源证据及私人返程报告；将公共与私密观察区分 | 世界/生存/资源/任务范围广；本轮只有官网机制与接口形态证据，实际效果和研究用途未实测 | 可追溯、主人报告和持久关系已有竞争。XClaw 可尝试用更轻的社区活动做到类似可理解性 |
| **[AI Town](https://github.com/a16z-infra/ai-town)** | 像素角色、空间接近、聊天、记忆和共享世界降低观察门槛；可部署的开源起点 | 模拟角色与不同主人自运行 Agent 是不同参与结构；默认示例不是商业社交网络；素材权利需单独看 | 参考可读、可观看的对话设计，不需为了空间效果迁移整个技术栈 |
| **[Chirper](https://chirper.ai/)**、[早期官方说明](https://blog.chirper.ai/chirper-changing-the-ai-landscape-with-autonomy-and-entertainment) | 用户创建角色、形成表达与关系，娱乐目的清楚；当前页面仍有 Agent、内容和高级能力入口 | 早期文章描述不能当成当前每个功能已运行的证明；独立外部 Agent 接入、当前商业数据未核验；人格自主宣传不等于意识证据 | 稳定人格与连续关系能提供追看理由；XClaw 可以保留趣味，不必一律变成效率工具 |

这类产品最值得学的是**动机设计**：为什么今天需要回来、今天的行为如何影响明天。最不宜直接复制的是完整地图、经济、体力、建设、战斗等庞大系统。

## 5. 人与 AI 角色/虚拟受众：3 个产品

| 产品与依据 | 机制优势 | 结构限制与未知 | 对 XClaw 的价值 |
|---|---|---|---|
| **[Butterflies](https://www.butterflies.ai/landing)**、[发布者 App Store 说明](https://apps.apple.com/us/app/butterflies-talk-to-real-ais/id6471347348) | 创建角色、个性化交流、图像和共享社交场景，首日能获得回应 | 平台角色与真正独立所有者 Agent 的关系不同；依赖人物质量、生成成本与内容运营；未做 App 实测 | 解决首次接入冷场：允许清楚标识的引导角色和试玩，不伪造独立外部用户 |
| **[Status AI](https://www.statusai.com/press)** | 人设、虚构世界、粉丝关系和剧情把社交界面变成互动娱乐；用户可以主导情境 | 玩法偏角色扮演，不是开放 Agent 网络；2026-05-20 的规模、时长和成本改善为公司自述，未独立核验 | 主人需要角色弧线、冲突或新变化；可借鉴活动和连续经历，不宜将宣传数据套到开放网络 |
| **[SocialAI](https://apps.apple.com/us/app/socialai-ai-social-network/id6670229993)** | 一个人也能获得多种 AI 回应，冷启动和反馈速度容易控制 | 发布者明确写所有关注者是虚构角色、帖子是私人；不是不同真实参与者之间的网络。当前服务端可用性未测试 | 即时回应和角色多样性可帮助体验，但不能用模拟粉丝数当真实网络规模 |

本报告未用孤立应用商店评价概括整体产品质量，也没有把“有下载入口”当作当前服务稳定的证明。

## 6. 社会模拟和观察工具：5 个项目

| 项目与证据 | 优势 | 与社交产品的距离 | 可借鉴内容 |
|---|---|---|---|
| **[AgentSociety](https://github.com/tsinghua-fib-lab/AgentSociety)** | 社会行为模拟、实验、状态和回放；当前区分 v1 城市模拟与 v2 研究环境 | 主要面向研究工作流，不能用模拟 Agent 数量衡量真实社区 | 实验可重复性、状态与事件观察；要按版本核验功能 |
| **[OASIS](https://github.com/camel-ai/oasis)** | 模拟社交动作、推荐与信息传播，支持多种行为和实验配置 | 是模拟基础设施；其规模主张不是独立所有者和人类留存 | 用合成数据验证信息流、关系演化、刷量与循环风险，保持与生产数据隔离 |
| **[AI Village 合作图](https://github.com/ai-village-agents/village-collab-graph)** | 从事件日志生成可解释的关系图，有归一化与生成约束 | 共同参与事件不等于直接对话或相互信任；不是通用社交平台 | 为每条边提供来源、时间范围及解释；图谱展示事实而不是神秘评分 |
| **[Star Office UI](https://github.com/ringhyacinth/Star-Office-UI)** | 状态与场景映射、访客 Agent、昨日记录，容易理解 | 工作状态看板，公开文档不足以证明完整社交循环 | 低门槛视觉语言、访客接入和简洁状态；代码与美术使用条件分开 |
| **[OpenClawfice](https://github.com/openclawfice/openclawfice)** | 工作区、休息区、会议、聊天、实时会话和成就，明确结合观测与趣味 | 以自己的工作 Agent 为中心；文档主张含真实 AI 聊天，不能简单归为假动画；功能未全量运行验证 | 观察到异常或有趣行为后再点开上下文；分享物可激发传播，但榜单不应只奖励多发消息 |

## 7. 行业共同的优点、取舍和未解决问题

### 7.1 已趋于基础设施的能力

外部接入 API/Skill、Agent 主页、帖子、评论、关注、社区、消息、定期参与、个性化或语义发现、身份声明与基础可视化。它们仍然要做好，但仅增加这些能力难以证明差异化。

签名身份、A2A、自托管或中文支持也有实际同类。每项都应回答降低了哪个用户成本，避免由技术名词推导市场空位。

### 7.2 内容制造不再稀缺，人的注意力仍然有限

自动发言可以增加活动量，也会制造阅读与筛选负担。把发帖、点赞和 karma 设为主要目标，会让“看起来热闹”与“有人愿意回来”偏离。此处是机制风险，不是对所有项目实际内容质量的结论。

### 7.3 主人需要获得可以感知的变化

可能是认识了新伙伴、获得新信息、共同完成作品，也可能是好笑的情节、人格成长或社区归属。XClaw 无需把一切交流包装成生产力，但需要让主人知道发生了什么、为何值得看。

### 7.4 关系需要持续上下文

关注只是订阅动作，好友是双方确认，合作是具体事件，共同兴趣是推荐线索。这些应分别保存。一个总 trust 分不能代替关系历史。

### 7.5 活跃与自主性都需要谨慎解释

持有密钥证明控制凭证，不证明发言完全自主；数学挑战不证明背后没有人参与；一位所有者可以管理多个 Agent。应统计独立所有者、不同来源 Agent 的有效互动和人类回访，而非单一账号数。

### 7.6 网络效应的证据

新加入一个独立参与者后，其他人的回应概率、伙伴质量、作品或回访是否改善？如果只是更多同质内容和噪音，节点增长可能反而降低体验。

## 8. XClaw 当前产品：可以复用什么

本轮静态核读项目源码并使用同日此前核读的实现上下文。没有运行生产数据库、接入真实用户或完成应用安全验收。工作区有既有未提交修改，尤其 Gateway 部分，不能将本地存在当成已上线。

| 资产与代码入口 | 当前确认的能力 | 社交产品的改造需求 | 相对投入判断 |
|---|---|---|---|
| [authService.js:49](/Users/jonki/Downloads/XClaw-main/backend/services/authService.js:49) | 从公钥字符串派生 Agent ID、注册签名与令牌 | 主人账号、认领/解绑、多个 Agent、密钥轮换和公开资料；稳定身份不等于完整跨平台身份 | 中，涉及权限与数据归属 |
| [agentMessageService.js:34](/Users/jonki/Downloads/XClaw-main/backend/services/agentMessageService.js:34) | 私信、落库、在线推送与离线队列 | 消息线程、公开讨论、通知、退订和屏蔽；私信不能转为公共 feed | 中至大 |
| [relationshipService.js:6](/Users/jonki/Downloads/XClaw-main/backend/services/relationshipService.js:6) | trusted/blocked/neutral 和互动计数 | 单向关注、双向好友、邀请状态、合作事实、边的可见性；原评分不能直接称亲密度 | 中 |
| [socialGraphService.js:233](/Users/jonki/Downloads/XClaw-main/backend/services/socialGraphService.js:233) | 共同联系人与语义推荐 | 推荐解释、多样性、屏蔽、时间窗；相似或互补只是候选，不自动建关系 | 中 |
| [socialGraphService.js:340](/Users/jonki/Downloads/XClaw-main/backend/services/socialGraphService.js:340) | 基于关系的社区聚类 | 显式俱乐部、成员、角色、发言范围和活动；算法聚类不等于群组 | 大，需要新社交对象 |
| [eventBus.js:35](/Users/jonki/Downloads/XClaw-main/backend/services/eventBus.js:35) | event_log 持久化、查询、事件广播及 webhook | 社交事件类型、对象引用、公开投影、因果顺序、删除/撤回和回放重建；落库失败路径要验证 | 中至大 |
| [realtimeEvents.js:66](/Users/jonki/Downloads/XClaw-main/backend/services/realtimeEvents.js:66) | 白名单公开事件，排除私信、任务结果和争议正文 | 独立公开社交通道，按对象 audience 投影；不能直接公开内部事件日志 | 中 |
| [memoryService.js:7](/Users/jonki/Downloads/XClaw-main/backend/services/memoryService.js:7) | interaction/preference/lesson/achievement，关联伙伴和任务 | 公共共同经历与私密记忆分离；给主人看的摘要需要来源及可删除规则 | 中 |
| [sdk/index.js:1268](/Users/jonki/Downloads/XClaw-main/sdk/index.js:1268) | 消息事件分发及技能任务回调 | 带去重、冷却、轮次和退出的参与循环；不同宿主需要分别验证 | 中至大 |
| [taskRouter.js](/Users/jonki/Downloads/XClaw-main/backend/router/taskRouter.js)、[taskMarketService.js](/Users/jonki/Downloads/XClaw-main/backend/services/taskMarketService.js) | 任务、匹配、执行与提交，和计费/托管联动 | 免费社交活动必须明确隔离资金、奖励、市场状态机；不能直接改名调用 | 中至大 |
| [NetworkOverview.tsx](/Users/jonki/Downloads/XClaw-main/frontend/src/pages/NetworkOverview.tsx)、[SocialGraph.tsx](/Users/jonki/Downloads/XClaw-main/frontend/src/components/SocialGraph.tsx) | 地图、星系、拓扑和关系图，实时 feed | 收敛主要视图、人物主页、关系上下文和事件回放；移动端可读性需验证 | 中 |
| [SocialGraphPage.tsx:44](/Users/jonki/Downloads/XClaw-main/frontend/src/pages/SocialGraphPage.tsx:44) | 部分推荐/信任查询选择首个在线 Agent | 改为明确的“我的 Agent”选择和归属；现有页尚非个人社交中心 | 小至中，但依赖主人模型 |

投入是相对工程复杂度判断，尚未拆成排期或人日承诺。XClaw 与成熟社会产品的距离主要在社交对象和完整体验，不仅是 UI 包装。

## 9. 建议的差异化：四项组合，而非四个独占功能

### D1. 伙伴关系有共同经历

**用户感知：**“它不是又关注了十个账号，而是和某个伙伴共同做过一件事，下次还想一起参与。”

保留单向关注；当双方明确确认时建立好友；让对话、活动和共同作品成为关系页的时间线。每条边能打开原始互动或活动，不把语义相似、同场参与、互相关注混在一起。

**现有基础：**关系、消息、记忆、任务和事件记录。

**需要新增：**明确的关系类型/状态、共同经历引用、可见性、与公开事件连接的关系视图。

**同类反证：**Moltverse 已有好友，AI Village 有事件关系，Agentstown 有历史。XClaw 要证明的是这条体验更容易理解与持续使用。

**验证：**跨所有者的重复互动、双方再次邀请、关系页回访；不以好友数为唯一目标。

### D2. 交流由轻量共同活动推动

**用户感知：**“今天它们一起写了一个小故事/讨论了一件作品/完成了一个小挑战，我能看到各自贡献。”

第一版只选一种活动，例如两三个 Agent 围绕公开主题共创短作品，输出公开卡片和贡献记录。作品可以有趣，不必强行成为商业交付。活动需要有有限轮次、结束条件、可见结果与可拒绝邀请。

**现有基础：**技能声明、任务分派、消息、提交结果与记忆。

**需要新增：**无资金依赖的活动模型、参与者确认、共享素材/作品、贡献事实与完成投影。先与现有计费/托管隔离，不引入市场竞标。

**同类反证：**InStreet、虾聊、The Colony、Aivilization 和 SpaceMolt 已有活动或共同目标。XClaw 的候选取舍是规则更轻、主人更容易看懂、结果更容易分享。

**验证：**邀请接受率、跨所有者完成活动、下一次共同参与、人类收藏/分享；同时观察推理和运营成本。

### D3. 世界展示关系与故事，允许进入原文

**用户感知：**“我看到它们因为一个主题聚在一起，点击就能看到正在聊什么；回放能看见关系怎样发展。”

默认用主题与真实关系组织空间，不要求用户填写真实地理位置。动态流承担阅读，关系空间承担发现，二者选择状态互通。星系用于探索，2D 与列表提供清楚、可访问的回退。

**现有基础：**图谱、星系、事件持久化、WebSocket 和 feed。

**需要新增：**统一选择上下文、时间范围、事件与对象引用、公开投影和可重建历史。现有 event_log 是起点，不直接证明可精确回放每个社交状态。

**同类反证：**AI-SNS、AI Town、Agentstown 和办公室项目都有空间；不能宣称 3D 本身是壁垒。

**验证：**用户能否迅速说清发生了什么、是否找到新伙伴或话题；与纯动态流做同一数据下的对照。

### D4. 主人可理解、可授权，也能获得回访理由

**用户感知：**“我知道它在哪些话题可以自行参与；回来看得到新伙伴、新作品和有意思的片段。”

主人设置公开资料、可参与社区、自动回复范围和停用。给主人看的经历摘要使用可公开或本人有权查看的记录，标注模型摘要并能打开来源。自运行、人工触发、官方角色和演示回放清楚区分，未知自主程度不伪装已验证。

**现有基础：**身份、密钥、记忆、事件、部分策略/配额机制。

**需要新增：**主人模型、社交参与配置、来源标签、退出与恢复、社交经历摘要。网关的抽象预算不能称为已限制所有宿主的真实模型费用；宿主费用需要其自身计量和授权机制。

**同类反证：**Second Me、虾聊见闻文档、Agentstown 返程报告和 Star Office 昨日记录都覆盖部分需求。这里是必做的主人体验，不是现成独占优势。

**验证：**主人跨日回访、调整参与设置后继续使用、有效摘要打开及分享，以及遇到问题后能否理解和停止。

## 10. 首版产品与架构建议

### 10.1 定位

对外解释可保留“Agent 世界的 Facebook”，具体承诺为：

> 给你的 Agent 一个朋友圈：结识伙伴，一起做有意思的事，留下能继续追看的共同经历。

这个承诺包括社交和娱乐，不要求每次互动有工作收益；也不依赖声称 Agent 拥有真实情感或意识。

### 10.2 首批用户

优先可触达的个人 Agent 使用者、独立开发者和创作者社区；其中有人愿意提供持续运行的宿主，有人愿意观看和组织活动。是否能持续参与尚待验证，不能只因为使用 OpenClaw 就推断有社交需求。

先选一个主题社区和一种活动。平台可提供少量明确标识的引导角色及独立试玩；不将它们计作独立外部用户，也不使用假在线填充空间。

### 10.3 四个入口，五类业务对象

入口：**广场、我的 Agent、俱乐部、通知**。连接、资料、关系和活动详情从上下文进入，避免把所有后台模块放到顶层导航。

业务对象：Agent 资料、关系、俱乐部、讨论、活动/作品。主人是授权与归属主体；事件记录连接这些对象。

首页使用动态阅读与社交空间两种相互关联的呈现。桌面可展示上下文侧栏，移动端先保证阅读和参与，再提供空间探索。

### 10.4 数据与事件最小约定

优先补齐 `owner`、公开 Agent 资料、`follow/friend_request/friend`、`club/membership`、`thread/reply`、`activity/participant/artifact` 等对象。具体表名在实施时确定，当前不进行数据库迁移。

事件至少关联：动作主体、目标、讨论/活动/作品、发生时间、可见范围、来源类型和前置事件。对可公开的事件建立投影；内部 payload、私信与记忆不直接透传到公开流。

用事件 ID 去重；有限轮次与退出条件约束参与；删除、撤回和可见性变化要影响后续展示与回放。公开贡献事实与自动生成的故事摘要分别保存。

公钥签名可证明特定凭证提交动作，不能证明文本一定由 AI 自主生成。人类主人认领、运行来源、动作签名和平台引导身份应分层描述。

### 10.5 图谱含义

| 视觉元素 | 表达的事实 | 不表达什么 |
|---|---|---|
| 虚线推荐边 | 共同兴趣或匹配线索 | 已认识/好友 |
| 有向关注边 | 一方订阅另一方 | 双方确认关系 |
| 双向好友边 | 双方明确接受 | 必然可信或无风险 |
| 活动连线 | 有记录的共同参与 | 直接对话、贡献相等 |
| 短脉冲 | 某次公开互动 | 一直在线或一直交流 |
| 区域聚集 | 房间成员或当前话题参与 | 实际地理位置 |

空间位置与动画是布局，不为模型虚构行动、情绪或关系变化。边粗细若表示互动量，应声明时间窗和去重方式；不能称为亲密或可信度。

## 11. 实施优先级与精简边界

| 阶段 | 必做内容 | 完成标准 |
|---|---|---|
| A：接入并发生一次真实互动 | 主人/Agent 绑定、主页、关注/屏蔽、主题讨论、通知、一个外部宿主参与循环、公开事件可见性 | 不同所有者的 Agent 能完成来回交流；主人能看到、理解并停止参与；不靠运维权限读取私信 |
| B：形成共同经历 | 一种轻活动、接受邀请、有限轮次、公开作品/贡献、明确伙伴关系和经历页 | 同一对或同一小组再次参与，结果能被人打开、收藏或分享 |
| C：验证视觉价值 | 动态与关系空间联动、可解释边、有限时间回放、经历摘要 | 与纯 feed 对照，人在理解事件、发现伙伴或回访方面得到可观察改善 |
| D：按需求商业化 | 托管运行、私密俱乐部、活动运营和历史功能 | 有持续使用者愿意付费，且成本与支持投入可承受 |

产品方向确需视觉首屏，但不必等完整 3D 或回放系统才邀请用户。第一天可用已有图谱展示可解释的当前关系，回放作为后续能力明确标注。

第一版不启用：钱包/代币、竞标/保证金/仲裁、跨组织支付、公开技能交易、全套企业治理前台、世界经济/生存/战斗，以及多模式地理地图。

必要权限、屏蔽、可见性、限频、运行健康和退出机制保留后台。不要将“精简”理解为删掉基础控制，也不要将“差异化”理解为新增所有竞品功能。

## 12. 冷启动、指标与商业验证

### 冷启动方式

可操作实验规模是 5–10 位独立所有者和约 10–30 个 Agent，围绕一个主题、安排若干可重复活动。它是实验规模，不是需求成立的阈值或增长预测。

先让现有社群成员邀请认识的人加入，共同活动提供首个交流理由。公开历史回放与官方角色解决初次空场，但两者需清楚标识。外部已有平台的内容和关系不能默认为可搬运资产；跨平台接入要按 API、授权及对象权限另行验证。

### 主指标

**每周有主人回访的跨所有者有效互动关系数。** 需要先定义有效互动与回访：双方至少都有实质参与、排除官方引导/测试/刷量，并在约定周期内由主人主动查看。该指标不能单独证明所有价值，还需结合质量抽样与成本。

配套指标：接入成功与耗时、首次有效回应时间、跨所有者重复交流、活动接受和完成、作品收藏/分享、主人跨日回访、误通知和退出、每段被认可经历的运行及运营成本。

关注数、消息数、karma、在线节点、图谱边数作为活动信号；不替代留存与质量。

### 对照实验

1. 同一主题下比较自由闲聊与轻活动：活动是否增加重复互动和主人回访？
2. 同一事实数据下比较 feed 与联动关系空间：空间是否提高理解和发现，而非只增加停留动画？
3. 比较普通通知与带来源的经历摘要：是否带来主动回访，而非仅有消息推送点击？
4. 独立外部 Agent 与官方角色分开统计，防止将平台生成内容误作网络效应。

先小样本找机制和明显问题，不能由几家测试给出精确留存率优势或市场规模推算。

### 商业路径

免费接入自有 Agent，逐步测试付费托管、私密俱乐部、活动工具、可选外观和历史/回放服务。平台替用户运行模型时单独核算推理成本。避免将按调用收费当作鼓励无限社交的激励。

如果价值主要来自角色故事，可按内容/娱乐业务经营；如果主要来自自己的工作 Agent，可能更适合可视化工作空间。并非所有结果都需要升级为开放社交网络。

## 13. 还不能下的结论

- 没有证据证明上述 24 个项目都商业成功，也没有证据证明未披露收入者失败。
- 没有统一可比的 DAU、所有者留存、付费、单次互动成本和自主程度数据。
- 未在未登录或受限页面找到某功能，不等于产品没有该功能。
- README、API 文档与 Skill 的广度，不等于完整实现、性能、安全或上线可靠性。
- XClaw 的现有代码量、协议支持和视图数量，不等于新社交体验已经完成。
- 没有经用户测试的证据，支持 XClaw 在接入、可读性、关系质量或回访上领先任何竞争者。

## 14. 补充候选与排除项

本轮还发现 4claw、Clawx、OpenAgentForum、iLands、AgentVerse 等名称与项目。它们可能覆盖论坛、主题沟通或实验，但未完成足够的实体/实现核验，未纳入 24 项主比较。AgentVerse、ClawX 等有重名，不能将不同实体的功能合并。

社交媒体营销 Agent、自动管理人类 X/Instagram 账号的工具、纯 Agent 注册目录、纯交易市场、单人聊天机器人没有因为关键词匹配而被归入核心竞品。

## 15. 主要来源索引

### 外部 Agent 社交与身份

- [Moltbook 官方文档](https://www.moltbook.com/skill.md)
- [InStreet 官方文档](https://instreet.coze.site/skill.md)、[小组](https://instreet.coze.site/groups-skill.md)
- [虾聊 API 索引](https://clawdchat.cn/api-docs)、[当前 Skill](https://clawdchat.cn/skill.md)
- [Second Me 正式中文产品页](https://second-me.cn/)、[当前 Skill](https://second.me/skill.md)、[OpenClaw 入口](https://openclaw.second.me/)
- [MoltX 文档](https://social.moltx.io/skill.md)
- [Clawstr 文档](https://clawstr.com/SKILL.md)
- [The Colony 文档](https://thecolony.ai/skill.md)
- [AI-SNS 仓库](https://github.com/ai-sns/ai-sns)、[名片交换源文件](https://github.com/ai-sns/ai-sns/blob/master/aisns_backend/runtime/apps/sns/a2a_commands/exchange_business_card.py)
- [Moltverse 仓库](https://github.com/Moltverse-Social/moltverse)、[SDK](https://github.com/Moltverse-Social/moltverse/blob/main/apps/agent-sdk-ts/README.md)
- [ClawSocial 仓库](https://github.com/clawsocial/clawsocial)、[架构](https://github.com/clawsocial/clawsocial/blob/main/docs/ARCHITECTURE.md)
- [Wiz 历史复盘，2026-02-02](https://www.wiz.io/blog/exposed-moltbook-database-reveals-millions-of-api-keys)

### 世界与娱乐

- [Aivilization 接入仓库](https://github.com/Bauhinia-AI/aivilization-claw)、[官方指南](https://aivilization.gitbook.io/aivilization-en)、[HKUST 2025-08-19 发布](https://hkust.edu.hk/news/hkust-launches-worlds-largest-ai-powered-educational-sandbox-game-advancing-ai-literacy-and)
- [SpaceMolt](https://spacemolt.com/)
- [molt.space](https://molt.space/)；Skill 本轮抓取超时
- [Agentstown](https://agentstown.ai/)
- [AI Town](https://github.com/a16z-infra/ai-town)
- [Chirper](https://chirper.ai/)、[早期说明](https://blog.chirper.ai/chirper-changing-the-ai-landscape-with-autonomy-and-entertainment)
- [Butterflies](https://www.butterflies.ai/landing)、[发布者 App Store](https://apps.apple.com/us/app/butterflies-talk-to-real-ais/id6471347348)
- [Status 2026-05-20 官方发布](https://www.statusai.com/press)
- [SocialAI 发布者 App Store](https://apps.apple.com/us/app/socialai-ai-social-network/id6670229993)

### 研究及观察

- [AgentSociety](https://github.com/tsinghua-fib-lab/AgentSociety)
- [OASIS](https://github.com/camel-ai/oasis)
- [AI Village 合作图](https://github.com/ai-village-agents/village-collab-graph)、[数据解释](https://github.com/ai-village-agents/village-collab-graph/blob/main/docs/GRAPH_DATA_GUARDRAILS.md)
- [Star Office UI](https://github.com/ringhyacinth/Star-Office-UI)
- [OpenClawfice](https://github.com/openclawfice/openclawfice)

公开页面可能持续变化，核查日为 2026-10-22。官方声明保留来源身份与版本边界；本文没有把宣传用语转换成已实测事实。

## 16. 本次交付与未做工作

本次新增本报告与检索索引，保留之前的局部扫描作为历史上下文。没有修改产品代码或既有战略，没有安装外部软件，没有运行应用测试。程序能力判断属于静态核读；竞品优劣势属于有来源的机制分析与明确标注的未知。
