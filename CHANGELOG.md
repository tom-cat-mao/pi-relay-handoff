# Changelog

## [0.1.0] - 2027-01-01

Initial public release, including default-on SoL-Pi interoperability.

- **Mechanical Fact Floor**: verbatim user constraint pools (pinned + recent), untruncated failure/error anchors with exact `offset` (preferring specific error codes / exception lines over bare `FAIL <file>` banners), and file ledgers, all computed from raw session entries.
- **Hybrid summarization**: concise narrative via `streamSimple` on a configurable cheap model (`reasoning: "low"`), `cacheRetention: "none"`, isolated session ID, daily-capped upgrade retries, and graceful zero-LLM fallback.
- **Safety defaults**: never falls back to the main model unless `allowMainModelFallback: true`; non-reasoning summary models are not sent `reasoning` parameters; `overflow` recovery is synchronous and zero-LLM; Esc/abort returns `{ cancel: true }`.
- **Lossless `recall_history` tool**: statically registered, literal `indexOf` search (no ReDoS), tail-window default on long entries, byte-budgeted paging preserving `next_offset` (≤ 8,192 UTF-8 bytes per response).
- **SoL-Pi `actionFusion` support**: `then_run` commands in `edit`/`write` are recorded in the checks ledger and closed by matching later successes; `[then_run:succeeded]` / `[then_run:failed]` handled correctly.
- **SoL-Pi `onlineContextCompact` non-interference (`soLpiCompat`, default `true`)**: SoL-Pi's own plan-boundary compactions are yielded to Pi native compaction (`fromHook: false`, zero LLM calls by Relay) so SoL-Pi's debt bookkeeping and auto-resume stay intact, independent of extension load order.
- **SoL-Pi reducer archive bridge**: FactFloor emits precise anchor lines from verified receipts; `recall_history(entry_id, raw_archive=true, byte_offset/query)` reads verified SoL-Pi on-disk archives with sha256 + byte-size checks and `realpath` sandbox containment (byte offsets kept separate from session char offsets).
- **Plan snapshot**: latest `update_plan` steps (up to 30, ≤ 1,500 chars) preserved mechanically in FactFloor and carried across compactions (`details.relay.planSnapshot`) so SoL-Pi step IDs survive.
- **Lifecycle and read-only reconcile**: historical check receipts (never auto-runs tests), one-time `before_agent_start` context card, state stored under `.git/pi-relay` without dirtying `git status`.
