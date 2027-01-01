import { describe, expect, test } from "bun:test";
import { writeFile, readFile, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import {
  RELAY_COMPACT_INSTRUCTION,
  handleSessionBeforeCompact,
} from "../src/compact.ts";
import {
  FAKE_PATH_GUARD_SENTENCE,
  buildNarrativePrompt,
  mergeUsages,
  buildStreamSimpleOptions,
  resetUpgradeBudgetForTests,
  summarizeNarrative,
} from "../src/summary.ts";
import { DEFAULT_CONFIG, loadConfig, mergeConfig } from "../src/config.ts";
import { entryPlainText } from "../src/text.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  RARE_ERROR_CODE,
  SAMPLE_NARRATIVE,
  makeAssistantResponse,
  makeCompactEvent,
  makeMockCtx,
  makeModel,
  makeRelayConfig,
  makeSessionFixture,
  makeUsage,
  promptTextFromContext,
} from "./helpers.ts";

async function resOf(p: SessionBeforeCompactResult | undefined | Promise<SessionBeforeCompactResult | undefined>) {
  return p;
}

describe("session_before_compact 分流与 streamSimple 调用", () => {
  test("overflow：同步（非 Promise）纯机械摘要、零 streamSimple/complete、usage undefined、<50ms", () => {
    const fx = makeSessionFixture();
    const { ctx, registry } = makeMockCtx();
    const event = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "overflow", willRetry: true });
    const t0 = performance.now();
    const res = handleSessionBeforeCompact(event, ctx, { config: makeRelayConfig() });
    const elapsed = performance.now() - t0;

    expect(typeof (res as Promise<unknown>)?.then).toBe("undefined");
    const comp = (res as SessionBeforeCompactResult).compaction!;
    expect(elapsed).toBeLessThan(50);
    expect(registry.streamSimpleCalls.length).toBe(0);
    expect(registry.legacyCompleteCalls.length).toBe(0);
    expect(comp.usage).toBeUndefined();
    expect((comp.details as Record<string, unknown>).llmUsage).toBeUndefined();
    expect(comp.firstKeptEntryId).toBe(fx.firstKeptId);
    expect(comp.tokensBefore).toBe(event.preparation.tokensBefore);
    expect((comp.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(true);
    expect(comp.summary).toContain(RARE_ERROR_CODE);
  });

  test("E.1：混合路径调用 streamSimple 而不是 complete，options 含 reasoning/maxRetries:0/cacheRetention/sessionId", async () => {
    const fx = makeSessionFixture();
    const { ctx, registry } = makeMockCtx();
    const event = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold" });
    const res = await resOf(handleSessionBeforeCompact(event, ctx, { config: makeRelayConfig() }));

    expect(res?.compaction).toBeDefined();
    expect(registry.legacyCompleteCalls.length).toBe(0); // complete NEVER called
    expect(registry.streamSimpleCalls.length).toBe(1);
    const call = registry.streamSimpleCalls[0];
    expect(call.model.provider).toBe("kimi-coding");
    expect(call.model.id).toBe("k3.2-flash"); // NOT ctx.model (gpt-main-other-provider)
    expect(call.options.reasoning).toBe("low");
    expect(call.options.maxRetries).toBe(0);
    expect(call.options.cacheRetention).toBe("none");
    expect(call.options.maxTokens).toBe(16_384);
    expect(call.options.sessionId).not.toBe("mock-session-id");
    expect(typeof call.options.sessionId).toBe("string");
    expect(call.options.signal instanceof AbortSignal).toBe(true);
    // Manual timer was cleared after completion (signal not aborted later by dangling timer).
    expect((call.options.signal as AbortSignal).aborted).toBe(false);

    const comp = res!.compaction!;
    expect(comp.summary).toContain(SAMPLE_NARRATIVE);
    expect(comp.summary).toContain("<relay-narrative>");
    expect(comp.usage?.input).toBe(1_000);
    expect((comp.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(false);
  });

  test("拦截开关：manual 在 interceptManualSlashCompact=false 且非本插件命令时返回 undefined；threshold 同理", () => {
    const fx = makeSessionFixture();
    const { ctx, registry } = makeMockCtx();
    const evManual = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "manual" });
    const cfg = makeRelayConfig({ interceptManualSlashCompact: false, interceptAutoThreshold: false });

    expect(handleSessionBeforeCompact(evManual, ctx, { config: cfg })).toBeUndefined();
    expect(handleSessionBeforeCompact(makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold" }), ctx, { config: cfg })).toBeUndefined();
    expect(registry.streamSimpleCalls.length).toBe(0);

    // Command flag / customInstructions overrides manual interception switch.
    expect(handleSessionBeforeCompact(evManual, ctx, { config: cfg, isColdGateCompacting: () => true })).toBeDefined();
    const explicit = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "manual", customInstructions: RELAY_COMPACT_INSTRUCTION });
    expect(handleSessionBeforeCompact(explicit, ctx, { config: cfg })).toBeDefined();
  });

  test("E.2 / A.3：signal.aborted=true 或 AbortError 一律 {cancel:true}，不 throw、不 fallback 成新摘要、不调升级", async () => {
    const fx = makeSessionFixture();
    // 1) Pre-aborted signal.
    const c1 = new AbortController();
    c1.abort();
    const m1 = makeMockCtx();
    const ev1 = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold", signal: c1.signal });
    const r1 = handleSessionBeforeCompact(ev1, m1.ctx, { config: makeRelayConfig() }) as SessionBeforeCompactResult;
    expect(r1.cancel).toBe(true);
    expect(r1.compaction).toBeUndefined();
    expect(m1.registry.streamSimpleCalls.length).toBe(0);

    // 2) Simulated AbortError from stream.result() (non-timeout).
    const m2 = makeMockCtx({
      completeImpl: async () => {
        throw Object.assign(new Error("user cancelled stream"), { name: "AbortError" });
      },
    });
    const ev2 = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "manual" });
    const r2 = await resOf(handleSessionBeforeCompact(ev2, m2.ctx, { config: makeRelayConfig() }));
    expect(r2?.cancel).toBe(true);
    expect(r2?.compaction).toBeUndefined();
    expect(m2.registry.streamSimpleCalls.length).toBe(1);

    // 3) Outer signal aborted DURING hanging stream.result() that ignores signal -> prompt cancel.
    const ctrl = new AbortController();
    const m3 = makeMockCtx({
      completeImpl: async () => {
        setTimeout(() => ctrl.abort(), 20);
        return new Promise(() => {}); // ignores signal
      },
    });
    const ev3 = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold", signal: ctrl.signal });
    const r3 = await resOf(handleSessionBeforeCompact(ev3, m3.ctx, { config: makeRelayConfig({ llmTimeoutMs: 5_000 }) }));
    expect(r3?.cancel).toBe(true);
    expect(r3?.compaction).toBeUndefined();
    expect(m3.registry.streamSimpleCalls.length).toBe(1);
  });

  test("模型解析回退：custom -> kimi-coding/k3.2-flash ->（可选主模型或）纯机械", async () => {
    const fx = makeSessionFixture();
    const branch = fx.sm.getBranch();
    const ev = makeCompactEvent(branch, fx.firstKeptId, { reason: "threshold" });

    const m1 = makeMockCtx({ models: { "acme/s": makeModel("acme", "s") } });
    await resOf(handleSessionBeforeCompact(ev, m1.ctx, { config: makeRelayConfig({ summaryModel: "acme/s" }) }));
    expect(m1.registry.streamSimpleCalls[0].model.id).toBe("s");

    const m2 = makeMockCtx({ models: { "kimi-coding/k3.2-flash": makeModel("kimi-coding", "k3.2-flash") } });
    await resOf(handleSessionBeforeCompact(ev, m2.ctx, { config: makeRelayConfig({ summaryModel: "acme/missing" }) }));
    expect(m2.registry.streamSimpleCalls[0].model.id).toBe("k3.2-flash");

    const m3 = makeMockCtx({ models: {} });
    const r3 = await resOf(handleSessionBeforeCompact(ev, m3.ctx, { config: makeRelayConfig({ summaryModel: "acme/missing" }) }));
    expect(m3.registry.streamSimpleCalls.length).toBe(0);
    expect(r3?.compaction).toBeDefined();
    expect((r3!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(true);

    const m3b = makeMockCtx({ models: {} });
    await resOf(handleSessionBeforeCompact(ev, m3b.ctx, { config: makeRelayConfig({ summaryModel: "acme/missing", allowMainModelFallback: true }) }));
    expect(m3b.registry.streamSimpleCalls[0].model.id).toBe("gpt-main-other-provider");

    const m4 = makeMockCtx({ models: {} }, { model: undefined });
    const r4 = await resOf(handleSessionBeforeCompact(ev, m4.ctx, { config: makeRelayConfig({ summaryModel: "acme/missing" }) }));
    expect(m4.registry.streamSimpleCalls.length).toBe(0);
    expect(r4?.compaction?.usage).toBeUndefined();
    expect((r4!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(true);
  });
});

describe("失败/升级/超时/预算与 Prompt 规则", () => {
  test("length 失败 -> 升级一次 reasoning:'low' 成功，usage 与 cost 各分项相加；maxUpgradePerDay 默认 3", async () => {
    resetUpgradeBudgetForTests();
    expect(DEFAULT_CONFIG.maxUpgradePerDay).toBe(3);
    expect(DEFAULT_CONFIG.llmTimeoutMs).toBe(30_000);

    const fx = makeSessionFixture();
    const u1 = makeUsage({ input: 100, output: 30, cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 } });
    const u2 = makeUsage({ input: 200, output: 40, cost: { input: 0.03, output: 0.04, cacheRead: 0.002, cacheWrite: 0.003, total: 0.077 } });
    const { ctx, registry } = makeMockCtx({
      completeImpl: async (model) => model.id === "k3.2-flash"
        ? makeAssistantResponse("半截", "length", u1)
        : makeAssistantResponse(SAMPLE_NARRATIVE, "stop", u2),
    });
    const res = await resOf(handleSessionBeforeCompact(makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold" }), ctx, { config: makeRelayConfig() }));
    expect(registry.streamSimpleCalls.length).toBe(2);
    expect(registry.streamSimpleCalls[1].model.id).toBe("k3.1-pro");
    expect(registry.streamSimpleCalls[1].options.reasoning).toBe("low");
    expect(registry.streamSimpleCalls[1].options.maxRetries).toBe(0);

    const u = res!.compaction!.usage!;
    expect(u.input).toBe(300);
    expect(u.output).toBe(70);
    expect(Math.abs(u.cost.input - 0.04) < 1e-9).toBe(true);
    expect(Math.abs(u.cost.total - 0.11) < 1e-9).toBe(true);
    expect((res!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(false);
  });

  test("非 stop 终止（deferred/error）、toolCall、空、>3500字 失败；≤3500字 原样接受", async () => {
    const fx = makeSessionFixture();
    const branch = fx.sm.getBranch();

    for (const makeFail of [
      () => makeAssistantResponse("文本", "deferred"),
      () => makeAssistantResponse("文本", "error"),
      () => makeAssistantResponse([{ type: "toolCall", id: "t", name: "bash", arguments: {} }], "toolUse"),
      () => makeAssistantResponse(" ", "stop"),
      () => makeAssistantResponse("字".repeat(3_501), "stop"),
    ]) {
      resetUpgradeBudgetForTests();
      const { ctx, registry } = makeMockCtx({ completeImpl: async () => makeFail() });
      const res = await resOf(handleSessionBeforeCompact(makeCompactEvent(branch, fx.firstKeptId, { reason: "threshold" }), ctx, {
        config: makeRelayConfig({ upgradeModel: "" }),
      }));
      expect(res?.compaction).toBeDefined();
      expect((res!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(true);
      expect(registry.streamSimpleCalls.length).toBe(1); // ONLY 1 primary when upgrade disabled
      expect(registry.legacyCompleteCalls.length).toBe(0);
    }

    const exact = "字".repeat(3_500);
    const { ctx } = makeMockCtx({ completeImpl: async () => makeAssistantResponse(exact, "stop") });
    const ok = await resOf(handleSessionBeforeCompact(makeCompactEvent(branch, fx.firstKeptId, { reason: "threshold" }), ctx, { config: makeRelayConfig() }));
    expect(ok!.compaction!.summary).toContain(exact);
  });

  test("超时退回机械底座（provider 忽略 signal 不返回也按时超时；upgrade timeout 缩短且计时器清理）", async () => {
    resetUpgradeBudgetForTests();
    const fx = makeSessionFixture();
    const { ctx, registry } = makeMockCtx({
      completeImpl: async () => new Promise(() => {}), // ignores signal forever
    });
    const t0 = performance.now();
    const res = await resOf(handleSessionBeforeCompact(makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold" }), ctx, {
      config: makeRelayConfig({ llmTimeoutMs: 70, upgradeModel: "kimi-coding/k3.1-pro", maxUpgradePerDay: 3 }),
    }));
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(800);
    expect(res?.compaction).toBeDefined();
    expect(res?.cancel).toBeUndefined();
    // Primary (70ms) + one upgrade retry (capped min(20000, 70)=70ms) -> 2 calls, both fast & cleaned timers.
    expect(registry.streamSimpleCalls.length).toBe(2);
    expect((registry.streamSimpleCalls[0].options.signal as AbortSignal)).toBeDefined();
    expect((res!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(true);
  });

  test("B.4 超长输入：纯本地确定性预算收缩后只发 1 次 LLM 请求（无 map-reduce），失败直接纯 FactFloor", async () => {
    resetUpgradeBudgetForTests();
    const fx = makeSessionFixture();
    for (let i = 0; i < 45; i++) {
      const tcId = `tc-big-${i}`;
      fx.sm.appendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: tcId, name: "bash", arguments: { command: `bun test tests/suite-${i}.test.ts` } }],
        api: "openai-completions", provider: "kimi-coding", model: "k3.2-flash",
        usage: makeUsage(), stopReason: "toolUse", timestamp: Date.now() + i * 2,
      });
      fx.sm.appendMessage({
        role: "toolResult", toolCallId: tcId, toolName: "bash",
        content: [{ type: "text", text: `Running ${i}\n` + `detail padding content abcdefghijklmnopqrstuvwxyz ${i}\n`.repeat(90) + `ERR_SUITE_${i}_FAIL: bad\n` + `more output\n`.repeat(120) + "\nCommand exited with code 1" }],
        isError: true, timestamp: Date.now() + i * 2 + 1,
      });
    }
    const lastId = fx.sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "收尾" }], api: "openai-completions", provider: "p", model: "m", usage: makeUsage(), stopReason: "stop", timestamp: Date.now() + 99_999 });
    void entryPlainText;

    const smallModel = makeModel("kimi-coding", "k3.2-flash", { contextWindow: 50_000 }); // maxChars = max(30000, min(150000, 360000)) = 150,000
    const { ctx, registry } = makeMockCtx({
      models: { "kimi-coding/k3.2-flash": smallModel },
      completeImpl: async () => makeAssistantResponse(SAMPLE_NARRATIVE, "stop"),
    });
    const ev = makeCompactEvent(fx.sm.getBranch(), lastId, { reason: "threshold" });
    const res = await resOf(handleSessionBeforeCompact(ev, ctx, { config: makeRelayConfig({ upgradeModel: "" }) }));
    expect(registry.streamSimpleCalls.length).toBe(1); // EXACTLY 1 LLM request (no parallel map chunks!)
    const prompt = promptTextFromContext(registry.streamSimpleCalls[0].context);
    const inner = prompt.split("<conversation>\n")[1].split("\n</conversation>")[0];
    expect(inner.length).toBeLessThanOrEqual(150_000);
    expect(res?.compaction).toBeDefined();
    expect((res!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(false);

    // Failing that 1 call with upgrade disabled -> pure FactFloor, no retries.
    const m2 = makeMockCtx({
      models: { "kimi-coding/k3.2-flash": smallModel },
      completeImpl: async () => makeAssistantResponse("", "length"),
    });
    const res2 = await resOf(handleSessionBeforeCompact(ev, m2.ctx, { config: makeRelayConfig({ upgradeModel: "" }) }));
    expect(m2.registry.streamSimpleCalls.length).toBe(1);
    expect((res2!.compaction!.details as { relay: { llmFallback: boolean } }).relay.llmFallback).toBe(true);
  });

  test("F.2 叙事 Prompt 末尾防假路径省略号句与四节通用标题", () => {
    const p = buildNarrativePrompt({ conversationText: "对话" });
    expect(p).toContain(FAKE_PATH_GUARD_SENTENCE);
    expect(p.endsWith("…为准。</conversation>") || p.includes("精确参数值一律注明以原始工具调用记录（recall）为准")).toBe(true);
    expect(p).toContain("### 目标与当前最新意图");
    expect(p).toContain("### 已验证完成与检查证据");
    expect(p).toContain("### 否决与失败原因");
    expect(p).toContain("### 剩余步骤与风险");
  });
});

describe("配置与 usage 纯函数", () => {
  test("mergeConfig 非法值回退默认、新默认值正确；loadConfig 只读不写文件", async () => {
    const m = mergeConfig({ llmTimeoutMs: -5, summaryMaxTokens: "x", maxUpgradePerDay: 3.5, reconcileTimeoutMs: 2000 });
    expect(m.llmTimeoutMs).toBe(30_000);
    expect(m.summaryMaxTokens).toBe(16_384);
    expect(m.maxUpgradePerDay).toBe(3);
    expect(m.reconcileTimeoutMs).toBe(2_000);

    const dir = await mkdtemp(join(tmpdir(), "relay-cfg-"));
    const p = join(dir, "relay-handoff.json");
    expect(loadConfig({ configPath: p })).toEqual({ ...DEFAULT_CONFIG });
    await expect(stat(p)).rejects.toBeDefined();
    const raw = JSON.stringify({ summaryModel: "custom/m", coldIdleMs: 99_000 });
    await writeFile(p, raw, "utf8");
    expect(loadConfig({ configPath: p }).coldIdleMs).toBe(99_000);
    expect(await readFile(p, "utf8")).toBe(raw);
  });

  test("公开版安全：默认 allowMainModelFallback=false 时缺失摘要模型绝不调用主模型", async () => {
    expect(DEFAULT_CONFIG.allowMainModelFallback).toBe(false);
    resetUpgradeBudgetForTests();
    const mainModel = makeModel("expensive", "main", { reasoning: true });
    let calls = 0;
    const registry = {
      find: () => undefined,
      streamSimple: (() => {
        calls++;
        throw new Error("should not call main model");
      }) as never,
    };
    const res = await summarizeNarrative({
      config: makeRelayConfig({ summaryModel: "nonexistent/model", upgradeModel: "" }),
      registry,
      currentModel: mainModel,
      conversationText: "user constraints here",
      reason: "manual",
    });
    expect(res.llmFallback).toBe(true);
    expect(res.modelUsed).toBe("zero-llm");
    expect(calls).toBe(0);
  });

  test("公开版安全：非推理摘要模型不携带 reasoning 参数，升级模型缺失时静默退回机械底座", async () => {
    resetUpgradeBudgetForTests();
    const nonReasoning = makeModel("local", "plain", { reasoning: false });
    const seenOpts: Array<Record<string, unknown>> = [];
    const registry = {
      find: (p: string, id: string) => (p === "local" && id === "plain" ? nonReasoning : undefined),
      streamSimple: ((_m: unknown, _c: unknown, opts: Record<string, unknown>) => {
        seenOpts.push(opts);
        return { result: async () => makeAssistantResponse(SAMPLE_NARRATIVE) };
      }) as never,
    };
    const res = await summarizeNarrative({
      config: makeRelayConfig({ summaryModel: "local/plain", upgradeModel: "missing/upgrade" }),
      registry,
      conversationText: "abc",
      reason: "manual",
    });
    expect(res.llmFallback).toBe(false);
    expect(seenOpts.length).toBe(1);
    expect("reasoning" in seenOpts[0]).toBe(false);

    const noReasonOpts = buildStreamSimpleOptions("low", 1024, new AbortController().signal, false);
    expect("reasoning" in noReasonOpts).toBe(false);
    const yesReasonOpts = buildStreamSimpleOptions("off", 1024, new AbortController().signal, true);
    expect(yesReasonOpts.reasoning).toBe("low");
  });

  test("mergeUsages 合并 cost 各字段；空数组 undefined", () => {
    expect(mergeUsages([])).toBeUndefined();
    const u = mergeUsages([makeUsage({ input: 10 }), makeUsage({ input: 20 })])!;
    expect(u.input).toBe(30);
    expect(Math.abs(u.cost.total - (makeUsage().cost.total * 2)) < 1e-9).toBe(true);
  });
});
