# pi-relay-handoff

面向 [Pi coding agent](https://pi.dev) 的**长会话跨天 / 交接压缩扩展**。

English README: [README.en.md](README.en.md)

---

## 一句话：它解决什么问题？

做长任务时，会话里攒了几十万字的历史。停下来一小时（或者睡一觉）再继续时，服务商那边的 KV 缓存（prompt cache）已经过期了：

1. 直接接着聊，主模型要把几十万字按全价重新读一遍，又贵又慢。
2. 用 Pi 自带的 `/compact` 压缩，它能帮你把上下文压小，但原生压缩会把**每条工具输出截断到前 2,000 字符**——埋在后面深处的测试报错、关键数值根本没进总结模型的眼睛（实测这类题命中率为 **0%**）。

**`pi-relay-handoff`（简称 Relay）的做法是：**
> 把不能出错的东西（你说过的原话、报错日志的位置、改过的文件）交给**代码机械记录**，不经过模型改写；把需要归纳的东西（为什么这么做、否决了哪条路、下一步去哪）交给一个**便宜的模型写一小段**。原聊天记录一个字都不删，模型需要细节时可以用工具随时查回来。

---

## 安装

### 从 GitHub 安装（推荐）

```bash
pi install git:github.com/tom-cat-mao/pi-relay-handoff
```

装完在当前 Pi 会话里执行 `/reload`（或重开 Pi）。以后更新用 `pi update` 即可。

### 本地开发加载（不写全局配置）

```bash
git clone https://github.com/tom-cat-mao/pi-relay-handoff.git
pi -e ./pi-relay-handoff/src/index.ts
```

---

## 怎么用（日常只要记住三件事）

### 1. 跨天 / 停顿很久回来后，敲一次 `/relay-compact`

它会生成交接摘要并压缩上下文。压缩时**不会调用你当前的主模型**去总结（默认走便宜摘要模型，写叙事的模型可以单独配）。

### 2. 平时的 `/compact` 和自动压缩也会自动变好

默认情况下，你手动敲 `/compact` 或上下文快满触发自动压缩时，插件也会接管：不再截断丢掉深处的报错，并额外附上机械提取的事实底座（例外：同时开着 SoL-Pi 在线压缩且 `soLpiCompat: true` 时，SoL-Pi 自己选中的计划压缩会交回它原生处理）。

> 如果你只想用 `/relay-compact` 触发、希望原生 `/compact` 保持原样，可以在配置里把 `interceptManualSlashCompact` 和 `interceptAutoThreshold` 改成 `false`（见下文）。

### 3. 旧细节忘了不用怕，模型自己有“翻原文”工具

插件常驻注册了一个只读工具 **`recall_history`**。模型需要某段旧日志、旧代码参数或当时报错全文时，可以自己调用它按关键词或精确位置把原文读回来。它**不会往上下文里塞大段无关内容**（每次返回严格控制在 8KB 字节以内），也不会修改你的对话历史。

---

## 它是怎么做到的？（30 秒看懂）

压缩时产出的摘要分两部分：

1. **机械事实底座（纯代码生成，0 模型改写）**
   - **你的原话锚点**：把你给过的指令原文按时间顺序摘出来（带“硬约束钉住池”，早期的禁令不会被后面一堆长消息挤掉）。哪条和哪条冲突，一目了然看谁更晚。
   - **报错直达指针**：在**完整未截断**的失败日志里找到关键错误行和它的精确字符偏移 `offset`，写上“第几个字符位置出了什么错”，模型一跳就能读到。
   - **文件改动账本**：改过哪些文件、读过哪些文件、最后由哪条记录写入。
2. **交接叙事（便宜模型写的一小段话）**
   - 只写四件事：现在的目标与最新口径、实际做完并验证了什么、试过哪条错路为什么不能走、还剩哪几步。
   - 用的输入也经过代码预裁剪（长代码参数只留完整行预览，报错日志保留头尾+关键错误行），所以便宜模型读起来快也不易超窗口。

另外还有两个保命机制：
- **窗口撑爆（overflow）时绝不调模型**：上下文已经满了的时候，同步生成纯机械摘要立即恢复，不会再去调 LLM 冒险超窗口。
- **冷恢复只读对账**：跨天回来第一次发消息时，插件会塞一张一次性的小卡片，告诉你 git HEAD 变没变、哪几个文件在记录之后被人改过了。**只查只读状态，绝不擅自帮你跑测试**。

### 关于“任务做完很久后，下一步干什么”

插件在状态判断上有一条铁律：**区分“你说的话”和“模型自己列的 TODO”**。
模型旧笔记里写的“Next Steps”不等于你授权的新任务。任务已经完成很久或目标不清时，`/relay status` 给出的建议是“做低风险核对并列出候选下一步等你拍板”，而不是让 agent 自作主张开新坑。

---

## 命令一览

| 命令 | 作用 |
|---|---|
| `/relay-compact` | 显式生成交接摘要（主推命令；安全压缩，带超时看门狗提示） |
| `/relay status` | 查看当前摘要模型路由、上下文大小、失败锚点数与下一步建议 |
| `/relay-reconcile` | 立即做一次只读仓库对账（只在提示里展示，不进对话、不跑测试） |
| `/relay export [路径]` | 导出一份**给人看**的 `HANDOFF.md`（方便交接给同事），默认写到当前目录，不动 `.gitignore` |

模型自动可用的工具：
- **`recall_history`**：只读检索原始会话记录与 SoL-Pi 回执归档原文。
  - 普通会话条目：支持 `query` 关键词/多词搜索、`entry_id` 精读、`offset`（JS UTF-16 字符下标）跳读、`entry_id + query` 单条内定点搜、`mode: "find"` 只查坐标、`include_thinking`。
  - SoL-Pi Reducer 回执归档原文：传 `entry_id`（回执所在条目）+ `raw_archive: true`，可再配 `query`（字面量搜索）或 `byte_offset`（**UTF-8 字节偏移**，不是字符下标）。翻页传上一页返回的 `next_byte_offset`；`byte_offset` 与 `offset` 两套偏移绝不混用，且都只接受代码按回执哈希算出的本地归档（不收文件路径参数）。
  - 上下文里 `[large tool result replaced...] id: obs_...` 属于 SoL-Pi ObservationPack，请用 SoL-Pi 的 `obs_recall(id, offset)` 翻页（它的 `next_offset` 只传回 `obs_recall`）；把 `obs_...` 传给 `recall_history` 会直接提示改用 `obs_recall`，不做全表搜索。

---

## 配置

配置文件路径：`~/.pi/agent/relay-handoff.json`（如果你用 `--agent-dir` 指定了配置目录，就在那个目录下）。**插件只读这个文件，永远不会替你创建或修改它。** 缺省或写错字段时会自动使用默认值。

也可以直接把仓库根目录的 [`config.example.json`](config.example.json) 复制过去再改：

```bash
cp config.example.json ~/.pi/agent/relay-handoff.json
```

### 默认配置

```json
{
  "enabled": true,
  "mode": "hybrid",
  "summaryModel": "kimi-coding/k3.2-flash",
  "upgradeModel": "kimi-coding/k3.1-pro",
  "thinkingLevel": "low",
  "allowMainModelFallback": false,
  "maxUpgradePerDay": 3,
  "llmTimeoutMs": 30000,
  "summaryMaxTokens": 16384,
  "maxNarrativeChars": 1000,
  "keepRecentTokens": 12000,
  "coldInputGate": true,
  "coldIdleMs": 1800000,
  "coldMinTokens": 50000,
  "interceptAutoThreshold": true,
  "interceptManualSlashCompact": true,
  "autoReconcileOnColdResume": true,
  "reconcileTimeoutMs": 1500,
  "soLpiCompat": true
}
```

### 常用配置说明

| 字段 | 默认值 | 说明 |
|---|---|---|
| `summaryModel` | `"kimi-coding/k3.2-flash"` | 写叙事的摘要模型，格式 `"提供商/模型ID"`。**请改成你自己有的便宜模型**，例如 `"openai/gpt-4.1-mini"`、`"deepseek/deepseek-chat"`、`"anthropic/claude-haiku-4-5"` |
| `thinkingLevel` | `"low"` | 摘要模型的思考档位。Kimi K3 系列建议用 `"low"`，**不要写 `"off"`**（Kimi K3 的 `off` 不发参数，服务端会回落到默认 `max` 档） |
| `allowMainModelFallback` | `false` | **重要安全开关**。找不到摘要模型时，默认退回“纯代码机械底座”，**不会**偷偷用你昂贵的主模型 Claude/GPT 冷读几十万字。设为 `true` 才允许退回主模型 |
| `upgradeModel` | `"kimi-coding/k3.1-pro"` | 摘要模型失败时最多升级重试一次的模型；设成 `""` 可关闭升级重试；该模型不存在时自动跳过 |
| `maxUpgradePerDay` | `3` | 每天最多升级重试次数 |
| `mode` | `"hybrid"` | `"hybrid"` = 机械底座 + 便宜模型叙事；`"mechanical"` = 全程零 LLM，纯代码骨架（任何模型都不调，最省钱） |
| `interceptManualSlashCompact` | `true` | 是否接管手动 `/compact`。设为 `false` 则手动 `/compact` 仍走 Pi 原生 |
| `interceptAutoThreshold` | `true` | 是否接管窗口快满时的自动压缩 |
| `coldInputGate` | `true` | 冷会话（空闲超 30 分钟且上下文超 5 万 token）你直接发消息时，是否弹一次非阻塞提示提醒你可用 `/relay-compact`（**绝不扣住或延迟你的输入**） |
| `coldIdleMs` / `coldMinTokens` | `1800000` / `50000` | 上面提示的触发阈值：空闲毫秒数 / 最小上下文 token 数 |
| `llmTimeoutMs` | `30000` | 摘要模型单次调用超时（毫秒） |
| `soLpiCompat` | `true` | 与 SoL-Pi 联动的总开关：默认让 SoL-Pi 在线计划压缩走它自己的原生机制（保住它的账本和自动续跑），同时启用 `then_run` 检查记录、回执归档回读与计划快照等联动。设为 `false` 则完全不避让 SoL-Pi 在线压缩（其余只读识别仍可用），回到旧版压缩接管行为 |

### 我没有 Kimi 账号，怎么配最划算？

- **想让摘要也免费 / 极便宜**：把 `summaryModel` 和 `upgradeModel` 改成你常用的便宜模型（例如 DeepSeek 或 Flash 系列），或者直接用 `mode: "mechanical"`（完全不调 LLM，只生成机械事实底座 + `recall_history` 兜底）。
- **不想安装时配模型也能用**：默认找不到 `kimi-coding` 时会安全退回纯机械摘要，不会报错卡死，也不会拿你的贵主模型去烧钱。

---

## 与 SoL-Pi 联动（默认自动兼容）

一句话：**SoL-Pi 管“干活中途怎么省 token、跑得快”，Relay 管“跨天 / 交接时怎么记得准”。** 两者管的不是一回事，默认就能一起用。

- **SoL-Pi 管的事**：把改完文件顺手要跑的命令合并成一次调用（动作融合 `actionFusion`）、把旧的大段工具输出折叠成 `obs_...` 占位符（`observationPack`），以及两个默认没开的可选功能：把单条超长测试日志压成带回执的摘要（`evidencePreservingReducer`）、按工作计划步自动做省钱压缩（`onlineContextCompact`）。
- **两个自动联动（装上就生效，不用额外配置）**：
  1. **你开着的 `actionFusion` 的 `then_run` 测试，Relay 现在认得。** 以前 `edit`/`write` 顺手跑的测试，Relay 只看 `bash` 工具，可能漏记、或者把“后面已经修好了”误判成“还在报错”。现在 `then_run` 里的真实命令会进检查账本、按真实命令闭合失败，摘要里还会顺带保留你最近一次 `update_plan` 的计划步骤 ID（防止压缩后计划步骤号丢了）。
  2. **如果以后你打开了 SoL-Pi 的 reducer，Relay 认识它的回执。** 上下文里虽然只剩 `sol_pi_evidence_receipt_v1` 回执，但原始日志其实完整存在本地。模型想看原文时调 `recall_history(entry_id="...", raw_archive=true, byte_offset=...)`（或加 `query`），Relay 会核对文件哈希和大小、确认没被篡改且没越界后，把归档里的原始日志分页读出来。
- **冲突避让（`soLpiCompat: true`，默认开）**：如果你打开了 SoL-Pi 的在线压缩（`onlineContextCompact`），它为了省钱在计划节点触发的压缩，Relay 会**主动让给它自己的原生机制去做**——这样它的省钱账本、压缩后自动接着干的状态机都不会乱，也不会出现两个插件同时抢着压缩。Relay 只负责你的手动 `/compact`、`/relay-compact`，以及不属于 SoL-Pi 计划选中的普通压缩。你不想让它让，就把 `soLpiCompat` 设成 `false`。
- **翻原文工具一句话分工**：
  - 看到上下文里的 `[large tool result replaced...] id: obs_...` → 用 SoL-Pi 的 **`obs_recall`** 翻页（它给的 `next_offset` 只传给 `obs_recall`）。
  - 看到 FactFloor 里的 `entry=` 锚点、想在会话里搜关键词 → 用 Relay 的 **`recall_history`**（偏移参数 `offset` 是字符位置）。
  - 看到 `sol_pi_evidence_receipt_v1` 回执想看完整原始日志 → 用 **`recall_history` 加 `raw_archive: true`**（偏移用 `byte_offset` / `next_byte_offset` 字节位置，和 `offset` 不通用）。
- **对你当前场景的建议（只开 `actionFusion` + `observationPack`）**：
  **保持 SoL-Pi 这两个开着 + 装上 Relay 就行**，正好组成“平时省着跑 + 跨天记得准”，`soLpiCompat` 保持默认 `true` 即可。
  - 如果你想再开 `evidencePreservingReducer`（单条日志回执压缩）：注意它**默认用 `openai-codex/gpt-5.6-luna` 模型**。如果你账号里没有这个模型的凭据，要先去 SoL-Pi 的 `sol-pi.json` 里把 `evidencePreservingReducerProvider` / `evidencePreservingReducerModel` 改成你自己有的便宜模型，否则每次压缩日志都会失败退回原文。
  - 如果你想再开 `onlineContextCompact`（按计划步自动压缩）：它会在模型干活途中判断“现在压缩省钱”就主动打断这一轮去做压缩。在**交互式结对、你盯着它干活**的时候，可能会觉得它“抢方向盘”、打断当前节奏。Relay 默认不会和它抢压缩钩子，但用不用它要看你自己喜不喜欢这种自动节奏。

---

## 与其他插件的关系

- **不要同时装 `pi-cached-compaction`**：两个都会接管 `session_before_compact` 压缩钩子，互相抢。装 `pi-relay-handoff` 就不用再装它了。
- **不需要再装 `pi-idle-compact`**：本插件刻意不在后台定时压缩，也不在输入时后台强压（避免在模型正在跑时改上下文导致状态冲突）。
- **与 SoL-Pi 一起用**：直接同时开启即可（详见上一节“与 SoL-Pi 联动”）。`recall_history` 的输出严格限制在 8KB 字节以内（低于 SoL-Pi 10KB 的折叠阈值），不会被 `observationPack` 二次折叠。
- **摘要模型与主模型的缓存隔离**：摘要请求固定不带缓存写入（`cacheRetention: "none"`）并使用独立 `sessionId`，不会污染主会话的 prompt cache 或触发主会话的保温器。

---

## 安全与隐私

- 原始 `.jsonl` 会话记录**永不删除或改写**；机械事实始终从原始记录计算，多轮压缩不会出现“摘要的摘要”式信息衰减。
- 插件状态保存在 git 私有目录 `.git/pi-relay/`（非 git 目录用系统临时目录），**不会弄脏你的 `git status`**。
- 扩展状态文件不记录任何聊天或日志原文，只写元数据和 token/耗时统计。
- `events.jsonl` 与 `state.json` 按分支隔离；模型工具列表在会话中途保持不变，保护前缀缓存命中。

## 开发与测试

```bash
npm ci
npm run typecheck   # tsc --noEmit（严格模式）
npm test            # bun test（需要本机有 bun；也可用 bun run test）
```

真实 CLI 隔离冒烟（会自动建 `/tmp` 临时目录，不碰你的真实配置）：

```bash
# 默认用 kimi-coding/k3.2-flash；可指定任何你有凭据的模型
RELAY_SMOKE_MODEL="provider/model" npm run smoke
```

设计与实测依据见 [docs/DESIGN.md](docs/DESIGN.md)。

## License

[MIT](LICENSE)
