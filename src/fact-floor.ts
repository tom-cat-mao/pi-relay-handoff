import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractFusedCommand } from "./commands.ts";
import { stripReconcilePrefix } from "./lifecycle.ts";
import {
  isReceiptCandidate,
  parseReceiptInfo,
  readVerifiedArchive,
  resolveArchiveObjectsRoot,
  resolveArchivePath,
  type ReceiptInfo,
} from "./solpi-receipt.ts";
import { clampChars, entryPlainText, estimateTokensFromText } from "./text.ts";
import { NARRATIVE_CLOSE_TAG, NARRATIVE_OPEN_TAG, computeCoveredMessages } from "./serialize.ts";

export interface RelayOpenFailureItem {
  id: string;
  offset: number;
  sig: string;
  totalChars: number;
  key?: string;
  source?: "session" | "reducer-archive" | "receipt_only";
  byteOffset?: number;
  sha256?: string;
  archiveLine?: number;
  totalBytes?: number;
}

/** RelayDetails shape persisted under compaction.details.relay. */
export interface RelayDetails {
  version: 1;
  coveredThroughEntryId: string;
  hardConstraints: Array<{ entryId: string; text: string }>;
  openFailures: RelayOpenFailureItem[];
  filesModified: string[];
  filesRead?: string[];
  fileLastEntry?: Record<string, string>;
  modelUsed: string;
  llmFallback: boolean;
  createdAt: number;
  userAnchorCount?: number;
  planSnapshot?: string;
}

export interface FactFloorResult {
  summary: string;
  readFiles: string[];
  modifiedFiles: string[];
  detailsRelay: RelayDetails;
}

export interface FactFloorOptions {
  coveredThroughEntryId?: string;
  modelId?: string;
  llmFallback?: boolean;
  interactiveTexts?: Iterable<string>;
  excludeUserTexts?: Iterable<string>;
  createdAt?: number;
  sessionDir?: string;
  sessionId?: string;
  branchEntries?: readonly SessionEntry[];
}

const HARD_PRIMARY_RE = /禁止|绝对不能|绝不|不许|不能动|必须保持|以[^\n]{0,40}为准|作废|铁律|不要改/;
const HARD_SECONDARY_RE = /不要|别|严禁|必须|务必|只能|保持|always|never|must not|do not/i;
const NUMERIC_CONSTRAINT_RE = /\d+(?:\.\d+)?\s*(?:秒|ms|毫秒|分钟|端口|port|大小|MB|GB|KB|%)/i;

const MODIFY_TOOLS = new Set(["write", "edit", "multiEdit", "multi_edit"]);

export function isHardConstraintText(text: string): boolean {
  if (!text) return false;
  return HARD_PRIMARY_RE.test(text) || HARD_SECONDARY_RE.test(text) || NUMERIC_CONSTRAINT_RE.test(text);
}

function fnvHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function normText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function toDetailsHardText(text: string): string {
  const clean = normText(text);
  if (clean.length <= 300) return clean;
  return `${clean.slice(0, 210)}…${clean.slice(-70)}`; // <= 281 chars <= 300
}

export function extractCommandKey(command: string): string | undefined {
  const cmd = command.trim();
  if (!cmd) return undefined;
  const fileMatch = /([\w./~-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w./~-]*(?:test_[\w./~-]+|[\w./~-]+_test)\.(?:py|go|rs))/i.exec(cmd);
  if (fileMatch) {
    const base = fileMatch[1].split("/").pop() ?? fileMatch[1];
    return `suite:${base}`;
  }
  const tokens = cmd.split(/\s+/).slice(0, 2);
  if ((tokens[0] === "npm" || tokens[0] === "pnpm") && tokens[1] === "run") {
    const third = cmd.split(/\s+/)[2];
    return third ? `cmd:${tokens[0]} ${third}` : `cmd:${tokens[0]}`;
  }
  return `cmd:${tokens.join(" ")}`;
}

const STRONG_RE = /\bERR_[A-Z0-9_]{2,32}\b|[A-Za-z_][A-Za-z0-9_]{0,50}Error:|(?<![A-Za-z0-9_])Error:/;
const STRONG_FIXED_STRINGS = ["FAIL", "AssertionError", "Traceback", "exited with code "] as const;
const COARSE_FAIL_RE = /(?:exited with code [1-9]|FAILED|Error:)/;

function firstStrongOffsetInWindow(win: string, baseOffset: number): number {
  let best = -1;
  const m = STRONG_RE.exec(win);
  if (m) best = baseOffset + m.index;
  for (const needle of STRONG_FIXED_STRINGS) {
    const idx = win.indexOf(needle);
    if (idx >= 0) {
      const abs = baseOffset + idx;
      if (best < 0 || abs < best) best = abs;
    }
  }
  return best;
}

function scoreFailureLine(line: string): number {
  let score = 1;
  if (/\bERR_[A-Z0-9_]{2,32}\b/.test(line) || /(?:code|Code)\s*[=:]\s*[A-Za-z0-9_]{2,}/.test(line)) score += 30;
  if (STRONG_RE.test(line) || /AssertionError|Traceback|panic/i.test(line)) score += 20;
  if (line.includes(":") || line.length >= 30) score += 5;
  if (/^\s*(?:FAIL|FAILED)\s+\S+\s*$/i.test(line)) score -= 20; // bare suite banner like "FAIL auth.test.ts"
  if (/^\s*(?:FAIL|FAILED)\s+\S+\.(?:ts|js|tsx|jsx|py|go|rs)\s*$/i.test(line)) score -= 10;
  return score;
}

/** Scan at most head 120,000 + tail 80,000 chars while preserving exact full-string offsets. */
export function locateFailure(text: string): { offset: number; sig: string } | null {
  const total = text.length;
  const headLen = Math.min(120_000, total);
  const headWin = text.slice(0, headLen);
  const tailBase = total > 120_000 ? Math.max(0, total - 80_000) : 0;
  const tailWin = tailBase > 0 ? text.slice(tailBase) : "";

  type Candidate = { lineStart: number; lineEnd: number; score: number };
  const candidates: Candidate[] = [];
  const collect = (win: string, base: number) => {
    if (!win) return;
    let pos = 0;
    while (pos <= win.length) {
      const nl = win.indexOf("\n", pos);
      const end = nl < 0 ? win.length : nl;
      const line = win.slice(pos, end);
      if (line.trim() && firstStrongOffsetInWindow(line, 0) >= 0) {
        candidates.push({ lineStart: base + pos, lineEnd: base + end, score: scoreFailureLine(line) });
      }
      if (nl < 0) break;
      pos = nl + 1;
    }
  };
  collect(headWin, 0);
  collect(tailWin, tailBase);

  let chosen: Candidate | undefined;
  for (const c of candidates) {
    if (!chosen || c.score > chosen.score || (c.score === chosen.score && c.lineStart < chosen.lineStart)) chosen = c;
  }

  let offset = firstStrongOffsetInWindow(headWin, 0);
  if (offset < 0 && tailWin) offset = firstStrongOffsetInWindow(tailWin, tailBase);
  if (chosen) {
    const local = firstStrongOffsetInWindow(text.slice(chosen.lineStart, chosen.lineEnd), chosen.lineStart);
    offset = local >= 0 ? local : chosen.lineStart;
  }
  if (offset < 0) offset = 0;

  const lineStart = chosen ? chosen.lineStart : (text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1);
  const lineEnd = chosen ? chosen.lineEnd : (() => { const nl = text.indexOf("\n", offset); return nl < 0 ? total : nl; })();
  const rawLine = normText(text.slice(lineStart, Math.min(lineEnd, lineStart + 160)));
  const sig = clampChars(rawLine || text.slice(offset, offset + 120) || "(空错误输出)", 120);
  return { offset, sig };
}

export interface FailureAnchorInfo extends RelayOpenFailureItem {
  exitOrErr: string;
  seq: number;
  repeat: number;
}

function oneLineSig(text: string, maxChars = 140): string {
  const clean = normText(text);
  if (clean.length <= maxChars) return clean || "(空错误签名)";
  return `${clean.slice(0, maxChars - 1)}…`;
}

function pickBestReceiptQuote(info: ReceiptInfo): ReceiptInfo["quotes"][number] | undefined {
  const qs = info.quotes;
  if (!qs.length) return undefined;
  const byKind = qs.find((q) => q.kind !== undefined && /fatal|failure|error/i.test(q.kind));
  if (byKind) return byKind;
  const bySignal = qs.find((q) => /Error:|FAIL|exit|(?:ERR_)?\d{3,}/i.test(q.text));
  if (bySignal) return bySignal;
  const notAllOk = qs.find((q) => q.text.trim().toLowerCase() !== "all looks fine");
  return notAllOk ?? qs[0];
}

function buildReceiptFailureAnchor(
  entryId: string,
  msg: { role?: string; toolName?: string; isError?: boolean; details?: unknown; toolCallId?: string },
  full: string,
  key: string | undefined,
  seq: number,
  archiveContext?: { sessionDir?: string; sessionId?: string },
): FailureAnchorInfo | null {
  const info = parseReceiptInfo(full, msg.details);
  if (!(msg.isError === true || info?.status === "failure")) return null;

  const best = info ? pickBestReceiptQuote(info) : undefined;
  const statusPrefix = info?.status === "failure" || msg.isError === true ? "status=fail " : "";
  const baseSig = info
    ? `${statusPrefix}${best ? normText(best.text) : "(回执无可用 evidence 片段)"}`
    : "回执 source_sha256 缺失或与 details 不一致，归档不可校验";

  const base = {
    id: entryId,
    exitOrErr: "err",
    ...(key ? { key } : {}),
    seq,
    repeat: 1,
  };

  if (!info) {
    return { ...base, offset: 0, sig: oneLineSig(baseSig), totalChars: full.length, source: "receipt_only" };
  }

  const sessionDir = archiveContext?.sessionDir;
  const sessionId = archiveContext?.sessionId;
  const absPath = sessionDir && sessionId ? resolveArchivePath(sessionDir, sessionId, info.sourceSha256) : null;
  const rootDir = sessionDir && sessionId ? resolveArchiveObjectsRoot(sessionDir, sessionId) : null;
  if (absPath && rootDir) {
    const res = readVerifiedArchive(absPath, rootDir, info.sourceSha256, info.sourceBytes);
    if (res.ok) {
      const body = res.text;
      const quoteText = best?.text ?? "";
      const idx = quoteText ? body.indexOf(quoteText) : -1;
      const byteOffset = idx >= 0 ? Buffer.byteLength(body.slice(0, idx), "utf8") : 0;
      const sigPrefix = idx < 0 ? "[回执估算位置·原文未精确命中该句] " : "";
      return {
        ...base,
        offset: 0,
        sig: oneLineSig(sigPrefix + baseSig, 140),
        totalChars: body.length,
        totalBytes: Buffer.byteLength(body, "utf8"),
        source: "reducer-archive",
        byteOffset,
        sha256: info.sourceSha256,
        ...(best?.line !== undefined ? { archiveLine: best.line } : {}),
      };
    }
  }

  return {
    ...base,
    offset: 0,
    sig: oneLineSig(baseSig, 140),
    totalChars: full.length,
    source: "receipt_only",
    sha256: info.sourceSha256,
  };
}

export function buildFailureAnchor(
  entryId: string,
  msg: { role?: string; toolName?: string; isError?: boolean; details?: unknown },
  toolCallById?: Map<string, { name: string; args: Record<string, unknown> }>,
  seq = 0,
  archiveContext?: { sessionDir?: string; sessionId?: string },
): FailureAnchorInfo | null {
  const full = entryPlainText(msg, false);
  const toolCallId = (msg as { toolCallId?: string }).toolCallId;
  const call = toolCallId && toolCallById ? toolCallById.get(toolCallId) : undefined;
  const command = call ? extractFusedCommand(call.name, call.args) : undefined;
  const key = command ? extractCommandKey(command) : undefined;

  if (isReceiptCandidate(full)) {
    return buildReceiptFailureAnchor(
      entryId,
      msg as { role?: string; toolName?: string; isError?: boolean; details?: unknown; toolCallId?: string },
      full,
      key,
      seq,
      archiveContext,
    );
  }

  const head = full.slice(0, 120_000);
  const tail = full.length > 120_000 ? full.slice(-80_000) : full.slice(0, Math.min(full.length, 120_000));
  const tailEnd = full.slice(-800);
  // coarse pre-filter before strong marker scan.
  if (!(msg.isError === true || COARSE_FAIL_RE.test(head) || COARSE_FAIL_RE.test(tail) || /exited with code [1-9]\d*/.test(tailEnd))) {
    return null;
  }

  const located = locateFailure(full)!;
  let exitCode: number | undefined;
  const last2k = full.slice(-2_000);
  const re = /Command exited with code (\d+)/g;
  for (const m of last2k.matchAll(re)) exitCode = Number.parseInt(m[1], 10);
  const exitOrErr = exitCode !== undefined && exitCode !== 0 ? `exit=${exitCode}` : "err";

  return {
    id: entryId,
    offset: located.offset,
    sig: located.sig,
    totalChars: full.length,
    exitOrErr,
    ...(key ? { key } : {}),
    seq,
    repeat: 1,
  };
}

function formatFailureLine(a: FailureAnchorInfo): string {
  const rep = a.repeat > 1 ? ` (重复 ${a.repeat} 次)` : "";
  if (a.source === "reducer-archive") {
    const bo = a.byteOffset ?? 0;
    return `- [entry=${a.id} byte_offset=${bo}] ${a.sig}${rep}（SoL-Pi 回执原文归档，${a.totalBytes ?? 0} 字节；读原文用 recall_history(entry_id="${a.id}", raw_archive=true, byte_offset=${bo})）`;
  }
  if (a.source === "receipt_only") {
    return `- [entry=${a.id}] （SoL-Pi 回执；归档原文缺失或校验未过）${a.sig}${rep}；会话内回执可用 recall_history(entry_id="${a.id}") 查看`;
  }
  return `- [entry=${a.id} offset=${a.offset} ${a.exitOrErr}] ${a.sig}${rep}（原文总长 ${a.totalChars} 字符；recall_history(entry_id="${a.id}", offset=${a.offset}, limit_chars=4000) 直达）`;
}

function formatPlanSteps(steps: readonly unknown[]): string {
  const lines: string[] = [];
  for (const s of steps.slice(-30)) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const obj = s as Record<string, unknown>;
    const id = typeof obj.id === "string" ? normText(obj.id).slice(0, 64) : "";
    if (!id) continue;
    const status = typeof obj.status === "string" ? normText(obj.status).slice(0, 32) : "unknown";
    const rawTitle = typeof obj.goal === "string" && obj.goal.trim()
      ? obj.goal
      : typeof obj.title === "string"
        ? obj.title
        : "";
    const title = normText(rawTitle);
    const shortTitle = title.length > 80 ? `${title.slice(0, 79)}…` : title;
    lines.push(`- [${status}] ${id}${shortTitle ? `: ${shortTitle}` : ""}`);
  }
  while (lines.length > 1 && lines.join("\n").length > 1_500) lines.shift();
  let joined = lines.join("\n");
  if (joined.length > 1_500) joined = `${joined.slice(0, 1_499)}…`;
  return joined;
}

function isClosedBySuccess(
  key: string | undefined,
  laterSuccesses: Array<{ key?: string; command: string }>,
): boolean {
  if (!key) return false;
  for (const s of laterSuccesses) {
    if (key.startsWith("suite:")) {
      const base = key.slice("suite:".length);
      if (s.key === key || s.command.includes(base)) return true;
    } else if (key.startsWith("cmd:")) {
      if (s.key === key) return true;
    }
  }
  return false;
}

function unwrapPrevRelay(previousDetails: unknown): Record<string, unknown> {
  if (!previousDetails || typeof previousDetails !== "object") return {};
  const outer = previousDetails as Record<string, unknown>;
  if (outer.relay && typeof outer.relay === "object" && !Array.isArray(outer.relay)) {
    return outer.relay as Record<string, unknown>;
  }
  return outer;
}

/**
 * Pure mechanical FactFloor on raw covered entries (caller passes coveredEntries strictly from
 * messagesToSummarize ∪ turnPrefixMessages via computeCoveredMessages). Never rewrites previousSummary.
 */
export function buildFactFloor(
  entries: readonly (SessionEntry | AgentMessage)[],
  previousDetails?: unknown,
  narrative?: string | null,
  options: FactFloorOptions = {},
): FactFloorResult {
  const normalized: Array<{ id: string; message: AgentMessage; index: number }> = [];
  let idx = 0;
  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    if ("type" in item && (item as SessionEntry).type === "message" && "message" in item) {
      const se = item as Extract<SessionEntry, { type: "message" }>;
      normalized.push({ id: se.id, message: se.message, index: idx++ });
    } else if ("role" in item) {
      normalized.push({ id: `msg-${idx}`, message: item as AgentMessage, index: idx++ });
    }
  }

  const prevRelay = unwrapPrevRelay(previousDetails);
  const lastItem = normalized[normalized.length - 1];
  const coveredThroughEntryId = options.coveredThroughEntryId ?? lastItem?.id ?? "unknown";

  // Tool call index & command successes inside THIS covered range only.
  const toolCallById = new Map<string, { name: string; args: Record<string, unknown> }>();
  const successes: Array<{ key?: string; command: string }> = [];
  const userExclude = new Set<string>();
  for (const t of options.excludeUserTexts ?? []) {
    if (typeof t === "string" && t.trim()) userExclude.add(t.trim());
  }

  for (const it of normalized) {
    const msg = it.message;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b && typeof b === "object" && b.type === "toolCall") {
          toolCallById.set(b.id, { name: b.name, args: (b.arguments ?? {}) as Record<string, unknown> });
        }
      }
    }
  }

  // ---------------- Two user pools ----------------
  interface UserItem {
    id: string;
    text: string;
    hash: string;
  }
  const rawUsers: UserItem[] = [];
  let lastText: string | null = null;
  for (const it of normalized) {
    if (it.message.role !== "user") continue; // custom_message / role custom excluded automatically
    const raw = entryPlainText(it.message, false);
    const cleaned = stripReconcilePrefix(raw);
    if (!cleaned) continue;
    if (userExclude.has(cleaned) || userExclude.has(raw.trim())) continue;
    if (cleaned === lastText) continue; // consecutive exact dedup
    lastText = cleaned;
    rawUsers.push({ id: it.id, text: cleaned, hash: fnvHash(normText(cleaned).toLowerCase()) });
  }

  const hardPoolMap = new Map<string, { entryId: string; text: string }>();
  // Seed from previousDetails.relay.hardConstraints (cross-compaction persistence, dedup by normalized text hash).
  const prevHardRaw = Array.isArray(prevRelay.hardConstraints) ? prevRelay.hardConstraints : [];
  for (const h of prevHardRaw) {
    const entryId = typeof h === "string" ? "prev" : (h && typeof h === "object" && typeof (h as { entryId?: unknown }).entryId === "string" ? (h as { entryId: string }).entryId : "prev");
    const text = typeof h === "string" ? h : (h && typeof h === "object" && typeof (h as { text?: unknown }).text === "string" ? (h as { text: string }).text : "");
    if (!text.trim()) continue;
    const k = fnvHash(normText(text).toLowerCase());
    if (!hardPoolMap.has(k)) hardPoolMap.set(k, { entryId, text: text.trim() });
  }

  const hardIds = new Set<string>();
  const currentHardNew: UserItem[] = [];
  for (const u of rawUsers) {
    if (isHardConstraintText(u.text)) {
      hardIds.add(u.id);
      currentHardNew.push(u);
      if (!hardPoolMap.has(u.hash)) hardPoolMap.set(u.hash, { entryId: u.id, text: u.text });
    }
  }

  // Build merged hard array capped at 12 for details (keep earliest 2 sources + latest 10).
  let mergedHard = [...hardPoolMap.values()];
  if (mergedHard.length > 12) {
    mergedHard = [...mergedHard.slice(0, 2), ...mergedHard.slice(-10)];
  }
  const detailsHard = mergedHard.map((h) => ({
    entryId: h.entryId,
    text: toDetailsHardText(h.text),
  }));

  // Hard pool prompt rendering (<=600 est tokens -> char budget 2,000 with omission reserve).
  const renderHardItem = (h: { entryId: string; text: string }): string => {
    const clean = normText(h.text);
    const body = clean.length > 400 ? `${clean.slice(0, 300)}…${clean.slice(-80)}` : clean;
    return `- ${body} [entry=${h.entryId || "历史"}]`;
  };

  const hardBudgetChars = 2_050; // 2050/3.5 ~= 586 tokens
  let hardPromptLines: string[] = [];
  const fullHardLines = detailsHard.map(renderHardItem);
  if (fullHardLines.join("\n").length + 40 <= hardBudgetChars) {
    hardPromptLines = fullHardLines;
  } else {
    const keep = new Set<number>();
    if (detailsHard.length > 0) keep.add(0); // earliest source 1
    if (detailsHard.length > 1) keep.add(1); // earliest source 2 guaranteed
    let used = [...keep].map((i) => renderHardItem({ ...detailsHard[i], text: toDetailsHardText(detailsHard[i].text).slice(0, 260) }).length).reduce((a, b) => a + b + 1, 120);
    // Render first two compactly to guarantee earliest 2 sources.
    const compactFirst = detailsHard.slice(0, Math.min(2, detailsHard.length)).map((h) => {
      const t = normText(h.text);
      return `- ${t.slice(0, 260)} [entry=${h.entryId || "历史"}]`;
    });
    const picked: string[] = [];
    const restCandidates: string[] = [];
    for (let i = 0; i < fullHardLines.length; i++) {
      if (i < compactFirst.length) picked.push(compactFirst[i]);
      else restCandidates.push(fullHardLines[i]);
    }
    used = picked.reduce((a, l) => a + l.length + 1, 120);
    for (const l of restCandidates) {
      if (used + l.length + 1 <= hardBudgetChars) {
        picked.push(l);
        used += l.length + 1;
      }
    }
    const omitted = fullHardLines.length - keep.size - (restCandidates.length - (picked.length - Math.min(2, detailsHard.length)));
    hardPromptLines = [...picked];
    if (omitted > 0) hardPromptLines.push(`…（钉住池另有 ${omitted} 条因预算省略，已存于交接元数据，recall_history 可查）`);
  }

  // Regular user pool: exclude ids/text already in hard pool, dedup consecutive, budget <=1,800 est tokens.
  const hardTextHashes = new Set(currentHardNew.map((u) => u.hash));
  const hardIdSet = new Set(hardIds);
  const regularPool: UserItem[] = [];
  for (const u of rawUsers) {
    if (hardIdSet.has(u.id) || hardTextHashes.has(u.hash)) continue;
    regularPool.push(u);
  }

  const regBudgetChars = 6_100; // 2050 + 6100 = 8150 chars < 8400 (2400 est tokens)
  const renderRegLine = (u: UserItem): string => {
    const body = u.text.length > 2_400
      ? `${u.text.slice(0, 1_600)}\n…[中段省略，recall_history(entry_id="${u.id}") 读原文]…\n${u.text.slice(-600)}`
      : u.text;
    return `- ${body} [entry=${u.id}]`;
  };

  let regPromptLines: string[] = [];
  const allRegLines = regularPool.map(renderRegLine);
  const regTotalChars = allRegLines.reduce((a, l) => a + l.length + 1, 0);
  if (regTotalChars <= regBudgetChars) {
    regPromptLines = allRegLines;
  } else {
    const keep = new Set<number>();
    if (allRegLines.length > 0) keep.add(0); // first initial goal always kept
    let used = (allRegLines[0]?.length ?? 0) + 140;
    for (let i = allRegLines.length - 1; i >= 1; i--) {
      if (used + allRegLines[i].length + 1 <= regBudgetChars) {
        keep.add(i);
        used += allRegLines[i].length + 1;
      }
    }
    const omittedCount = allRegLines.length - keep.size;
    const sampleIds = allRegLines.map((l, i) => ({ l, i })).filter(({ i }) => !keep.has(i)).slice(0, 4).map(({ l }) => /\[entry=([^\]]+)\]/.exec(l)?.[1] ?? "").filter(Boolean);
    const omLine = `…（常规池中间省略 ${omittedCount} 条用户话，保留项未改写；可 recall_history 查 entry_id：${sampleIds.join(", ")}）`;
    regPromptLines = [];
    let inserted = false;
    for (let i = 0; i < allRegLines.length; i++) {
      if (keep.has(i)) regPromptLines.push(allRegLines[i]);
      else if (!inserted) {
        regPromptLines.push(omLine);
        inserted = true;
      }
    }
  }

  const userSectionLines = [
    "【硬约束钉住池】（与历史合并去重，冲突以更晚原话为准；标注“含会话中全部 user 角色文本”）",
    ...(hardPromptLines.length > 0 ? hardPromptLines : ["- （本次覆盖与历史均无显式硬约束原话）"]),
    "【常规用户原话池】（首条初始目标与最近指令优先）",
    ...(regPromptLines.length > 0 ? regPromptLines : ["- （常规池无其他用户原话）"]),
  ];
  void estimateTokensFromText;

  // ---------------- Failure anchors (covered only) ----------------
  const rawAnchors: FailureAnchorInfo[] = [];
  for (const it of normalized) {
    const msg = it.message;
    if (msg.role !== "toolResult") continue;
    const a = buildFailureAnchor(it.id, msg, toolCallById, it.index, {
      ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    });
    if (a) {
      const prev = rawAnchors[rawAnchors.length - 1];
      if (prev && prev.sig === a.sig && prev.exitOrErr === a.exitOrErr) {
        prev.repeat++;
      } else {
        rawAnchors.push(a);
      }
    } else if (msg.isError !== true) {
      const call = toolCallById.get(msg.toolCallId);
      const command = call ? extractFusedCommand(call.name, call.args) : undefined;
      if (command !== undefined) {
        const text = entryPlainText(msg, false);
        const fusedSucceeded = text.includes("[then_run:succeeded]");
        const exitCodeMatch = /Command exited with code (\d+)/g;
        let lastExit: string | undefined;
        for (const m of text.slice(-1_000).matchAll(exitCodeMatch)) lastExit = m[1];
        const exitZero = lastExit === undefined || lastExit === "0";
        if (fusedSucceeded || (exitZero && !/exited with code [1-9]\d*/i.test(text.slice(-600)))) {
          const k = extractCommandKey(command);
          successes.push({ ...(k ? { key: k } : {}), command });
        }
      }
    }
  }

  // User-referenced entry ids to protect under budget.
  const allUserText = rawUsers.map((u) => u.text).join("\n");
  const failBudgetChars = 6_900; // < 2,000 est tokens (7000)
  const failLinesAll = rawAnchors.map((a) => ({ a, line: formatFailureLine(a) }));
  let failureLinesOut: string[];
  if (failLinesAll.reduce((s, x) => s + x.line.length + 1, 0) <= failBudgetChars) {
    failureLinesOut = failLinesAll.map((x) => x.line);
  } else {
    const keep = new Set<number>();
    for (let i = Math.max(0, failLinesAll.length - 12); i < failLinesAll.length; i++) keep.add(i);
    failLinesAll.forEach((x, i) => {
      if (allUserText.includes(x.a.id)) keep.add(i);
    });
    failureLinesOut = [];
    let inserted = false;
    for (let i = 0; i < failLinesAll.length; i++) {
      if (keep.has(i)) failureLinesOut.push(failLinesAll[i].line);
      else if (!inserted) {
        failureLinesOut.push(`…（其余报错已合并省略，可用 recall_history(mode="find", query="ERR_") 查坐标）`);
        inserted = true;
      }
    }
  }

  // Historical unclosed carry from previousDetails.relay.openFailures (<=12 lines, <=140 chars each).
  const prevOpenRaw = Array.isArray(prevRelay.openFailures) ? prevRelay.openFailures : [];
  const currentIds = new Set(rawAnchors.map((a) => a.id));
  const carriedDetails: RelayOpenFailureItem[] = [];
  const historicalLines: string[] = [];
  for (const r of prevOpenRaw) {
    if (!r || typeof r !== "object") continue;
    const rec = r as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : "";
    const sig = typeof rec.sig === "string" ? rec.sig : "";
    if (!id || !sig || currentIds.has(id)) continue;
    const offset = typeof rec.offset === "number" ? Math.max(0, rec.offset) : 0;
    const totalChars = typeof rec.totalChars === "number" ? rec.totalChars : 0;
    const key = typeof rec.key === "string" ? rec.key : undefined;
    if (isClosedBySuccess(key, successes)) continue;
    if (historicalLines.length >= 12) break;

    if (rec.source === "reducer-archive") {
      const bo = typeof rec.byteOffset === "number" ? Math.max(0, rec.byteOffset) : 0;
      const prefix = `- [历史未闭合·可能已解决] entry=${id} byte_offset=${bo} `;
      const suffix = `（可 recall_history(entry_id="${id}", raw_archive=true, byte_offset=${bo})）`;
      const room = Math.max(10, 140 - prefix.length - suffix.length);
      const shortSig = sig.length > room ? `${sig.slice(0, room - 1)}…` : sig;
      const line = `${prefix}${shortSig}${suffix}`;
      historicalLines.push(line);
      carriedDetails.push({
        id,
        offset: 0,
        sig: sig.slice(0, 120),
        totalChars,
        source: "reducer-archive",
        byteOffset: bo,
        ...(typeof rec.sha256 === "string" ? { sha256: rec.sha256 } : {}),
        ...(key ? { key } : {}),
      });
      continue;
    }
    if (rec.source === "receipt_only") {
      const line = clampChars(`- [历史未闭合·可能已解决] entry=${id} （SoL-Pi 回执；归档未过校验）${sig}`, 140);
      historicalLines.push(line);
      carriedDetails.push({ id, offset: 0, sig: sig.slice(0, 120), totalChars, source: "receipt_only", ...(key ? { key } : {}) });
      continue;
    }

    const line = clampChars(`- [历史未闭合·可能已解决] entry=${id} offset=${offset} ${sig}（总长 ${totalChars}，可能已修复待验证）`, 140);
    historicalLines.push(line);
    carriedDetails.push({ id, offset, sig: sig.slice(0, 120), totalChars, ...(key ? { key } : {}) });
  }

  const failureSectionLines = [
    ...(failureLinesOut.length > 0 ? failureLinesOut : ["本次覆盖范围无未闭合失败日志"]),
    ...historicalLines,
  ];

  // ---------------- Mechanical plan snapshot (last update_plan in scope) ----------------
  const planMessages: Array<{ role?: string; content?: unknown }> = options.branchEntries
    ? options.branchEntries
        .filter((e) => e.type === "message")
        .map((e) => (e as Extract<SessionEntry, { type: "message" }>).message)
    : normalized.map((n) => n.message);
  let sawPlanCall = false;
  let freshPlanSnapshot = "";
  for (const m of planMessages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || typeof b !== "object" || (b as { type?: unknown }).type !== "toolCall") continue;
      const call = b as { name?: unknown; arguments?: unknown };
      if (call.name !== "update_plan") continue;
      const steps = (call.arguments as { steps?: unknown } | undefined)?.steps;
      if (!Array.isArray(steps)) continue;
      sawPlanCall = true;
      freshPlanSnapshot = formatPlanSteps(steps);
    }
  }
  const prevPlan =
    !sawPlanCall && typeof prevRelay.planSnapshot === "string" ? prevRelay.planSnapshot.slice(0, 1_500) : "";
  const planSnapshot = freshPlanSnapshot || prevPlan;
  const planCarried = !freshPlanSnapshot && prevPlan.length > 0;

  // ---------------- Files ledger (merge from previousDetails.relay + current toolCalls) ----------------
  const modifiedSeq = new Map<string, number>();
  const prevModified = Array.isArray(prevRelay.filesModified)
    ? prevRelay.filesModified.filter((p): p is string => typeof p === "string")
    : [];
  for (const p of prevModified) modifiedSeq.set(p, -1);

  const fileLastEntry: Record<string, string> = {};
  if (prevRelay.fileLastEntry && typeof prevRelay.fileLastEntry === "object" && !Array.isArray(prevRelay.fileLastEntry)) {
    for (const [k, v] of Object.entries(prevRelay.fileLastEntry as Record<string, unknown>)) {
      if (typeof v === "string") fileLastEntry[k] = v;
    }
  }
  const readSet = new Set<string>();
  if (Array.isArray(prevRelay.filesRead)) {
    for (const p of prevRelay.filesRead) if (typeof p === "string") readSet.add(p);
  }

  for (const it of normalized) {
    if (it.message.role !== "assistant" || !Array.isArray(it.message.content)) continue;
    for (const b of it.message.content) {
      if (!b || typeof b !== "object" || b.type !== "toolCall") continue;
      const p = typeof (b.arguments as Record<string, unknown> | undefined)?.path === "string"
        ? String((b.arguments as Record<string, unknown>).path).trim()
        : "";
      if (!p) continue;
      if (MODIFY_TOOLS.has(b.name)) {
        modifiedSeq.set(p, it.index);
        fileLastEntry[p] = it.id;
      } else if (b.name === "read") {
        readSet.add(p);
      }
    }
  }

  const sortedModified = [...modifiedSeq.entries()].sort((a, b) => (a[1] !== b[1] ? b[1] - a[1] : a[0].localeCompare(b[0]))).map(([p]) => p);
  const modifiedSet = new Set(sortedModified);
  const readFiles = [...readSet].filter((p) => !modifiedSet.has(p)).sort();

  // Do NOT repeat full file list in body; only count sentence (no literal tag names inside prose so tags occur once).
  const hasAnyFile = sortedModified.length > 0 || readFiles.length > 0;
  const fileSummarySentence = hasAnyFile
    ? `文件账本：变更文件 ${sortedModified.length} 个，只读文件 ${readFiles.length} 个；完整清单见下方标签与 details.modifiedFiles。`
    : "文件账本：变更文件 0 个，只读文件 0 个（本次覆盖范围无文件读写记录）。";
  const fileTags = [
    ...(sortedModified.length > 0 ? [`<modified-files>\n${sortedModified.join("\n")}\n</modified-files>`] : []),
    ...(readFiles.length > 0 ? [`<read-files>\n${readFiles.join("\n")}\n</read-files>`] : []),
  ];

  const cleanNarrative = typeof narrative === "string" ? narrative.trim() : "";
  const narrativeBody = cleanNarrative || "（本次未调用 LLM：纯机械摘要模式）";
  const modelLabel = options.modelId && options.modelId.trim() ? options.modelId.trim() : "zero-llm";

  const summary = [
    `<relay-handoff version="1" covered_through="${coveredThroughEntryId}">`,
    "## 1. 机械事实底座（本地生成，非 LLM 改写；原文完整保留，细节用 recall_history 核对）",
    "### 用户指令原话锚点（按时间序，冲突时以更晚者为准）（含会话中全部 user 角色文本）",
    ...userSectionLines,
    "",
    "### 报错与失败锚点（offset 为 JS 字符串字符下标，可配合 recall_history 的 entry_id+offset 直达）",
    ...failureSectionLines,
    ...(planSnapshot
      ? [
          "",
          "### 当前计划快照（机械提取自最近一次 update_plan；仅参考，不替代最新用户指令）",
          ...(planCarried ? ["[沿用上次计划快照]"] : []),
          planSnapshot,
          "",
        ]
      : []),
    fileSummarySentence,
    ...fileTags,
    "",
    "## 2. 交接叙事",
    NARRATIVE_OPEN_TAG,
    narrativeBody,
    NARRATIVE_CLOSE_TAG,
    "",
    `> 说明：本摘要覆盖至 ${coveredThroughEntryId}，其后近期对话原文原样保留在下方。磁盘当前文件可能与历史某刻不同，精确历史内容请用 recall_history 按 entry_id/offset 读回。`,
    "</relay-handoff>",
  ].join("\n");

  const openForDetails: RelayOpenFailureItem[] = [
    ...rawAnchors.map((a) => ({
      id: a.id,
      offset: a.offset,
      sig: a.sig,
      totalChars: a.totalChars,
      ...(a.key ? { key: a.key } : {}),
      ...(a.source ? { source: a.source } : {}),
      ...(a.byteOffset !== undefined ? { byteOffset: a.byteOffset } : {}),
      ...(a.sha256 ? { sha256: a.sha256 } : {}),
      ...(a.totalBytes !== undefined ? { totalBytes: a.totalBytes } : {}),
      ...(a.archiveLine !== undefined ? { archiveLine: a.archiveLine } : {}),
    })),
    ...carriedDetails,
  ].slice(0, 15);

  const detailsRelay: RelayDetails = {
    version: 1,
    coveredThroughEntryId,
    hardConstraints: detailsHard,
    openFailures: openForDetails,
    filesModified: sortedModified,
    filesRead: readFiles,
    fileLastEntry,
    modelUsed: modelLabel,
    llmFallback: options.llmFallback ?? !cleanNarrative,
    createdAt: options.createdAt ?? Date.now(),
    userAnchorCount: rawUsers.length,
    ...(planSnapshot ? { planSnapshot } : {}),
  };

  return { summary, readFiles, modifiedFiles: sortedModified, detailsRelay };
}

/** Helper: compute covered entries from branch + preparation strictly by pool matching. */
export function selectCoveredBranchEntries(
  branchEntries: readonly SessionEntry[],
  preparation: Parameters<typeof computeCoveredMessages>[1],
): { coveredEntries: SessionEntry[]; coveredThroughEntryId: string } {
  const c = computeCoveredMessages(branchEntries, preparation);
  return { coveredEntries: c.coveredEntries, coveredThroughEntryId: c.coveredThroughEntryId };
}

export function findPreviousCompactionDetails(
  branchEntries: readonly SessionEntry[],
): { details: unknown; entryId: string } | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const e = branchEntries[i];
    if (e.type === "compaction") return { details: e.details, entryId: e.id };
  }
  return undefined;
}
