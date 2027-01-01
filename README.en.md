# pi-relay-handoff

Cross-day handoff and compaction for [Pi coding agent](https://pi.dev). 中文版：[README.md](README.md)

## Why I wrote this

Two things kept biting me in long Pi sessions.

The first is coming back the next morning. Yesterday's session hit 300k–400k tokens; overnight the provider's prompt cache expired. Sending a message resumes the session by having your main model re-read all of it at full input price — slow and expensive. On subscription models, one cold resume can burn a big chunk of a 5-hour quota window.

The second is Pi's built-in `/compact`. It shrinks the context by turning history into plain text and **truncating every tool result to its first 2,000 characters** before summarizing. Error codes and failure details buried deeper in a 20,000-character log never reach the summarizer (in our controlled probes, recall on buried errors was 0%).

`pi-relay-handoff` (called **Relay** below) splits the work: **your exact words, where each error sits in the original text, and which files changed are copied by local code without model paraphrasing. A cheap model only writes a short story: why decisions were made, which dead ends failed, and what to do next.** Your original `.jsonl` session log is never modified, and anything omitted can be looked up on demand.

Install (then `/reload` in Pi, or restart Pi):

```bash
pi install git:github.com/tom-cat-mao/pi-relay-handoff
```

## What daily use looks like

- **During normal work — you barely notice it.** Manual `/compact` and auto-threshold compaction use Relay by default: logs aren't chopped at 2,000 characters and recent conversation is kept verbatim (the cut point follows Pi's native `compaction.keepRecentTokens` setting). No background timers, never compacts on input. After 30+ idle minutes with over 50k tokens of context you get at most one non-blocking reminder about `/relay-compact`; your message goes through unchanged.
- **Next morning — type `/relay-compact`.** A cheap summary model (default `kimi-coding/k3.2-flash`) writes a short narrative and compacts with the mechanical facts. It does not cold-read history on your main model; if no summary model is found it falls back to the zero-LLM mechanical summary instead of silently using your main model.
- **Missing a detail — `recall_history` handles it.** A read-only tool the model calls itself: `query` for keywords, `entry_id` + `offset` to jump to a spot, or `entry_id` + `query` to search inside one long log. Every result is capped at 8 KiB (8,192 UTF-8 bytes), never mutates history, and asks the model to report "not found" rather than invent values.

Other commands:
- `/relay status` — current summary model route, context size, and open failures.
- `/relay export [path]` — write a `HANDOFF.md` for a teammate (does not touch `.gitignore`).

## What survives compaction

Excerpt from a real run (IDs/offsets illustrative). Note: section headings are currently emitted in Chinese.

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

The first half (verbatim user text, the `offset=18432` pointer, file lists) is computed by code — native compaction cut that log at char 2,000, while the error sits at char 18,432. Only `<relay-narrative>` comes from the cheap model, capped at ~1,000 characters (`maxNarrativeChars`). On later compactions the mechanical facts are rebuilt from the raw `.jsonl`, not rolled from older summaries. On context overflow (`overflow`) it makes zero LLM calls and builds the mechanical summary synchronously.

## Working alongside SoL-Pi

If you use NVIDIA's SoL-Pi, run both together — **SoL-Pi keeps everyday runs cheap, Relay keeps handoffs accurate.** Default `soLpiCompat: true` draws clean boundaries:

- **`actionFusion`**: tests run via `then_run` on `edit`/`write` are counted in Relay's check ledger and close properly when fixed.
- **`observationPack`**: no conflict. `id: obs_...` placeholders belong to SoL-Pi's `obs_recall`; Relay's `recall_history` handles `entry=` anchors and session keyword search.
- **`onlineContextCompact`**: if enabled, compactions selected by SoL-Pi are left to native compaction so SoL-Pi's cost ledger and auto-continuation stay intact; `/relay-compact` and manual `/compact` still use Relay.
- **`evidencePreservingReducer`**: Relay understands its receipts, and `recall_history(entry_id="...", raw_archive=true)` reads the hash-verified local log archive. Its default reducer model is `openai-codex/gpt-5.6-luna` — if you lack credentials for that model, change it in SoL-Pi's `sol-pi.json` first.

## Settings you might touch

Config lives at `~/.pi/agent/relay-handoff.json` (or `<agent-dir>/relay-handoff.json` with `--agent-dir`). The plugin **only reads** it — it never creates or edits the file. Copy `config.example.json` to start.

- `summaryModel` (default `"kimi-coding/k3.2-flash"`): cheap model for the narrative (`"provider/model-id"`). Change it to a model you have credentials for (e.g. `"deepseek/deepseek-chat"`). Keep `thinkingLevel` `"low"` (`"off"` is also treated as `"low"` by the plugin).
- `mode` (default `"hybrid"`): set `"mechanical"` for zero-LLM summaries (code-generated fact floor only).
- `allowMainModelFallback` (default `false`): whether a missing summary model may fall back to your main model. Keep `false`.
- `interceptManualSlashCompact` / `interceptAutoThreshold` (both `true`): set both `false` if you only want Relay on `/relay-compact` and prefer native `/compact`.
- `autoReconcileOnColdResume` (default `true`): on genuine cold resume (not `/reload`), inserts one small read-only git reconcile note when there is useful repo/check info to report. Set `false` to disable entirely.

Full reference for all 19 fields and examples: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Compatibility

- **Do not run `pi-cached-compaction` together with Relay** — both hook `session_before_compact`.
- **`pi-idle-compact` is unnecessary** — Relay deliberately avoids background/timed compaction.
- State lives in `.git/pi-relay/` (temp dir outside git): keeps `git status` clean and never stores chat text.

## Development

Node ≥ 20, and `bun` for unit tests:

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm test            # bun test
```

Run locally without global install: `pi -e ./src/index.ts`. Architecture and benchmarks: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md). License: MIT.
