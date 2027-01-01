import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager, type SessionBeforeCompactEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "@earendil-works/pi-ai";
import { RELAY_COMPACT_INSTRUCTION, handleSessionBeforeCompact } from "../src/compact.ts";
import { buildFactFloor, extractCommandKey } from "../src/fact-floor.ts";
import { extractFusedCommand, hasFusedRun } from "../src/commands.ts";
import {
  SOL_BOUNDARY_COMPACTION_INSTRUCTIONS,
  SOL_CONTINUATION_CUSTOM_TYPE,
  SOL_ONLINE_STATE_CUSTOM_TYPE,
  SolPiTurnTracker,
  isSoLOnlineCompactionRequest,
} from "../src/solpi-compat.ts";
import {
  parseReceiptInfo,
  readVerifiedArchive,
  resolveArchiveObjectsRoot,
  resolveArchivePath,
} from "../src/solpi-receipt.ts";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.ts";
import { runRecallHistory, RecallHistoryParamsSchema } from "../src/recall.ts";
import { collectChecksFromEntries, isCheckFailed } from "../src/storage.ts";
import { decideNextAction } from "../src/lifecycle.ts";
import { formatLastCheckReceipt } from "../src/storage.ts";
import { createRelayExtension } from "../src/index.ts";
import { makeCompactEvent, makeMockCtx, makeRelayConfig, makeSessionFixture } from "./helpers.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "relay-solpi-test-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

function ts(): string {
  return new Date().toISOString();
}

function usage() {
  return { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function appendToolCall(
  sm: SessionManager,
  id: string,
  name: string,
  args: Record<string, unknown>,
): string {
  return sm.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args as JsonObject }],
    api: "openai-completions",
    provider: "kimi-coding",
    model: "k3.2-flash",
    usage: usage(),
    stopReason: "toolUse",
    timestamp: Date.now(),
  });
}

function appendToolResult(
  sm: SessionManager,
  id: string,
  toolName: string,
  textOrBlocks: string | Array<{ type: "text"; text: string }>,
  isError: boolean,
  details?: unknown,
): string {
  return sm.appendMessage({
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: typeof textOrBlocks === "string" ? [{ type: "text", text: textOrBlocks }] : textOrBlocks,
    isError,
    ...(details !== undefined ? { details } : {}),
    timestamp: Date.now(),
  } as Parameters<SessionManager["appendMessage"]>[0]);
}

function customStateBranch(): SessionEntry[] {
  return [
    {
      type: "custom",
      id: "solcustom1",
      parentId: null,
      timestamp: ts(),
      customType: SOL_ONLINE_STATE_CUSTOM_TYPE,
      data: { version: 1 },
    } as SessionEntry,
  ];
}

interface ReceiptFixture {
  tmpRoot: string;
  sessionDir: string;
  sessionId: string;
  hash: string;
  bytes: number;
  absPath: string;
  body: string;
  quote: string;
  quoteLine: number;
  entryId: string;
  sm: SessionManager;
  receiptText: string;
}

function createReceiptFixture(opts?: { fillerChars?: number; quoteText?: string; useFusedEdit?: boolean }): ReceiptFixture {
  const tmpRoot = makeTempDir();
  const sessionDir = join(tmpRoot, "sessions");
  const sessionId = "sess-abc-123456";
  const quote = opts?.quoteText ?? "严重错误：节点投票超时 QZ-7788 已触发降级";
  const fillerChars = opts?.fillerChars ?? 20_000;
  const unit = "INFO node heartbeat ok 普通填充行 abcdefghijklmno\n";
  const filler = unit.repeat(Math.ceil(fillerChars / unit.length)).slice(0, fillerChars);
  const body = `${filler}\n${quote}\nTAIL context line 结束标记 QZ-END\n`;

  const buf = Buffer.from(body, "utf8");
  const hash = createHash("sha256").update(buf).digest("hex");
  const bytes = buf.length;
  const objectsDir = join(sessionDir, "sol-pi", sessionId, "evidence-preserving-reducer", "objects", hash.slice(0, 2));
  mkdirSync(objectsDir, { recursive: true });
  const absPath = join(objectsDir, `${hash}.txt`);
  writeFileSync(absPath, buf);

  const quoteLine = body.slice(0, body.indexOf(quote)).split("\n").length;
  const qhash = createHash("sha256").update(Buffer.from(quote, "utf8")).digest("hex");
  const receiptLines = [
    "sol_pi_evidence_receipt_v1",
    "status=failure",
    "uncertain=false",
    `command_sha256=${createHash("sha256").update("npm test").digest("hex")}`,
    `source_sha256=${hash}`,
    `source_bytes=${bytes}`,
    `source_lines=${body.split("\n").length}`,
    `source_artifact=${absPath}`,
    "reducer_provider=test",
    "reducer_model=test-model",
    "reducer_total_tokens=120",
    "verified_evidence:",
    `- kind=failure line=${quoteLine} quote_sha256=${qhash} quote=${JSON.stringify(quote)}`,
    "authority=Sol retains diagnosis, repair, rerun, and pass/fail adjudication",
    "readback=use bash with an explicit byte or line range on source_artifact when exact context is needed",
  ];
  const receiptText = receiptLines.join("\n");

  const sm = SessionManager.inMemory(sessionDir);
  let entryId: string;
  if (opts?.useFusedEdit) {
    appendToolCall(sm, "tc-fused-ed", "edit", { path: "src/node.ts", then_run: { command: "npm test" } });
    entryId = appendToolResult(
      sm,
      "tc-fused-ed",
      "edit",
      [
        { type: "text", text: "Applied edit to src/node.ts" },
        { type: "text", text: `[then_run:failed]\n${receiptText}` },
      ],
      true,
      { evidencePreservingReducer: { sourceSha256: hash, sourceBytes: bytes } },
    );
  } else {
    appendToolCall(sm, "tc-bash-red", "bash", { command: "npm test" });
    entryId = appendToolResult(sm, "tc-bash-red", "bash", receiptText, true, {
      evidencePreservingReducer: { sourceSha256: hash, sourceBytes: bytes },
    });
  }

  return { tmpRoot, sessionDir, sessionId, hash, bytes, absPath, body, quote, quoteLine, entryId, sm, receiptText };
}

function extractPageBody(pageText: string): string {
  const open = "\n---BODY---\n";
  const close = "\n---END_BODY---\n";
  const s = pageText.indexOf(open);
  const e = pageText.indexOf(close);
  expect(s).toBeGreaterThanOrEqual(0);
  expect(e).toBeGreaterThan(s);
  return pageText.slice(s + open.length, e);
}

describe("SoL-Pi 联动 1：在线压缩让行与 SolPiTurnTracker", () => {
  test("常量与在线状态 customType / 续跑 customType 对齐 SoL-Pi 源码", () => {
    expect(SOL_ONLINE_STATE_CUSTOM_TYPE).toBe("sol-pi-online-context-state-v1");
    expect(SOL_CONTINUATION_CUSTOM_TYPE).toBe("sol-pi-online-context-compact");
    expect(SOL_BOUNDARY_COMPACTION_INSTRUCTIONS).toBe(
      "Preserve completed work, verification results, important decisions, and remaining work.",
    );
  });

  test("SoL-Pi 边界压缩（reason manual + 精确 instructions + 在线状态条目）同步让行且零 LLM、零 meta", () => {
    const fx = makeSessionFixture();
    const branch = [...fx.sm.getBranch(), ...customStateBranch()];
    const ev = makeCompactEvent(branch, fx.firstKeptId, {
      reason: "manual",
      customInstructions: SOL_BOUNDARY_COMPACTION_INSTRUCTIONS,
    });
    expect(isSoLOnlineCompactionRequest(ev, true)).toBe(true);

    let metaCount = 0;
    const { ctx, registry } = makeMockCtx();
    const res = handleSessionBeforeCompact(ev, ctx, {
      config: makeRelayConfig(),
      onCompactionMeta: () => {
        metaCount++;
      },
    });
    expect(res).toBeUndefined();
    expect(registry.streamSimpleCalls.length).toBe(0);
    expect(registry.legacyCompleteCalls.length).toBe(0);
    expect(metaCount).toBe(0);
  });

  test("防误判：无在线状态条目 / includes 非全等 / RELAY_COMPACT 显式标记 / soLpiCompat=false 均走 Relay", async () => {
    const fx = makeSessionFixture();
    const branchWithSol = [...fx.sm.getBranch(), ...customStateBranch()];

    // 1) same instructions but NO SoL-Pi online state custom entry
    const noState = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, {
      reason: "manual",
      customInstructions: SOL_BOUNDARY_COMPACTION_INSTRUCTIONS,
    });
    expect(isSoLOnlineCompactionRequest(noState, true)).toBe(false);
    const m1 = makeMockCtx();
    const r1 = await handleSessionBeforeCompact(noState, m1.ctx, { config: makeRelayConfig() });
    expect(r1?.compaction).toBeDefined();
    expect(m1.registry.streamSimpleCalls.length).toBe(1);

    // 2) instructions merely containing boundary text (not strict equality)
    const partial = makeCompactEvent(branchWithSol, fx.firstKeptId, {
      reason: "manual",
      customInstructions: `please do ${SOL_BOUNDARY_COMPACTION_INSTRUCTIONS} extra`,
    });
    expect(isSoLOnlineCompactionRequest(partial, true)).toBe(false);

    // 3) explicit /relay-compact marker wins even with SoL-Pi state entry
    const relayExplicit = makeCompactEvent(branchWithSol, fx.firstKeptId, {
      reason: "manual",
      customInstructions: RELAY_COMPACT_INSTRUCTION,
    });
    expect(isSoLOnlineCompactionRequest(relayExplicit, true)).toBe(false);
    const m3 = makeMockCtx();
    const r3 = await handleSessionBeforeCompact(relayExplicit, m3.ctx, { config: makeRelayConfig() });
    expect(r3?.compaction).toBeDefined();
    expect(m3.registry.streamSimpleCalls.length).toBe(1);

    // 4) soLpiCompat=false opts out
    const optedOut = makeCompactEvent(branchWithSol, fx.firstKeptId, {
      reason: "manual",
      customInstructions: SOL_BOUNDARY_COMPACTION_INSTRUCTIONS,
    });
    expect(isSoLOnlineCompactionRequest(optedOut, false)).toBe(false);
    const m4 = makeMockCtx();
    const r4 = await handleSessionBeforeCompact(optedOut, m4.ctx, { config: makeRelayConfig({ soLpiCompat: false }) });
    expect(r4?.compaction).toBeDefined();
  });

  test("threshold 命中 shouldYieldThresholdToSolPi 同步返回 undefined（不是 {cancel:true}）且零 LLM", () => {
    const fx = makeSessionFixture();
    const ev = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, { reason: "threshold" });
    const { ctx, registry } = makeMockCtx();
    const res = handleSessionBeforeCompact(ev, ctx, {
      config: makeRelayConfig(),
      shouldYieldThresholdToSolPi: () => true,
    });
    expect(res).toBeUndefined();
    expect(registry.streamSimpleCalls.length).toBe(0);

    // RELAY_COMPACT explicit marker is never yielded even on threshold
    const explicitTh = makeCompactEvent(fx.sm.getBranch(), fx.firstKeptId, {
      reason: "threshold",
      customInstructions: RELAY_COMPACT_INSTRUCTION,
    });
    const res2 = handleSessionBeforeCompact(explicitTh, ctx, {
      config: makeRelayConfig(),
      shouldYieldThresholdToSolPi: () => true,
    });
    expect(res2).toBeDefined();

    // soLpiCompat=false disables threshold yield too
    const res3 = handleSessionBeforeCompact(ev, ctx, {
      config: makeRelayConfig({ soLpiCompat: false }),
      shouldYieldThresholdToSolPi: () => true,
    });
    expect(res3).toBeDefined();
  });

  test("SolPiTurnTracker：update_plan boundary 标记、aborted/ctx 信号条件、2 分钟过期与清除", () => {
    let clock = 10_000;
    const tracker = new SolPiTurnTracker({ now: () => clock });
    tracker.onTurnEnd({
      toolResults: [
        { toolName: "bash", toolCallId: "b1", details: {} },
        { toolName: "update_plan", toolCallId: "up1", details: { boundary: true }, isError: false },
      ],
    });
    expect(tracker.lastBoundary?.toolCallId).toBe("up1");

    const abortedAssistant = {
      type: "message",
      id: "a-abort",
      parentId: null,
      timestamp: ts(),
      message: {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "p",
        model: "m",
        usage: usage(),
        stopReason: "aborted",
        timestamp: Date.now(),
      },
    } as SessionEntry;

    expect(tracker.shouldYieldThresholdToSolPi(false, [])).toBe(false);
    expect(tracker.shouldYieldThresholdToSolPi(false, [abortedAssistant])).toBe(true);
    expect(tracker.shouldYieldThresholdToSolPi(true, [])).toBe(true);

    clock += 120_001;
    expect(tracker.shouldYieldThresholdToSolPi(true, [abortedAssistant])).toBe(false);

    clock = 20_000;
    tracker.onTurnEnd({ toolResults: [{ toolName: "update_plan", toolCallId: "up2", details: { boundary: true } }] });
    expect(tracker.shouldYieldThresholdToSolPi(true, [])).toBe(true);
    tracker.clear();
    expect(tracker.shouldYieldThresholdToSolPi(true, [abortedAssistant])).toBe(false);
  });

  test("配置：soLpiCompat 默认 true，mergeConfig 校验布尔白名单", () => {
    expect(DEFAULT_CONFIG.soLpiCompat).toBe(true);
    expect(mergeConfig({}).soLpiCompat).toBe(true);
    expect(mergeConfig({ soLpiCompat: false }).soLpiCompat).toBe(false);
    expect(mergeConfig({ soLpiCompat: "false" }).soLpiCompat).toBe(true);
  });
});

describe("SoL-Pi 联动 2：actionFusion then_run 纳入检查账与失败归因", () => {
  test("extractFusedCommand / hasFusedRun 基础纯函数", () => {
    expect(extractFusedCommand("bash", { command: "npm test" })).toBe("npm test");
    expect(extractFusedCommand("edit", { path: "a.ts", then_run: { command: "bun test" } })).toBe("bun test");
    expect(extractFusedCommand("write", { path: "a.ts", then_run: { command: "  " } })).toBeUndefined();
    expect(extractFusedCommand("edit", { path: "a.ts" })).toBeUndefined();
    expect(extractFusedCommand("read", { path: "a.ts" })).toBeUndefined();
    expect(hasFusedRun({ role: "toolResult", content: [{ type: "text", text: "[then_run:failed]\nboom" }] })).toBe(true);
    expect(hasFusedRun({ role: "toolResult", content: [{ type: "text", text: "plain edit ok" }] })).toBe(false);
  });

  test("bash npm test 失败 → edit then_run npm test 成功：检查账 2 条、最后未失败、回执与对账不再称最后失败", () => {
    const sm = SessionManager.inMemory("/tmp");
    appendToolCall(sm, "tc-b1", "bash", { command: "npm test" });
    appendToolResult(sm, "tc-b1", "bash", "FAIL src/a.test.ts\nCommand exited with code 1\n", true);
    appendToolCall(sm, "tc-e1", "edit", { path: "src/a.ts", then_run: { command: "npm test" } });
    appendToolResult(
      sm,
      "tc-e1",
      "edit",
      [{ type: "text", text: "Applied edit to src/a.ts" }, { type: "text", text: "[then_run:succeeded]\nPASS 5 tests" }],
      false,
    );

    const checks = collectChecksFromEntries(sm.getBranch());
    expect(checks.length).toBe(2);
    expect(checks[0].command).toBe("npm test");
    expect(isCheckFailed(checks[0])).toBe(true);
    expect(checks[1].command).toBe("npm test");
    expect(isCheckFailed(checks[1])).toBe(false);

    const decision = decideNextAction({ checks, now: Date.now() });
    expect(decision.action).not.toBe("continue_authorized");
    expect(decision.reason).toContain("未检出最近白名单检查失败");

    // Cross-compaction carry closed by fused success key matching bash command key.
    const key = extractCommandKey("npm test");
    const prev = {
      relay: {
        openFailures: [{ id: "oldbashfail001", offset: 5, sig: "FAIL old npm test failure", totalChars: 100, key }],
      },
    };
    const ff = buildFactFloor(sm.getBranch(), prev, null);
    expect(ff.detailsRelay.openFailures.some((o) => o.id === "oldbashfail001")).toBe(false);
    expect(ff.summary).not.toContain("oldbashfail001");
  });

  test("bash 成功 → edit then_run 失败：最后一条失败、失败锚点 key 与 bash 一致且不取 Applied edit 首行", () => {
    const sm = SessionManager.inMemory("/tmp");
    appendToolCall(sm, "tc-bok", "bash", { command: "npm test" });
    appendToolResult(sm, "tc-bok", "bash", "PASS all\n", false);
    appendToolCall(sm, "tc-efail", "edit", { path: "src/b.ts", then_run: { command: "npm test" } });
    appendToolResult(
      sm,
      "tc-efail",
      "edit",
      [
        { type: "text", text: "Applied edit to src/b.ts" },
        { type: "text", text: "[then_run:failed]\nFAIL src/b.test.ts :: broken case\nexit code 1" },
      ],
      true,
    );

    const checks = collectChecksFromEntries(sm.getBranch());
    expect(checks.length).toBe(2);
    expect(isCheckFailed(checks[0])).toBe(false);
    expect(checks[1].isError).toBe(true);
    expect(checks[1].exitCode).toBe(1);
    expect(isCheckFailed(checks[1])).toBe(true);
    expect(decideNextAction({ checks, now: Date.now() }).action).toBe("continue_authorized");
    expect(formatLastCheckReceipt(checks, Date.now() + 1_000)).toContain("npm test");

    const ff = buildFactFloor(sm.getBranch(), undefined, null);
    const anchor = ff.detailsRelay.openFailures.find((o) => o.id);
    expect(anchor).toBeDefined();
    expect(anchor!.key).toBe(extractCommandKey("npm test"));
    expect(anchor!.sig).toContain("FAIL src/b.test.ts");
    expect(anchor!.sig).not.toContain("Applied edit");
  });

  test("普通不带 then_run 的 edit/write 不产生 CheckRecord", () => {
    const sm = SessionManager.inMemory("/tmp");
    appendToolCall(sm, "tc-pw", "write", { path: "a.ts", content: "x" });
    appendToolResult(sm, "tc-pw", "write", "Successfully wrote a.ts", false);
    appendToolCall(sm, "tc-pe", "edit", { path: "a.ts", oldText: "x", newText: "y" });
    appendToolResult(sm, "tc-pe", "edit", "Applied edit", false);
    appendToolCall(sm, "tc-pe2", "edit", { path: "a.ts", then_run: { command: "ls -la" } });
    appendToolResult(sm, "tc-pe2", "edit", "Applied edit\n[then_run:succeeded]\nfile.ts", false);
    expect(collectChecksFromEntries(sm.getBranch()).length).toBe(0);
  });
});

describe("SoL-Pi 联动 3：Reducer 回执锚点、原始归档回读与安全边界", () => {
  test("回执识别与 parseReceiptInfo：解析 status/hash/bytes/quote，哈希不一致判不可信", () => {
    const fx = createReceiptFixture();
    const info = parseReceiptInfo(fx.receiptText, { evidencePreservingReducer: { sourceSha256: fx.hash } });
    expect(info).not.toBeNull();
    expect(info!.sourceSha256).toBe(fx.hash);
    expect(info!.sourceBytes).toBe(fx.bytes);
    expect(info!.status).toBe("failure");
    expect(info!.uncertain).toBe("false");
    expect(info!.sourceArtifact).toBe(fx.absPath);
    expect(info!.quotes.length).toBe(1);
    expect(info!.quotes[0].kind).toBe("failure");
    expect(info!.quotes[0].line).toBe(fx.quoteLine);
    expect(info!.quotes[0].text).toBe(fx.quote);

    // Malformed quote JSON is skipped without throwing.
    const badQuote = fx.receiptText.replace(`quote=${JSON.stringify(fx.quote)}`, 'quote="unterminated');
    const parsedBad = parseReceiptInfo(badQuote);
    expect(parsedBad).not.toBeNull();
    expect(parsedBad!.quotes.length).toBe(0);

    // Text hash and details hash disagree -> untrusted null.
    const wrongHash = "0".repeat(64);
    expect(parseReceiptInfo(fx.receiptText, { evidencePreservingReducer: { sourceSha256: wrongHash } })).toBeNull();
  });

  test("resolveArchivePath 路径公式、非法 sessionId/hash 拒绝、readVerifiedArchive 校验通过", () => {
    const fx = createReceiptFixture();
    const expected = join(
      fx.sessionDir,
      "sol-pi",
      fx.sessionId,
      "evidence-preserving-reducer",
      "objects",
      fx.hash.slice(0, 2),
      `${fx.hash}.txt`,
    );
    expect(resolveArchivePath(fx.sessionDir, fx.sessionId, fx.hash)).toBe(expected);
    expect(resolveArchivePath(fx.sessionDir, "../escape", fx.hash)).toBeNull();
    expect(resolveArchivePath(fx.sessionDir, "..", fx.hash)).toBeNull();
    expect(resolveArchivePath(fx.sessionDir, "a/b", fx.hash)).toBeNull();
    expect(resolveArchivePath(fx.sessionDir, "a\\b", fx.hash)).toBeNull();
    expect(resolveArchivePath(fx.sessionDir, fx.sessionId, "nothex")).toBeNull();
    expect(resolveArchivePath("", fx.sessionId, fx.hash)).toBeNull();

    const root = resolveArchiveObjectsRoot(fx.sessionDir, fx.sessionId)!;
    const ok = readVerifiedArchive(fx.absPath, root, fx.hash, fx.bytes);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.text).toBe(fx.body);
  });

  test("FactFloor 回执锚点：source=reducer-archive、sig 含 QZ-7788、byte_offset 精确且文案不误导到 JSONL offset", () => {
    for (const useFusedEdit of [false, true]) {
      const fx = createReceiptFixture({ useFusedEdit });
      const ff = buildFactFloor(fx.sm.getBranch(), undefined, null, {
        sessionDir: fx.sessionDir,
        sessionId: fx.sessionId,
      });
      const item = ff.detailsRelay.openFailures.find((o) => o.id === fx.entryId)!;
      expect(item).toBeDefined();
      expect(item.source).toBe("reducer-archive");
      expect(item.sha256).toBe(fx.hash);
      expect(item.sig).toContain("QZ-7788");
      expect(item.sig).not.toContain("sol_pi_evidence_receipt_v1");
      expect(item.sig).not.toContain("Applied edit");

      const expectedByteOffset = Buffer.byteLength(fx.body.slice(0, fx.body.indexOf(fx.quote)), "utf8");
      expect(item.byteOffset).toBe(expectedByteOffset);

      const line = ff.summary.split("\n").find((l) => l.includes(`entry=${fx.entryId}`))!;
      expect(line).toContain("SoL-Pi 回执原文归档");
      expect(line).toContain(`recall_history(entry_id="${fx.entryId}", raw_archive=true, byte_offset=${expectedByteOffset})`);
      expect(/(?<!byte_)offset=\d+/.test(line)).toBe(false);
    }
  });

  test("runRecallHistory raw_archive query 检索返回真实归档原文片段（兼容 mock ctx.sessionManager）", () => {
    const fx = createReceiptFixture();
    const mockSessionManager = {
      getEntries: () => fx.sm.getEntries(),
      getBranch: () => fx.sm.getBranch(),
      getSessionDir: () => fx.sessionDir,
      getSessionId: () => fx.sessionId,
    };
    // Convention A: data.ctx.sessionManager
    const resA = runRecallHistory(
      { entry_id: fx.entryId, raw_archive: true, query: "QZ-7788" },
      { entries: fx.sm.getEntries(), branch: fx.sm.getBranch(), ctx: { sessionManager: mockSessionManager } },
    );
    expect(resA.details.ok).toBe(true);
    expect(resA.details.matchCount).toBeGreaterThanOrEqual(1);
    expect(resA.content[0].text).toContain("QZ-7788");
    expect(resA.content[0].text).toContain("严重错误：节点投票超时 QZ-7788 已触发降级");
    expect(resA.content[0].text).toContain("byte_offset=");
    expect(resA.content[0].text).toContain(`total_bytes=${fx.bytes}`);

    // Convention B: top-level sessionDir/sessionId + optional 3rd options
    const resB = runRecallHistory(
      { entry_id: fx.entryId, raw_archive: true, query: "QZ-7788" },
      { entries: fx.sm.getEntries(), branch: fx.sm.getBranch() },
      { sessionDir: fx.sessionDir, sessionId: fx.sessionId },
    );
    expect(resB.details.ok).toBe(true);
    expect(resB.content[0].text).toContain("QZ-7788");

    // Non-receipt entry -> friendly guidance.
    const fxPlain = makeSessionFixture();
    const plainRes = runRecallHistory(
      { entry_id: fxPlain.ids.trWrite, raw_archive: true },
      { entries: fxPlain.sm.getEntries(), branch: fxPlain.sm.getBranch(), sessionDir: fx.sessionDir, sessionId: fx.sessionId },
    );
    expect(plainRes.details.ok).toBe(false);
    expect(plainRes.content[0].text).toContain("不是 SoL-Pi 压缩回执");

    // Missing entry_id -> rejected.
    const noId = runRecallHistory({ raw_archive: true }, { entries: [], branch: [] });
    expect(noId.details.ok).toBe(false);
  });

  test("raw_archive 40,000 字符中文混合长文按 next_byte_offset 分页：100% 字节拼接一致、每页 ≤8192、页脚完整、无乱码", () => {
    const tmpRoot = makeTempDir();
    const sessionDir = join(tmpRoot, "s");
    const sessionId = "sess-chinese-utf8";
    // Build >40,000 chars of mixed 1/3/4-byte UTF-8 content with newlines.
    const unit = "第0123456789行：节点心跳正常，延时 12ms，状态稳定 🚀✨🔥 混合 ASCII payload xyz.\n";
    const body = unit.repeat(1_000); // ~40,000+ chars, ~100KB UTF-8
    expect(body.length).toBeGreaterThan(40_000);

    const buf = Buffer.from(body, "utf8");
    const hash = createHash("sha256").update(buf).digest("hex");
    const absPath = join(
      sessionDir, "sol-pi", sessionId, "evidence-preserving-reducer", "objects", hash.slice(0, 2), `${hash}.txt`,
    );
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, buf);

    const receipt = [
      "sol_pi_evidence_receipt_v1",
      "status=failure",
      "uncertain=false",
      `source_sha256=${hash}`,
      `source_bytes=${buf.length}`,
      `source_artifact=${absPath}`,
      'verified_evidence:\n- kind=failure line=5 quote="第00005行"',
    ].join("\n");
    const sm = SessionManager.inMemory(sessionDir);
    appendToolCall(sm, "tc-zh", "bash", { command: "npm test" });
    const entryId = appendToolResult(sm, "tc-zh", "bash", receipt, true, {
      evidencePreservingReducer: { sourceSha256: hash, sourceBytes: buf.length },
    });
    const data = { entries: sm.getEntries(), branch: sm.getBranch(), sessionDir, sessionId };

    // 1) Explicit byte_offset=0 sequential forward paging from start to EOF.
    const collected: Buffer[] = [];
    let next: number | undefined = 0;
    let pages = 0;
    let prevEnd: number | undefined;
    while (next !== undefined && next < buf.length) {
      const res = runRecallHistory({ entry_id: entryId, raw_archive: true, byte_offset: next }, data);
      expect(res.details.ok).toBe(true);
      pages++;
      expect(pages).toBeLessThan(200);
      const t = res.content[0].text;
      expect(Buffer.byteLength(t, "utf8")).toBeLessThanOrEqual(8_192);

      const bo = res.details.byteOffset!;
      const nbo = res.details.nextByteOffset!;
      expect(nbo).toBeGreaterThan(bo);
      if (prevEnd !== undefined) expect(bo).toBe(prevEnd); // contiguous, no gap/overlap
      prevEnd = nbo;

      // Header byte_offset matches details.
      expect(t).toContain(`byte_offset=${bo}..${nbo} / total_bytes=${buf.length}`);
      // Body extraction is intact and contains no replacement char from split multibyte chars.
      const bodySlice = extractPageBody(t);
      expect(bodySlice).not.toContain("\uFFFD");
      const sliceBuf = Buffer.from(bodySlice, "utf8");
      expect(sliceBuf.length).toBe(nbo - bo);
      collected.push(sliceBuf);

      if (nbo < buf.length) {
        expect(t).toContain(`继续读请调 recall_history(entry_id="${entryId}", raw_archive=true, byte_offset=${nbo})`);
        expect(t.trimEnd().endsWith(`[next_byte_offset=${nbo}]`)).toBe(true);
      } else {
        expect(t).toContain("已到归档末尾");
      }
      next = nbo;
    }
    expect(next).toBe(buf.length);
    expect(pages).toBeGreaterThan(10);
    const joined = Buffer.concat(collected);
    expect(joined.length).toBe(buf.length);
    expect(joined.equals(buf)).toBe(true);

    // 2) Default tail window when byte_offset omitted and totalBytes > 8,000.
    const tailFirst = runRecallHistory({ entry_id: entryId, raw_archive: true }, data);
    expect(tailFirst.details.ok).toBe(true);
    const tailStart = tailFirst.details.byteOffset!;
    expect(tailStart).toBeGreaterThan(0);
    expect(tailStart).toBeLessThan(buf.length);
    expect(tailFirst.content[0].text).toContain("默认展示尾部字节窗口");
    expect(Buffer.byteLength(tailFirst.content[0].text, "utf8")).toBeLessThanOrEqual(8_192);

    const tailBufs: Buffer[] = [Buffer.from(extractPageBody(tailFirst.content[0].text), "utf8")];
    let tNext = tailFirst.details.nextByteOffset!;
    expect(tNext).toBeGreaterThan(tailStart);
    while (tNext < buf.length) {
      const r = runRecallHistory({ entry_id: entryId, raw_archive: true, byte_offset: tNext }, data);
      expect(r.details.byteOffset).toBe(tNext);
      tailBufs.push(Buffer.from(extractPageBody(r.content[0].text), "utf8"));
      expect(Buffer.byteLength(r.content[0].text, "utf8")).toBeLessThanOrEqual(8_192);
      tNext = r.details.nextByteOffset!;
    }
    const tailJoined = Buffer.concat(tailBufs);
    expect(tailJoined.equals(buf.subarray(tailStart))).toBe(true);
  });

  test("篡改归档 1 字节拒绝返回原文；符号链接逃逸与 sessionId 带 .. 被拦截；哈希不一致标 receipt_only", () => {
    const fx = createReceiptFixture();
    const mockData = {
      entries: fx.sm.getEntries(),
      branch: fx.sm.getBranch(),
      sessionManager: {
        getSessionDir: () => fx.sessionDir,
        getSessionId: () => fx.sessionId,
      },
    };

    // Tamper 1 byte (same byte length, different sha256).
    const origBuf = readFileSync(fx.absPath);
    const tampered = Buffer.from(origBuf);
    tampered[0] = tampered[0] === 65 ? 66 : 65;
    writeFileSync(fx.absPath, tampered);
    const tamperedRes = runRecallHistory({ entry_id: fx.entryId, raw_archive: true }, mockData);
    expect(tamperedRes.details.ok).toBe(false);
    expect(tamperedRes.details.error).toBe("archive_integrity_failed");
    expect(tamperedRes.content[0].text).toContain("完整性校验失败");

    // FactFloor also falls back to receipt_only on hash mismatch (no fake offset=0 pointer).
    const ffTampered = buildFactFloor(fx.sm.getBranch(), undefined, null, {
      sessionDir: fx.sessionDir,
      sessionId: fx.sessionId,
    });
    const tItem = ffTampered.detailsRelay.openFailures.find((o) => o.id === fx.entryId)!;
    expect(tItem.source).toBe("receipt_only");
    const tLine = ffTampered.summary.split("\n").find((l) => l.includes(`entry=${fx.entryId}`))!;
    expect(tLine).toContain("归档原文缺失或校验未过");
    expect(tLine).not.toContain("offset=");

    // Restore original then test symlink to external secret file.
    writeFileSync(fx.absPath, origBuf);
    const outsideDir = makeTempDir("relay-outside-secret-");
    const secretPath = join(outsideDir, "secret.txt");
    const secretContent = "TOP_SECRET_OUTSIDE_SANDBOX_99112233\n";
    writeFileSync(secretPath, secretContent, "utf8");
    const secretHash = createHash("sha256").update(Buffer.from(secretContent, "utf8")).digest("hex");
    const objRoot = resolveArchiveObjectsRoot(fx.sessionDir, fx.sessionId)!;
    const linkDir = join(objRoot, secretHash.slice(0, 2));
    mkdirSync(linkDir, { recursive: true });
    const linkPath = join(linkDir, `${secretHash}.txt`);
    symlinkSync(secretPath, linkPath);

    const rootCheck = readVerifiedArchive(linkPath, objRoot, secretHash);
    expect(rootCheck.ok).toBe(false);
    if (!rootCheck.ok) expect(rootCheck.reason).toBe("path_outside_sandbox");

    const fakeSymlinkReceipt = fx.receiptText
      .replace(`source_sha256=${fx.hash}`, `source_sha256=${secretHash}`)
      .replace(`source_bytes=${fx.bytes}`, `source_bytes=${Buffer.byteLength(secretContent, "utf8")}`);
    const sm2 = SessionManager.inMemory(fx.sessionDir);
    appendToolCall(sm2, "tc-link", "bash", { command: "npm test" });
    const linkEntryId = appendToolResult(sm2, "tc-link", "bash", fakeSymlinkReceipt, true, {
      evidencePreservingReducer: { sourceSha256: secretHash },
    });
    const linkRes = runRecallHistory(
      { entry_id: linkEntryId, raw_archive: true },
      { entries: sm2.getEntries(), branch: sm2.getBranch(), sessionDir: fx.sessionDir, sessionId: fx.sessionId },
    );
    expect(linkRes.details.ok).toBe(false);
    expect(linkRes.content[0].text).not.toContain("TOP_SECRET_OUTSIDE_SANDBOX_99112233");

    // sessionId containing ".." -> resolveArchivePath null and recall refuses.
    expect(resolveArchivePath(fx.sessionDir, "bad..id", fx.hash)).toBeNull();
    const badSessRes = runRecallHistory(
      { entry_id: fx.entryId, raw_archive: true },
      { entries: fx.sm.getEntries(), branch: fx.sm.getBranch(), sessionDir: fx.sessionDir, sessionId: "bad..id" },
    );
    expect(badSessRes.details.ok).toBe(false);

    // Deleted archive -> FactFloor honest receipt_only line (no offset=).
    unlinkSync(fx.absPath);
    expect(existsSync(fx.absPath)).toBe(false);
    const ffDeleted = buildFactFloor(fx.sm.getBranch(), undefined, null, {
      sessionDir: fx.sessionDir,
      sessionId: fx.sessionId,
    });
    const dItem = ffDeleted.detailsRelay.openFailures.find((o) => o.id === fx.entryId)!;
    expect(dItem.source).toBe("receipt_only");
    const dLine = ffDeleted.summary.split("\n").find((l) => l.includes(`entry=${fx.entryId}`))!;
    expect(dLine).toContain("归档原文缺失或校验未过");
    expect(dLine).toContain(`recall_history(entry_id="${fx.entryId}")`);
    expect(dLine).not.toContain("offset=");
  });

  test("普通非回执日志裸 'Error:' 定位修复：'2027-01-01 Error: ENOENT...' sig 含 Error: ENOENT 而非首行 banner", () => {
    const fx = makeSessionFixture();
    const log = `BUILD SUCCESSFUL BANNER DO NOT USE ME AS SIG\n${"ok line\n".repeat(30)}2027-01-01 Error: ENOENT no such file or directory, open '/tmp/missing'\n`;
    appendToolCall(fx.sm, "tc-enoent", "bash", { command: "ls /tmp/missing" });
    appendToolResult(fx.sm, "tc-enoent", "bash", log, true);
    const ff = buildFactFloor(fx.sm.getBranch(), undefined, null);
    const anchor = ff.detailsRelay.openFailures.find((o) => o.sig.includes("Error: ENOENT"));
    expect(anchor).toBeDefined();
    expect(anchor!.sig).not.toContain("BUILD SUCCESSFUL BANNER");

  });
});

describe("SoL-Pi 联动 4/5/6：obs_ ID 防误调、计划快照、端到端扩展接线", () => {
  test("obs_ ID 防误调：直接返回提示改用 obs_recall，绝不触碰 entries/branch 全表", () => {
    const explodingData = {
      get entries(): readonly SessionEntry[] {
        throw new Error("FULL_SCAN_SHOULD_NOT_HAPPEN");
      },
      get branch(): readonly SessionEntry[] {
        throw new Error("BRANCH_SCAN_SHOULD_NOT_HAPPEN");
      },
    };
    const res = runRecallHistory({ entry_id: "obs_0123456789abcdef01234567" }, explodingData);
    expect(res.details.ok).toBe(false);
    expect(res.details.error).toBe("obs_id_not_entry_id");
    expect(res.details.hint).toBeDefined();
    expect(res.content[0].text).toContain("obs_recall");
    expect(Buffer.byteLength(res.content[0].text, "utf8")).toBeLessThanOrEqual(8_192);
  });

  test("计划快照：最近一次 update_plan 提取步骤 ID，跨次压缩无新 update_plan 时沿用并标 [沿用上次计划快照]", () => {
    const sm = SessionManager.inMemory("/tmp");
    sm.appendMessage({ role: "user", content: "继续推进迁移计划", timestamp: Date.now() });
    appendToolCall(sm, "tc-plan1", "update_plan", {
      steps: [
        { id: "step_alpha_991", title: "迁移数据库", status: "in_progress" },
        { id: "step_beta_992", goal: "补齐回滚脚本", status: "pending" },
      ],
    });
    appendToolResult(sm, "tc-plan1", "update_plan", "Plan recorded", false);
    const b1 = sm.getBranch();

    const ff1 = buildFactFloor(b1, undefined, null);
    expect(ff1.summary).toContain("### 当前计划快照（机械提取自最近一次 update_plan；仅参考，不替代最新用户指令）");
    expect(ff1.summary).toContain("step_alpha_991");
    expect(ff1.summary).toContain("迁移数据库");
    expect(ff1.detailsRelay.planSnapshot).toContain("step_alpha_991");
    expect(ff1.detailsRelay.planSnapshot).toContain("step_beta_992");

    // Placement: after error anchors, before file ledger.
    const idxFail = ff1.summary.indexOf("### 报错与失败锚点");
    const idxPlan = ff1.summary.indexOf("### 当前计划快照");
    const idxFiles = ff1.summary.indexOf("文件账本：");
    expect(idxPlan).toBeGreaterThan(idxFail);
    expect(idxPlan).toBeLessThan(idxFiles);

    // Second compaction: no new update_plan in covered scope -> carry planSnapshot from previous details.relay.
    const sm2 = SessionManager.inMemory("/tmp");
    sm2.appendMessage({ role: "user", content: "压缩后续一段没有 update_plan 的对话" , timestamp: Date.now() });
    const b2 = sm2.getBranch();
    const ff2 = buildFactFloor(b2, { relay: ff1.detailsRelay }, null);
    expect(ff2.summary).toContain("step_alpha_991");
    expect(ff2.summary).toContain("[沿用上次计划快照]");
    expect(ff2.detailsRelay.planSnapshot).toContain("step_alpha_991");

    // Normal session without update_plan: zero plan section bytes and no planSnapshot key.
    const ffPlain = buildFactFloor(b2, undefined, null);
    expect(ffPlain.summary).not.toContain("当前计划快照");
    expect(ffPlain.detailsRelay.planSnapshot).toBeUndefined();
  });

  test("端到端扩展接线：注册 recall_history raw_archive、session_before_compact 让行、turn_end 追踪与 input/session_compact 清除", async () => {
    const fx = createReceiptFixture();
    const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
    const tools: Array<{ name: string; execute: (...args: never[]) => unknown }> = [];
    const fakePi = {
      registerTool(def: { name: string; execute: (...args: never[]) => unknown }) {
        tools.push(def);
      },
      registerCommand() {},
      on(ev: string, fn: (e: unknown, c: unknown) => unknown) {
        const arr = handlers.get(ev) ?? [];
        arr.push(fn);
        handlers.set(ev, arr);
      },
      appendEntry() {},
      sendMessage() {},
    };
    createRelayExtension({ config: { mode: "mechanical" }, stateDirOverride: makeTempDir("relay-state-") })(fakePi as never);

    const entries = fx.sm.getBranch();
    const mockSm = {
      getEntries: () => fx.sm.getEntries(),
      getBranch: () => entries,
      getSessionDir: () => fx.sessionDir,
      getSessionId: () => fx.sessionId,
    };
    const { ctx: mockBaseCtx, registry: extRegistry } = makeMockCtx();
    const baseCtx = {
      ...mockBaseCtx,
      cwd: fx.tmpRoot,
      hasUI: false,
      ui: { notify() {} },
      sessionManager: mockSm,
      signal: new AbortController().signal,
    };

    const recallTool = tools.find((t) => t.name === "recall_history")!;
    expect(recallTool).toBeDefined();
    const recallOut = (await recallTool.execute(
      "call-1" as never,
      { entry_id: fx.entryId, raw_archive: true, query: "QZ-7788" } as never,
      undefined as never,
      undefined as never,
      baseCtx as never,
    )) as { content: Array<{ text: string }>; details: { ok: boolean } };
    expect(recallOut.details.ok).toBe(true);
    expect(recallOut.content[0].text).toContain("QZ-7788");

    // session_before_compact: SoL-Pi online boundary request returns undefined synchronously.
    const compactHandlers = handlers.get("session_before_compact")!;
    const solBranch = [...entries, ...customStateBranch()];
    const evSol = makeCompactEvent(solBranch, entries[entries.length - 1].id, {
      reason: "manual",
      customInstructions: SOL_BOUNDARY_COMPACTION_INSTRUCTIONS,
    });
    const beforeRes = compactHandlers[0](evSol as SessionBeforeCompactEvent, baseCtx);
    expect(beforeRes).toBeUndefined();

    // turn_end synchronous tracker feed + aborted assistant -> threshold yields undefined.
    const turnEndHandlers = handlers.get("turn_end")!;
    const turnEndRet = turnEndHandlers[0]({
      type: "turn_end",
      turnIndex: 0,
      message: { role: "assistant", stopReason: "aborted" },
      toolResults: [{ toolName: "update_plan", toolCallId: "tp-wire-1", details: { boundary: true }, isError: false }],
      messageEntryId: "m1",
      toolResultEntryIds: [],
    }, baseCtx);
    expect(turnEndRet).toBeUndefined(); // synchronous non-Promise handler

    const abortedBranch: SessionEntry[] = [
      ...entries,
      {
        type: "message",
        id: "aborted-assist-1",
        parentId: null,
        timestamp: ts(),
        message: {
          role: "assistant",
          content: [],
          api: "openai-completions",
          provider: "p",
          model: "m",
          usage: usage(),
          stopReason: "aborted",
          timestamp: Date.now(),
        },
      } as SessionEntry,
    ];
    const thEv = makeCompactEvent(abortedBranch, "aborted-assist-1", { reason: "threshold" });
    const thRet = compactHandlers[0](thEv, baseCtx);
    expect(thRet).toBeUndefined();

    // Real human input clears marker -> next threshold is handled by Relay (not yielded).
    const inputHandlers = handlers.get("input")!;
    await inputHandlers[0]({ type: "input", text: "用户继续", source: "interactive" }, baseCtx);
    const thAfterInput = await compactHandlers[0](thEv, baseCtx);
    expect(thAfterInput).toBeDefined();
    expect((thAfterInput as { compaction?: unknown })?.compaction).toBeDefined();
    expect(extRegistry.streamSimpleCalls.length).toBe(0); // mode: mechanical

    // Schema exposes raw_archive and byte_offset.
    const props = RecallHistoryParamsSchema.properties as Record<string, unknown>;
    expect(props.raw_archive).toBeDefined();
    expect(props.byte_offset).toBeDefined();
  });
});
