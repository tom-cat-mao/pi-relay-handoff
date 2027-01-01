# pi-relay-handoff (English)

中文说明: [README.md](README.md)

A context-handoff extension for [Pi coding agent](https://pi.dev) built for long sessions, cold prompt caches, and cross-day resumes.

## Why it exists

Overnight (or after 1h of idle time), the provider prompt cache is gone. Resuming a 300k–700k token session cold on your main model is expensive and slow. Pi's built-in compaction shrinks context, but it truncates every tool result to its first 2,000 characters — so error codes or facts buried deeper in logs never reach the summarizer (0% recall on buried-log probes in our controlled tests).

`pi-relay-handoff` combines two layers:

1. **Mechanical Fact Floor (deterministic, never rewritten by an LLM)**
   - Your original user instructions verbatim, with a dedicated hard-constraint pool so early rules are not squeezed out by later messages.
   - Failure/error log signatures extracted from full untruncated tool outputs, with exact `char_offset` pointers for instant retrieval.
   - File modification and read ledgers.
2. **Cheap-model Narrative (LLM writes only the story)**
   - A short (~1,000 Chinese chars) summary of goals/intent changes, verified vs. unverified work, rejected approaches and why, and remaining steps.
   - Runs on a separate, cheap model via `streamSimple` with `cacheRetention: "none"` and an isolated session ID — never touching your main model's prefix cache.
   - On context-overflow recovery (`overflow`), the plugin runs **synchronously with zero LLM calls** so it never blows the context window again.
3. **Lossless recall (`recall_history` tool, static registration)**
   - The original `.jsonl` session log is never mutated or deleted.
   - `recall_history` searches raw session entries by keyword(s), `entry_id` (or unique prefix), `offset`, or per-entry `entry_id + query`, returning paged slices strictly capped at **8,192 UTF-8 bytes** (compatible with SoL-Pi `observationPack`'s 10 KiB folding threshold).
4. **Read-only reconcile & next-step discipline**
   - On first resume after a long idle period, it runs fast, read-only git checks (never auto-runs tests/builds) and injects a small one-time context card via `before_agent_start`.
   - Distinguishes user-authorized intent from model-written TODOs: an old agent TODO is never treated as new permission to start new scope.

## Install

```bash
pi install git:github.com/tom-cat-mao/pi-relay-handoff
```

Then `/reload` in Pi (or restart Pi).

Local development (no global install):

```bash
git clone https://github.com/tom-cat-mao/pi-relay-handoff.git
pi -e ./pi-relay-handoff/src/index.ts
```

## Usage

- `/relay-compact` — explicitly write a handoff summary and compact (never compacts via your main model unless `allowMainModelFallback` is enabled).
- `/relay status` — show summary model routing, context size, open failure count, and next-step suggestion.
- `/relay-reconcile` — run read-only git reconciliation and display the result as a notification.
- `/relay export [path]` — export a human-readable `HANDOFF.md` for sharing with teammates (does not touch `.gitignore` or stage anything).
- Manual `/compact` and automatic threshold compaction are also handled by default (configurable; SoL-Pi's own boundary compactions are yielded when `soLpiCompat` is `true`).

## Configuration

Optional file: `~/.pi/agent/relay-handoff.json` (or `<agent-dir>/relay-handoff.json` when using `--agent-dir`). The plugin reads it read-only and never creates or edits it.

Copy [`config.example.json`](config.example.json) to get started. Key fields:

| Field | Default | Notes |
|---|---|---|
| `summaryModel` | `"kimi-coding/k3.2-flash"` | Cheap model that writes the short narrative (`"provider/model-id"`). **Change this to a cheap model you own** (e.g. `"deepseek/deepseek-chat"`, `"openai/gpt-4.1-mini"`). |
| `thinkingLevel` | `"low"` | Summary reasoning effort. For Kimi K3 use `"low"`, not `"off"` (`off` maps to `null` on Kimi K3). |
| `allowMainModelFallback` | `false` | Safety guard: if no summary model is available, use the zero-LLM mechanical fact floor instead of silently cold-reading the whole session on your expensive main model. |
| `upgradeModel` | `"kimi-coding/k3.1-pro"` | One optional retry model on summary failure; set `""` to disable. |
| `maxUpgradePerDay` | `3` | Daily cap for upgrade retries. |
| `mode` | `"hybrid"` | `"hybrid"` (fact floor + narrative) or `"mechanical"` (zero-LLM everywhere). |
| `interceptManualSlashCompact` | `true` | Set `false` to leave manual `/compact` on Pi's native summarizer. |
| `interceptAutoThreshold` | `true` | Set `false` to leave auto-threshold compaction on Pi's native summarizer. |
| `coldInputGate` | `true` | Non-blocking reminder on first cold message after idle (never holds or delays your input). |
| `soLpiCompat` | `true` | SoL-Pi interoperability switch: yields SoL-Pi's own plan-boundary compactions to SoL-Pi, records `then_run` checks, and enables reducer archive recall + plan snapshots. Set `false` to disable compression handoff (pre-0.2 compaction takeover behavior). |

## SoL-Pi integration (enabled by default via `soLpiCompat: true`)

SoL-Pi saves tokens *while you work*; Relay keeps facts accurate *across days and handoffs*. They are designed to run together:

- **`actionFusion` `then_run`**: follow-up test commands inside `edit`/`write` calls (`then_run.command`) are recorded in the check ledger and close open failures just like plain `bash` runs (`[then_run:succeeded]` closes, `[then_run:failed]` fails). Latest `update_plan` step IDs are also kept mechanically in the handoff (`details.relay.planSnapshot`).
- **`evidencePreservingReducer` receipts**: Relay recognizes `sol_pi_evidence_receipt_v1` receipts and can read the verified local archive verbatim via `recall_history(entry_id="...", raw_archive=true, query=...)` or `byte_offset=...`. Paging uses `next_byte_offset` (`byte_offset`, UTF-8 byte offsets) — never mix it with `offset` (JS UTF-16 char index) or with `obs_recall`'s `next_offset`.
- **`onlineContextCompact`**: with `soLpiCompat: true` (default), Relay steps aside (`return undefined`, zero LLM) for SoL-Pi's own plan-boundary compactions and threshold compactions SoL-Pi already selected, so SoL-Pi's economics ledger and auto-continuation keep working. Manual `/compact`, `/relay-compact`, and ordinary non-SoL threshold compactions still use Relay.
- **Tool split**: `[large tool result replaced...] id: obs_...` → SoL-Pi's `obs_recall` (passing `obs_...` to `recall_history` returns an immediate hint, never scanning history). FactFloor `entry=` anchors, keyword search, and `raw_archive=true` reducer archive reads → `recall_history`.
- **Recommendations**: keeping just `actionFusion` + `observationPack` enabled in SoL-Pi plus Relay gives "cheaper turns + accurate handoffs" with zero extra setup. If you enable `evidencePreservingReducer`, note its default model is `openai-codex/gpt-5.6-luna` — without credentials for it, set `evidencePreservingReducerProvider` / `evidencePreservingReducerModel` in SoL-Pi's `sol-pi.json` to a cheap model you own. `onlineContextCompact` works cleanly alongside Relay, but in interactive pairing it may abort a turn to compact at plan boundaries — enable it according to your preference.

## Compatibility & safety

- Do **not** enable together with `pi-cached-compaction` (both intercept `session_before_compact`).
- `pi-idle-compact` is not needed (this plugin deliberately avoids background/timed compaction and avoids running `ctx.compact()` inside `input` handlers, which can mutate live turns).
- Compatible with SoL-Pi (see below); `recall_history` outputs are capped at 8,192 UTF-8 bytes (< SoL-Pi `observationPack`'s 10 KiB folding threshold).
- Original session JSONL is never edited; state lives under `git rev-parse --git-path pi-relay` (`.git/pi-relay`) so `git status` stays clean.

## Development

```bash
npm ci
npm run typecheck
npm test           # uses bun test
RELAY_SMOKE_MODEL="provider/model" npm run smoke
```

See [docs/DESIGN.md](docs/DESIGN.md) for design rationale and benchmark numbers.

## License

MIT
