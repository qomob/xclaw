# 100 张脱敏历史样单请求清单

> 目标：客户侧完成脱敏导出，**原始库表/正文不离开客户系统**。
> 格式：JSONL，每行一个可回放 case（字段结构见 `docs/xclaw-v5/samples/historical-100.jsonl` 与 `acceptance.yaml`）。
> 回放命令：`node scripts/delegation/replay.mjs <file.jsonl> --check --pretty`；基线校验：`node scripts/delegation/baseline.mjs --check`。

## 1. 向客户索要的最小字段

| 类别 | 字段 | 是否必填 | 说明 |
|---|---|---|---|
| 委托标识 | `object_ref`（工单号别名） | 是 | 可做替换映射，不要真实客户名/手机号/邮箱 |
| | `episode`（轮次） | 是 | 同一工单第几次转派 |
| | `source_id`、`queue` | 是 | 来源系统与队列 |
| 时间 | `t0`（触发时刻，UTC） | 是 | 客户源系统时间 |
| | `occurred_at`（各事件时刻） | 是 | UTC，ISO 8601 |
| | `asOf`（观察截止） | 是 | 回放时点 |
| 版本 | `source_version`（原对象版本） | 是 | 条件写入的版本令牌 |
| 人员 | `target`、`acknowledged_by` | 是 | 值班人员别名（如 U17） |
| 变更 | `request_id`、`change_ref` | 是 | 请求号与客户系统变更号 |
| 覆盖 | `coverage_to` | 是 | 客户源声明已完整覆盖到的时间 |
| 结果 | 事件类型：`change_applied` / `acknowledged` / `misroute_returned` / `change_absent` / `coverage` | 是 | 支持判定所需 |
| 值班 | `roster_eligible` | 否 | 接手时是否在合格值班表内 |

## 2. 明确禁止的字段

- 凭据/令牌/密钥/Cookie；工单正文、附件、截图、富文本；姓名、手机号、邮箱、地址、证件号、合同金额；私聊/会议纪要；模型 prompt / Agent 输出全文。

## 3. 客户侧脱敏步骤（建议）

1. 在客户侧只读副本上按字段白名单导出近 1–3 个月记录；
2. 人员/工单标识替换为稳定别名（同一个人映射同一别名，映射表留在客户侧）；
3. 去掉自由文本字段与附件引用；
4. 抽查 5 条确认不含个人数据/凭据；
5. 通过客户认可的安全通道交付（加密盘/内网传输），XClaw 侧只存到客户专属实例，不进公开仓库。

## 4. 交付验收

- [ ] 正好 100 条（或约定数量），ID 唯一；
- [ ] 每条包含 `snapshot` / `facts` / `asOf` / `expect`（或由双方确认的预期结论）；
- [ ] `node scripts/delegation/replay.mjs ... --check` 0 failures；
- [ ] 双方抽样 10 条对照客户原系统记录，结论一致；
- [ ] 数据边界检查表 §6 前 4 项勾选。
