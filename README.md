# pi-relay-handoff

[![CI](https://github.com/tom-cat-mao/pi-relay-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/tom-cat-mao/pi-relay-handoff/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/tom-cat-mao/pi-relay-handoff.svg)](./LICENSE)

[English](README.en.md)

> Pi extension for cross-day session handoffs and compaction: a deterministic fact floor, a cheap-model summary, and lossless on-demand history recall.

`pi-relay-handoff`（简称 Relay）是一个 [Pi coding agent](https://pi.dev) 扩展。它针对长会话在两种场景下的痛点：一是 prompt cache 过期后恢复长上下文，主模型冷读全量历史导致成本与延迟偏高；二是 Pi 原生 `/compact` 在生成摘要前把每条工具输出截断到前 2,000 字符，深处的报错与关键细节无法进入总结。

## 目录

- [功能对比](#功能对比)
- [安装与更新](#安装与更新)
- [使用方法](#使用方法)
- [压缩输出示例](#压缩输出示例)
- [命令](#命令)
- [配置](#配置)
- [与 SoL-Pi 配合](#与-sol-pi-配合)
- [兼容性](#兼容性)
- [工作原理](#工作原理)
- [开发](#开发)
- [License](#license)

## 功能对比

| 项目 | Pi 原生 `/compact` | `pi-relay-handoff` |
|---|---|---|
| 工具输出输入给总结模型的长度 | 每条截断至前 2,000 字符 | 普通输出头 1,000 + 尾 300；失败日志头 1,500 + 尾 2,000 并附错误行 |
| 用户原始指令 | 由模型转述 | 代码逐字提取，单独设硬约束池防截断丢失 |
| 报错与文件定位 | 摘要内文字描述 | 代码计算精确字符偏移 `offset` 与修改文件清单 |
| 写摘要的模型 | 当前主模型 | 可配置的便宜模型（默认 `kimi-coding/k3.2-flash`，`low` 档） |
| 找不到摘要模型时 | — | 默认退回纯机械摘要，不消耗主模型（`allowMainModelFallback: false`） |
| 历史原文 | 压缩后不再直接可见 | 原 `.jsonl` 不改动，模型可通过 `recall_history` 按需读取 |

其他边界行为：
- 上下文窗口撑爆（`overflow`）时同步生成纯机械摘要，不发起任何模型调用。
- 按 Esc 或信号中止时返回取消，不触发原生主模型兜底摘要。
- 不启动后台压缩定时器，不在 `input` 钩子内执行压缩。

## 安装与更新

从 GitHub 安装：

```bash
pi install git:github.com/tom-cat-mao/pi-relay-handoff
```

在 Pi 内执行 `/reload` 使扩展生效。

更新与卸载：

```bash
# 仅更新该扩展
pi update git:github.com/tom-cat-mao/pi-relay-handoff

# 卸载
pi remove git:github.com/tom-cat-mao/pi-relay-handoff
```

要求与依赖：
- 已验证版本：Pi `1.12.0`。零外部 npm 运行依赖（`pi-ai`、`pi-coding-agent`、`typebox` 均由 Pi 宿主提供）。

## 使用方法

1. **跨天或长时间空闲恢复**：先执行 `/relay-compact`。扩展调用配置的摘要模型生成短叙事，并与机械事实底座合并后执行压缩。完成后主模型读取精简摘要和保留的近期原文继续任务。
2. **日常压缩**：默认接管手动 `/compact` 与阈值自动压缩，使用同一套输出格式。若希望保留原生 `/compact`，将 `interceptManualSlashCompact` 和 `interceptAutoThreshold` 设为 `false`。
3. **按需查回历史**：压缩后需要旧日志、旧参数或报错全文时，模型可自行调用常驻只读工具 `recall_history`。单次返回严格控制在 8,192 字节以内，不修改会话历史。

`recall_history` 常用参数：

| 参数 | 用途 |
|---|---|
| `query` | 按关键词或多词搜索会话原始消息 |
| `entry_id` + `offset` | 读取指定条目的指定字符偏移（UTF-16 下标） |
| `entry_id` + `query` | 在某一条长日志内定点搜索（长日志优先用此方式） |
| `raw_archive` + `byte_offset` / `query` | 当条目为 SoL-Pi 日志回执时，读取本地归档的原始日志（字节偏移） |

## 压缩输出示例

以下为实际输出的精简片段（ID 与偏移为示意）：

```text
## 1. 机械事实底座（本地生成，非 LLM 改写；原文完整保留，细节用 recall_history 核对）
### 用户指令原话锚点（按时间序，冲突时以更晚者为准）
- 绝对不能修改 src/legacy/auth.ts；限流并发必须保持 8 [entry=3fa9c21e]
### 报错与失败锚点
- [entry=7b10e4d2 offset=18432 exit=1] Error: ERR_QUOTA_EXCEEDED quota_limit=500（原文总长 21300 字符；…recall 直达）

## 2. 交接叙事
<relay-narrative>
### 目标与当前最新意图
- 修限流误触发；当前口径为并发锁定 8，不调高。
### 否决与失败原因
- 限额 500 改 2000 压测 5 分钟仍触发 ERR_QUOTA_EXCEEDED，已回滚。
</relay-narrative>
```

`## 1` 和报错指针由代码生成，多次压缩都从原始 `.jsonl` 重新计算；`## 2` 由摘要模型生成，默认目标长度不超过 1,000 字符（`maxNarrativeChars`）。**当前摘要小节标题固定输出中文。**

## 命令

| 命令 | 说明 |
|---|---|
| `/relay-compact` | 显式生成交接摘要并执行压缩（自动检查空闲状态与并发锁） |
| `/relay status` | 查看摘要模型路由、上下文 token 数、未闭合报错数与下一步建议 |
| `/relay`（`status` / `reconcile` / `compact` / `export [path]`） | 综合子命令入口；`reconcile` 只读对账并以通知展示，`export` 导出 `HANDOFF.md` |
| `/relay-reconcile` | 立即执行一次只读 git 对账并以通知展示（不进对话、不自动运行测试） |

## 配置

配置文件路径：`~/.pi/agent/relay-handoff.json`（指定 `--agent-dir` 时为 `<agent-dir>/relay-handoff.json`）。**扩展只读取该文件，不会创建或修改它。** 文件不存在时直接使用默认值。

复制仓库内的 `config.example.json` 即可修改。常用项示例：

```json
{
  "summaryModel": "deepseek/deepseek-chat",
  "upgradeModel": "",
  "thinkingLevel": "low",
  "mode": "hybrid",
  "allowMainModelFallback": false,
  "interceptManualSlashCompact": true,
  "interceptAutoThreshold": true,
  "soLpiCompat": true
}
```

关键说明：
- `summaryModel`：写叙事的模型，改为当前账号可用的便宜模型。默认 `kimi-coding/k3.2-flash`。
- `thinkingLevel`：默认 `"low"`；传入 `"off"` 在插件内同样按 `"low"` 处理。不需要模型叙事请设置 `mode: "mechanical"`。
- `autoReconcileOnColdResume`（默认 `true`）：仅在真实冷恢复（非 `/reload`）且存在有效仓库或检查信息时注入一次只读对账卡。设为 `false` 可完全关闭。

全部 19 个配置项、默认值和 3 套场景模板见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

## 与 SoL-Pi 配合

可同时安装 SoL-Pi，默认 `soLpiCompat: true` 处理以下边界：

- **`actionFusion`**：`edit`/`write` 的 `then_run` 命令计入检查账本，后续相同命令成功会闭合未闭合失败。
- **`observationPack`**：互不影响。`id: obs_...` 占位符使用 SoL-Pi 的 `obs_recall` 工具；Relay 的 `recall_history` 负责会话原文与 `entry=` 锚点。
- **`onlineContextCompact`**：SoL-Pi 选中的计划边界压缩自动交给原生压缩执行，保留其账本和自动续跑行为；`/relay-compact` 与手动 `/compact` 仍由 Relay 处理。若 SoL-Pi 加载顺序靠后，扩展会在阈值压缩前同步让行以避免重复调用摘要模型。
- **`evidencePreservingReducer`**：FactFloor 提取回执中的证据锚点；模型传 `raw_archive: true` 时 `recall_history` 经 SHA256 与路径沙箱校验后读取本地归档原文。注意 SoL-Pi reducer 默认模型为 `openai-codex/gpt-5.6-luna`，无对应凭据时需先在 `sol-pi.json` 中修改 `evidencePreservingReducerProvider` / `evidencePreservingReducerModel`。

## 兼容性

- **不可与 `pi-cached-compaction` 同时启用**：两者均注册 `session_before_compact` 接管压缩。
- **无需安装 `pi-idle-compact`**：Relay 不包含后台定时压缩。
- 状态文件保存在 `git rev-parse --git-path pi-relay`（默认 `.git/pi-relay`，worktree 隔离；非 git 目录使用系统临时目录），不修改 `.gitignore`，不影响 `git status`，不记录聊天原文。
- 摘要请求固定使用 `cacheRetention: "none"` 和独立 `sessionId`，不写入或占用主会话的 prompt cache 与保温器。

## 工作原理

1. 从 `sessionManager` 原始分支记录计算机械事实底座（用户原话池、未截断失败日志偏移、文件账本、可选 `update_plan` 快照），不经过 LLM 改写，避免多次压缩后的信息衰减。
2. 用预裁剪后的输入调用 `ctx.modelRegistry.streamSimple`（`reasoning: "low"`、`maxRetries: 0`、独立 `sessionId`）生成一次短叙事；失败时默认直接回退纯机械底座。
3. 通过 `session_before_compact` 返回标准 `CompactionEntry` 结构，保留尾部原文由 Pi 原生 `compaction.keepRecentTokens` 设置决定。

更完整的流程图、取舍与实测数据见 [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)。

## 开发

环境要求：Node.js ≥ 20、Bun（用于运行测试）。

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm test            # bun test
```

本地加载调试（不安装到全局配置）：

```bash
pi -e ./src/index.ts
```

## License

[MIT](./LICENSE)
