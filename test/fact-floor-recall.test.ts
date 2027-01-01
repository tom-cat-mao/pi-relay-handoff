import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildFactFloor,
  locateFailure,
  selectCoveredBranchEntries,
  type RelayDetails,
} from "../src/fact-floor.ts";
import {
  computeCoveredMessages,
  extractPreviousNarrative,
  serializeHybridS,
  serializeHybridSToBudget,
} from "../src/serialize.ts";
import {
  RECALL_HISTORY_DESCRIPTION,
  RecallHistoryParamsSchema,
  runRecallHistory,
} from "../src/recall.ts";
import {
  entryPlainText,
  estimateTokensFromText,
  fitUtf8Bytes,
  utf8Slice,
} from "../src/text.ts";
import { DEEP_ERROR_OFFSET, RARE_ERROR_CODE, makeSessionFixture, makePreparation } from "./helpers.ts";

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function makeMsgEntry(id: string, message: AgentMessage, parentId: string | null = null): SessionEntry {
  return { type: "message", id, parentId, timestamp: new Date(message.timestamp).toISOString(), message };
}

function branchMessageAt(branch: readonly SessionEntry[], index: number): AgentMessage {
  const e = branch[index];
  if (!e || e.type !== "message") throw new Error(`Expected message entry at ${index}`);
  return e.message;
}

function zeroUsage() {
  return { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function extractBody(pageText: string): string {
  const parts = pageText.split("\n---BODY---\n");
  expect(parts.length).toBe(2);
  const rest = parts[1].split("\n---END_BODY---");
  expect(rest.length).toBe(2);
  return rest[0];
}

describe("FactFloor ", () => {
  test("第 20,000 字符埋点错误：offset 精确对齐 recall_history，模板固定、文件标签唯一一次、两池用户原话与剥离 reconcile", () => {
    const fx = makeSessionFixture();
    const branch = fx.sm.getBranch();
    const prep = makePreparation(branch, fx.firstKeptId);
    const cov = computeCoveredMessages(branch, prep);
    const covViaHelper = selectCoveredBranchEntries(branch, prep);
    expect(covViaHelper.coveredThroughEntryId).toBe(cov.coveredThroughEntryId);
    expect(cov.coveredThroughEntryId).toBe(fx.ids.trFailOther);

    const ff = buildFactFloor(cov.coveredEntries, undefined, null, {
      coveredThroughEntryId: cov.coveredThroughEntryId,
      modelId: "zero-llm",
    });

    expect(ff.summary.startsWith(`<relay-handoff version="1" covered_through="${cov.coveredThroughEntryId}">`)).toBe(true);
    expect(ff.summary).toContain("## 1. 机械事实底座（本地生成，非 LLM 改写；原文完整保留，细节用 recall_history 核对）");
    expect(ff.summary).toContain("### 报错与失败锚点（offset 为 JS 字符串字符下标，可配合 recall_history 的 entry_id+offset 直达）");
    expect(ff.summary).toContain("<relay-narrative>\n（本次未调用 LLM：纯机械摘要模式）\n</relay-narrative>");
    expect(ff.summary).toContain(`> 说明：本摘要覆盖至 ${cov.coveredThroughEntryId}，其后近期对话原文原样保留在下方。`);
    expect(countOccurrences(ff.summary, "<modified-files>")).toBe(1);
    expect(countOccurrences(ff.summary, "<read-files>")).toBe(1);
    // B.3 no duplicated full file list in body:
    expect(ff.summary).toContain("变更文件 1 个");

    // Negative constraint in hard pool + persisted details.relay.hardConstraints.
    expect(ff.summary).toContain("绝对不能把超时阈值放宽到 10 秒以上");
    expect(ff.detailsRelay.hardConstraints.some((h) => h.entryId === fx.ids.u1 && h.text.includes("绝对不能把超时阈值放宽到 10 秒以上"))).toBe(true);
    expect(ff.summary).toContain(`[entry=${fx.ids.u1}]`);

    // Reconcile legacy block stripped cleanly.
    expect(ff.summary).toContain("用户第三句话：最后别忘记更新 CHANGELOG 草稿");
    expect(ff.summary).not.toContain("DO_NOT_LEAK_CARD_CONTENT");
    expect(ff.summary).not.toContain("<relay-reconcile");

    // F.4 RelayDetails fields complete.
    const r = ff.detailsRelay;
    expect(r.version).toBe(1);
    expect(typeof r.coveredThroughEntryId).toBe("string");
    expect(Array.isArray(r.hardConstraints)).toBe(true);
    expect(Array.isArray(r.openFailures)).toBe(true);
    expect(Array.isArray(r.filesModified)).toBe(true);
    expect(r.filesModified).toContain("src/auth.ts");
    expect(r.filesRead).toContain("README.md");
    expect(r.fileLastEntry?.["src/auth.ts"]).toBe(fx.ids.aWrite);
    expect(typeof r.modelUsed).toBe("string");
    expect(r.llmFallback).toBe(true);
    expect(typeof r.createdAt).toBe("number");
    expect(r.openFailures.length).toBeLessThanOrEqual(15);

    // Offset alignment with recall page body.
    const m = new RegExp(`entry=${fx.ids.trFail} offset=(\\d+)`).exec(ff.summary);
    expect(m).not.toBeNull();
    const offset = Number.parseInt(m![1], 10);
    expect(offset).toBe(DEEP_ERROR_OFFSET);
    const res = runRecallHistory({ entry_id: fx.ids.trFail, offset, limit_chars: 4_000 }, { entries: fx.sm.getEntries(), branch });
    const body = extractBody(res.content[0].text);
    expect(body.startsWith(RARE_ERROR_CODE)).toBe(true);
    expect(res.details.offset).toBe(DEEP_ERROR_OFFSET);
    expect(Buffer.byteLength(res.content[0].text, "utf8")).toBeLessThanOrEqual(8_192);
  });

  test("E.4 / B.2：FactFloor 只扫本次覆盖池，绝不把上次 CompactionEntry 之前的已修复旧报错扫回；previousDetails.relay 跨次继承", () => {
    const fx = makeSessionFixture();
    const sm = fx.sm;
    const b1 = sm.getBranch();
    // Compaction #1 covers everything up to u2 (firstKept1 = aWrite), old failure trFail is covered.
    const idxAWrite = b1.findIndex((e) => e.id === fx.ids.aWrite);
    const firstKept1 = b1[idxAWrite].id;
    const cov1 = computeCoveredMessages(b1, makePreparation(b1, firstKept1));

    // Give compaction #1 details.relay two openFailures entries: one that will be fixed AFTER compaction #1, one still unclosed.
    const fakeFixedOldId = "precompoldfail01"; // simulating a pre-compaction failure entry id
    const stillOpenId = "stillopenhist999";
    const prevRelay1 = {
      ...cov1.coveredThroughEntryId ? {} : {},
      version: 1 as const,
      coveredThroughEntryId: fx.ids.u2,
      hardConstraints: [{ entryId: fx.ids.u1, text: "铁律：绝对不能把超时阈值放宽到 10 秒以上" }],
      openFailures: [
        { id: fakeFixedOldId, offset: 20, sig: "ERR_PRE_COMPACT_FIXED_777: old timeout error", totalChars: 8_000, key: "suite:oldfixed.test.ts" },
        { id: stillOpenId, offset: 10, sig: "ERR_STILL_OPEN_888: historical open issue", totalChars: 3_000, key: "suite:never-ran.test.ts" },
      ],
      filesModified: ["src/auth.ts"],
      modelUsed: "zero-llm",
      llmFallback: true,
      createdAt: Date.now(),
    };
    sm.appendCompaction("旧摘要（仅含叙事旧片段）", firstKept1, 50_000, { relay: prevRelay1 }, true);
    // Note: sm.appendCompaction appends at leaf (after fx.ids.last), so branch has raw pre-compaction entries before compaction entry too.
    void idxAWrite;

    // After compaction #1: run new success on oldfixed.test.ts (fixes fakeFixedOldId) and add lots of non-hard code/paste.
    const ts = Date.now() + 50_000;
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-fix-ok", name: "bash", arguments: { command: "bun test src/oldfixed.test.ts" } }],
      api: "openai-completions", provider: "kimi-coding", model: "k3.2-flash",
      usage: zeroUsage(), stopReason: "toolUse", timestamp: ts,
    });
    sm.appendMessage({
      role: "toolResult", toolCallId: "tc-fix-ok", toolName: "bash",
      content: [{ type: "text", text: "5 pass\n0 fail" }], isError: false, timestamp: ts + 1,
    });
    sm.appendMessage({ role: "user", content: "新长粘贴代码：" + "const x = 1;\n".repeat(2_000), timestamp: ts + 2 });
    const tailId = sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "收到。" }], api: "openai-completions", provider: "p", model: "m", usage: zeroUsage(), stopReason: "stop", timestamp: ts + 3 });

    const b2 = sm.getBranch();
    const prep2 = makePreparation(b2, tailId, {
      // Simulate Pi: only newly covered post-compaction messages in messagesToSummarize (NO raw trFail old log).
      messagesToSummarize: b2.filter((e) => e.type === "message" && (e.message.timestamp ?? 0) >= ts - 1_000).map((e) => (e as Extract<SessionEntry, { type: "message" }>).message),
    });
    const cov2 = computeCoveredMessages(b2, prep2);
    expect(cov2.coveredEntries.every((e) => e.id !== fx.ids.trFail)).toBe(true);

    const ff2 = buildFactFloor(cov2.coveredEntries, { relay: prevRelay1 }, null, { coveredThroughEntryId: cov2.coveredThroughEntryId });
    const failureSection = ff2.summary.split("### 报错与失败锚点")[1].split("文件账本：")[0];
    // Raw pre-compaction failure trFail's rare error code must NOT be re-scanned into failure anchors!
    expect(failureSection).not.toContain(RARE_ERROR_CODE);
    // Fixed historical item closed by matching suite success -> not carried back.
    expect(failureSection).not.toContain("ERR_PRE_COMPACT_FIXED_777");
    // Unclosed historical item still carried as condensed <=140 char line with exact marker.
    expect(failureSection).toContain("ERR_STILL_OPEN_888");
    const carriedLine = failureSection.split("\n").find((l) => l.includes("ERR_STILL_OPEN_888"))!;
    expect(carriedLine).toContain("[历史未闭合·可能已解决]");
    expect(Array.from(carriedLine).length).toBeLessThanOrEqual(140);
    expect(carriedLine.length).toBeLessThanOrEqual(140);

    // Hard constraint pool persisted and NOT washed out by long code/paste or recent normal messages.
    expect(ff2.detailsRelay.hardConstraints.some((h) => h.text.includes("绝对不能把超时阈值放宽到 10 秒以上"))).toBe(true);
    expect(ff2.summary).toContain("绝对不能把超时阈值放宽到 10 秒以上");
  });

  test("F.3 钉住池预算 ≤600、常规池 ≤1,800、合计 ≤2,400 est tokens；hardConstraints ≤12 条每条 ≤300 字", () => {
    const entries: SessionEntry[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 30; i++) {
      const text = `第 ${i} 条铁律禁令：禁止修改模块 MOD_${i}，绝对不能放宽参数值 ${i}0 秒`;
      const id = `harduser${i.toString().padStart(6, "0")}`;
      entries.push(makeMsgEntry(id, { role: "user", content: text, timestamp: 1_700_000_000_000 + i * 1000 }, parent));
      parent = id;
    }
    for (let i = 0; i < 60; i++) {
      const id = `reguser${i.toString().padStart(7, "0")}`;
      entries.push(makeMsgEntry(id, { role: "user", content: `普通需求说明 ${i}：` + "普通描述内容".repeat(60), timestamp: 1_700_000_100_000 + i * 1000 }, parent));
      parent = id;
    }
    const ff = buildFactFloor(entries, undefined, "叙事正常", { coveredThroughEntryId: "reguser0000059" });
    expect(ff.detailsRelay.hardConstraints.length).toBeLessThanOrEqual(12);
    for (const h of ff.detailsRelay.hardConstraints) expect(h.text.length).toBeLessThanOrEqual(300);

    const userSection = ff.summary.split("### 用户指令原话锚点")[1].split("### 报错与失败锚点")[0];
    const toks = estimateTokensFromText(userSection);
    expect(toks).toBeLessThanOrEqual(2_400);
    // Earliest 2 hard constraint sources survive.
    expect(userSection).toContain("MOD_0");
    expect(userSection).toContain("MOD_1");
  });

  test("B.3 大日志窗口定位 offset 与原文一致且正则安全", () => {
    // Error ONLY in last 80k tail window (none in first 120k head window): base offset must map back into full string.
    const headFiller = "normal plain line without markers\n".repeat(8_000); // ~272k chars head
    const tailMid = "tail plain filler line\n".repeat(4_000); // ~88k chars; last 80k covers tail end
    const text2 = headFiller + tailMid + "\nERR_DEEP_TAIL_CODE_99: deep error in tail window\n";
    expect(headFiller.length).toBeGreaterThan(120_000);
    const loc = locateFailure(text2)!;
    expect(loc.offset).toBe(text2.lastIndexOf("ERR_DEEP_TAIL_CODE_99"));
    expect(text2.slice(loc.offset, loc.offset + "ERR_DEEP_TAIL_CODE_99".length)).toBe("ERR_DEEP_TAIL_CODE_99");
  });
});

describe("Hybrid-S F.2 预览与本地预算收缩", () => {
  test("codeParam 完整行预览 + 预览省略说明；path/filePath 永不截断；command 600；丢 thinking", () => {
    const fx = makeSessionFixture();
    const entries = fx.sm.getEntries();
    const aWrite = entries.find((e) => e.id === fx.ids.aWrite)!;
    const longPath = "src/" + "very/deep/nested/directory/".repeat(20) + "auth-service-with-a-rather-long-name.ts";
    const codeWithNl = "line0 short\n" + "x".repeat(170) + "\nlineAfterCut = 'unterminated-quote-fragment";
    const msg: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "NEVER_INCLUDE_THINKING" },
        { type: "toolCall", id: "w2", name: "write", arguments: { filePath: longPath, content: codeWithNl, command: "c".repeat(800) } },
      ],
      api: "openai-completions", provider: "p", model: "m", usage: zeroUsage(), stopReason: "toolUse", timestamp: 1,
    };
    const s = serializeHybridS([aWrite, msg]);
    expect(s).not.toContain("NEVER_INCLUDE_THINKING");
    expect(s).toContain(longPath); // filePath NEVER truncated
    expect(s).toContain("预览省略");
    expect(s).not.toContain("unterminated-quote-fragment"); // cut at last newline before 180 chars
    expect(s).not.toContain("c".repeat(700));
    expect(s).toContain("c".repeat(600));
  });

  test("serializeHybridSToBudget 本地确定性收缩到预算内；extractPreviousNarrative 用标签 indexOf 精确抽取", () => {
    const fx = makeSessionFixture();
    const branch = fx.sm.getBranch();
    const cov = computeCoveredMessages(branch, makePreparation(branch, fx.firstKeptId));
    const shrunk = serializeHybridSToBudget(cov.messagesForSummary, (m) => cov.entryIdByMessage.get(m), 5_000);
    expect(shrunk.length).toBeLessThanOrEqual(5_000);
    expect(shrunk).toContain("entry_id=");

    const tagged = `<relay-handoff><modified-files>\nfoo.ts\n</modified-files>\n## 2. 交接叙事\n<relay-narrative>\n【真实叙事正文】目标与原因\n</relay-narrative>\n> 说明</relay-handoff>`;
    expect(extractPreviousNarrative(tagged)).toBe("【真实叙事正文】目标与原因");

    const untagged = `旧摘要纯文本 ${"内容".repeat(1_200)}\n<modified-files>\nsecret/path.ts\n</modified-files>`;
    const fb = extractPreviousNarrative(untagged);
    expect(fb).not.toContain("secret/path.ts");
    expect(fb.length).toBeLessThanOrEqual(1_500);
  });
});

describe("recall_history ", () => {
  test("E.3 / C.1：全中文 30,000 字日志多页跳读，next_offset 串联拼接 100% 相等、每页 ≤8192 字节、footer 完整", () => {
    // Pure Chinese characters (3 UTF-8 bytes each) — worst-case multi-byte alignment.
    const pureChinese = "中文日志内容错误堆栈记录数据测试".repeat(2_200); // 33,000 pure Chinese chars (>30,000)
    const id = "chineselonglog001";
    const entries = [makeMsgEntry(id, {
      role: "toolResult", toolCallId: "zh1", toolName: "bash",
      content: [{ type: "text", text: pureChinese }], isError: true, timestamp: 1,
    })];
    const branch = entries;

    let offset: number | undefined = 0; // explicit offset=0 pages forward from start (not default tail window)
    const bodies: string[] = [];
    let pages = 0;
    let guard = 0;
    while (guard++ < 200) {
      const res = runRecallHistory({ entry_id: id, ...(offset !== undefined ? { offset } : {}), limit_chars: 5_500 }, { entries, branch });
      pages++;
      const text = res.content[0].text;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(8_192);
      expect(text).toContain("---BODY---");
      expect(text).toContain("---END_BODY---"); // footer never cut!
      expect(text).not.toContain("\uFFFD");
      const body = extractBody(text);
      bodies.push(body);

      if (res.details.nextOffset === undefined) break;
      expect(res.details.nextOffset).toBeGreaterThan(res.details.offset ?? 0);
      offset = res.details.nextOffset;
      if (offset >= pureChinese.length) {
        expect(text).toContain("已到末尾");
        break;
      }
      // Footer in text carries exact next_offset matching details on non-final pages.
      const m = /next_offset=(\d+)/.exec(text);
      expect(m).not.toBeNull();
      expect(Number.parseInt(m![1], 10)).toBe(offset);
    }

    expect(pages).toBeGreaterThan(5);
    expect(pages).toBeLessThan(20);
    expect(bodies.join("")).toBe(pureChinese); // 100% lossless, zero missing chars, byte-identical
  });

  test("entry_id ≥6 唯一前缀与歧义保护（6 字符歧义报歧义绝不取第一个；<6 拒绝）", () => {
    const entries = [
      makeMsgEntry("abc12399aaaa1111", { role: "user", content: "first", timestamp: 1 }),
      makeMsgEntry("abc12399bbbb2222", { role: "user", content: "second", timestamp: 2 }),
      makeMsgEntry("zzz99988cccc3333", { role: "user", content: "third", timestamp: 3 }),
    ];
    const short5 = runRecallHistory({ entry_id: "abc12" }, { entries, branch: entries });
    expect(short5.details.ok).toBe(false);
    expect(short5.content[0].text).toContain("6 个字符");

    const ambig6 = runRecallHistory({ entry_id: "ABC123" }, { entries, branch: entries });
    expect(ambig6.details.ok).toBe(false);
    expect(ambig6.content[0].text).toContain("歧义");
    expect(ambig6.content[0].text).toContain("abc12399aaaa1111");
    expect(ambig6.content[0].text).toContain("abc12399bbbb2222");

    const unique6 = runRecallHistory({ entry_id: "ZZZ999" }, { entries, branch: entries });
    expect(unique6.details.ok).toBe(true);
    expect(unique6.details.entryId).toBe("zzz99988cccc3333");
  });

  test("长日志无 offset 默认尾窗偏移 max(0, total-4200) 并含规范提示；entry_id+query ±350 最多 6 处；mode='find' 紧凑", () => {
    const fx = makeSessionFixture();
    const entries = fx.sm.getEntries();
    const branch = fx.sm.getBranch();
    const tr = entries.find((e) => e.id === fx.ids.trFail)!;
    const full = entryPlainText(tr.type === "message" ? tr.message : null, false);

    const tail = runRecallHistory({ entry_id: fx.ids.trFail }, { entries, branch });
    const expectedStart = Math.max(0, full.length - 4_200);
    expect(tail.details.offset).toBe(expectedStart);
    expect(tail.content[0].text).toContain(`默认展示尾部窗口（偏移 ${expectedStart}..${full.length}，总长 ${full.length}），可用 query 或 offset 跳读前部，勿从 0 连续盲翻`);

    // entry_id + query on rare error code: finds best snippet around exact offset.
    const inEntry = runRecallHistory({ entry_id: fx.ids.trFail, query: RARE_ERROR_CODE }, { entries, branch });
    expect(inEntry.details.matchCount).toBeGreaterThanOrEqual(1);
    expect(inEntry.content[0].text).toContain(`offset=${full.indexOf(RARE_ERROR_CODE)}`);
    expect(inEntry.content[0].text).toContain(RARE_ERROR_CODE);
    expect(inEntry.content[0].text).toContain(`total_chars=${full.length}`);
    expect(Buffer.byteLength(inEntry.content[0].text, "utf8")).toBeLessThanOrEqual(8_192);

    const find = runRecallHistory({ query: RARE_ERROR_CODE, mode: "find" }, { entries, branch });
    expect(find.content[0].text).toContain("best_offset=");
    expect(find.content[0].text).not.toContain("±180字符窗口");
    expect(Buffer.byteLength(find.content[0].text, "utf8")).toBeLessThan(2_500);
  });

  test("C.2 搜索预算上限：超过 3,000 条目时提前停止并标 search_truncated: true，不卡死", () => {
    const entries: SessionEntry[] = [];
    for (let i = 0; i < 3_010; i++) {
      entries.push(makeMsgEntry(`e${i.toString().padStart(7, "0")}`, { role: "user", content: "普通消息内容", timestamp: i }));
    }
    const res = runRecallHistory({ query: "普通消息内容" }, { entries, branch: entries });
    expect(res.details.searchTruncated).toBe(true);
    expect(res.content[0].text).toContain("search_truncated: true");
  });

  test("F.5 offset 参数描述与工具 description 开头 Mode 1 纪律对齐", () => {
    const offsetDesc = String((RecallHistoryParamsSchema.properties.offset as { description?: string }).description);
    expect(offsetDesc).toContain("JS UTF-16 字符下标");
    expect(offsetDesc).toContain("未传时短条目从头读、长条目默认给尾部窗口");
    expect(RECALL_HISTORY_DESCRIPTION.startsWith("在长日志中找特定报错码/字段时，首选 `entry_id + query` 在条目内定点搜索（一次返回精确片段与 offset），优于翻页；长日志不要从 offset=0 连续盲翻。查不到证据请如实说明 unknown/未查到，不要编造。")).toBe(true);
  });

  test("分支可达过滤、include_thinking 坐标、UTF-8 工具与恶意输入安全回归", () => {
    const sm = (makeSessionFixture().sm); // fresh independent manager
    const rootId = sm.getBranch()[0].id;
    const alphaId = sm.appendMessage({ role: "user", content: "分支A暗号 ALPHA_ONLY_12345", timestamp: Date.now() + 1 });
    sm.branch(rootId);
    sm.appendMessage({ role: "user", content: "分支B暗号 BETA_ONLY_67890", timestamp: Date.now() + 2 });
    const entries = sm.getEntries();
    const branch = sm.getBranch();

    expect(runRecallHistory({ query: "ALPHA_ONLY_12345" }, { entries, branch }).details.matchCount).toBe(0);
    expect(runRecallHistory({ query: "ALPHA_ONLY_12345", all_branches: true }, { entries, branch }).details.matchCount).toBe(1);

    const thinkMsg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "THINK_ONLY_ZZ_991" }, { type: "text", text: "可见回复" }],
      api: "openai-completions", provider: "p", model: "m", usage: zeroUsage(), stopReason: "stop", timestamp: 1,
    };
    const te = makeMsgEntry("thinkentry123", thinkMsg);
    expect(runRecallHistory({ query: "THINK_ONLY_ZZ_991" }, { entries: [te], branch: [te] }).details.matchCount).toBe(0);
    const on = runRecallHistory({ query: "THINK_ONLY_ZZ_991", include_thinking: true }, { entries: [te], branch: [te] });
    expect(on.details.matchCount).toBe(1);

    // Malicious / ReDoS-style inputs never throw and run fast; pure literal.
    const t0 = performance.now();
    for (const bad of [{ query: "(a+)+$" }, { query: "/(a+)+$/" }, { query: "[" }, { offset: -10, limit_chars: NaN }, null, 123]) {
      const r = runRecallHistory(bad, { entries, branch });
      expect(Buffer.byteLength(r.content[0].text, "utf8")).toBeLessThanOrEqual(8_192);
    }
    expect(performance.now() - t0).toBeLessThan(500);
    expect(utf8Slice("中文abc", 0, 5)).toBe("中");
    expect(fitUtf8Bytes("中".repeat(5_000), 8_192).length).toBeLessThan(8_192);
  });
});

describe("locateFailure 横幅优先级", () => {
  test("具体 AssertionError/错误码行优先于 FAIL 文件横幅", async () => {
    const { locateFailure } = await import("../src/fact-floor.ts");
    const text = "FAIL auth.test.ts\nAssertionError: ERR_TOKEN_REFRESH_5531 expected 9123 got 9000\n" + "info log\n".repeat(100);
    const r = locateFailure(text)!;
    expect(r.sig).toContain("ERR_TOKEN_REFRESH_5531");
    expect(text.slice(r.offset, r.offset + 5)).not.toBe("FAIL");
    expect(r.offset).toBeGreaterThan(0);
  });
});
