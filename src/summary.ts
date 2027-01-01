import { uuidv7, type AssistantMessage, type Context, type Model, type Usage } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { RelayConfig } from "./config.ts";

export const DEFAULT_SUMMARY_MODEL_SPEC = "kimi-coding/k3.2-flash";
export const NARRATIVE_ACCEPT_MAX_CHARS = 3_500;

/** Structural interface backed by ModelRegistry["streamSimple"] (testable with minimal mocks). */
export interface ModelCompleteRegistry {
  find(provider: string, modelId: string): Model<any> | undefined;
  streamSimple: ModelRegistry["streamSimple"];
}

export type ModelResolutionSource = "config" | "fallback_default" | "main_model" | "none";

export interface ResolvedSummaryModel {
  model?: Model<any>;
  source: ModelResolutionSource;
  warning?: string;
}

export function parseModelSpec(spec: string): { provider: string; modelId: string } | null {
  if (typeof spec !== "string") return null;
  const idx = spec.indexOf("/");
  if (idx <= 0 || idx >= spec.length - 1) return null;
  const provider = spec.slice(0, idx).trim();
  const modelId = spec.slice(idx + 1).trim();
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

/** Model selection order: config summaryModel -> kimi-coding/k3.2-flash -> ctx.model (warn). Never throws. */
export function resolveSummaryModel(
  registry: Pick<ModelCompleteRegistry, "find">,
  summaryModelSpec: string,
  currentModel?: Model<any>,
): ResolvedSummaryModel {
  const tryFind = (provider: string, modelId: string): Model<any> | undefined => {
    try {
      return registry.find(provider, modelId);
    } catch {
      return undefined;
    }
  };

  const configured = parseModelSpec(summaryModelSpec);
  if (configured) {
    const found = tryFind(configured.provider, configured.modelId);
    if (found) return { model: found, source: "config" };
  }

  const fallbackSpec = parseModelSpec(DEFAULT_SUMMARY_MODEL_SPEC);
  if (fallbackSpec && (configured?.provider !== fallbackSpec.provider || configured?.modelId !== fallbackSpec.modelId)) {
    const fallback = tryFind(fallbackSpec.provider, fallbackSpec.modelId);
    if (fallback) return { model: fallback, source: "fallback_default" };
  }

  if (currentModel) {
    return {
      model: currentModel,
      source: "main_model",
      warning: `未找到配置的摘要模型（${summaryModelSpec}），按 allowMainModelFallback 退回当前主模型 ${currentModel.provider}/${currentModel.id}`,
    };
  }
  return {
    source: "none",
    warning: `未找到可用摘要模型（${summaryModelSpec} / ${DEFAULT_SUMMARY_MODEL_SPEC}），已退回纯机械事实底座，未调用主模型`,
  };
}

export function mergeUsages(usages: readonly Usage[]): Usage | undefined {
  if (usages.length === 0) return undefined;
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, reasoning = 0, totalTokens = 0;
  let hasCw1h = false, hasReasoning = false;
  let cIn = 0, cOut = 0, cRead = 0, cWrite = 0, cTotal = 0, allProviderTotal = true;

  for (const u of usages) {
    if (!u) continue;
    input += Number.isFinite(u.input) ? u.input : 0;
    output += Number.isFinite(u.output) ? u.output : 0;
    cacheRead += Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
    cacheWrite += Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0;
    totalTokens += Number.isFinite(u.totalTokens) ? u.totalTokens : 0;
    if (typeof u.cacheWrite1h === "number" && Number.isFinite(u.cacheWrite1h)) {
      hasCw1h = true;
      cacheWrite1h += u.cacheWrite1h;
    }
    if (typeof u.reasoning === "number" && Number.isFinite(u.reasoning)) {
      hasReasoning = true;
      reasoning += u.reasoning;
    }
    if (u.cost) {
      cIn += Number.isFinite(u.cost.input) ? u.cost.input : 0;
      cOut += Number.isFinite(u.cost.output) ? u.cost.output : 0;
      cRead += Number.isFinite(u.cost.cacheRead) ? u.cost.cacheRead : 0;
      cWrite += Number.isFinite(u.cost.cacheWrite) ? u.cost.cacheWrite : 0;
      cTotal += Number.isFinite(u.cost.total) ? u.cost.total : 0;
      if (u.cost.totalFromProvider !== true) allProviderTotal = false;
    } else {
      allProviderTotal = false;
    }
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(hasCw1h ? { cacheWrite1h } : {}),
    ...(hasReasoning ? { reasoning } : {}),
    totalTokens,
    cost: {
      input: cIn,
      output: cOut,
      cacheRead: cRead,
      cacheWrite: cWrite,
      total: cTotal,
      ...(allProviderTotal ? { totalFromProvider: true } : {}),
    },
  };
}

export const FAKE_PATH_GUARD_SENTENCE =
  "对话文本中的代码参数若带「预览省略」标注，说明只是不完整预览，禁止把省略号拼出的路径或字符串当作精确值写进叙事，精确参数值一律注明以原始工具调用记录（recall）为准。";

/** Item 5 (Kimi review version) narrative prompt: 4 generic sections, causal focus, <=1000 Chinese chars, guard sentence at end. */
export function buildNarrativePrompt(opts: {
  conversationText: string;
  previousNarrative?: string;
  customInstructions?: string;
  maxNarrativeChars?: number;
  extraInstruction?: string;
}): string {
  const maxChars = opts.maxNarrativeChars ?? 1_000;
  const blocks = [
    "你是编码会话交接的叙事撰写器。下方附上一份已经本地裁剪的历史对话文本，以及可选的上一份叙事摘要。",
    `只写一段紧凑的交接叙事（≤${maxChars} 中文字，默认目标 ≤1,000 字），供下一位接手工程师快速理解“为什么会做到这里”。`,
    "文件清单与报错签名已由本地代码单独附上，请勿罗列文件清单和机械报错清单，重点写因果、为什么否决、最新生效口径。",
    "严格只写以下 4 个小节（每节 2–4 个短要点）：",
    "### 目标与当前最新意图（含用户最近一次纠正/变更，旧目标被推翻只写最新生效口径并一句话说明变更）",
    "### 已验证完成与检查证据（区分‘已实际跑过检查验证’与‘计划但未跑’；未跑过的不得写成已验证）",
    "### 否决与失败原因（试过什么错路、为什么不行、当时的错误原因，防止重走老路）",
    "### 剩余步骤与风险（只剩哪几步没做、顺序与风险）",
    "规则：合并 <previous-narrative> 而不是复述它；完成的计划项移出剩余步骤；绝不编造文件路径、数字或错误码，记不清精确值就写“以 recall 精确值为准”；纯文本输出，不要调用工具，不要客套话。",
    FAKE_PATH_GUARD_SENTENCE,
  ];

  if (opts.extraInstruction) blocks.push(`补充要求：${opts.extraInstruction}`);
  if (opts.previousNarrative && opts.previousNarrative.trim()) {
    blocks.push(`<previous-narrative>\n${opts.previousNarrative.trim()}\n</previous-narrative>`);
  }
  if (opts.customInstructions && opts.customInstructions.trim()) {
    blocks.push(`<custom-instructions>\n${opts.customInstructions.trim()}\n</custom-instructions>`);
  }
  blocks.push(`<conversation>\n${opts.conversationText}\n</conversation>`);
  return blocks.join("\n\n");
}

interface ManualTimerSignal {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
}

/**
 * Manual timer + forwarding of outer abort, ALWAYS clearTimeout in cleanup.
 * Also protects against providers ignoring `signal` via caller-side Promise.race on this signal.
 */
function makeManualAttemptSignal(outer: AbortSignal | undefined, timeoutMs: number): ManualTimerSignal {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      ac.abort(new Error("summary timeout"));
    } catch {
      // ignore
    }
  }, Math.max(20, timeoutMs));
  timer.unref?.();

  const forward = () => {
    try {
      ac.abort(outer?.reason);
    } catch {
      ac.abort();
    }
  };
  if (outer) {
    if (outer.aborted) forward();
    else outer.addEventListener("abort", forward, { once: true });
  }

  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", forward);
    },
    didTimeout: () => timedOut,
  };
}

function extractText(response: AssistantMessage): string {
  if (!Array.isArray(response.content)) return "";
  return response.content
    .filter((c): c is { type: "text"; text: string } => !!c && c.type === "text" && typeof (c as { text?: unknown }).text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

/** Item 4/5: non-"stop" stopReason, toolCall, empty, or >3,500 chars are failures; <=3,500 accepted as-is. */
export function validateNarrativeResponse(response: AssistantMessage): { ok: true; text: string } | { ok: false; reason: string } {
  if (!response || typeof response !== "object") return { ok: false, reason: "empty_response" };
  if (response.stopReason !== "stop") {
    return { ok: false, reason: `stopReason_${response.stopReason ?? "unknown"}` };
  }
  if (Array.isArray(response.content) && response.content.some((c) => c && c.type === "toolCall")) {
    return { ok: false, reason: "has_toolCall" };
  }
  const text = extractText(response);
  if (!text) return { ok: false, reason: "empty_text" };
  if (text.length > NARRATIVE_ACCEPT_MAX_CHARS) return { ok: false, reason: "text_exceeds_3500_chars" };
  return { ok: true, text };
}

export interface NarrativeResult {
  narrative: string | null;
  modelUsed: string;
  llmFallback: boolean;
  fallbackReason?: string;
  fallbackCode?: string;
  warning?: string;
  usage?: Usage;
  aborted?: boolean;
  attempts: number;
}

export interface SummarizeOptions {
  config: RelayConfig;
  registry: ModelCompleteRegistry;
  currentModel?: Model<any>;
  conversationText: string;
  previousNarrative?: string;
  customInstructions?: string;
  reason: "manual" | "threshold" | "overflow";
  signal?: AbortSignal;
  now?: number;
}

const upgradeLedger = { dayKey: "", count: 0 };

export function resetUpgradeBudgetForTests(): void {
  upgradeLedger.dayKey = "";
  upgradeLedger.count = 0;
}

function dayKeyOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** streamSimple options: reasoning maps properly via streamSimple, maxRetries:0 blocks SDK inner retries. */
export function buildStreamSimpleOptions(
  reasoning: ThinkingLevel,
  maxTokens: number,
  signal: AbortSignal,
  includeReasoning = true,
): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    maxTokens,
    maxRetries: 0,
    cacheRetention: "none",
    sessionId: uuidv7(),
    signal,
  };
  if (includeReasoning) opts.reasoning = reasoning === "off" ? "low" : reasoning;
  return opts;
}

export async function summarizeNarrative(options: SummarizeOptions): Promise<NarrativeResult> {
  const { config, registry } = options;
  const now = options.now ?? Date.now();
  const fallbackBase = (code: string, reasonText: string, extra: Partial<NarrativeResult> = {}): NarrativeResult => ({
    narrative: null,
    modelUsed: extra.modelUsed ?? "zero-llm",
    llmFallback: true,
    fallbackCode: code,
    fallbackReason: reasonText,
    attempts: extra.attempts ?? 0,
    ...(extra.usage ? { usage: extra.usage } : {}),
    ...(extra.warning ? { warning: extra.warning } : {}),
    ...(extra.aborted ? { aborted: true } : {}),
  });

  if (options.signal?.aborted) return fallbackBase("aborted", "event.signal.aborted", { aborted: true });

  // Hard rule: overflow NEVER calls LLM; mode mechanical NEVER calls LLM.
  if (options.reason === "overflow" || config.mode === "mechanical") {
    return fallbackBase(options.reason === "overflow" ? "overflow_mechanical_only" : "mode_mechanical", options.reason === "overflow" ? "overflow 禁止 LLM" : "配置 mode=mechanical");
  }

  const resolved = resolveSummaryModel(
    registry,
    config.summaryModel,
    config.allowMainModelFallback ? options.currentModel : undefined,
  );
  const warning = resolved.warning;
  if (!resolved.model) return fallbackBase("model_not_found", warning ?? "无可用摘要模型", { warning });

  const model: Model<any> = resolved.model;
  const collectedUsages: Usage[] = [];
  let attempts = 0;

  const callOnce = async (
    target: Model<any>,
    prompt: string,
    reasoning: ThinkingLevel,
    timeoutMs: number,
  ): Promise<{ ok: true; text: string } | { ok: false; code: string; abortedOuter: boolean }> => {
    const attempt = makeManualAttemptSignal(options.signal, timeoutMs);
    attempts++;
    try {
      if (attempt.signal.aborted) {
        return { ok: false, code: options.signal?.aborted ? "aborted" : "timeout", abortedOuter: options.signal?.aborted === true };
      }
      const context: Context = {
        messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
      };
      const opts = buildStreamSimpleOptions(reasoning, config.summaryMaxTokens || 16_384, attempt.signal, target.reasoning !== false);
      // Single abort listener on manual controller signal; removed in finally (no leaked listeners).
      let abortListener: (() => void) | undefined;
      const raceAbort = new Promise<never>((_, reject) => {
        abortListener = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (attempt.signal.aborted) abortListener();
        else attempt.signal.addEventListener("abort", abortListener, { once: true });
      });

      const stream = registry.streamSimple(target, context, opts as Parameters<typeof registry.streamSimple>[2]);
      const resultPromise = stream.result();
      // Swallow late rejections if timeout/abort won the race (never unhandledRejection).
      void resultPromise.catch(() => {});
      let response: AssistantMessage;
      try {
        response = await Promise.race([resultPromise, raceAbort]);
      } finally {
        if (abortListener) attempt.signal.removeEventListener("abort", abortListener);
      }

      if (options.signal?.aborted) return { ok: false, code: "aborted", abortedOuter: true };
      if (response?.usage) collectedUsages.push(response.usage);
      if (response?.stopReason === "aborted" && attempt.didTimeout()) {
        return { ok: false, code: "timeout", abortedOuter: false };
      }
      if (response?.stopReason === "aborted") {
        return { ok: false, code: options.signal?.aborted ? "aborted" : "stopReason_aborted", abortedOuter: options.signal?.aborted === true };
      }

      const v = validateNarrativeResponse(response);
      if (v.ok) return v;
      return {
        ok: false,
        code: attempt.didTimeout() ? "timeout" : v.reason,
        abortedOuter: false,
      };
    } catch (err) {
      const outerAborted = options.signal?.aborted === true;
      const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
      if (outerAborted) return { ok: false, code: "aborted", abortedOuter: true };
      if (name === "AbortError" && !attempt.didTimeout()) {
        // Non-timeout AbortError from provider -> treat as user abort per ({cancel:true}).
        return { ok: false, code: "aborted", abortedOuter: true };
      }
      if (name === "AbortError") return { ok: false, code: "timeout", abortedOuter: false };
      return {
        ok: false,
        code: attempt.didTimeout() || name === "TimeoutError" ? "timeout" : "exception",
        abortedOuter: false,
      };
    } finally {
      attempt.cleanup(); // clearTimeout + remove listener: no dangling timers!
    }
  };

  const tryUpgrade = (failureCode: string): boolean => {
    const upSpec = config.upgradeModel.trim();
    if (!upSpec) return false;
    if (options.reason === "overflow" || failureCode === "aborted" || options.signal?.aborted) return false;
    const today = dayKeyOf(now);
    if (upgradeLedger.dayKey !== today) {
      upgradeLedger.dayKey = today;
      upgradeLedger.count = 0;
    }
    return upgradeLedger.count < config.maxUpgradePerDay;
  };

  const runFlow = async (prompt: string): Promise<{ ok: true; text: string; modelLabel: string } | { ok: false; code: string; abortedOuter: boolean }> => {
    // Primary attempt: at most 1 LLM request.
    const primary = await callOnce(model, prompt, config.thinkingLevel, config.llmTimeoutMs);
    if (primary.ok) return { ok: true, text: primary.text, modelLabel: `${model.provider}/${model.id}` };
    if (primary.abortedOuter || options.signal?.aborted) return { ok: false, code: "aborted", abortedOuter: true };

    // Optional single upgrade retry (timeout shortened to 20,000ms; capped by smaller configured timeout for tests).
    if (tryUpgrade(primary.code)) {
      const upParsed = parseModelSpec(config.upgradeModel);
      const upModel = upParsed ? (() => { try { return registry.find(upParsed.provider, upParsed.modelId); } catch { return undefined; } })() : undefined;
      if (upModel) {
        upgradeLedger.count++;
        const retryTimeout = Math.min(20_000, config.llmTimeoutMs);
        const retry = await callOnce(upModel, prompt, "low", retryTimeout);
        if (retry.ok) return { ok: true, text: retry.text, modelLabel: `${upModel.provider}/${upModel.id}` };
        return { ok: false, code: retry.abortedOuter ? "aborted" : retry.code, abortedOuter: retry.abortedOuter || options.signal?.aborted === true };
      }
    }
    return { ok: false, code: primary.code, abortedOuter: false };
  };

  // Local deterministic guard on total input chars (compact.ts already runs Hybrid-S budget shrink; this is a safety net).
  const ctxWindow = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : 256_000;
  const maxSummaryInputChars = Math.max(30_000, Math.min(Math.floor(ctxWindow * 3), 360_000));
  let conversationText = options.conversationText;
  if (conversationText.length > maxSummaryInputChars) {
    const marker = `\n[…本地摘要输入预算收缩省略，完整细节请用 recall_history 查原记录…]\n`;
    const budget = Math.max(1_000, maxSummaryInputChars - marker.length);
    conversationText = `${conversationText.slice(0, Math.floor(budget * 0.6))}${marker}${conversationText.slice(-Math.floor(budget * 0.4))}`;
  }

  const prompt = buildNarrativePrompt({
    conversationText,
    previousNarrative: options.previousNarrative,
    customInstructions: options.customInstructions,
    maxNarrativeChars: config.maxNarrativeChars,
  });
  const final = await runFlow(prompt);

  if (options.signal?.aborted || (!final.ok && final.abortedOuter)) {
    return fallbackBase("aborted", "event.signal.aborted（用户取消压缩）", {
      aborted: true,
      modelUsed: `${model.provider}/${model.id}`,
      usage: mergeUsages(collectedUsages),
      attempts,
    });
  }

  if (!final.ok) {
    return fallbackBase(final.code, `LLM 叙事失败（${final.code}）已退回纯机械事实底座`, {
      modelUsed: `${model.provider}/${model.id}`,
      usage: mergeUsages(collectedUsages),
      attempts,
      ...(warning ? { warning } : {}),
    });
  }

  return {
    narrative: final.text,
    modelUsed: final.modelLabel,
    llmFallback: false,
    usage: mergeUsages(collectedUsages),
    attempts,
    ...(warning ? { warning } : {}),
  };
}
