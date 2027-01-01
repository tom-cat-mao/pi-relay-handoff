# 配置参考

配置文件放在 `<agentDir>/relay-handoff.json`，默认路径是 `~/.pi/agent/relay-handoff.json`，插件只读不写，永远不会替你创建或修改这个文件。

几条基本规则：

- 文件不存在、JSON 语法错误或某个字段值不合法时，对应字段自动用默认值，多写的未知字段直接忽略。
- 每个字段单独覆盖默认值，所以场景片段里没写的字段照常走默认配置。
- 改完保存后，在 Pi 里运行 `/reload` 或重启 Pi 才会生效。
- 模型名统一写成 `"提供商/模型ID"`，并且必须能在你的 Pi 模型列表里找到。

## 三个常用场景

### 1. 不用 Kimi，配自己的便宜摘要模型

把 `summaryModel` 换成你已经有 API Key 的便宜模型。下面例子主摘要用 DeepSeek，重试模型用 OpenAI；只用一家就把另一个也改成同一家的模型。

```json
{
  "summaryModel": "deepseek/deepseek-chat",
  "upgradeModel": "openai/gpt-4.1-mini",
  "thinkingLevel": "low",
  "allowMainModelFallback": false
}
```

- 不想失败后换模型重试，把 `"upgradeModel"` 设成 `""`。只用 `openai/gpt-4.1-mini` 时写 `"summaryModel": "openai/gpt-4.1-mini"` 和 `"upgradeModel": ""` 即可。
- `upgradeModel` 非空时，主摘要模型超时或输出不合格会用它重试一次，超时时间取 20 秒和 `llmTimeoutMs` 里较小的那个，思考档位固定用 `"low"`，每天最多重试 `maxUpgradePerDay` 次。
- 如果模型本身不支持思考参数，插件不会传 `reasoning` 参数，`thinkingLevel` 填什么都不会发出去。
- `summaryModel` 拼错或找不到时，插件会先试着找默认的 `kimi-coding/k3.2-flash`。还是找不到可用模型时，`allowMainModelFallback` 为 `false` 就直接退回纯机械摘要，不会偷用你的贵主模型。

### 2. 完全不让模型写摘要的纯机械模式

```json
{
  "mode": "mechanical"
}
```

- 这种模式下任何时候都不调用模型写摘要，摘要里只有代码提取的事实底座，叙事位置会写明本次未调用模型。
- 用户原话、报错锚点、文件清单和 `recall_history` 查原文全部照常可用，一分钱模型摘要费都不花。

### 3. 只想手动 `/relay-compact`，保留原生 `/compact`

```json
{
  "interceptManualSlashCompact": false,
  "interceptAutoThreshold": false
}
```

- 你自己敲原生 `/compact` 以及上下文达到阈值触发的自动压缩，都交回 Pi 原生摘要处理。
- 敲 `/relay-compact` 时插件会带上专用标记，照样生成 Relay 的交接摘要。
- 上下文撑爆触发的 overflow 紧急压缩仍然由 Relay 用零模型机械底座处理，不会被上面两个开关放走。

## 全部字段

与 `RelayConfig` 的 19 个字段一一对应，默认值与代码里的 `DEFAULT_CONFIG` 一致。

| 分组 | 字段 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 总开关 | `enabled` | `true` | 插件总开关。设为 `false` 后不接管任何压缩、不弹冷提醒也不注入对账卡。 |
| 总开关 | `mode` | `"hybrid"` | `"hybrid"` 是代码事实底座加便宜模型短叙事；`"mechanical"` 完全不调用模型。 |
| 摘要模型 | `summaryModel` | `"kimi-coding/k3.2-flash"` | 写叙事的便宜模型，格式是 `"提供商/模型ID"`。 |
| 摘要模型 | `upgradeModel` | `"kimi-coding/k3.1-pro"` | 主摘要模型失败时重试一次的模型。设成空字符串 `""` 关闭重试。 |
| 摘要模型 | `thinkingLevel` | `"low"` | 摘要思考档位，可选 `"off"`、`"minimal"`、`"low"`、`"medium"`、`"high"`、`"xhigh"`、`"max"`。注意填 `"off"` 会被插件按 `"low"` 处理，不会关闭思考。 |
| 摘要模型 | `allowMainModelFallback` | `false` | 找不到便宜摘要模型时，是否允许改用当前主模型写叙事。默认 `false` 绝不碰主模型。 |
| 摘要模型 | `maxUpgradePerDay` | `3` | 每天最多用 `upgradeModel` 重试几次，按 UTC 日期重置。设 `0` 表示今天起不再重试，非负整数。 |
| 摘要模型 | `llmTimeoutMs` | `30000` | 单次摘要模型调用的超时毫秒数，必须是正整数。超时后按规则重试或退回机械底座。 |
| 摘要模型 | `summaryMaxTokens` | `16384` | 摘要模型单次最大输出 token 数，必须是正整数。填太小导致输出被截断时会判为失败。 |
| 摘要模型 | `maxNarrativeChars` | `1000` | 写进提示词的叙事目标字数上限，必须是正整数。实际回复超过 3500 字符会被拒收。 |
| 近期保留 | `keepRecentTokens` | `12000` | 预留字段，代码会读取并校验正整数，但当前版本压缩切点没有用它。近期保留多少原文由 Pi 原生压缩准备阶段算出的切点决定。 |
| 冷会话提醒 | `coldInputGate` | `true` | 会话空闲较久后你输入普通文字时，是否弹一次轻提示。只弹通知绝不自动压缩，只在有界面的交互模式生效。 |
| 冷会话提醒 | `coldIdleMs` | `1800000` | 距上一条助手回复超过多少毫秒算空闲过久，默认 30 分钟，必须是正整数。对账判断空闲状态时也用它。 |
| 冷会话提醒 | `coldMinTokens` | `50000` | 上下文 token 数达到这个门槛才弹冷提醒，非负整数。它同时决定冷启动时是否满足注入对账卡的上下文规模条件。 |
| 压缩接管 | `interceptAutoThreshold` | `true` | 是否接管上下文达到阈值的自动压缩。设为 `false` 时这类压缩走 Pi 原生摘要。 |
| 压缩接管 | `interceptManualSlashCompact` | `true` | 是否接管手动输入的原生 `/compact`。设为 `false` 不影响 `/relay-compact` 专用命令。 |
| 对账卡片 | `autoReconcileOnColdResume` | `true` | 是否允许在冷启动或压缩后的首轮用户消息自动注入只读对账卡。手动敲 `/relay-reconcile` 不受这个开关限制。 |
| 对账卡片 | `reconcileTimeoutMs` | `1500` | 对账时执行只读 git 命令的超时毫秒数，必须是正整数。超时只影响本次对账信息完整度，不会卡住会话或自动跑测试。 |
| SoL-Pi 协作 | `soLpiCompat` | `true` | 是否给 SoL-Pi 的 `onlineContextCompact` 让行。开启时计划边界压缩交给 Pi 原生处理，保住 SoL-Pi 自己的记账和自动续跑。 |

补充两点：

- `thinkingLevel` 配成 `"off"` 不等于纯机械模式。想彻底不调模型请用 `"mode": "mechanical"`。
- 摘要叙事的小节标题固定为中文，不随对话语言或 `customInstructions` 改变，具体标题见工作原理文档。
