# 设计依据与实测数据

本文记录 `pi-relay-handoff` 背后的工程取舍。所有结论来自源码核对与对照实验，而不是凭感觉拼提示词。

## 1. 为什么不直接做“复用前缀的缓存摘要”或“纯骨架”？

Pi 1.12 原生压缩（`packages/coding-agent/src/core/compaction/compaction.ts`）采用独立冷摘要：
- 换掉 system prompt、不携带工具声明；
- 把对话拍扁成 `<conversation>` 纯文本（把工具输出截断到 2,000 字符，去掉 thinking）；
- `cacheRetention: "none"`（禁用缓存写入，避免一次性摘要写缓存的溢价）。

上游曾有实验性的 `in-context`（上下文内尾部追加摘要）方案（PR #10577，`tail-compaction` 分支），但该 PR 尚未合并，且它的源码注释记录了在真实 thinking 工具会话里追加 user 消息会让部分模型的缓存命中率掉到 **0–9%**（因为服务商在渲染时丢弃了最后一轮的 reasoning 块，导致前缀提前断裂）。

我们选择用 Pi 原生的 `CompactionEntry` 结构（`session_before_compact` 钩子返回自定义 summary），好处是：
- **不用改变发送给模型的消息结构**：还是原生“摘要 + 保留尾部”，不存在跨模型 thinking 签名回放问题，也不会在尾部保留消息导致“总结串话/把尾部当成已发生事件”（boundary leakage）。
- **通过更聪明的输入序列化而不是改前缀来解决信息丢失**：LLM 写叙事时只看到切割点之前的消息（物理上不会把尾部事件误写进 Done），但报错类 `toolResult` 不再被一刀切 2,000 字符，而是保留头 1,500 + 尾 2,000 + 正则定位到的错误行及精确偏移。

## 2. 对照实验结果（真实调用 `kimi-coding/k3.2-flash` 做摘要与探针）

在合成多轨迹长编码会话（预埋禁令、否决方案理由、深埋工具日志错误、`write` 参数细节、后期覆盖指令）上的盲测：

| 策略 | 常规探针准确率 | 说明 |
|---|---|---|
| Pi 原生摘要（无工具） | 83.3% | 其它维度 100%，唯独深埋日志错误 **0%**（被 2,000 字截断挡在输入之外） |
| 纯确定性骨架（无检索工具） | 66.7% | 等于骨架自带证据的上限；缺证据时模型会在 JSON 字段里照填推测值 |
| 纯仓库现场重建（无对话历史） | 58.3% | 工具查询最多、总 token 消耗最高；代码能看 git，但“否决理由/口头禁令”磁盘里没有 |
| **本插件配方（FactFloor + 免费模型叙事 + `recall_history`）** | **100%** | 且平均只需极少量工具调用即可补齐未自带细节 |

额外的压力测试：
- **20.7k 字符深埋日志**：FactFloor 直接在报错锚点中给出错误码与精确 `offset`，常规深埋无需额外检索即可答对；学会用“稀有词查询 / 条目内搜索 + 跳偏移”而不是从 0 页顺序盲翻。
- **非报错隐藏常量（埋在 exit 0 成功日志深处）**：纯骨架无检索无法答对，但有 `recall_history` 后全部 1 次查询命中，返回片段仅几百字节。
- **二次压缩抗衰减**：连续压缩两次后，机械底座每次都从**原始会话记录**重算（用户原话与硬约束池不经过 LLM 滚摘要），早期约束与历史未闭合报错依然可索引，不会出现“骨架压骨架后只剩 19%”的断崖。

## 3. 为什么不在 `input` 钩子里自动拦截并先压缩？

源码层面 `ctx.compact()` 返回 `void`（fire-and-forget），内部触发 `appendCompaction` 和 `_refreshFinalizedContext()` 时**不检查当前会话是否已经开始流式输出**。
如果我们在 `input` 里异步 `await` 压缩又设置外层超时，一旦压缩晚于超时返回，它写入新 compaction 时会改写正在执行的新回合上下文，产生严重状态错乱。反过来若不设超时死等，则用户按回车后可能卡很久。

因此插件采取明确的安全分工：
- 用户主动敲 `/relay-compact`（在 `ExtensionCommandContext` 里走官方 `ctx.compact` 回调 Promise）；
- 用户敲 `/compact` 或自动阈值压缩经 `session_before_compact` 正常同步完成后再返回；
- 冷输入只做一次轻量 `ui.notify` 提示，绝不阻塞输入或后台偷改状态。

## 4. 其他源码级护栏

- **为什么用 `streamSimple` 而不是 `complete`**：`ModelRegistry.complete` 走普通 `stream` 适配路径，某些模型/参数映射下不会把 `reasoning` 转成 `reasoningEffort`；`streamSimple` 走 `simple-options` 转换，且显式传 `maxRetries: 0` 避免 SDK 内部重试穿透外层超时计时器。
- **为什么 Esc 返回 `{ cancel: true }`**：Pi 的扩展事件分发器会把 handler 抛出的普通异常当成 `emitError` 记录后继续主流程——在 `session_before_compact` 里 throw 会导致 Pi 接着执行原生的昂贵主模型摘要！返回 `{ cancel: true }` 才是原生取消语义。
- **为什么输出按字节预算 8,192 硬顶**：SoL-Pi `observationPack` 会把超过 10,240 UTF-8 字节的纯文本工具结果在第 3 次发送时替换成占位符，破坏后续缓存前缀。`recall_history` 先按字节预算算出正文最大字符下标 `end`，再拼接 header/footer（其中包含 `next_offset=end`），保证游标完整且分页拼接零漏字。
- **不做任意正则搜索**：检索只用小写字面子串 `indexOf`，拒绝用户输入正则导致的 ReDoS 卡死主线程，并限制单次搜索的条目数/文本量与 250ms 时间预算。

## 5. 与 SoL-Pi 联动的设计边界（v0.2.0）

- **为什么让行返回 `undefined` 而不是 `{ cancel: true }`**：Pi 的 `runner` 对 `session_before_compact` 遇到 `{ cancel: true }` 会立刻中断后续 handler；而 `ctx.compact` 触发的是 `reason: "manual"`。只有返回 `undefined` 让钩子链走到 Pi 原生摘要，`CompactionEntry.fromExtension` 才保持 `false`，SoL-Pi `onlineContextCompact` 的债务记账与续跑状态机才不会把它当成扩展压缩清零。
- **严格全等 + 会话内在线状态条目双重判定**：SoL-Pi 在线压缩指令是固定文案，但只靠文案可能撞车；要求分支里存在 `customType === "sol-pi-online-context-state-v1"` 的条目才认定 SoL-Pi 在本会话装载过在线状态，`/relay-compact` 的专用 `customInstructions` 标记优先级最高。
- **回执与归档只信哈希与 realpath，不信文本里的路径**：归档路径只由 `sessionDir`/`sessionId`/`source_sha256` 按 SoL-Pi 固定目录公式计算；读取前检查 `realpath` 必须落在 `objects` 根目录内、文件名必须等于 `<hash>.txt`、字节数与 sha256 完全一致、UTF-8 往返无损。任一不过即标 `receipt_only` 或拒绝读取，绝不伪造指向 JSONL 回执文本的 `offset=`。
- **字符偏移与字节偏移物理隔离**：普通会话条目用 `offset`（JS UTF-16 字符下标）；`raw_archive=true` 只用 `byte_offset` / `next_byte_offset`（UTF-8 字节偏移），按码点边界切片，保证逐页拼接与归档字节 100% 一致。`obs_...` 观测 ID 直接提示去 `obs_recall`，从入口杜绝跨工具传偏移。
