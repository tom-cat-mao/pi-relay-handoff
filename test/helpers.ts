import type {
  AssistantMessage,
  Context,
  JsonObject,
  Model,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SessionManager,
  type CompactionResult,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, type RelayConfig } from "../src/config.ts";
import { compactionBoundaryStartIndex } from "../src/serialize.ts";
import { RECONCILE_TAG_OPEN, RECONCILE_TAG_CLOSE } from "../src/lifecycle.ts";

function legacyWrapCard(card: string, userText: string): string {
  return `${RECONCILE_TAG_OPEN}\n${card}\n${RECONCILE_TAG_CLOSE}\n\n用户本次输入：\n${userText}`;
}

export const RARE_ERROR_CODE = "ERR_RELAY_AUTH_TIMEOUT_9021";
export const DEEP_ERROR_OFFSET = 20_000;

export function makeUsage(overrides: Partial<Usage> = {}): Usage {
  const baseCost = { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 };
  const cost = { ...baseCost, ...(overrides.cost ?? {}) };
  return {
    input: 1_000,
    output: 200,
    cacheRead: 50,
    cacheWrite: 10,
    totalTokens: 1_260,
    ...overrides,
    cost,
  };
}

export function makeModel(provider: string, id: string, overrides: Partial<Model<any>> = {}): Model<any> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "https://example.invalid/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 256_000,
    maxTokens: 32_768,
    ...overrides,
  };
}

export function makeAssistantResponse(
  textOrBlocks: string | AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  usage: Usage = makeUsage(),
): AssistantMessage {
  const content: AssistantMessage["content"] =
    typeof textOrBlocks === "string" ? [{ type: "text", text: textOrBlocks }] : textOrBlocks;
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "kimi-coding",
    model: "k3.2-flash",
    usage,
    stopReason,
    timestamp: Date.now(),
  };
}

export const SAMPLE_NARRATIVE = [
  "### 目标与当前意图",
  "- 修复登录超时且不放宽超时阈值",
  "### 已验证完成与验证证据",
  "- 已修改 src/auth.ts 并跑 bun test src/auth.test.ts 通过",
  "### 否决与失败路径",
  "- 曾出现 ERR_RELAY_AUTH_TIMEOUT_9021，需避免重走",
  "### 下一步与风险",
  "- 核对 other.test.ts 报错",
].join("\n");

function userMsg(text: string, timestamp: number): UserMessage {
  return { role: "user", content: text, timestamp };
}

function assistantToolMsg(
  text: string | null,
  calls: Array<{ id: string; name: string; arguments: JsonObject }>,
  timestamp: number,
): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  if (text) content.push({ type: "text", text });
  for (const c of calls) {
    content.push({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments });
  }
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "kimi-coding",
    model: "k3.2-flash",
    usage: makeUsage(),
    stopReason: "toolUse",
    timestamp,
  };
}

function toolResultMsg(
  toolCallId: string,
  toolName: string,
  text: string,
  isError: boolean,
  timestamp: number,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp,
  };
}

export interface SessionFixture {
  sm: SessionManager;
  ids: {
    u1: string;
    a1: string;
    trFail: string;
    u2: string;
    aWrite: string;
    trWrite: string;
    trPass: string;
    trRead: string;
    u3Reconciled: string;
    trFailOther: string;
    last: string;
  };
  buriedErrorText: string;
  longCode: string;
  firstKeptId: string;
}

/**
 * Real SessionManager.inMemory() with:
 * - multi-turn user messages (including negative constraints),
 * - failing bash log with rare error line buried at char 20,000 (total ~23k so tail 4K still includes it),
 * - long write `content` argument (>11k chars),
 * - subsequent passing test on src/auth.test.ts, failing test on src/other.test.ts,
 * - read toolCall on README.md,
 * - a user message prefixed with a <relay-reconcile> card block.
 */
export function makeSessionFixture(cwd = "/tmp/relay-fixture-cwd"): SessionFixture {
  const sm = SessionManager.inMemory(cwd);
  const t0 = Date.now() - 120_000;
  let tick = 0;
  const nextTs = () => t0 + tick++ * 1_000;

  const u1 = sm.appendMessage(userMsg("请修复 src/auth.ts 的登录超时问题，绝对不能把超时阈值放宽到 10 秒以上，改完跑 bun test。", nextTs()));

  const a1 = sm.appendMessage(
    assistantToolMsg("先跑现有测试复现问题", [{ id: "tc-bash-fail", name: "bash", arguments: { command: "bun test src/auth.test.ts" } }], nextTs()),
  );

  const unit = "INFO [build] compiling module chunk...\n";
  const rawPrefix = unit.repeat(Math.ceil(DEEP_ERROR_OFFSET / unit.length) + 1);
  const lastNl = rawPrefix.lastIndexOf("\n", DEEP_ERROR_OFFSET - 1);
  const cleanPrefix = rawPrefix.slice(0, lastNl + 1); // ends with newline, length < DEEP_ERROR_OFFSET
  const prefix = cleanPrefix + " ".repeat(DEEP_ERROR_OFFSET - cleanPrefix.length); // pad spaces to exact char 20,000 on its own line
  const errLine = `${RARE_ERROR_CODE}: handshake timed out at src/auth.ts:142 after 15000ms\n`;
  const tail = `FAIL src/auth.test.ts :: login timeout\nAssertionError: expected session to resolve within 15000ms\n${"detail trailing log line for context\n".repeat(55)}\nCommand exited with code 1\n`;
  const buriedErrorText = prefix + errLine + tail;
  const trFail = sm.appendMessage(toolResultMsg("tc-bash-fail", "bash", buriedErrorText, true, nextTs()));

  const u2 = sm.appendMessage(userMsg("不要放宽阈值，刚才说过了。先从配置里读 timeoutMs 并加单测。", nextTs()));

  const longCode = "export function authenticateUserWithRefresh(): string { return 'token-signature-value-0123456789'; }\n".repeat(200);
  const aWrite = sm.appendMessage(
    assistantToolMsg("更新认证实现", [{ id: "tc-write-1", name: "write", arguments: { path: "src/auth.ts", content: longCode } }], nextTs()),
  );
  const trWrite = sm.appendMessage(
    toolResultMsg("tc-write-1", "write", "Successfully wrote src/auth.ts", false, nextTs()),
  );

  const aPass = sm.appendMessage(
    assistantToolMsg(null, [{ id: "tc-bash-pass", name: "bash", arguments: { command: "bun test src/auth.test.ts" } }], nextTs()),
  );
  const trPass = sm.appendMessage(
    toolResultMsg(
      "tc-bash-pass",
      "bash",
      "bun test v1.4.5\nsrc/auth.test.ts:\n(pass) authenticateUser handles refresh lock [4.2ms]\n 1 pass\n 0 fail\nRan 1 test across 1 files. [18.00ms]",
      false,
      nextTs(),
    ),
  );
  void aPass;

  sm.appendMessage(
    assistantToolMsg(null, [{ id: "tc-read-1", name: "read", arguments: { path: "README.md" } }], nextTs()),
  );
  const trRead = sm.appendMessage(
    toolResultMsg("tc-read-1", "read", "# Readme\n项目说明文档", false, nextTs()),
  );

  const u3Reconciled = sm.appendMessage(
    userMsg(legacyWrapCard("对账卡内部标记 DO_NOT_LEAK_CARD_CONTENT", "用户第三句话：最后别忘记更新 CHANGELOG 草稿"), nextTs()),
  );

  sm.appendMessage(
    assistantToolMsg(null, [{ id: "tc-bash-other", name: "bash", arguments: { command: "bun test src/other.test.ts" } }], nextTs()),
  );
  const trFailOther = sm.appendMessage(
    toolResultMsg(
      "tc-bash-other",
      "bash",
      "PASS warm\n" + "cache line\n".repeat(100) + "\nERR_RELAY_CACHE_MISMATCH_5510: stale cache entry\nFAIL src/other.test.ts\nCommand exited with code 1\n",
      true,
      nextTs(),
    ),
  );

  const last = sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "src/auth.ts 的测试已通过；src/other.test.ts 仍有报错待排查。" }],
    api: "openai-completions",
    provider: "kimi-coding",
    model: "k3.2-flash",
    usage: makeUsage(),
    stopReason: "stop",
    timestamp: nextTs(),
  });

  return {
    sm,
    ids: {
      u1,
      a1,
      trFail,
      u2,
      aWrite,
      trWrite,
      trPass,
      trRead,
      u3Reconciled,
      trFailOther,
      last,
    },
    buriedErrorText,
    longCode,
    firstKeptId: last,
  };
}

export function makePreparation(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string,
  overrides: Partial<SessionBeforeCompactEvent["preparation"]> = {},
): SessionBeforeCompactEvent["preparation"] {
  const idx = branch.findIndex((e) => e.id === firstKeptEntryId);
  const end = idx >= 0 ? idx : branch.length;
  const start = compactionBoundaryStartIndex(branch);
  const messagesToSummarize: AgentMessage[] = [];
  for (const e of branch.slice(start, end)) {
    if (e.type === "message") messagesToSummarize.push(e.message);
  }
  return {
    firstKeptEntryId,
    messagesToSummarize,
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 78_000,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 12_000 },
    ...overrides,
  };
}

export function makeCompactEvent(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string,
  overrides: Partial<SessionBeforeCompactEvent> = {},
): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    preparation: overrides.preparation ?? makePreparation(branch, firstKeptEntryId),
    branchEntries: branch as SessionEntry[],
    customInstructions: overrides.customInstructions,
    reason: overrides.reason ?? "threshold",
    willRetry: overrides.willRetry ?? false,
    signal: overrides.signal ?? new AbortController().signal,
  };
}

export interface MockModelRegistry {
  findCalls: Array<[string, string]>;
  /** streamSimple invocations (the ONLY allowed LLM call path). */
  streamSimpleCalls: Array<{ model: Model<any>; context: Context; options: Record<string, unknown> }>;
  /** Alias to streamSimpleCalls for ergonomic assertions. */
  completeCalls: Array<{ model: Model<any>; options: Record<string, unknown> }>;
  /** Legacy complete() calls — must ALWAYS be 0 after terminal revision. */
  legacyCompleteCalls: Array<{ model: Model<any> }>;
  completeImpl?: (
    model: Model<any>,
    context: Context,
    options: Record<string, unknown>,
    callIndex: number,
  ) => Promise<AssistantMessage> | AssistantMessage;
}

export function promptTextFromContext(context: Context): string {
  const msg = context.messages[0];
  if (!msg || !("content" in msg)) return "";
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("");
  }
  return "";
}

export function makeMockCtx(
  registryImpl?: Partial<MockModelRegistry> & { models?: Record<string, Model<any>> },
  overrides: Record<string, unknown> = {},
): { ctx: ExtensionContext; registry: MockModelRegistry; notifications: Array<[string, string]> } {
  const notifications: Array<[string, string]> = [];
  const models: Record<string, Model<any>> = registryImpl?.models ?? {
    "kimi-coding/k3.2-flash": makeModel("kimi-coding", "k3.2-flash"),
    "kimi-coding/k3.1-pro": makeModel("kimi-coding", "k3.1-pro"),
  };
  const streamSimpleCalls: Array<{ model: Model<any>; context: Context; options: Record<string, unknown> }> = [];
  const legacyCompleteCalls: Array<{ model: Model<any> }> = [];
  const findCalls: Array<[string, string]> = [];

  const completeImpl =
    registryImpl?.completeImpl ??
    (() => makeAssistantResponse(SAMPLE_NARRATIVE, "stop"));

  const modelRegistry = {
    find(provider: string, modelId: string) {
      findCalls.push([provider, modelId]);
      return models[`${provider}/${modelId}`];
    },
    streamSimple(model: Model<any>, context: Context, options?: Record<string, unknown>) {
      const opts = options ?? {};
      streamSimpleCalls.push({ model, context, options: opts });
      const idx = streamSimpleCalls.length - 1;
      return {
        result: async () => completeImpl(model, context, opts, idx),
      } as unknown as ReturnType<ModelRegistryLike["streamSimple"]>;
    },
    async complete(model: Model<any>, _context: Context, _options?: Record<string, unknown>) {
      legacyCompleteCalls.push({ model });
      throw new Error("TEST_VIOLATION: legacy modelRegistry.complete() was called instead of streamSimple");
    },
  };
  type ModelRegistryLike = import("@earendil-works/pi-coding-agent").ModelRegistry;



  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: "/tmp/relay-fixture-cwd",
    ui: {
      notify(message: string, type?: "info" | "warning" | "error") {
        notifications.push([message, type ?? "info"]);
      },
    },
    model: makeModel("openai", "gpt-main-other-provider"),
    modelRegistry,
    sessionManager: {
      getBranch: () => [],
      getEntries: () => [],
      getSessionId: () => "mock-session-id",
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000, percent: 40 }),
    compact: () => {},
    ...overrides,
  } as unknown as ExtensionContext;

  return {
    ctx,
    registry: {
      findCalls,
      streamSimpleCalls,
      completeCalls: streamSimpleCalls.map((c) => ({ model: c.model, options: c.options })),
      legacyCompleteCalls,
      completeImpl: registryImpl?.completeImpl,
    },
    notifications,
  };
}

export function makeRelayConfig(partial?: Partial<RelayConfig>): RelayConfig {
  return { ...DEFAULT_CONFIG, ...partial };
}

export function fakeCompactionResult(): CompactionResult {
  return {
    summary: "<relay-handoff>ok</relay-handoff>",
    firstKeptEntryId: "fk1",
    tokensBefore: 80_000,
  };
}
