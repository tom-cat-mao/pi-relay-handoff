# 发布前验证记录

本仓库在发布前完成以下验证（全部在临时隔离目录中运行，未修改真实用户配置）：

## 静态检查与单元测试

- `npm ci` 使用 npm 官方 `@earendil-works/pi-coding-agent@1.12.0` 与 `@earendil-works/pi-ai@1.12.0`（无本机绝对路径映射）。
- `npm run typecheck`（`tsc --noEmit`，`strict: true` 且 `skipLibCheck: false`）：**0 错误**。
- `bun test`：**58 个测试用例、782 个断言全部通过**（覆盖 FactFloor 硬约束钉住池、横幅 vs 具体错误行优先级、二次压缩不衰减、字节安全分页、Esc 取消语义、安全模型路由、`actionFusion` `then_run` 闭合、SoL-Pi 回执锚点、归档沙箱与字节分页等）。

## 真实 CLI 冒烟测试（`npm run smoke`）

- 临时目录 `--agent-dir` + `--no-session` 运行真实 `pi` 进程加载本扩展：退出码 0、无 `extension_error`、不写会话文件；真实模型自主调用 `recall_history`。
- 前后真实用户 `auth.json` SHA256 不变。

## 模拟 GitHub `pi install git:...` 端到端验证

将仓库打包为裸 git 仓库并通过本地 HTTP 服务暴露，执行真实 `pi --agent-dir <tmp> install git:...`：

1. 安装退出码 0，写入临时 `settings.json` 的 `packages`；不带 `-e` 启动 `pi --mode rpc` 能自动加载已安装扩展（`/relay status` 返回 `handled`）。
2. `/relay-compact` 生成约 1,788 字符摘要（`llmFallback: false`）；压缩后主模型正确回答禁令文件、并发数值与深埋错误码，零 `extension_error`。

## 与 SoL-Pi 同进程真实联动端到端验证（真实加载 SoL-Pi `src/sol-pi/index.ts` 与本扩展）

在隔离 `--agent-dir` 与独立 `sol-pi.json` 下，把 SoL-Pi 和 Relay 同时用 `-e` 加载到同一个真实 Pi RPC 进程里：

1. **当前常用配置（`actionFusion` + `observationPack` 开启）**
   - 按 `SoL → Relay` 和 `Relay → SoL` 两种加载顺序各测一次：`/relay-compact` 均正常生成 `<relay-handoff>` 摘要（`fromHook: true`），无扩展报错。
   - 真实模型使用 SoL-Pi 改写的 `edit` 工具并设置 `then_run: { command: "npm test" }`，SoL-Pi 真实执行测试并追加 `[then_run:failed]` 文本块（`isError: true`），两者配合无异常。
2. **开启 SoL-Pi `onlineContextCompact` 时（`soLpiCompat: true` 默认）**
   - 模拟 SoL-Pi 边界压缩触发后，落盘 `CompactionEntry` 为 **`fromHook: false`**（交给 Pi 原生摘要，Relay 未劫持，SoL-Pi 经济记账与状态机不受影响）。
   - 随后用户显式执行 `/relay-compact`，落盘为 **`fromHook: true`** 且带 `<relay-handoff>` 摘要，自动让行与手动接管互不干扰，零 `extension_error`。
3. **开启 SoL-Pi `evidencePreservingReducer`（配 `kimi-coding/k3.2-flash` 做归约模型）**
   - 对真实 `npm test` 输出的 **30,103 字节**日志，SoL-Pi 真实生成了本地哈希归档文件并把会话中的 `toolResult` 替换为 **1,201 字节**的 `sol_pi_evidence_receipt_v1` 回执（同时写入真实 `details.evidencePreservingReducer` 与 `sol-pi-evidence-preserving-reducer-v1` journal 条目）。
   - 随后真实模型调用 Relay 的 `recall_history(entry_id=..., raw_archive=true, query="ARCHIVE_MARKER_33819")`，**成功从 SoL-Pi 的磁盘归档原文里检索并返回了深处隐藏行**（含 `ARCHIVE_MARKER_33819_ZQ9` 与 `quota_threshold=4491ms`），返回头明确区分 UTF-8 字节偏移，且 `extension_error` 为 **0**。
