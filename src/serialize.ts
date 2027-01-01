import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateTokensFromText } from "./text.ts";

export const NARRATIVE_OPEN_TAG = "<relay-narrative>";
export const NARRATIVE_CLOSE_TAG = "</relay-narrative>";

export interface SerializeBudgets {
  normalHead: number;
  normalTail: number;
  failHead: number;
  failTail: number;
  errLineBudget: number;
  assistantMaxChars: number;
}

export const DEFAULT_HYBRID_BUDGETS: SerializeBudgets = {
  normalHead: 1_000,
  normalTail: 300,
  failHead: 1_500,
  failTail: 2_000,
  errLineBudget: 2_000,
  assistantMaxChars: 8_000,
};

function headTailChars(text: string, head: number, tail: number, midLabel?: string): string {
  if (head + tail >= text.length) return text;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…[中间省略 ${omitted} 字符${midLabel ? `，${midLabel}` : ""}]…\n${text.slice(-tail)}`;
}

const CODE_ARG_KEYS = new Set(["content", "newText", "oldText"]);

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Code parameter full-line preview; path/filePath never truncated; command first 600 chars. */
export function formatToolArg(key: string, value: unknown): string {
  if (key === "command" && typeof value === "string") {
    return value.length > 600 ? `${value.slice(0, 600)}…[command共${value.length}字符]` : value;
  }
  // path / filePath / pattern NEVER truncated (paths are short and crucial).
  if (key === "path" || key === "filePath" || key === "pattern") {
    return typeof value === "string" ? value : safeJson(value);
  }
  if (CODE_ARG_KEYS.has(key) && typeof value === "string") {
    if (value.length <= 180) return value;
    const head = value.slice(0, 180);
    const nl = head.lastIndexOf("\n");
    const cleanHead = nl >= 30 ? head.slice(0, nl) : head;
    return `${cleanHead}\n[…后续代码预览省略，原参数共 ${value.length} 字符，精确参数值须用 recall 查原工具调用…]`;
  }
  if (typeof value === "string") {
    if (value.length > 240) return `${value.slice(0, 160)}\n[…后续参数预览省略，共 ${value.length} 字符]`;
    return value;
  }
  const j = safeJson(value);
  if (j.length > 240) return `${j.slice(0, 160)}\n[…参数预览省略，共 ${j.length} 字符]`;
  return j;
}

export function formatCompactToolCall(name: string, args: unknown): string {
  const obj = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const pairs = Object.entries(obj).map(([k, v]) => `${k}=${formatToolArg(k, v)}`);
  return `${name}(${pairs.join(", ")})`;
}

function userTextOnly(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => !!b && typeof b === "object" && (b as { type?: unknown }).type === "text")
    .map((b) => b.text)
    .filter(Boolean)
    .join("\n");
}

function isToolFailure(msg: { isError?: boolean }, text: string): boolean {
  if (msg.isError === true) return true;
  const tail = text.slice(-800);
  return /(?:Command exited with code [1-9]\d*|exited with code [1-9]\d*|FAILED|Error:|Traceback|AssertionError)/.test(tail) ||
    /(?:ERR_[A-Z0-9_]{2,32})/.test(tail);
}

/** Extract error lines with exact char offsets (offset relative to full original text). */
export function extractErrorLinesWithOffsets(text: string, maxChars = 2_000): string {
  if (!text) return "";
  const out: string[] = [];
  let used = 0;
  let omitted = 0;
  let pos = 0;
  const len = text.length;
  while (pos <= len) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = len;
    const line = text.slice(pos, nl).replace(/\r$/, "");
    const hasStrong =
      /\bERR_[A-Z0-9_]{2,32}\b/.test(line) ||
      /[A-Za-z_][A-Za-z0-9_]{0,50}Error:/.test(line) ||
      line.includes("FAIL") ||
      line.includes("AssertionError") ||
      line.includes("Traceback") ||
      line.includes("exited with code ");
    if (hasStrong) {
      const t = line.trim();
      if (t) {
        const entry = `@${pos}: ${t.slice(0, 180)}`;
        if (used + entry.length + 1 <= maxChars) {
          out.push(entry);
          used += entry.length + 1;
        } else {
          omitted++;
        }
      }
    }
    if (nl >= len) break;
    pos = nl + 1;
  }
  if (out.length === 0) return "(粗筛命中但行内未抓到强错误标记，请看头尾片段并用 recall_history 查)";
  if (omitted > 0) out.push(`…（另有 ${omitted} 行错误特征超预算省略，用 recall_history 查原日志）`);
  return out.join("\n");
}

type SerializableItem =
  | AgentMessage
  | SessionEntry
  | { message: AgentMessage; id?: string; entryId?: string };

function unwrapItem(item: SerializableItem): { message: AgentMessage; entryId?: string } {
  if ("type" in item && (item as SessionEntry).type === "message" && "message" in item) {
    const se = item as Extract<SessionEntry, { type: "message" }>;
    return { message: se.message, entryId: se.id };
  }
  if ("message" in item && item.message && typeof item.message === "object" && "role" in item.message) {
    const w = item as { message: AgentMessage; id?: string; entryId?: string };
    return { message: w.message, entryId: w.entryId ?? w.id };
  }
  return { message: item as AgentMessage };
}

export function serializeHybridS(
  input: readonly SerializableItem[],
  resolveEntryIdOrBudgets?:
    | ((msg: AgentMessage, index: number) => string | undefined)
    | Partial<SerializeBudgets>,
  maybeBudgets?: Partial<SerializeBudgets>,
): string {
  const resolveEntryId = typeof resolveEntryIdOrBudgets === "function" ? resolveEntryIdOrBudgets : undefined;
  const budgets: SerializeBudgets = {
    ...DEFAULT_HYBRID_BUDGETS,
    ...(typeof resolveEntryIdOrBudgets === "object" ? resolveEntryIdOrBudgets : {}),
    ...maybeBudgets,
  };

  const parts: string[] = [];
  input.forEach((item, i) => {
    const { message: msg, entryId: embId } = unwrapItem(item);
    if (!msg || typeof msg !== "object") return;
    const id = resolveEntryId?.(msg, i) ?? embId;
    const idTag = id ? ` entry_id=${id}` : "";

    if (msg.role === "user") {
      const t = userTextOnly(msg.content);
      if (t) parts.push(`[User${idTag}]: ${headTailChars(t, 6_000, 6_000, "recall_history 读全文")}`);
      return;
    }
    if (msg.role === "assistant") {
      if (!Array.isArray(msg.content)) return;
      const texts: string[] = [];
      const calls: string[] = [];
      for (const b of msg.content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string" && b.text) texts.push(b.text);
        else if (b.type === "toolCall") calls.push(formatCompactToolCall(b.name, b.arguments));
      }
      const joined = texts.join("\n");
      if (joined) parts.push(`[Assistant${idTag}]: ${headTailChars(joined, Math.floor(budgets.assistantMaxChars * 0.7), budgets.assistantMaxChars - Math.floor(budgets.assistantMaxChars * 0.7), "文本预算收缩")}`);
      if (calls.length) parts.push(`[Assistant tool calls${idTag}]: ${calls.join("; ")}`);
      return;
    }
    if (msg.role === "toolResult") {
      const content = (msg as { content?: unknown }).content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content
          .filter((b): b is { type: "text"; text: string } => !!b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n");
      }
      if (!text && !msg.isError) return;
      const toolName = msg.toolName || "tool";
      if (isToolFailure(msg, text)) {
        parts.push(
          `[Tool result FAILED ${toolName}${idTag} isError=${String(msg.isError === true)}]:\n${headTailChars(text, budgets.failHead, budgets.failTail, `entry_id=${id ?? "未知"}`)}\n--- 关键错误行（@charOffset: 行内容） ---\n${extractErrorLinesWithOffsets(text, budgets.errLineBudget)}\n[尾带 entry_id=${id ?? "未知"}；用 recall_history(entry_id="${id ?? ""}", offset=...) 跳读]`,
        );
      } else {
        parts.push(`[Tool result ${toolName}${idTag}]:\n${headTailChars(text, budgets.normalHead, budgets.normalTail, `entry_id=${id ?? "未知"}`)}\n[尾带 entry_id=${id ?? "未知"}]`);
      }
      return;
    }
  });

  return parts.join("\n\n");
}

/** Deterministic local budget shrink: re-serialize with tighter budgets until <= maxChars. Only 1 LLM request afterwards. */
export function serializeHybridSToBudget(
  input: readonly SerializableItem[],
  resolveEntryId: ((msg: AgentMessage, index: number) => string | undefined) | undefined,
  maxChars: number,
): string {
  const limit = Math.max(1_000, maxChars);
  const steps: Partial<SerializeBudgets>[] = [
    DEFAULT_HYBRID_BUDGETS,
    { normalHead: 300, normalTail: 200, failHead: 1_200, failTail: 1_500, errLineBudget: 1_500, assistantMaxChars: 2_000 },
    { normalHead: 200, normalTail: 120, failHead: 800, failTail: 900, errLineBudget: 900, assistantMaxChars: 1_000 },
    { normalHead: 100, normalTail: 80, failHead: 500, failTail: 500, errLineBudget: 500, assistantMaxChars: 500 },
  ];
  for (const step of steps) {
    const s = serializeHybridS(input, resolveEntryId, step);
    if (s.length <= limit) return s;
  }
  const last = serializeHybridS(input, resolveEntryId, steps[steps.length - 1]);
  if (last.length <= limit) return last;
  // Last-resort hard char clamp with explicit local-shrink marker.
  const marker = `\n[…本地摘要输入预算收缩省略，完整细节请用 recall_history 查原记录…]`;
  return last.slice(0, Math.max(0, limit - marker.length)) + marker;
}

export interface CoveredComputation {
  coveredEntries: SessionEntry[];
  coveredThroughEntryId: string;
  messagesForSummary: AgentMessage[];
  entryIdByMessage: Map<AgentMessage, string>;
}

function messageSig(msg: AgentMessage): string {
  const tcId = (msg as { toolCallId?: unknown }).toolCallId;
  const content = "content" in msg ? (msg as { content?: unknown }).content : undefined;
  const len = typeof content === "string" ? content.length : Array.isArray(content) ? content.length : 0;
  return `${msg.role}|${msg.timestamp}|${typeof tcId === "string" ? tcId : ""}|${len}`;
}

/** Index right after the lower boundary of the currently compactable region (never scan pre-previous-compaction history blindly). */
export function compactionBoundaryStartIndex(branch: readonly SessionEntry[]): number {
  // In buildContextEntries(), raw context kept after last compaction starts at its firstKeptEntryId (which can lie before compaction's raw position).
  let lastCompIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") {
      lastCompIdx = i;
      break;
    }
  }
  if (lastCompIdx < 0) return 0;
  const comp = branch[lastCompIdx];
  if (comp.type === "compaction" && comp.firstKeptEntryId) {
    const fk = branch.findIndex((e) => e.id === comp.firstKeptEntryId);
    if (fk >= 0) return Math.min(fk, lastCompIdx);
  }
  return lastCompIdx;
}

/**
 * Covered raw message entries come ONLY from preparation.messagesToSummarize ∪ preparation.turnPrefixMessages
 * (matched by object reference first, then role+timestamp+toolCallId signature), never pre-compaction old errors.
 */
export function computeCoveredMessages(
  branchEntries: readonly SessionEntry[],
  preparation: Pick<
    SessionBeforeCompactEvent["preparation"],
    "firstKeptEntryId" | "messagesToSummarize" | "turnPrefixMessages" | "isSplitTurn"
  >,
): CoveredComputation {
  const firstKeptIdxRaw = branchEntries.findIndex((e) => e.id === preparation.firstKeptEntryId);
  const cutIdx = firstKeptIdxRaw >= 0 ? firstKeptIdxRaw : branchEntries.length;
  const lowerBound = compactionBoundaryStartIndex(branchEntries);

  const poolRaw = [...preparation.messagesToSummarize, ...(preparation.turnPrefixMessages ?? [])];
  const poolRefs = new Set<AgentMessage>();
  for (const m of poolRaw) if (m && typeof m === "object") poolRefs.add(m);

  // Pass 1: object-reference matching (primary path).
  const matchedRaw: Array<{ entry: Extract<SessionEntry, { type: "message" }>; index: number }> = [];
  const matchedRefToEntry = new Map<AgentMessage, Extract<SessionEntry, { type: "message" }>>();
  for (let i = lowerBound; i < cutIdx; i++) {
    const e = branchEntries[i];
    if (e.type !== "message") continue;
    if (poolRefs.has(e.message)) {
      matchedRaw.push({ entry: e as Extract<SessionEntry, { type: "message" }>, index: i });
      if (!matchedRefToEntry.has(e.message)) matchedRefToEntry.set(e.message, e as Extract<SessionEntry, { type: "message" }>);
    }
  }

  // Pass 2: signature fallback for context_edit-cloned messages (still bounded to lowerBound..cutIdx).
  const sigQueues = new Map<string, Array<Extract<SessionEntry, { type: "message" }>>>();
  for (let i = lowerBound; i < cutIdx; i++) {
    const e = branchEntries[i];
    if (e.type !== "message") continue;
    const me = e as Extract<SessionEntry, { type: "message" }>;
    const s = messageSig(me.message);
    const arr = sigQueues.get(s) ?? [];
    arr.push(me);
    sigQueues.set(s, arr);
  }

  const dedupPool: Array<{ msg: AgentMessage; pos: number; order: number; entry?: Extract<SessionEntry, { type: "message" }> }> = [];
  const seenPoolRef = new Set<AgentMessage>();
  const seenPoolSig = new Set<string>();
  const usedRawEntries = new Set<Extract<SessionEntry, { type: "message" }>>();

  poolRaw.forEach((m, idx) => {
    if (!m || typeof m !== "object") return;
    if (seenPoolRef.has(m)) return;
    seenPoolRef.add(m);
    const s = messageSig(m);
    if (seenPoolSig.has(s)) return;
    seenPoolSig.add(s);

    const directEntry = matchedRefToEntry.get(m);
    if (directEntry) {
      usedRawEntries.add(directEntry);
      dedupPool.push({ msg: m, pos: branchIndexOf(branchEntries, directEntry.id), order: idx, entry: directEntry });
      return;
    }
    const candidates = sigQueues.get(s);
    const cand = candidates?.find((c) => !usedRawEntries.has(c));
    if (cand) {
      usedRawEntries.add(cand);
      dedupPool.push({ msg: m, pos: branchIndexOf(branchEntries, cand.id), order: idx, entry: cand });
    } else {
      // Clone not present in branch slice (edge synthetic test): keep in LLM messages with no raw entry match.
      dedupPool.push({ msg: m, pos: cutIdx + idx, order: idx });
    }
  });

  dedupPool.sort((a, b) => (a.pos !== b.pos ? a.pos - b.pos : a.order - b.order));
  const messagesForSummary = dedupPool.map((d) => d.msg);

  const coveredEntries = dedupPool
    .filter((d): d is typeof d & { entry: Extract<SessionEntry, { type: "message" }> } => !!d.entry)
    .map((d) => d.entry as SessionEntry);

  // Fallback per only when reference/signature matching produced nothing and pool is empty:
  if (coveredEntries.length === 0 && dedupPool.length === 0) {
    const fb = branchEntries.slice(lowerBound, cutIdx).filter((e) => e.type === "message") as SessionEntry[];
    const lastFb = fb[fb.length - 1];
    return {
      coveredEntries: fb,
      coveredThroughEntryId: lastFb?.id ?? preparation.firstKeptEntryId,
      messagesForSummary,
      entryIdByMessage: new Map(),
    };
  }

  const lastCovered = coveredEntries[coveredEntries.length - 1] as Extract<SessionEntry, { type: "message" }> | undefined;
  const entryIdByMessage = new Map<AgentMessage, string>();
  for (const d of dedupPool) {
    if (d.entry) entryIdByMessage.set(d.msg, d.entry.id);
  }

  return {
    coveredEntries,
    coveredThroughEntryId: lastCovered?.id ?? preparation.firstKeptEntryId,
    messagesForSummary,
    entryIdByMessage,
  };
}

function branchIndexOf(branch: readonly SessionEntry[], id: string): number {
  const i = branch.findIndex((e) => e.id === id);
  return i >= 0 ? i : 0;
}

/** Narrative extraction using indexOf / lastIndexOf only (no multiline regex). */
export function extractPreviousNarrative(previousSummary: string | undefined | null, maxChars = 3_000): string {
  if (!previousSummary || typeof previousSummary !== "string") return "";
  const openIdx = previousSummary.indexOf(NARRATIVE_OPEN_TAG);
  if (openIdx >= 0) {
    const start = openIdx + NARRATIVE_OPEN_TAG.length;
    const closeIdx = previousSummary.lastIndexOf(NARRATIVE_CLOSE_TAG);
    if (closeIdx > start) {
      const inner = previousSummary.slice(start, closeIdx).trim();
      if (inner && !inner.startsWith("（本次未调用 LLM")) return inner.slice(0, maxChars);
      if (inner.startsWith("（本次未调用 LLM")) return "";
    }
  }
  // Fallback: strip <modified-files> and everything after it (also <read-files>), cap 1,500 chars.
  let end = previousSummary.length;
  for (const marker of ["<modified-files>", "<read-files>", "</relay-handoff>"]) {
    const i = previousSummary.indexOf(marker);
    if (i >= 0 && i < end) end = i;
  }
  return previousSummary.slice(0, end).trim().slice(0, Math.min(maxChars, 1_500));
}
