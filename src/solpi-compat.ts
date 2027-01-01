import type { SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";

export const SOL_ONLINE_STATE_CUSTOM_TYPE = "sol-pi-online-context-state-v1";
export const SOL_BOUNDARY_COMPACTION_INSTRUCTIONS =
  "Preserve completed work, verification results, important decisions, and remaining work.";
export const SOL_CONTINUATION_CUSTOM_TYPE = "sol-pi-online-context-compact";

const DEFAULT_BOUNDARY_TTL_MS = 120_000;

/**
 * True when a compaction request is SoL-Pi onlineContextCompact's own plan-boundary
 * compaction. Requires the SoL-Pi online state custom entry in this session's branch
 * so a user typing similar text by coincidence is never misclassified.
 */
export function isSoLOnlineCompactionRequest(
  event: SessionBeforeCompactEvent,
  soLpiCompat: boolean,
): boolean {
  if (soLpiCompat !== true) return false;
  if (event.reason !== "manual") return false;
  if (event.customInstructions !== SOL_BOUNDARY_COMPACTION_INSTRUCTIONS) return false;
  const branch = Array.isArray(event.branchEntries) ? event.branchEntries : [];
  return branch.some(
    (e) =>
      e &&
      e.type === "custom" &&
      (e as { customType?: unknown }).customType === SOL_ONLINE_STATE_CUSTOM_TYPE,
  );
}

function hasAbortedAssistantNearTail(branchEntries: readonly SessionEntry[]): boolean {
  const start = Math.max(0, branchEntries.length - 12);
  for (let i = branchEntries.length - 1; i >= start; i--) {
    const e = branchEntries[i];
    if (!e || e.type !== "message") continue;
    const m = e.message as { role?: string; stopReason?: string };
    if (m.role === "assistant" && m.stopReason === "aborted") return true;
    if (m.role === "user") return false;
  }
  return false;
}

/**
 * Tracks SoL-Pi onlineContextCompact plan-boundary markers from update_plan tool results.
 * Fed synchronously from pi.on("turn_end"); cleared on session_compact or real human input.
 */
export class SolPiTurnTracker {
  private boundaryToolCallId: string | null = null;
  private boundaryAt: number | null = null;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options?: { now?: () => number; ttlMs?: number }) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs && options.ttlMs > 0 ? options.ttlMs : DEFAULT_BOUNDARY_TTL_MS;
  }

  get lastBoundary(): { toolCallId: string; at: number } | null {
    return this.boundaryToolCallId !== null && this.boundaryAt !== null
      ? { toolCallId: this.boundaryToolCallId, at: this.boundaryAt }
      : null;
  }

  onTurnEnd(event: unknown): void {
    if (!event || typeof event !== "object") return;
    const toolResults = (event as { toolResults?: unknown }).toolResults;
    if (!Array.isArray(toolResults)) return;
    for (const tr of toolResults) {
      if (!tr || typeof tr !== "object") continue;
      const r = tr as { toolName?: unknown; toolCallId?: unknown; details?: unknown; isError?: unknown };
      if (r.isError === true) continue;
      if (r.toolName !== "update_plan") continue;
      const d = r.details as { boundary?: unknown } | null | undefined;
      if (d && typeof d === "object" && d.boundary === true) {
        this.boundaryToolCallId = typeof r.toolCallId === "string" ? r.toolCallId : "unknown";
        this.boundaryAt = this.now();
      }
    }
  }

  clear(): void {
    this.boundaryToolCallId = null;
    this.boundaryAt = null;
  }

  reset(): void {
    this.clear();
  }

  shouldYieldThresholdToSolPi(
    ctxSignalAborted: boolean,
    branchEntries: SessionEntry[],
  ): boolean {
    if (this.boundaryAt === null) return false;
    const age = this.now() - this.boundaryAt;
    if (age >= this.ttlMs) return false;
    if (ctxSignalAborted !== true && !hasAbortedAssistantNearTail(branchEntries ?? [])) return false;
    return true;
  }
}
