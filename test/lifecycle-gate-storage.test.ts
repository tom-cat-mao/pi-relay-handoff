import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { SessionManager, type ExtensionAPI, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  COLD_REMINDER_TEXT,
  RelayInputGate,
} from "../src/gate.ts";
import {
  collectReconcile,
  decideNextAction,
  formatReconcileCard,
  stripReconcilePrefix,
} from "../src/lifecycle.ts";
import {
  appendEvent,
  collectChecksFromEntries,
  computeFileHashes,
  defaultState,
  formatLastCheckReceipt,
  getBranchBucket,
  isCheckFailed,
  readState,
  resolveRelayDir,
  setBranchBucket,
  writeState,
  type CheckRecord,
  type RelayState,
} from "../src/storage.ts";
import { RELAY_COMPACT_INSTRUCTION } from "../src/compact.ts";
import { createRelayExtension } from "../src/index.ts";
import { makeCompactEvent, makeMockCtx, makeSessionFixture, makeUsage } from "./helpers.ts";

function check(p: Partial<CheckRecord> = {}): CheckRecord {
  return { label: "bun test", command: "bun test", exitCode: 0, timestamp: Date.now(), recordedAt: Date.now(), touchedHashes: null, ...p };
}

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function initGit(dir: string): string {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "relay@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Relay"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

describe(" decideNextAction：只信机械信号、exitCode=null 未知非失败、不解析助手自然语言", () => {
  const now = 1_800_000_000_000;

 test("失败 check（exitCode!==0 或 isError=true）→ continue_authorized；exitCode=null 且无 isError → 不是失败", () => {
    const failedNum = decideNextAction({ checks: [check({ exitCode: 1, isError: false })], now });
    expect(failedNum.action).toBe("continue_authorized");

    const failedErr = decideNextAction({ checks: [check({ exitCode: null, isError: true })], now });
    expect(failedErr.action).toBe("continue_authorized");
    expect(isCheckFailed(check({ exitCode: null, isError: true }))).toBe(true);

    const unknownExit = decideNextAction({ checks: [check({ exitCode: null, isError: false })], now });
    expect(unknownExit.action).toBe("propose_and_wait");
    expect(unknownExit.reason).toContain("未知");

    // Last check failed, later success check exists -> no unclosed failure.
    const resolved = decideNextAction({
      checks: [check({ exitCode: 1, timestamp: now - 10_000 }), check({ exitCode: 0, isError: false, timestamp: now - 5_000 })],
      now,
    });
    expect(resolved.action).toBe("propose_and_wait");
  });

 test("去掉助手自然语言判断：即使传了助手完成/未完成文本也不改变规则；本次输入继续意图写在建议里", () => {
    // Assistant says "已完成" but latest check failed -> still continue_authorized.
    const d1 = decideNextAction({ lastHumanText: "已完成", checks: [check({ exitCode: 2 })] } as never);
    expect(d1.action).toBe("continue_authorized");

    // Assistant says unfinished TODO with no failed check -> NOT continue_authorized (TODO 不等于授权).
    const d2 = decideNextAction({
      lastHumanText: "修一下登录",
      lastAssistantActivityAt: now - 10_000,
      lastHumanInteractiveAt: now - 60_000,
      checks: [],
      now,
    });
    expect(d2.action).toBe("propose_and_wait");

    const cont = decideNextAction({ currentInputText: "请继续完成剩下的修改", checks: [], now });
    expect(cont.reason).toContain("本次输入含明确继续执行意图");
  });
});

describe(" 存储、checks 回执、只读对账与分桶", () => {
 test("checks 是不可变回执、exitCode 读取优先级与过滤伪装命令、 回执行格式", () => {
    const sm = SessionManager.inMemory("/tmp/relay-checks-v1");
    const add = (id: string, command: string, text: string, isError: boolean, details?: unknown) => {
      sm.appendMessage({
        role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
        api: "openai-completions", provider: "p", model: "m", usage: makeUsage(), stopReason: "toolUse", timestamp: Date.now(),
      });
      sm.appendMessage({
        role: "toolResult", toolCallId: id, toolName: "bash",
        content: [{ type: "text", text }], isError, timestamp: Date.now(),
        ...(details !== undefined ? { details } : {}),
      } as never);
    };
    add("t1", "bun test src/a.test.ts", "fail\nCommand exited with code 1", true);
    add("t2", 'echo "bun test"', "bun test", false);
    add("t3", "npm test | sed s/a/b/", "ok", false);
    add("t4", "tsc --noEmit", "clean output no exit line", false);
    add("t5", "npm test", "ok with details exitCode", false, { exitCode: 0 });

    // Subsequent source edit must NOT mutate immutable receipt into stale heuristic status.
    sm.appendMessage({
      role: "assistant", content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "src/a.ts", content: "x" } }],
      api: "openai-completions", provider: "p", model: "m", usage: makeUsage(), stopReason: "toolUse", timestamp: Date.now(),
    });
    sm.appendMessage({ role: "toolResult", toolCallId: "w1", toolName: "write", content: [{ type: "text", text: "ok" }], isError: false, timestamp: Date.now() });

    const checks = collectChecksFromEntries(sm.getBranch());
    expect(checks.length).toBe(3); // t1, t4, t5 only
    expect(checks[0].exitCode).toBe(1);
    expect(checks[1].exitCode).toBeNull(); // unknown (no exit line / details)
    expect(checks[2].exitCode).toBe(0); // details.exitCode used when available
    for (const c of checks) expect("status" in c).toBe(false);

    const line = formatLastCheckReceipt(checks, Date.now() + 5_000);
    expect(line).toContain("历史检查记录（仅记录发生过什么，不代表当前代码仍通过）");
    expect(line).toContain("本次对账未重跑测试");
    expect(formatLastCheckReceipt([checks[1]])).toContain("返回 未知");
  });

 test("非 git 目录对账短路、绝不自动跑测试、卡片 ≤3,500 字节 <relay-reconcile> 标签、不写 state 文件", async () => {
    const dir = await tempDir("relay-ng-");
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { test: "touch PWNED_TEST", build: "touch PWNED_BUILD" } }), "utf8");
    const t0 = Date.now();
    const rep = await collectReconcile({ cwd: dir, timeoutMs: 1_500, openFailuresCount: 3 });
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(rep.inGitRepo).toBe(false);
    expect(existsSync(join(dir, "PWNED_TEST"))).toBe(false);
    expect(existsSync(join(dir, "PWNED_BUILD"))).toBe(false);
    expect(await readdir(dir)).toEqual(["package.json"]);

    const card = formatReconcileCard(rep);
    expect(card.startsWith("<relay-reconcile>\n")).toBe(true);
    expect(card.endsWith("\n</relay-reconcile>")).toBe(true);
    expect(Buffer.byteLength(card, "utf8")).toBeLessThanOrEqual(3_500);
    expect(card).toContain("下一步建议");
    expect(card).toContain("未闭合失败锚点数");
  });

 test("git 仓库只读对账：branchKey、hash 变化识别、diffStat ≤500 字节、state 按 branchKey 分桶隔离", async () => {
    const dir = await tempDir("relay-git-v1-");
    const branchName = initGit(dir);
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "a.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "src/a.ts"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add"], { cwd: dir });

    const hashes = await computeFileHashes(dir, ["src/a.ts"]);
    await writeFile(join(dir, "src", "a.ts"), "export const x = 99;\n", "utf8");
    const rep = await collectReconcile({
      cwd: dir,
      timeoutMs: 1_500,
      state: { ...defaultState(), branches: { [branchName]: { branchKey: branchName, updatedAt: Date.now(), openFailures: [], filesModified: ["src/a.ts"], checks: [], touchedHashes: hashes, lastHead: repHead(dir) } } },
    });
    expect(rep.inGitRepo).toBe(true);
    expect(rep.branchKey).toBe(branchName);
    expect(rep.changedByHashes).toContain("src/a.ts");
    expect(Buffer.byteLength(rep.diffStatLine, "utf8")).toBeLessThanOrEqual(500);
    const card = formatReconcileCard(rep);
    expect(Buffer.byteLength(card, "utf8")).toBeLessThanOrEqual(3_500);

    // Branch bucket isolation on disk.
    let st: RelayState = defaultState();
    st = setBranchBucket(st, "main", { branchKey: "main", updatedAt: 1, openFailures: [{ id: "m1", offset: 0, sig: "main-err", totalChars: 1 }], filesModified: [], checks: [] });
    st = setBranchBucket(st, "feat", { branchKey: "feat", updatedAt: 2, openFailures: [{ id: "f1", offset: 0, sig: "feat-err", totalChars: 1 }], filesModified: [], checks: [] });
    await writeState(dir, st);
    const back = await readState(dir);
    expect(getBranchBucket(back, "main")?.openFailures[0].sig).toBe("main-err");
    expect(getBranchBucket(back, "feat")?.openFailures[0].sig).toBe("feat-err");
  });

 test("resolveRelayDir 子目录与回退、state 原子写无 .tmp 残留、events.jsonl 无原文", async () => {
    const ng = await tempDir("relay-res-ng-");
    expect(await resolveRelayDir(ng)).toBe(join(tmpdir(), `pi-relay-${createHash("sha256").update(ng).digest("hex").slice(0, 16)}`));

    const g = await tempDir("relay-res-g-");
    initGit(g);
    await mkdir(join(g, "sub", "deep"), { recursive: true });
    const fromSub = await resolveRelayDir(join(g, "sub", "deep"));
    const candidates = [resolve(g, ".git", "pi-relay"), resolve(await realpath(g), ".git", "pi-relay")];
    expect(candidates).toContain(fromSub);

    const sDir = await tempDir("relay-st-");
    await writeState(sDir, defaultState());
    expect((await readdir(sDir))).toEqual(["state.json"]);
    await appendEvent(sDir, { event: "compact", reason: "manual", secret: "SECRET_CHAT_XYZ", text: "RAW_LOG_SECRET" });
    const ev = await readFile(join(sDir, "events.jsonl"), "utf8");
    expect(ev).not.toContain("SECRET_CHAT_XYZ");
    expect(ev).not.toContain("RAW_LOG_SECRET");
  });
});

function repHead(dir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().slice(0, 12);
}

function makeBranchForInput(now: number, lastAssistantTs: number, id = "assistant-old-1"): SessionEntry[] {
  return [{
    type: "message", id, parentId: null, timestamp: new Date(lastAssistantTs).toISOString(),
    message: {
      role: "assistant", content: [{ type: "text", text: "之前回复" }],
      api: "openai-completions", provider: "kimi-coding", model: "k3.2-flash",
      usage: makeUsage(), stopReason: "stop", timestamp: lastAssistantTs,
    },
  } as SessionEntry];
}

describe(" input 永不 compact + before_agent_start 注入", () => {
 test("mock ctx.compact 抛错炸弹跑 input 证明完全没调用；TUI 冷会话只 notify 一次提醒并原样放行", async () => {
    const now = 1_800_000_000_000;
    const branch = makeBranchForInput(now, now - 40 * 60_000);
    let compactCalled = 0;
    let notifyCalls = 0;
    let lastNotice = "";
    const ctx = {
      cwd: "/tmp/non-git-gate",
      hasUI: true,
      ui: { notify: (m: string) => { notifyCalls++; lastNotice = m; } },
      sessionManager: { getBranch: () => branch, getSessionId: () => "s1" },
      getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000, percent: 40 }),
      compact: () => { compactCalled++; throw new Error("ctx.compact BOMB must never be called in input"); },
    } as unknown as Parameters<RelayInputGate["handleInput"]>[1];

    const gate = new RelayInputGate({ config: { ...((await import("../src/config.ts")).DEFAULT_CONFIG) }, now: () => now });
    const r1 = await gate.handleInput({ type: "input", text: "第一条用户输入", source: "interactive" }, ctx);
    expect(r1.action).toBe("continue");
    const r2 = await gate.handleInput({ type: "input", text: "第二条用户输入", source: "interactive" }, ctx);
    expect(r2.action).toBe("continue");
    expect(compactCalled).toBe(0);
    expect(notifyCalls).toBe(1); // once per idle episode
    expect(lastNotice).toBe(COLD_REMINDER_TEXT);
    expect(lastNotice).toContain("/relay-compact");

    // Extension source never reminds.
    await gate.handleInput({ type: "input", text: "扩展注入", source: "extension" }, ctx);
    expect(notifyCalls).toBe(1);
  });

 test("hasUI=false 时不调用任何 UI 方法也不报错，input 原样放行", async () => {
    const now = 1_800_000_000_000;
    const branch = makeBranchForInput(now, now - 40 * 60_000);
    const uiCalls: string[] = [];
    const uiProxy = new Proxy({}, { get: (_t, prop) => (..._a: unknown[]) => { uiCalls.push(String(prop)); } });
    const ctx = {
      cwd: "/tmp",
      hasUI: false,
      ui: uiProxy,
      sessionManager: { getBranch: () => branch },
      getContextUsage: () => ({ tokens: 90_000, contextWindow: 200_000, percent: 45 }),
      compact: () => { throw new Error("compact must not be called"); },
    } as unknown as Parameters<RelayInputGate["handleInput"]>[1];
    const { DEFAULT_CONFIG } = await import("../src/config.ts");
    const gate = new RelayInputGate({ config: DEFAULT_CONFIG, now: () => now });
    const r = await gate.handleInput({ type: "input", text: "print 模式输入", source: "interactive" }, ctx);
    expect(r).toEqual({ action: "continue" });
    expect(uiCalls).toEqual([]);
  });

 test("before_agent_start 对账卡：非 git 空信息不注入、有信息注入一次、/reload 不注入", async () => {
    const nonGit = await tempDir("relay-bas-ng-");
    const now = Date.now();
    const baseBranch = makeBranchForInput(now, now - 40 * 60_000);
    let branch: typeof baseBranch = baseBranch;
    const { DEFAULT_CONFIG } = await import("../src/config.ts");
    const ctx = {
      cwd: nonGit,
      hasUI: false,
      sessionManager: { getBranch: () => branch, getLeafId: () => branch[branch.length - 1].id },
      getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000, percent: 40 }),
      ui: { notify: () => {} },
    } as unknown as ExtensionContextLike;
    const gate = new RelayInputGate({ config: DEFAULT_CONFIG, now: () => now });

    // 1) Non-git with no failures/checks/compactions: no empty noise card.
    gate.notifySessionStart(ctx as never, "resume");
    const r0 = await gate.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "继续" } as never, ctx as never);
    expect(r0).toBeUndefined();
    expect(existsSync(join(nonGit, "state.json"))).toBe(false);

    // 2) Add meaningful relay compaction -> injects once for user message, skips custom messageType.
    branch = [
      ...baseBranch,
      ({ type: "compaction", id: "comp1", summary: "<relay-handoff>ok</relay-handoff>", firstKeptEntryId: "k1", tokensBefore: 70000, details: { relay: {} }, timestamp: new Date(now - 1000).toISOString() } as unknown as (typeof baseBranch)[number]),
    ];
    gate.notifySessionStart(ctx as never, "resume");
    const customRes = await gate.handleBeforeAgentStart({ type: "before_agent_start", messageType: "custom" } as never, ctx as never);
    expect(customRes).toBeUndefined();

    const t0 = Date.now();
    const r1 = await gate.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "继续" } as never, ctx as never);
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(r1?.message?.customType).toBe("relay-reconcile");
    expect(r1?.message?.display).toBe(true);
    expect(Buffer.byteLength(String(r1?.message?.content), "utf8")).toBeLessThanOrEqual(3_500);

    const r2 = await gate.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "第二句" } as never, ctx as never);
    expect(r2).toBeUndefined();

    // 3) /reload never injects a reconcile card.
    gate.notifySessionStart(ctx as never, "reload");
    const rReload = await gate.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "reload 后第一句" } as never, ctx as never);
    expect(rReload).toBeUndefined();

    // 4) A later genuine non-reload session_start may inject once.
    gate.notifySessionStart(ctx as never, "resume");
    const r4 = await gate.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "新会话" } as never, ctx as never);
    expect(r4?.message?.customType).toBe("relay-reconcile");
  });
});

type ExtensionContextLike = Parameters<Parameters<ExtensionAPI["on"]>[1]>[1];

interface Harness {
  pi: ExtensionAPI;
  handlers: Map<string, Array<(e: unknown, c: unknown) => unknown>>;
  tools: Array<{ name: string; execute: (...a: unknown[]) => Promise<unknown> }>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  setActiveToolsCalls: number;
}

function makePiHarness(): Harness {
  const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
  const tools: Harness["tools"] = [];
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  let setActiveToolsCalls = 0;
  const pi = {
    on(ev: string, h: (e: unknown, c: unknown) => unknown) {
      const arr = handlers.get(ev) ?? [];
      arr.push(h);
      handlers.set(ev, arr);
      return () => {};
    },
    registerTool(d: { name: string; execute: (...a: unknown[]) => Promise<unknown> }) { tools.push(d); },
    registerCommand(n: string, d: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(n, d); },
    setActiveTools() { setActiveToolsCalls++; },
  } as unknown as ExtensionAPI;
  return { pi, handlers, tools, commands, get setActiveToolsCalls() { return setActiveToolsCalls; } };
}

describe("扩展工厂与命令端到端集成", () => {
 test("工厂全钩子、input 炸弹 compact、before_agent_start message、/relay-compact 安全 Promise、git 分支桶与非 git 不写 state.json", async () => {
    const stateDir = await tempDir("relay-ext-st-");
    const gitCwd = await tempDir("relay-ext-git-");
    const branchName = initGit(gitCwd);

    const sm = SessionManager.inMemory(gitCwd);
    sm.appendMessage({ role: "user", content: "原始需求：修复超时问题，禁止放宽阈值", timestamp: Date.now() - 3_600_000 });
    const lastA = sm.appendMessage({
      role: "assistant", content: [{ type: "text", text: "之前回复" }],
      api: "openai-completions", provider: "kimi-coding", model: "k3.2-flash",
      usage: makeUsage(), stopReason: "stop", timestamp: Date.now() - 3_600_000,
    });

    const streamModels: string[] = [];
    const { ctx: base } = makeMockCtx({
      completeImpl: async (model) => {
        streamModels.push(model.id);
        return {
          role: "assistant", content: [{ type: "text", text: "### 目标与当前最新意图\n- 修复超时" }],
          api: "openai-completions", provider: model.provider, model: model.id,
          usage: makeUsage(), stopReason: "stop", timestamp: Date.now(),
        };
      },
    });
    const notifications: Array<[string, string]> = [];
    let compactInvocations = 0;
    let idleState = true;
    let branchSnapshot = sm.getBranch();

    const mockCtx = {
      ...(base as unknown as Record<string, unknown>),
      cwd: gitCwd,
      hasUI: true,
      ui: { notify: (m: string, l?: string) => notifications.push([m, l ?? "info"]) },
      isIdle: () => idleState,
      hasPendingMessages: () => false,
      getContextUsage: () => ({ tokens: 80_000, contextWindow: 200_000, percent: 40 }),
      sessionManager: {
        getBranch: () => branchSnapshot,
        getEntries: () => sm.getEntries(),
        getSessionId: () => "sess-int-1",
      },
      compact: (opts: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => {
        compactInvocations++;
        void (async () => {
          const ev = makeCompactEvent(branchSnapshot, branchSnapshot[1]?.id ?? lastA, {
            reason: "manual",
            customInstructions: opts.customInstructions,
          });
          const h = harness.handlers.get("session_before_compact")![0];
          const res = await h(ev, mockCtx) as { cancel?: boolean; compaction?: { summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown; usage?: never } } | undefined;
          if (!res || res.cancel || !res.compaction) {
            opts.onError?.(new Error("Nothing to compact"));
            return;
          }
          sm.appendCompaction(res.compaction.summary, res.compaction.firstKeptEntryId, res.compaction.tokensBefore, res.compaction.details, true, res.compaction.usage);
          branchSnapshot = sm.getBranch();
          opts.onComplete?.(res.compaction);
        })().catch((e) => opts.onError?.(e instanceof Error ? e : new Error(String(e))));
      },
    } as unknown as ExtensionContextLike;

    const harness = makePiHarness();
    createRelayExtension({
      config: { interceptManualSlashCompact: false, autoReconcileOnColdResume: true },
      stateDirOverride: stateDir,
    })(harness.pi);

    expect(harness.tools.length).toBe(1);
    expect(harness.commands.has("relay-compact")).toBe(true);
    expect(harness.commands.has("relay")).toBe(true);
    expect(harness.commands.has("relay-reconcile")).toBe(true);
    expect(harness.setActiveToolsCalls).toBe(0);

    // session_start -> before_agent_start injects relay-reconcile once.
    for (const h of harness.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, mockCtx);
    const bas = harness.handlers.get("before_agent_start")![0];
    const b1 = await bas({ type: "before_agent_start", messageType: "user", prompt: "继续看状态" }, mockCtx) as { message?: { customType: string } } | undefined;
    expect(b1?.message?.customType).toBe("relay-reconcile");
    const b2 = await bas({ type: "before_agent_start", messageType: "user", prompt: "第二句" }, mockCtx) as { message?: unknown } | undefined;
    expect(b2?.message).toBeUndefined();

    // input with cold session: mock compact bomb (override temporarily to prove input never calls it).
    const inputH = harness.handlers.get("input")![0];
    const inputRes = await inputH({ type: "input", text: "隔夜后第一条消息", source: "interactive" }, mockCtx) as { action: string };
    expect(inputRes.action).toBe("continue");
    expect(compactInvocations).toBe(0); // input NEVER invoked ctx.compact!

    // /relay-compact safe Promise path: intercepted via session_before_compact using streamSimple on k3.2-flash despite interceptManualSlashCompact=false.
    await harness.commands.get("relay-compact")!.handler("", mockCtx);
    expect(compactInvocations).toBe(1);
    expect(streamModels).toEqual(["k3.2-flash"]);
    expect(notifications.some(([m]) => m.includes("Relay 交接摘要已写入"))).toBe(true);

    // Busy isIdle=false blocks explicit compact.
    idleState = false;
    await harness.commands.get("relay-compact")!.handler("", mockCtx);
    expect(compactInvocations).toBe(1);
    idleState = true;

    // /relay status, /relay reconcile, /relay-reconcile, /relay export all work.
    await harness.commands.get("relay")!.handler("status", mockCtx);
    await harness.commands.get("relay")!.handler("reconcile", mockCtx);
    await harness.commands.get("relay-reconcile")!.handler("", mockCtx);
    const expPath = join(gitCwd, "HANDOFF.md");
    await harness.commands.get("relay")!.handler(`export ${expPath}`, mockCtx);
    expect(existsSync(expPath)).toBe(true);
    expect(existsSync(join(gitCwd, ".gitignore"))).toBe(false);

    await new Promise((r) => setTimeout(r, 150));
    const rawState = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as RelayState;
    expect(rawState.branches && rawState.branches[branchName]).toBeDefined(); // D.1 branchKey bucket!
    const events = await readFile(join(stateDir, "events.jsonl"), "utf8").catch(() => "");
    expect(events).not.toContain("原始需求：修复超时问题");
    expect(events).toContain('"event":"compact"');

    // Non-git cwd must NOT create state.json (even after compact/event).
    const nonGitCwd = await tempDir("relay-ext-ng-");
    const stateDirNg = await tempDir("relay-ext-ngstate-");
    const h2 = makePiHarness();
    createRelayExtension({ stateDirOverride: stateDirNg })(h2.pi);
    const ngCtx = { ...mockCtx, cwd: nonGitCwd } as never;
    for (const h of h2.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ngCtx);
    await h2.commands.get("relay")!.handler("reconcile", ngCtx);
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(join(stateDirNg, "state.json"))).toBe(false);

    for (const h of harness.handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown", reason: "quit" }, mockCtx);
  });

 test("relay compact 子命令转发到安全 Promise 逻辑并受 compactMutex 保护", async () => {
    const h = makePiHarness();
    createRelayExtension({})(h.pi);
    const notices: string[] = [];
    let resolver: (() => void) | undefined;
    let compactCalls = 0;
    const cmdCtx = {
      isIdle: () => true,
      ui: { notify: (m: string) => notices.push(m) },
      compact: (opts: { customInstructions?: string; onComplete?: () => void }) => {
        expect(opts.customInstructions).toBe(RELAY_COMPACT_INSTRUCTION);
        compactCalls++;
        resolver = () => opts.onComplete?.();
      },
    };
    const cmd = h.commands.get("relay")!;
    const p1 = cmd.handler("compact", cmdCtx);
    await new Promise((r) => setTimeout(r, 5));
    await cmd.handler("compact", cmdCtx);
    expect(compactCalls).toBe(1);
    resolver!();
    await p1;
    expect(notices.some((m) => m.includes("已写入"))).toBe(true);
  });
});
