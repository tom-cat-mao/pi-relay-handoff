import type {
  CompactionResult,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import type { RelayConfig } from "./config.ts";
import {
  buildFactFloor,
  findPreviousCompactionDetails,
  type RelayDetails,
} from "./fact-floor.ts";
import {
  computeCoveredMessages,
  extractPreviousNarrative,
  serializeHybridSToBudget,
} from "./serialize.ts";
import { estimateTokensFromText } from "./text.ts";
import { resolveSummaryModel, summarizeNarrative } from "./summary.ts";
import { isSoLOnlineCompactionRequest } from "./solpi-compat.ts";

export const RELAY_COMPACT_INSTRUCTION = "__relay_handoff_explicit_compact_v1__";

export class CompactMutex {
  private _locked = false;

  get locked(): boolean {
    return this._locked;
  }

  tryAcquire(): boolean {
    if (this._locked) return false;
    this._locked = true;
    return true;
  }

  release(): void {
    this._locked = false;
  }
}

export interface CompactionMetaReport {
  reason: SessionBeforeCompactEvent["reason"];
  llmUsed: boolean;
  model: string;
  llmFallback: boolean;
  fallbackCode?: string;
  durationMs: number;
  tokensBefore: number;
  tokensAfterEst: number;
  coveredCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  coveredThroughEntryId: string;
  relayDetails: RelayDetails;
  readFiles: string[];
  modifiedFiles: string[];
}

export interface CompactHandlerDeps {
  config: RelayConfig;
  /** Command-only marker set ONLY around /relay-compact (or /relay compact) initiated ctx.compact. */
  isColdGateCompacting?: () => boolean;
  excludeUserTexts?: Iterable<string>;
  onCompactionMeta?: (report: CompactionMetaReport) => void;
  shouldYieldThresholdToSolPi?: (event: SessionBeforeCompactEvent) => boolean;
}

export function safeNotify(
  ctx: Pick<ExtensionContext, "ui"> & { hasUI?: boolean },
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  try {
    ctx.ui?.notify?.(message, level);
  } catch {
    // Never let UI errors break compaction.
  }
}

function sessionArchiveFields(ctx: ExtensionContext): { sessionDir?: string; sessionId?: string } {
  let sessionDir: string | undefined;
  let sessionId: string | undefined;
  try {
    const sm = ctx.sessionManager as { getSessionDir?: () => string | undefined; getSessionId?: () => string | undefined };
    if (typeof sm.getSessionDir === "function") sessionDir = sm.getSessionDir() || undefined;
    if (typeof sm.getSessionId === "function") sessionId = sm.getSessionId() || undefined;
  } catch {
    // Minimal host without session location: archive checks fall back to receipt_only.
  }
  return {
    ...(sessionDir ? { sessionDir } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function mechanicalFactFloor(
  event: SessionBeforeCompactEvent,
  deps: CompactHandlerDeps,
  previousDetails: unknown,
  ctx?: ExtensionContext,
): ReturnType<typeof buildFactFloor> {
  const covered = computeCoveredMessages(event.branchEntries, event.preparation);
  return buildFactFloor(
    covered.coveredEntries,
    previousDetails,
    null,
    {
      coveredThroughEntryId: covered.coveredThroughEntryId,
      modelId: "zero-llm",
      llmFallback: true,
      branchEntries: event.branchEntries,
      ...(ctx ? sessionArchiveFields(ctx) : {}),
      ...(deps.excludeUserTexts ? { excludeUserTexts: deps.excludeUserTexts } : {}),
    },
  );
}

function toCompactionResult(
  event: SessionBeforeCompactEvent,
  ff: ReturnType<typeof buildFactFloor>,
  usage?: Usage,
  meta?: { durationMs: number; model: string; fallbackCode?: string; coveredCount: number },
  onMeta?: (r: CompactionMetaReport) => void,
): CompactionResult {
  const compaction: CompactionResult = {
    summary: ff.summary,
    firstKeptEntryId: event.preparation.firstKeptEntryId,
    tokensBefore: event.preparation.tokensBefore,
    details: {
      readFiles: ff.readFiles,
      modifiedFiles: ff.modifiedFiles,
      relay: ff.detailsRelay,
    },
    // usage 只传本次实际发生的 LLM usage 之和；纯零 LLM 传 undefined（overflow 省略）。
    usage: usage ?? undefined,
  };

  if (onMeta && meta) {
    try {
      onMeta({
        reason: event.reason,
        llmUsed: !ff.detailsRelay.llmFallback && !!usage,
        model: meta.model,
        llmFallback: ff.detailsRelay.llmFallback,
        ...(meta.fallbackCode ? { fallbackCode: meta.fallbackCode } : {}),
        durationMs: meta.durationMs,
        tokensBefore: event.preparation.tokensBefore,
        tokensAfterEst: estimateTokensFromText(ff.summary),
        coveredCount: meta.coveredCount,
        inputTokens: usage?.input ?? 0,
        outputTokens: usage?.output ?? 0,
        cacheRead: usage?.cacheRead ?? 0,
        cacheWrite: usage?.cacheWrite ?? 0,
        coveredThroughEntryId: ff.detailsRelay.coveredThroughEntryId,
        relayDetails: ff.detailsRelay,
        readFiles: ff.readFiles,
        modifiedFiles: ff.modifiedFiles,
      });
    } catch {
      // Meta callbacks are non-fatal.
    }
  }
  return compaction;
}

/**
 * Non-async outer so `overflow` returns synchronously (no Promise, zero LLM).
 *
 * Abort safety evidence (Pi 1.12):
 * - `extensions/runner.js` catches thrown handler errors and logs them (continuing compaction with native summarization!).
 * - Therefore on abort (`event.signal.aborted` or `AbortError`) we MUST `return { cancel: true }` and NEVER throw and NEVER return a new summary.
 * - `agent-session.js:2453-2455, 2743-2745` handles `result.cancel` -> `cancelledByExtension = true` -> `aborted: true, errorMessage: undefined`.
 */
export function handleSessionBeforeCompact(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: CompactHandlerDeps,
): SessionBeforeCompactResult | undefined | Promise<SessionBeforeCompactResult | undefined> {
  const cfg = deps.config;
  if (!cfg.enabled) return undefined;

  if (event.signal?.aborted) {
    return { cancel: true };
  }

  // Yield SoL-Pi onlineContextCompact's own boundary compaction to Pi's native path so
  // fromExtension stays false and SoL-Pi's debt accounting / continuation state machine works.
  if (isSoLOnlineCompactionRequest(event, cfg.soLpiCompat)) {
    return undefined;
  }

  // Yield Pi threshold compaction to SoL-Pi when it just selected a boundary and aborted the turn.
  // Return undefined (NOT { cancel: true }): SoL-Pi's own handler decides whether to cancel.
  if (
    cfg.soLpiCompat &&
    event.reason === "threshold" &&
    event.customInstructions !== RELAY_COMPACT_INSTRUCTION &&
    deps.isColdGateCompacting?.() !== true &&
    deps.shouldYieldThresholdToSolPi?.(event) === true
  ) {
    return undefined;
  }

  const previous = findPreviousCompactionDetails(event.branchEntries);

  if (event.reason === "overflow") {
    // Zero LLM synchronous mechanical FactFloor, usage undefined, no details.llmUsage.
    const ff = mechanicalFactFloor(event, deps, previous?.details, ctx);
    const comp = toCompactionResult(event, ff, undefined, {
      durationMs: 0,
      model: "zero-llm",
      coveredCount: 0,
    }, deps.onCompactionMeta);
    return { compaction: comp };
  }

  const commandMarked =
    event.customInstructions === RELAY_COMPACT_INSTRUCTION ||
    deps.isColdGateCompacting?.() === true;

  let shouldIntercept = false;
  if (commandMarked) shouldIntercept = true;
  else if (event.reason === "threshold") shouldIntercept = cfg.interceptAutoThreshold;
  else if (event.reason === "manual") shouldIntercept = cfg.interceptManualSlashCompact;

  if (!shouldIntercept) return undefined;

  const started = Date.now();
  return (async (): Promise<SessionBeforeCompactResult | undefined> => {
    try {
      if (event.signal?.aborted) return { cancel: true };

      const covered = computeCoveredMessages(event.branchEntries, event.preparation);
      const resolvedModel = resolveSummaryModel(
        ctx.modelRegistry,
        cfg.summaryModel,
        cfg.allowMainModelFallback ? ctx.model : undefined,
      ).model;
      const ctxWindow = resolvedModel?.contextWindow && resolvedModel.contextWindow > 0 ? resolvedModel.contextWindow : 256_000;
      // local budget cap: maxSummaryInputChars = max(30_000, min(floor(contextWindow*3), 360_000)).
      const maxSummaryInputChars = Math.max(30_000, Math.min(Math.floor(ctxWindow * 3), 360_000));
      const items = covered.messagesForSummary.length > 0 ? covered.messagesForSummary : covered.coveredEntries.map((e) => (e as Extract<typeof e, { type: "message" }>).message);
      const conversationText = serializeHybridSToBudget(
        items,
        (m) => covered.entryIdByMessage.get(m),
        maxSummaryInputChars,
      );

      const previousNarrative = extractPreviousNarrative(event.preparation.previousSummary, 3_000);
      const customInstructions = commandMarked ? undefined : event.customInstructions;

      const llm = await summarizeNarrative({
        config: cfg,
        registry: ctx.modelRegistry,
        currentModel: ctx.model,
        conversationText,
        previousNarrative,
        ...(customInstructions ? { customInstructions } : {}),
        reason: event.reason,
        signal: event.signal,
      });

      if (event.signal?.aborted || llm.aborted) {
        return { cancel: true };
      }

      if (llm.llmFallback && llm.fallbackCode !== "overflow_mechanical_only" && llm.fallbackCode !== "mode_mechanical") {
        safeNotify(ctx, `Relay: LLM 叙事失败已退回纯机械 FactFloor（${llm.fallbackCode ?? "unknown"}）`, "warning");
      }

      const ff = buildFactFloor(covered.coveredEntries, previous?.details, llm.narrative, {
        coveredThroughEntryId: covered.coveredThroughEntryId,
        modelId: llm.modelUsed,
        llmFallback: llm.llmFallback,
        branchEntries: event.branchEntries,
        ...sessionArchiveFields(ctx),
        ...(deps.excludeUserTexts ? { excludeUserTexts: deps.excludeUserTexts } : {}),
      });

      const comp = toCompactionResult(event, ff, llm.usage, {
        durationMs: Date.now() - started,
        model: llm.modelUsed,
        ...(llm.fallbackCode ? { fallbackCode: llm.fallbackCode } : {}),
        coveredCount: covered.coveredEntries.length,
      }, deps.onCompactionMeta);
      return { compaction: comp };
    } catch (err) {
      const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
      // AbortError or signal.aborted -> { cancel: true }, NEVER throw, NEVER fallback to a new summary.
      if (event.signal?.aborted || name === "AbortError") {
        return { cancel: true };
      }
      // Non-abort error -> mechanical FactFloor result (never bubble to native main-model summary).
      try {
        const ff = mechanicalFactFloor(event, deps, previous?.details, ctx);
        return { compaction: toCompactionResult(event, ff, undefined, { durationMs: Date.now() - started, model: "zero-llm", coveredCount: 0 }, deps.onCompactionMeta) };
      } catch {
        // Should never happen; returning cancel prevents native expensive cold summary if internal failure occurs.
        return { cancel: true };
      }
    }
  })();
}
