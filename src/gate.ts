import { uuidv7 } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { RelayConfig } from "./config.ts";
import {
  RECONCILE_CUSTOM_TYPE,
  collectReconcile,
  extractLifecycleSignals,
  formatReconcileCard,
  stripReconcilePrefix,
  type ReconcileReport,
} from "./lifecycle.ts";
import { collectChecksFromEntries, getBranchBucket, type RelayState } from "./storage.ts";

export const COLD_REMINDER_TEXT =
  "Relay: 会话空闲较久、提示缓存可能已冷。可输入 /relay-compact 先生成低成本交接摘要（用配置的便宜模型），或 /relay-reconcile 做一次只读状态对账。";

export interface GateDeps {
  config: RelayConfig;
  getCachedState?: () => RelayState | null;
  onReconcileReport?: (report: ReconcileReport, branch: readonly SessionEntry[]) => void;
  now?: () => number;
  collectReconcileImpl?: typeof collectReconcile;
}

/**
 * Relay input gate:
 * - `input` NEVER calls/waits `ctx.compact()` (avoids background appendCompaction rewriting agent.state.messages mid-turn).
 * - `input` at most one non-blocking `ctx.ui.notify` per idle episode (only when `hasUI === true`), always releases input unchanged.
 * - Reconcile cards are injected via `before_agent_start` `{ message }` with `customType: "relay-reconcile"`, at most once per sessionEpoch, only for `messageType === "user"`.
 */
export class RelayInputGate {
  private readonly deps: GateDeps;
  private sessionEpochId: string = uuidv7();
  private reconciledSessionEpoch: string | null = null;
  private reconciledBranchEpochKey: string | null = null;
  private pendingReconcile = false;
  private sessionStartSeen = false;
  private lastColdNotifyIdleKey: string | null = null;
  private lastInteractiveInputAt: number | null = null;
  private lastUserInputText = "";

  constructor(deps: GateDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  notifySessionStart(ctx: ExtensionContext, reason?: string): void {
    this.sessionEpochId = uuidv7();
    this.reconciledSessionEpoch = null;
    this.reconciledBranchEpochKey = null;
    this.lastColdNotifyIdleKey = null;
    this.sessionStartSeen = true;
    this.pendingReconcile = reason === "reload" ? false : this.computeShouldPending(ctx);
  }

  notifySessionCompact(_event?: unknown): void {
    // Compaction finished: if not yet injected in this sessionEpoch, allow one reconcile card for the compacted context.
    if (this.reconciledSessionEpoch !== this.sessionEpochId) {
      this.pendingReconcile = true;
    }
  }

  dispose(): void {
    // No timers or background tasks owned by gate (pure non-blocking handlers).
  }

  getLastInteractiveInputAt(): number | null {
    return this.lastInteractiveInputAt;
  }

  private hasRelayCompactionOnBranch(branch: readonly SessionEntry[]): boolean {
    return branch.some(
      (e) =>
        e.type === "compaction" &&
        ((!!e.details && typeof e.details === "object" && "relay" in e.details) ||
          e.summary.startsWith("<relay-handoff")),
    );
  }

  private computeShouldPending(ctx: ExtensionContext): boolean {
    let tokens: number | undefined;
    try {
      const u = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
      tokens = typeof u?.tokens === "number" ? u.tokens : undefined;
    } catch {
      tokens = undefined;
    }
    const hasRelayComp = this.hasRelayCompactionOnBranch(ctx.sessionManager.getBranch());
    // When usage is unavailable in minimal hosts/mocks, treat as eligible on session open.
    return tokens === undefined || tokens >= this.deps.config.coldMinTokens || hasRelayComp;
  }

  async handleInput(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
    const cfg = this.deps.config;
    if (!cfg.enabled) return { action: "continue" };

    // Extension source is never reminded; input NEVER compacts.
    if (event.source === "extension") return { action: "continue" };

    if (event.source === "interactive") {
      this.lastInteractiveInputAt = this.now();
      this.lastUserInputText = event.text;
    }

    // Non-blocking cold reminder ONLY when hasUI === true (never touch UI in print/json/rpc hasUI=false).
    if (cfg.coldInputGate && ctx.hasUI === true) {
      try {
        const trimmed = event.text.trim();
        if (trimmed && !event.text.trimStart().startsWith("/")) {
          let tokens = 0;
          try {
            tokens = ctx.getContextUsage()?.tokens ?? 0;
          } catch {
            tokens = 0;
          }
          if (tokens >= cfg.coldMinTokens) {
            const branch = ctx.sessionManager.getBranch();
            for (let i = branch.length - 1; i >= 0; i--) {
              const e = branch[i];
              if (e.type === "message" && e.message.role === "assistant") {
                const ts = e.message.timestamp || Date.parse(e.timestamp) || 0;
                if (this.now() - ts >= cfg.coldIdleMs && this.lastColdNotifyIdleKey !== e.id) {
                  this.lastColdNotifyIdleKey = e.id;
                  ctx.ui.notify(COLD_REMINDER_TEXT, "info");
                }
                break;
              }
            }
          }
        }
      } catch {
        // Reminder must never block or throw into input pipeline.
      }
    }

    // Always release input verbatim (no transform, no handled, no compact).
    return { action: "continue" };
  }

  async handleBeforeAgentStart(
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ): Promise<BeforeAgentStartEventResult | undefined> {
    const cfg = this.deps.config;
    if (!cfg.enabled || !cfg.autoReconcileOnColdResume) return undefined;
    // Only messageType === "user"; custom wakeups neither inject nor consume quota.
    if (event.messageType !== "user") return undefined;

    if (this.reconciledSessionEpoch === this.sessionEpochId) return undefined;

    const branch = ctx.sessionManager.getBranch();
    const shouldPending = this.sessionStartSeen ? this.pendingReconcile : this.computeShouldPending(ctx);
    if (!shouldPending) return undefined;

    const branchAnchor = branch[0]?.id ?? ctx.cwd;
    const targetKey = `${branchAnchor}:${this.sessionEpochId}`;
    if (this.reconciledBranchEpochKey === targetKey) return undefined;

    const state = this.deps.getCachedState?.() ?? null;
    const checks = collectChecksFromEntries(branch);
    const signals = extractLifecycleSignals(branch, undefined, this.lastInteractiveInputAt);
    const branchKeyHint = ctx.cwd;
    const bucket = getBranchBucket(state, branchKeyHint) ?? state;

    let openFailuresCount = bucket?.openFailures?.length;
    if (typeof openFailuresCount !== "number") {
      for (let i = branch.length - 1; i >= 0; i--) {
        const e = branch[i];
        if (e.type === "compaction" && e.details && typeof e.details === "object" && "relay" in e.details) {
          const r = (e.details as { relay?: { openFailures?: unknown[] } }).relay;
          openFailuresCount = Array.isArray(r?.openFailures) ? r.openFailures.length : 0;
          break;
        }
      }
    }
    openFailuresCount ??= 0;

    let card: string;
    let report: ReconcileReport | null = null;
    try {
      const collectFn = this.deps.collectReconcileImpl ?? collectReconcile;
      report = await collectFn({
        cwd: ctx.cwd,
        timeoutMs: cfg.reconcileTimeoutMs,
        state,
        checks,
        openFailuresCount,
        signals,
        coldIdleMs: cfg.coldIdleMs,
        currentInputText: event.prompt,
        hasRelayCompaction: this.hasRelayCompactionOnBranch(branch),
        now: this.now(),
      });
      card = formatReconcileCard(report, this.now());
    } catch {
      // Even on collection failure inject one short honest card and consume quota (never infinite retry).
      card = `<relay-reconcile>\nRELAY 只读对账未完成，未做状态断言（采集异常已安全降级，本次对账未运行测试）。\n- 历史未闭合失败锚点数：${openFailuresCount} 条\n</relay-reconcile>`;
    }

    // Skip noise cards that carry no real information (e.g. outside git with no failures/checks/compactions).
    const hasUsefulInfo =
      report?.inGitRepo === true ||
      openFailuresCount > 0 ||
      checks.length > 0 ||
      this.hasRelayCompactionOnBranch(branch);
    if (!hasUsefulInfo) {
      this.pendingReconcile = false;
      this.reconciledSessionEpoch = this.sessionEpochId;
      this.reconciledBranchEpochKey = targetKey;
      return undefined;
    }

    // Consume the sessionEpoch mark ONLY at actual injection moment.
    this.pendingReconcile = false;
    this.reconciledSessionEpoch = this.sessionEpochId;
    this.reconciledBranchEpochKey = targetKey;

    if (report) this.deps.onReconcileReport?.(report, branch);

    return {
      message: {
        customType: RECONCILE_CUSTOM_TYPE,
        content: card,
        display: true,
      },
    };
  }
}

export { stripReconcilePrefix };
