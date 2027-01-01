import { Type } from "typebox";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  isReceiptCandidate,
  parseReceiptInfo,
  readVerifiedArchive,
  resolveArchiveObjectsRoot,
  resolveArchivePath,
} from "./solpi-receipt.ts";
import { entryPlainText, safeSurrogateEnd, utf8PrefixLength } from "./text.ts";

export const RECALL_MAX_UTF8_BYTES = 8_192;
export const SEARCH_TIME_BUDGET_MS = 250;
export const SEARCH_MAX_ENTRIES = 3_000;
export const SEARCH_MAX_CHARS_SCANNED = 30 * 1024 * 1024; // 30MB code units guard

export const RECALL_HISTORY_DESCRIPTION =
  "在长日志中找特定报错码/字段时，首选 `entry_id + query` 在条目内定点搜索（一次返回精确片段与 offset），优于翻页；长日志不要从 offset=0 连续盲翻。查不到证据请如实说明 unknown/未查到，不要编造。" +
  " 本工具只读检索本会话原始 message 记录（含已被压缩覆盖的原文），不修改历史或磁盘。entry_id 支持完整 ID（不区分大小写）或 ≥6 字符唯一前缀；char_offset 与 offset 均为 JS 字符串 UTF-16 字符下标。" +
  " query 为纯字面量子串多词 OR 搜索（不执行正则，无 ReDoS 风险）。mode='find' 只返回紧凑坐标行。thinking 默认不检索（include_thinking=true 才包含）。" +
  " 【三套偏移绝不混用】① FactFloor 的 entry= 会话锚点与历史关键词搜索用本工具，offset 是 JS UTF-16 字符下标。" +
  " ② 上下文出现 SoL-Pi 占位符 `id: obs_...`（[large tool result replaced...]）请改用 `obs_recall(id, offset)` 翻页；obs_recall 返回的 next_offset（字节偏移）只能传回 obs_recall，严禁传给本工具的 offset 或 byte_offset。" +
  " ③ 遇到 `sol_pi_evidence_receipt_v1` 回执想看完整原始日志时，传 `raw_archive: true`（可配 `byte_offset` 或 `query`），返回页脚的 `next_byte_offset` 是 UTF-8 字节偏移，续读时只传给 `raw_archive: true` 的 `byte_offset`，绝不与 `offset` 混用。";

export const RecallHistoryParamsSchema = Type.Object(
  {
    query: Type.Optional(
      Type.String({ description: "关键词或空格分隔的多关键词（字面量 OR 搜索）；搭配 entry_id 在条目内定点搜索，单独传则全局搜索。按字面量匹配，不执行正则。" }),
    ),
    entry_id: Type.Optional(
      Type.String({ description: "目标会话消息条目 entry.id（完整 ID 或 ≥6 字符唯一前缀，不区分大小写），FactFloor 锚点 entry= 可直接传。SoL-Pi 的 obs_... 不是 entry_id（请用 obs_recall）。raw_archive=true 时传回执所在条目的 entry_id。" }),
    ),
    offset: Type.Optional(
      Type.Number({ description: "仅普通会话条目（raw_archive=false）用：从该 JS UTF-16 字符下标（char offset，非字节偏移）读取；未传时短条目从头读、长条目默认给尾部窗口。绝不传字节偏移或 obs_recall 的 next_offset。" }),
    ),
    raw_archive: Type.Optional(
      Type.Boolean({ description: "默认 false。仅对 SoL-Pi Reducer 回执（sol_pi_evidence_receipt_v1）设 true，按回执 sha256 读取本地校验过的原始日志归档全文；普通会话条目不要传 true。" }),
    ),
    byte_offset: Type.Optional(
      Type.Number({ description: "UTF-8 字节偏移（byte offset，仅 raw_archive=true 时生效），与字符下标 offset 物理分开、绝不混用。翻页只传上一次 raw_archive=true 返回的 next_byte_offset；绝不传 obs_recall 的 next_offset。" }),
    ),
    limit_chars: Type.Optional(
      Type.Number({ description: "提示期望的读取字符规模（默认参考值 3500，最大 5500；实际结束下标按 UTF-8 字节预算精确计算以保证 footer 完整且总输出 ≤8192 字节）。" }),
    ),
    mode: Type.Optional(
      Type.Union([Type.Literal("read"), Type.Literal("find")], { description: "read（默认）返回正文片段；find 只返回坐标表。" }),
    ),
    include_thinking: Type.Optional(
      Type.Boolean({ description: "默认 false。为 true 时 assistant 的 thinking 块以 [thinking] 标注纳入检索文本。" }),
    ),
    all_branches: Type.Optional(
      Type.Boolean({ description: "默认 false，只查当前分支可达 message 条目；true 时查所有分支。" }),
    ),
  },
  { additionalProperties: false },
);

export interface RecallDetails {
  ok: boolean;
  error?: string;
  entryId?: string;
  offset?: number;
  nextOffset?: number;
  totalChars?: number;
  matchCount?: number;
  mode?: "read" | "find";
  searchTruncated?: boolean;
  hint?: string;
  reason?: string;
  byteOffset?: number;
  nextByteOffset?: number;
  totalBytes?: number;
}

export interface RecallToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: RecallDetails;
}

const HIGH_FREQ_WORDS = new Set([
  "error", "errors", "err", "test", "tests", "testing", "pass", "passed", "passing",
  "fail", "failed", "failure", "failures", "warning", "warn", "info", "the", "and",
  "for", "with", "that", "this", "from", "have", "not", "are", "was", "you", "your",
  "to", "of", "in", "on", "at", "is", "it", "be", "as", "or", "an", "by",
]);

const REGEX_WRAPPER_RE = /^\/([\s\S]+)\/[a-z]{0,6}$/;
const SIMPLE_ESCAPE_RE = /\\([.*+?^${}()|[\]\\/\-])/g;
const FRAGMENT_SPLIT_RE = /[.*+?[\]{}()|^$]+/;
const REGEX_SPECIAL_RE = /[.*+?[\]{}()|^$\\]/;

/** Pure literal term extraction. NEVER constructs RegExp from user input. */
function extractLiteralTerms(query: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => {
    const t = s.trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    terms.push(t);
  };

  for (const raw of query.split(/\s+/).map((t) => t.trim()).filter(Boolean).slice(0, 32)) {
    let token = raw;
    const wrapped = REGEX_WRAPPER_RE.exec(token);
    if (wrapped) token = wrapped[1];
    if (token.startsWith("^")) token = token.slice(1);
    if (token.endsWith("$")) token = token.slice(0, -1);
    token = token.replace(/\\b/g, " ").replace(SIMPLE_ESCAPE_RE, "$1").trim();
    if (!token) continue;
    push(token);
    if (REGEX_SPECIAL_RE.test(token)) {
      for (const frag of token.split(FRAGMENT_SPLIT_RE)) if (frag.trim().length >= 2) push(frag);
    }
    if (terms.length >= 32) break;
  }
  return terms.slice(0, 32);
}

/** Rare identifier: contains _, digits, path separators or length >=6 identifier/error-code fragment. */
export function isRareIdentifier(token: string): boolean {
  if (/[\s"'`]/.test(token) || token.length < 4) return false;
  if (token.length >= 6 && /^[\w./:-]+$/.test(token)) return true;
  return token.length >= 5 && /[_\d]/.test(token);
}

function tokenWeight(token: string): number {
  const lower = token.toLowerCase();
  if (HIGH_FREQ_WORDS.has(lower)) return 1;
  return 10 + (isRareIdentifier(token) ? 8 : 0);
}

interface TextIndex {
  raw: string;
  lower: string;
  roleLabel: string;
}

function buildIndex(msg: unknown, includeThinking: boolean): TextIndex {
  const m = msg as { role?: string; toolName?: string };
  const raw = entryPlainText(msg, includeThinking);
  return {
    raw,
    lower: raw.toLowerCase(),
    roleLabel: m.role === "toolResult" ? `toolResult/${m.toolName ?? "tool"}` : (m.role ?? "unknown"),
  };
}

const SAFE_ERR_RE = /\bERR_[A-Z0-9_]{2,32}\b|[A-Za-z_][A-Za-z0-9_]{0,50}Error:|AssertionError|Traceback/;

function findStrongErrors(text: string, maxCount = 10): Array<{ offset: number; line: string }> {
  const out: Array<{ offset: number; line: string }> = [];
  let pos = 0;
  while (pos <= text.length && out.length < maxCount) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    SAFE_ERR_RE.lastIndex = 0;
    const m = SAFE_ERR_RE.exec(line);
    if (m) out.push({ offset: pos + m.index, line: line.trim().slice(0, 70) });
    if (nl >= text.length) break;
    pos = nl + 1;
  }
  return out;
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/**
 * Byte-budget-first page builder:
 * 1) Compute max end index `end` that fits body budget using utf8PrefixLength + safeSurrogateEnd.
 * 2) Build header + body + footer(next_offset=end) — footer is NEVER cut off.
 * Guarantees Buffer.byteLength(result) <= maxBytes and body extraction between BODY markers is exact.
 */
export function buildBudgetedPage(opts: {
  fullText: string;
  start: number;
  entryId: string;
  roleLabel: string;
  notice?: string;
  maxBytes?: number;
}): { text: string; start: number; end: number; bodyText: string } {
  const maxBytes = opts.maxBytes ?? RECALL_MAX_UTF8_BYTES;
  const total = opts.fullText.length;
  let start = Math.max(0, Math.min(total, Math.floor(opts.start)));
  // If caller offset landed mid-surrogate (low surrogate at start), move start left to include the pair boundary cleanly.
  if (start > 0 && start < total) {
    const code = opts.fullText.charCodeAt(start);
    const prev = opts.fullText.charCodeAt(start - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) start--;
  }

  const headerLines = [
    `entry_id=${opts.entryId} | role=${opts.roleLabel} | char_offset=${start}（JS UTF-16 字符下标） | total_chars=${total}`,
  ];
  if (opts.notice) headerLines.push(opts.notice);
  const header = headerLines.join("\n");

  const BODY_OPEN = "\n---BODY---\n";
  const BODY_CLOSE = "\n---END_BODY---\n";
  const footerFor = (end: number, hasMore: boolean) =>
    hasMore
      ? `[已展示至 char_offset=${end}/${total}；下一段 next_offset=${end}，请调用 recall_history(entry_id="${opts.entryId}", offset=${end}) 定点续读]`
      : `[已到末尾 char_offset=${end}/${total}，无后续分页]`;

  // Pass 1 estimate with generous footer reserve, then Pass 2 exact byte accounting with final footer.
  const fixedBudgetForBodyPass1 = Math.max(256, maxBytes - byteLen(header) - 420 - byteLen(BODY_OPEN) - byteLen(BODY_CLOSE) - 16);
  let end = safeSurrogateEnd(opts.fullText, start, start + utf8PrefixLength(opts.fullText.slice(start), fixedBudgetForBodyPass1));
  if (end <= start && start < total) {
    // Ensure forward progress by at least 1 code point when budget allows.
    const oneCp = utf8PrefixLength(opts.fullText.slice(start), fixedBudgetForBodyPass1);
    end = safeSurrogateEnd(opts.fullText, start, start + Math.max(1, oneCp));
    if (end <= start) end = Math.min(total, start + 1);
  }
  const footerPass1 = footerFor(end, end < total);
  const availExact = maxBytes - byteLen(header) - byteLen(footerPass1) - byteLen(BODY_OPEN) - byteLen(BODY_CLOSE) - 4;
  end = safeSurrogateEnd(opts.fullText, start, start + utf8PrefixLength(opts.fullText.slice(start), Math.max(1, availExact)));

  const bodyText = opts.fullText.slice(start, end);
  const footer = footerFor(end, end < total);
  const text = `${header}${BODY_OPEN}${bodyText}${BODY_CLOSE}${footer}`;
  return { text, start, end, bodyText };
}

/** Pack pre-built blocks without ever slicing away the trailing footer; reports omitted count inside budget. */
function packBlocksWithFooter(header: string, blocks: readonly string[], footer: string, maxBytes = RECALL_MAX_UTF8_BYTES): string {
  const kept: string[] = [];
  let used = byteLen(header) + byteLen(footer) + 64;
  let omitted = 0;
  for (const b of blocks) {
    const cost = byteLen(b) + 4;
    if (used + cost <= maxBytes) {
      kept.push(b);
      used += cost;
    } else {
      omitted++;
    }
  }
  const parts = [header, ...kept];
  if (omitted > 0) parts.push(`…（另有 ${omitted} 条命中因 8KB 字节预算省略，请缩小 query 或用 entry_id+offset 精读）`);
  parts.push(footer);
  return fitStrictUtf8(parts.join("\n\n"), maxBytes, footer);
}

function fitStrictUtf8(text: string, maxBytes: number, footerHint: string): string {
  if (byteLen(text) <= maxBytes) return text;
  // Only used as a paranoid backstop; keeps a short intact footer inside budget.
  const shortFooter = "\n[输出达 8KB 上限；请缩小 query/limit_chars 或按 offset 精读]";
  const budget = Math.max(0, maxBytes - byteLen(shortFooter));
  return text.slice(0, utf8PrefixLength(text, budget)) + shortFooter;
}

function resolveEntryById(
  pool: Array<{ entry: Extract<SessionEntry, { type: "message" }>; poolIdx: number }>,
  idArg: string,
): { found: Extract<SessionEntry, { type: "message" }> } | { errorText: string; details: RecallDetails } {
  const q = idArg.trim().toLowerCase();
  if (!q) return { errorText: "entry_id 不能为空。请传完整 entry.id 或 ≥6 字符唯一前缀。", details: { ok: false, error: "empty_entry_id" } };

  const exact = pool.filter((p) => p.entry.id.toLowerCase() === q);
  if (exact.length === 1) return { found: exact[0].entry };

  if (q.length < 6) {
    return {
      errorText: `未找到精确 entry_id="${idArg}"，且长度 ${q.length} < 6（为防止误配，前缀匹配至少需要 6 个字符）。请给完整 ID、≥6 字符前缀，或用 query 搜索。（范围内 message 数 ${pool.length}）`,
      details: { ok: false, error: "prefix_too_short" },
    };
  }

  const matches = pool.filter((p) => p.entry.id.toLowerCase().startsWith(q));
  if (matches.length === 1) return { found: matches[0].entry };
  if (matches.length > 1) {
    const list = matches.slice(0, 8).map((p) => p.entry.id).join("\n- ");
    return {
      errorText: `entry_id 前缀 "${idArg}" 匹配歧义：命中 ${matches.length} 条记录。请提供更长的前缀或完整 entry_id，绝不随便取第一条。候选：\n- ${list}`,
      details: { ok: false, error: "ambiguous_prefix" },
    };
  }
  return {
    errorText: `未找到 entry_id="${idArg}"（当前搜索范围 message 条目数 ${pool.length}）。若该条目在其他分支可传 all_branches=true，或用 query 搜索确认（查不到请勿编造）。`,
    details: { ok: false, error: "entry_not_found" },
  };
}

export interface RecallSessionData {
  entries: readonly SessionEntry[];
  branch?: readonly SessionEntry[];
  sessionDir?: string;
  sessionId?: string;
  sessionManager?: unknown;
  ctx?: { sessionManager?: unknown } | unknown;
}

function sessionLocation(
  data: RecallSessionData,
  options?: { sessionDir?: string; sessionId?: string },
): { sessionDir?: string; sessionId?: string } {
  let sessionDir = options?.sessionDir ?? data.sessionDir;
  let sessionId = options?.sessionId ?? data.sessionId;
  const ctxObj = data.ctx && typeof data.ctx === "object" ? (data.ctx as { sessionManager?: unknown }) : undefined;
  const candidates: unknown[] = [data.sessionManager, ctxObj?.sessionManager, data.ctx, data];
  for (const c of candidates) {
    if (!c || typeof c !== "object") continue;
    try {
      const rec = c as Record<string, unknown>;
      if (!sessionDir && typeof rec.getSessionDir === "function") {
        const v = (rec.getSessionDir as () => unknown).call(c);
        if (typeof v === "string" && v) sessionDir = v;
      }
      if (!sessionId && typeof rec.getSessionId === "function") {
        const v = (rec.getSessionId as () => unknown).call(c);
        if (typeof v === "string" && v) sessionId = v;
      }
    } catch {
      // Try next candidate.
    }
  }
  return {
    ...(sessionDir ? { sessionDir } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function alignStartByte(buf: Buffer, pos: number): number {
  let s = Math.max(0, Math.min(buf.length, Math.floor(pos)));
  while (s < buf.length && (buf[s] & 0xc0) === 0x80) s++;
  return s;
}

function alignEndByte(buf: Buffer, pos: number): number {
  let e = Math.max(0, Math.min(buf.length, Math.floor(pos)));
  while (e > 0 && e < buf.length && (buf[e] & 0xc0) === 0x80) e--;
  return e;
}

function runRawArchiveRecall(
  p: Record<string, unknown>,
  entryIdArg: string,
  query: string,
  data: RecallSessionData,
  options?: { sessionDir?: string; sessionId?: string },
  resolveInPool?: (entryId: string) => { entry?: Extract<SessionEntry, { type: "message" }>; errorResult?: RecallToolResult },
): RecallToolResult {
  if (!entryIdArg) {
    return {
      content: [{ type: "text", text: "raw_archive=true 必须同时提供回执所在会话条目的 entry_id（不支持按文件路径或全局 query 读取归档，防止读取任意文件）。" }],
      details: { ok: false, error: "raw_archive_requires_entry_id" },
    };
  }
  if (!resolveInPool) {
    return { content: [{ type: "text", text: "内部错误：缺少条目解析器。" }], details: { ok: false, error: "internal_error" } };
  }
  const resolved = resolveInPool(entryIdArg);
  if (resolved.errorResult) return resolved.errorResult;
  const entry = resolved.entry!;
  const text = entryPlainText(entry.message, false);
  const details = (entry.message as { details?: unknown }).details;

  if (!isReceiptCandidate(text)) {
    return {
      content: [{ type: "text", text: `条目 entry_id="${entry.id}" 不是 SoL-Pi 压缩回执（未含 sol_pi_evidence_receipt_v1）；普通条目直接用默认参数（不要传 raw_archive）读取即可。` }],
      details: { ok: false, error: "not_sol_receipt", entryId: entry.id },
    };
  }

  const info = parseReceiptInfo(text, details);
  if (!info) {
    return {
      content: [{ type: "text", text: `条目 entry_id="${entry.id}" 的回执 source_sha256 缺失、格式非法或与 details.evidencePreservingReducer.sourceSha256 不一致，归档不可信，已拒绝读取。` }],
      details: { ok: false, error: "receipt_hash_untrusted", entryId: entry.id },
    };
  }

  const loc = sessionLocation(data, options);
  const absPath = resolveArchivePath(loc.sessionDir, loc.sessionId, info.sourceSha256);
  const rootDir = resolveArchiveObjectsRoot(loc.sessionDir, loc.sessionId);
  if (!absPath || !rootDir || !loc.sessionDir || !loc.sessionId) {
    return {
      content: [{ type: "text", text: "无法安全定位 SoL-Pi 归档路径（缺少有效磁盘 sessionDir 或 sessionId/hash 含非法字符）；已拒绝任何模型传入的文件路径。" }],
      details: { ok: false, error: "invalid_archive_location", entryId: entry.id },
    };
  }

  const vr = readVerifiedArchive(absPath, rootDir, info.sourceSha256, info.sourceBytes);
  if (!vr.ok) {
    if (vr.reason === "hash_mismatch" || vr.reason === "invalid_utf8") {
      return {
        content: [{ type: "text", text: `[完整性校验失败：${vr.reason}] SoL-Pi 归档原文 sha256 或字节数与回执不一致（文件可能被篡改或损坏），已拒绝返回原文。请勿编造内容。` }],
        details: { ok: false, error: "archive_integrity_failed", reason: vr.reason, entryId: entry.id },
      };
    }
    return {
      content: [{ type: "text", text: `无法读取 SoL-Pi 归档原文（原因：${vr.reason}）：归档文件缺失、超过大小上限或路径/符号链接未通过沙箱校验，已安全拒绝。` }],
      details: { ok: false, error: "archive_read_failed", reason: vr.reason, entryId: entry.id },
    };
  }

  const body = vr.text;
  const buf = Buffer.from(body, "utf8");
  const totalBytes = buf.length;
  const maxBytes = RECALL_MAX_UTF8_BYTES;
  const sha12 = info.sourceSha256.slice(0, 12);

  if (query) {
    const lowerBody = body.toLowerCase();
    const needle = query.toLowerCase();
    const needleBytes = Buffer.byteLength(query, "utf8");
    const hitCharIdxs: number[] = [];
    let from = 0;
    while (hitCharIdxs.length < 64) {
      const idx = lowerBody.indexOf(needle, from);
      if (idx < 0) break;
      hitCharIdxs.push(idx);
      from = idx + Math.max(1, needle.length);
    }

    const blocks: Array<{ s: number; text: string }> = [];
    let lastEndByte = -1;
    for (const hc of hitCharIdxs) {
      const hitByte = Buffer.byteLength(body.slice(0, hc), "utf8");
      const s = alignStartByte(buf, Math.max(0, hitByte - 500));
      if (s < lastEndByte) continue; // skip overlapping windows
      const endAligned = alignEndByte(buf, Math.min(totalBytes, hitByte + needleBytes + 500));
      const snippet = buf.subarray(s, endAligned).toString("utf8");
      lastEndByte = endAligned;
      blocks.push({
        s,
        text: `--- 命中片段 | byte_offset=${s}..${endAligned}（片段起始字节偏移） | hit_byte_offset=${hitByte} | total_bytes=${totalBytes} ---\n${snippet}\n--- 片段结束 ---`,
      });
      if (blocks.length >= 5) break;
    }

    const header = `[SoL-Pi 归档原文 | entry_id=${entry.id} | sha256=${sha12}… | byte_offset 搜索 | total_bytes=${totalBytes}（UTF-8 字节偏移，与 JSONL offset 不通用）]`;
    if (blocks.length === 0) {
      const t = `${header}\n在归档原文内未查到 query="${query.slice(0, 80)}" 的字面匹配（unknown/未查到）。可换稀有错误码，或不带 query 用 byte_offset 翻页。`;
      return {
        content: [{ type: "text", text: t }],
        details: { ok: true, matchCount: 0, entryId: entry.id, totalBytes, mode: "read" },
      };
    }
    const footer = `[共展示 ${blocks.length} 处命中（每段标明片段起始 byte_offset 与 total_bytes）；按字节翻页请调 recall_history(entry_id="${entry.id}", raw_archive=true, byte_offset=<片段起始 byte_offset>)]`;
    const out = packBlocksWithFooter(header, blocks.map((b) => b.text), footer, maxBytes);
    return {
      content: [{ type: "text", text: out }],
      details: { ok: true, matchCount: blocks.length, entryId: entry.id, totalBytes, mode: "read" },
    };
  }

  const byteOffsetArg =
    typeof p.byte_offset === "number" && Number.isFinite(p.byte_offset) && p.byte_offset >= 0
      ? Math.floor(p.byte_offset)
      : undefined;

  if (byteOffsetArg !== undefined && byteOffsetArg >= totalBytes && totalBytes > 0) {
    return {
      content: [{ type: "text", text: `[SoL-Pi 归档原文 | entry_id=${entry.id} | sha256=${sha12}… | byte_offset=${totalBytes}..${totalBytes} / total_bytes=${totalBytes}] byte_offset=${byteOffsetArg} 已达归档末尾（total_bytes=${totalBytes}）。` }],
      details: { ok: true, entryId: entry.id, byteOffset: totalBytes, nextByteOffset: totalBytes, totalBytes, mode: "read" },
    };
  }

  const notices: string[] = [];
  let start: number;
  if (byteOffsetArg !== undefined) {
    start = alignStartByte(buf, byteOffsetArg);
  } else if (totalBytes > 8_000) {
    start = alignStartByte(buf, Math.max(0, totalBytes - 4_200));
    notices.push(`未传 byte_offset：默认展示尾部字节窗口（byte_offset ${start}..${totalBytes}，total_bytes=${totalBytes}），请用 query 或 byte_offset 跳读，勿从 0 盲翻`);
  } else {
    start = 0;
  }
  if (typeof p.offset === "number") {
    notices.push("注意：raw_archive=true 模式忽略字符参数 offset，请只用 byte_offset（UTF-8 字节偏移）");
  }

  const BODY_OPEN = "\n---BODY---\n";
  const BODY_CLOSE = "\n---END_BODY---\n";
  const headerFor = (s: number, e: number): string =>
    [
      `[SoL-Pi 归档原文 | entry_id=${entry.id} | sha256=${sha12}… | byte_offset=${s}..${e} / total_bytes=${totalBytes}（UTF-8 字节偏移，与 JSONL offset 不通用）]`,
      ...notices,
    ].join("\n");
  const footerFor = (e: number): string =>
    e < totalBytes
      ? `继续读请调 recall_history(entry_id="${entry.id}", raw_archive=true, byte_offset=${e}) [next_byte_offset=${e}]`
      : `[已到归档末尾 byte_offset=${e}/${totalBytes}，无后续分页]`;

  let avail = Math.max(256, maxBytes - 1_300);
  let end = alignEndByte(buf, Math.min(totalBytes, start + avail));
  if (end <= start && start < totalBytes) {
    end = alignEndByte(buf, Math.min(totalBytes, start + 4));
  }
  for (let pass = 0; pass < 6; pass++) {
    const fixed = byteLen(headerFor(start, end)) + byteLen(footerFor(end)) + byteLen(BODY_OPEN) + byteLen(BODY_CLOSE);
    const nextAvail = Math.max(4, maxBytes - fixed - 16);
    const nextEnd = alignEndByte(buf, Math.min(totalBytes, start + nextAvail));
    avail = nextAvail;
    if (nextEnd === end) break;
    end = nextEnd;
  }
  let pageText = `${headerFor(start, end)}${BODY_OPEN}${buf.subarray(start, end).toString("utf8")}${BODY_CLOSE}${footerFor(end)}`;
  while (byteLen(pageText) > maxBytes && end > start) {
    end = alignEndByte(buf, Math.max(start, end - 64));
    pageText = `${headerFor(start, end)}${BODY_OPEN}${buf.subarray(start, end).toString("utf8")}${BODY_CLOSE}${footerFor(end)}`;
  }

  return {
    content: [{ type: "text", text: pageText }],
    details: {
      ok: true,
      entryId: entry.id,
      byteOffset: start,
      nextByteOffset: end,
      totalBytes,
      mode: "read",
    },
  };
}

export function runRecallHistory(
  rawParams: unknown,
  data: RecallSessionData,
  options?: { sessionDir?: string; sessionId?: string },
): RecallToolResult {
  try {
    const startMs = Date.now();
    const p = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};

    const query = typeof p.query === "string" ? p.query.trim().slice(0, 2_000) : "";
    const entryIdArg = typeof p.entry_id === "string" ? p.entry_id.trim() : "";
    const includeThinking = p.include_thinking === true;
    const allBranches = p.all_branches === true;
    const mode: "read" | "find" = p.mode === "find" ? "find" : "read";
    const offset = typeof p.offset === "number" && Number.isFinite(p.offset) ? Math.max(0, Math.floor(p.offset)) : undefined;
    const limitChars = typeof p.limit_chars === "number" && Number.isFinite(p.limit_chars) && p.limit_chars > 0
      ? Math.max(200, Math.min(5_500, Math.floor(p.limit_chars)))
      : undefined;
    const rawArchive = p.raw_archive === true;

    if (entryIdArg && /^obs_[a-z0-9]{16,64}$/i.test(entryIdArg)) {
      return {
        content: [{
          type: "text",
          text: [
            `entry_id="${entryIdArg}" 是 SoL-Pi ObservationPack 的观测 ID（obs_...），不是会话消息条目 entry_id，本工具不做全表搜索。`,
            `请改用 SoL-Pi 的 obs_recall(id="${entryIdArg}", offset=0) 翻页；obs_recall 返回的 next_offset（字节偏移）只能传回 obs_recall，不要传给 recall_history 的 offset 或 byte_offset。`,
          ].join("\n"),
        }],
        details: {
          ok: false,
          error: "obs_id_not_entry_id",
          hint: `改用 obs_recall(id="${entryIdArg}", offset=0)，其 next_offset 只传 obs_recall`,
        },
      };
    }

    if (rawArchive && !entryIdArg) {
      return {
        content: [{ type: "text", text: "raw_archive=true 必须提供回执所在条目的 entry_id；不支持脱离 entry_id 的归档搜索或路径参数。" }],
        details: { ok: false, error: "raw_archive_requires_entry_id", mode },
      };
    }

    const branchIds = data.branch
      ? new Set(data.branch.map((e) => e.id))
      : new Set(data.entries.map((e) => e.id));

    const pool: Array<{ entry: Extract<SessionEntry, { type: "message" }>; poolIdx: number }> = [];
    for (let i = 0; i < data.entries.length; i++) {
      const e = data.entries[i];
      if (e.type !== "message") continue;
      if (!allBranches && !branchIds.has(e.id)) continue;
      pool.push({ entry: e as Extract<SessionEntry, { type: "message" }>, poolIdx: i });
    }

    if (rawArchive) {
      return runRawArchiveRecall(p, entryIdArg, query, data, options, (idArg) => {
        const r = resolveEntryById(pool, idArg);
        if ("errorText" in r) {
          return { errorResult: { content: [{ type: "text", text: r.errorText }], details: r.details } };
        }
        return { entry: r.found };
      });
    }

    // ---------------- entry_id lookup ----------------
    if (entryIdArg) {
      const res = resolveEntryById(pool, entryIdArg);
      if ("errorText" in res) {
        return { content: [{ type: "text", text: res.errorText }], details: res.details };
      }
      const entry = res.found;
      const idx = buildIndex(entry.message, includeThinking);
      const total = idx.raw.length;

      if (query) {
        const terms = extractLiteralTerms(query);
        if (!terms.length) {
          return { content: [{ type: "text", text: `query="${query}" 未提取到有效字面关键词；未查到（unknown），请勿编造。` }], details: { ok: false, error: "empty_terms", entryId: entry.id } };
        }

        const positions: number[] = [];
        let timeTruncated = false;
        const lower = idx.lower;
        for (const t of terms) {
          const needle = t.toLowerCase();
          let from = 0;
          let guard = 0;
          while (guard++ < 2_000) {
            const hit = lower.indexOf(needle, from);
            if (hit < 0) break;
            positions.push(hit);
            from = hit + Math.max(1, needle.length);
            if (from >= lower.length) break;
          }
        }
        positions.sort((a, b) => a - b);
        const picked: number[] = [];
        for (const pos of positions) {
          // Dedup overlapping hit windows (±350 chars each); max 6 hits.
          if (picked.some((prev) => Math.abs(prev - pos) < 350)) continue;
          picked.push(pos);
          if (picked.length >= 6) {
            timeTruncated = positions.some((x) => x > pos);
            break;
          }
        }
        void timeTruncated;

        if (!picked.length) {
          return {
            content: [{ type: "text", text: `在 entry_id="${entry.id}"（total_chars=${total}）内未查到 query="${query}" 的字面证据（unknown/未查到）。可换更稀有标识符，或不带 query 用 offset 读取。` }],
            details: { ok: true, matchCount: 0, entryId: entry.id, totalChars: total, mode },
          };
        }

        if (mode === "find") {
          const lines = [
            `entry_id=${entry.id} | ${idx.roleLabel} | total_chars=${total} | 条目内命中聚类坐标：`,
            ...picked.map((off) => `entry_id=${entry.id} | offset=${off} | total_chars=${total}`),
            `精读示例：recall_history(entry_id="${entry.id}", offset=${picked[0]}, limit_chars=3500)`,
          ];
          return { content: [{ type: "text", text: lines.join("\n") }], details: { ok: true, matchCount: picked.length, entryId: entry.id, offset: picked[0], totalChars: total, mode } };
        }

        const header = `entry_id=${entry.id} | ${idx.roleLabel} | total_chars=${total} | 条目内命中片段（每处前后 ±350 字符，带精确 offset，均为 char_offset 起点）`;
        const blocks = picked.map((off, i) => {
          const s = Math.max(0, off - 350);
          const e = Math.min(total, off + 350);
          return `--- 片段 ${i + 1} | entry_id=${entry.id} | 命中 offset=${off} | 片段起始 char_offset=${s} | total_chars=${total} ---\n${idx.raw.slice(s, e)}`;
        });
        const text = packBlocksWithFooter(header, blocks, `[共展示命中片段，定点续读请用 recall_history(entry_id="${entry.id}", offset=<片段 char_offset>) 与精确 offset=命中点]`);
        return { content: [{ type: "text", text }], details: { ok: true, matchCount: picked.length, entryId: entry.id, offset: picked[0], totalChars: total, mode } };
      }

      // entry_id without query
      if (mode === "find") {
        const errs = findStrongErrors(idx.raw, 10);
        const lines = [
          `entry_id=${entry.id} | role=${idx.roleLabel} | total_chars=${total}`,
          `坐标建议：0（从头读）${total > 6000 ? `、${Math.max(0, total - 4200)}（尾窗）` : ""}${errs.length ? `、错误偏移 ${errs[0].offset}` : ""}`,
          "强错误行偏移（JS UTF-16 char_offset）：",
          ...(errs.length ? errs.map((e) => `- offset=${e.offset} | total_chars=${total} | ${e.line}`) : ["- （未匹配强错误标记，可直接用 offset 读取）"]),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], details: { ok: true, entryId: entry.id, totalChars: total, mode } };
      }

      if (offset !== undefined && offset >= total && total > 0) {
        return {
          content: [{ type: "text", text: `entry_id=${entry.id}（total_chars=${total}）：offset=${offset} 已达全文末尾。可传 offset=${Math.max(0, total - 4000)} 读尾部。` }],
          details: { ok: true, entryId: entry.id, totalChars: total, offset, nextOffset: total, mode },
        };
      }

      let start: number;
      let notice = "";
      if (offset !== undefined) {
        start = offset;
      } else if (total > 6_000) {
        start = Math.max(0, total - 4_200); // tail window start
      } else {
        start = 0;
      }

      const page = buildBudgetedPage({
        fullText: idx.raw,
        start,
        entryId: entry.id,
        roleLabel: idx.roleLabel,
        notice: offset === undefined && total > 6_000
          ? `默认展示尾部窗口（偏移 ${start}..${total}，总长 ${total}），可用 query 或 offset 跳读前部，勿从 0 连续盲翻`
          : undefined,
      });
      return {
        content: [{ type: "text", text: page.text }],
        details: {
          ok: true,
          entryId: entry.id,
          offset: page.start,
          nextOffset: page.end,
          totalChars: total,
          mode,
        },
      };
    }

    // ---------------- Global query ----------------
    if (query) {
      const terms = extractLiteralTerms(query);
      if (!terms.length) {
        return { content: [{ type: "text", text: `query="${query}" 未提取到有效字面关键词（unknown/未查到）。` }], details: { ok: false, error: "empty_terms", mode } };
      }
      const weighted = terms.map((t) => ({ lower: t.toLowerCase(), weight: tokenWeight(t) }));

      interface Hit {
        entry: Extract<SessionEntry, { type: "message" }>;
        poolIdx: number;
        score: number;
        bestOffset: number;
        roleLabel: string;
        text: string;
      }
      const hits: Hit[] = [];
      let searchTruncated = false;
      let charsScanned = 0;

      for (let k = 0; k < pool.length; k++) {
        // budget guards: time (250ms), max 3000 entries, cumulative 30MB text.
        if (k >= SEARCH_MAX_ENTRIES || charsScanned >= SEARCH_MAX_CHARS_SCANNED || (k % 8 === 0 && Date.now() - startMs > SEARCH_TIME_BUDGET_MS)) {
          searchTruncated = true;
          break;
        }
        const { entry, poolIdx } = pool[k];
        const idx = buildIndex(entry.message, includeThinking);
        charsScanned += idx.raw.length;

        let nonHf = 0;
        let hf = 0;
        let bestW = -1;
        let bestLen = -1;
        let bestOffset = -1;
        let matched = false;
        for (const w of weighted) {
          const pos = idx.lower.indexOf(w.lower);
          if (pos < 0) continue;
          matched = true;
          if (w.weight <= 1) hf++;
          else nonHf += w.weight;
          if (w.weight > bestW || (w.weight === bestW && w.lower.length > bestLen)) {
            bestW = w.weight;
            bestLen = w.lower.length;
            bestOffset = pos;
          }
        }
        if (!matched) continue;
        const m = entry.message as { role?: string; toolName?: string };
        hits.push({
          entry,
          poolIdx,
          score: nonHf + Math.min(3, hf),
          bestOffset: Math.max(0, bestOffset),
          roleLabel: m.role === "toolResult" ? `toolResult/${m.toolName ?? "tool"}` : (m.role ?? "unknown"),
          text: idx.raw,
        });
      }

      const truncNote = searchTruncated ? "search_truncated: true（已达 250ms/3000 条目/30MB 搜索预算，结果仅为已扫描部分）" : "";
      if (!hits.length) {
        return {
          content: [{ type: "text", text: `全局未查到 query="${query}" 的字面证据（unknown/未查到；扫描范围 ${pool.length} 条 message）。${truncNote ? `\n${truncNote}` : ""}可换更长更稀有的错误码/路径/标识符，或设 all_branches=true。` }],
          details: { ok: true, matchCount: 0, mode, searchTruncated },
        };
      }

      hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.poolIdx - a.poolIdx));
      const top = hits.slice(0, 8);

      if (mode === "find") {
        const header = `query="${query.slice(0, 60)}" 命中坐标行（entry_id | score | best_offset | total_chars）${truncNote ? `\n${truncNote}` : ""}`;
        const lines = top.map((h) => `${h.entry.id} | score=${h.score} | best_offset=${h.bestOffset} | total_chars=${h.text.length} | 精读: offset=${h.bestOffset}`);
        const text = packBlocksWithFooter(header, lines, "请用 recall_history(entry_id=..., offset=best_offset) 精读命中处，勿从 0 连续盲翻。");
        return { content: [{ type: "text", text }], details: { ok: true, matchCount: hits.length, mode, searchTruncated } };
      }

      const header = `query="${query.slice(0, 60)}" 命中 ${hits.length} 条（展示 top ${top.length}，围绕 bestOffset 片段；char_offset 为精确 JS 字符下标）。首选下一步：recall_history(entry_id="<id>", offset=<best_offset>)。${truncNote ? `\n${truncNote}` : ""}`;
      const blocks = top.map((h, i) => {
        const s = Math.max(0, h.bestOffset - 180);
        const e = Math.min(h.text.length, h.bestOffset + 180);
        return `[${i + 1}] entry_id=${h.entry.id} | ${h.roleLabel} | score=${h.score} | offset=${h.bestOffset} (best_offset=${h.bestOffset}) | total_chars=${h.text.length}\n${h.text.slice(s, e)}`;
      });
      const text = packBlocksWithFooter(header, blocks, "提示：不要从 offset=0 连续盲翻长日志；查不到证据请说明 unknown。");
      return { content: [{ type: "text", text }], details: { ok: true, matchCount: hits.length, mode, searchTruncated } };
    }

    return {
      content: [{
        type: "text",
        text: [
          "recall_history 用法（查不到请如实说明 unknown/未查到，不要编造）：",
          "- 首选条目内定点搜索：recall_history(entry_id=\"<id>\", query=\"稀有错误码\")；",
          "- 已知偏移跳读：recall_history(entry_id=\"<id>\", offset=<char_offset>)；",
          "- 全局稀有词定位：recall_history(query=\"ERR_...\") 或先 mode=\"find\" 拿坐标行。",
        ].join("\n"),
      }],
      details: { ok: false, error: "missing_params", mode },
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error";
    return {
      content: [{ type: "text", text: `recall_history 执行异常已安全捕获（${name}）；本次未查到有效片段（unknown），可换 entry_id+offset 直接重试。` }],
      details: { ok: false, error: "exception_caught" },
    };
  }
}
