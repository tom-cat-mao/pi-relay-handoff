# pi-relay-handoff

给 [Pi coding agent](https://pi.dev) 用的跨天交接 / 压缩扩展。English: [README.en.md](README.en.md)

## 我为什么写这个东西

用 Pi 跑长任务，有两个场景总让我难受。

一个是隔天回来接着干。昨晚会话聊到三四十万 token，睡一觉起来服务商的 prompt cache 早过期了。这时候直接发消息，主模型要把几十万字历史重新冷读一遍——又慢，又烧钱。要是改用订阅模型，一次冷读能把五小时窗口干没三分之一。

另一个是 Pi 自带的 `/compact`。它能压缩上下文，但做法是把历史消息转成文本、**每条工具输出只留前 2,000 个字符**交给模型总结。埋在两万字符日志深处的报错码和报错现场，总结模型根本看不到（我们实测过，这类探针的命中率是 0%）。

`pi-relay-handoff`（下面简称 Relay）的做法很朴素：**你说过的话、报错在第几个字符、改过哪些文件，由代码原样从记录里抄出来，不让模型转述；模型只负责写一小段“为什么这么干、试过什么死路、接下来干什么”。** 原来的 `.jsonl` 会话记录一个字都不动，细节忘了随时可以翻回去查。

安装（装完在 Pi 里 `/reload` 一下，或重开 Pi）：

```bash
pi install git:github.com/tom-cat-mao/pi-relay-handoff
```

## 装上以后，平时怎么用

- **白天正常干活**：基本不用管它。手动 `/compact` 和窗口快满的自动压缩默认会走 Relay：报错日志不会被截在 2,000 字符，压缩完还会保留近期对话原文（保留窗口由 Pi 原生的 `compaction.keepRecentTokens` 决定）。它没有任何后台定时器，也不在你发消息时偷偷压缩。空闲超过 30 分钟且上下文超过 5 万 token，最多弹一句提示“可以用 `/relay-compact`”，你的消息照常直接发出去。
- **隔夜回来，敲一次 `/relay-compact`**：它会用一个便宜的摘要模型（默认 `kimi-coding/k3.2-flash`）写一小段交接叙事，连同代码抄的事实底座一起压缩。不会拿你的主模型去冷读历史；找不到便宜模型时，默认退回纯代码生成的机械摘要，不偷偷花主模型的钱。
- **模型忘了某个细节，它自己会查**：Relay 常驻注册了一个只读工具 `recall_history`。模型会自己调它查关键词（`query`）、按位置跳读（`entry_id` + `offset`），或者在某一条超长日志里定点搜（`entry_id` + `query`）。每次返回严格控制在 8 KB 以内，不改动历史，也不让它把上下文又撑大。

另外还有几个手动命令，用到再查：
- `/relay status`：看当前摘要模型是谁、上下文多大、有没有没闭合的报错。
- `/relay export [路径]`：导出一份 `HANDOFF.md` 文件，方便交接给同事看（不会动你的 `.gitignore`）。

## 压缩后模型看到的东西长这样

从真实运行里摘的一小段（条目 ID 和偏移是示意）：

```text
## 1. 机械事实底座（本地生成，非 LLM 改写；原文完整保留，细节用 recall_history 核对）
### 用户指令原话锚点（按时间序，冲突时以更晚者为准）
- 绝对不能修改 src/legacy/auth.ts；限流并发必须保持 8 [entry=3fa9c21e]
### 报错与失败锚点
- [entry=7b10e4d2 offset=18432 exit=1] Error: ERR_QUOTA_EXCEEDED quota_limit=500（原文总长 21300 字符；recall_history(entry_id="7b10e4d2", offset=18432, limit_chars=4000) 直达）

## 2. 交接叙事
<relay-narrative>
### 目标与当前最新意图
- 修限流误触发；当前用户口径是并发锁死在 8，不要调高。
### 否决与失败原因
- 把限额从 500 改到 2000 后压测 5 分钟仍触发 ERR_QUOTA_EXCEEDED，已回滚，不要重试。
</relay-narrative>
```

前半段（你的原话、`offset=18432` 这个精确位置、文件清单）是代码算的；后半段 `<relay-narrative>` 才是便宜模型写的，默认不超过 1,000 字。以后再压缩，事实部分依然从原始 `.jsonl` 重新算，不会拿旧摘要再滚一遍导致越压越丢。如果窗口已经撑爆（overflow），它直接跳过所有模型调用，同步生成机械摘要自救。

## 和 SoL-Pi 一起用

如果你也装了 NVIDIA 的 SoL-Pi，可以放心一起开——它们的活不重叠：**SoL-Pi 管平时跑得省不省，Relay 管交接时记得准不准。** 默认 `soLpiCompat: true` 会帮你处理好边界：

- **动作融合（`actionFusion`）**：`edit`/`write` 里 `then_run` 跑的测试，Relay 会记进账本、修好会正常闭合。
- **旧输出折叠（`observationPack`）**：互不冲突。上下文里 `id: obs_...` 的占位符交给 SoL-Pi 的 `obs_recall` 读；Relay 的 `recall_history` 管会话原话和 `entry=` 锚点。
- **在线省钱压缩（`onlineContextCompact`）**：如果你开了它，SoL-Pi 自己选中的计划节点压缩由它原生跑，Relay 不抢（这样 SoL-Pi 的经济账和自动续跑不会乱）；你的 `/relay-compact` 和手动 `/compact` 仍归 Relay。
- **日志回执压缩（`evidencePreservingReducer`）**：Relay 认识它的回执，模型想看原日志时可以用 `recall_history(entry_id="...", raw_archive=true)` 从本地归档把原文读回来。注意它默认归约模型是 `openai-codex/gpt-5.6-luna`，没这个模型权限的话，在 SoL-Pi 的 `sol-pi.json` 里改成你自己的便宜模型再开。

## 几个你可能会改的配置

配置文件放在 `~/.pi/agent/relay-handoff.json`（或 `--agent-dir` 指定目录下）。**插件只读它，永远不会替你创建或改它。** 仓库根目录有现成的 `config.example.json` 可以拷过去改。大多数人只需要看这几个：

- `summaryModel`（默认 `"kimi-coding/k3.2-flash"`）：写叙事的便宜模型，格式 `"提供商/模型名"`，换成你自己有 key 的（比如 `"deepseek/deepseek-chat"`）。用 Kimi K3 的话 `thinkingLevel` 保持 `"low"`（填 `"off"` 也会被插件按 `"low"` 处理）。
- `mode`（默认 `"hybrid"`）：改成 `"mechanical"` 就完全不调用任何模型写摘要，只输出代码抄的事实底座。
- `allowMainModelFallback`（默认 `false`）：找不到摘要模型时允不允许退回你的主模型。默认 `false`，建议保持。
- `interceptManualSlashCompact` / `interceptAutoThreshold`（默认都是 `true`）：如果你希望只有 `/relay-compact` 走 Relay，手动 `/compact` 和自动压缩保持 Pi 原生，把这两个都设成 `false`。
- `autoReconcileOnColdResume`（默认 `true`）：跨天冷恢复（注意 `/reload` 不会触发）时，在 git 仓库或有实质记录的情况下注入一次只读对账卡。不想要就设为 `false`。

全部 19 个字段和更多场景示例见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

## 兼容性提醒

- **不要和 `pi-cached-compaction` 一起开**：两个都会抢 `session_before_compact` 压缩钩子。
- **不用装 `pi-idle-compact`**：Relay 刻意不在后台定时压缩，也不拦截输入去后台压缩。
- 插件状态存在 `.git/pi-relay/` 目录里（非 git 目录放系统临时目录），不会弄脏 `git status`，也不会记录你的聊天原文。

## 开发与测试

需要 Node ≥ 20，跑单测需要本机有 `bun`：

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm test            # bun test
```

本地不改全局配置调试：`pi -e ./src/index.ts`。工作原理和实测数据见 [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)。License: MIT。
