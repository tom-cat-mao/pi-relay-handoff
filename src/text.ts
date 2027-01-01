import type { AgentMessage } from "@earendil-works/pi-agent-core";

export const DEFAULT_RECALL_MAX_BYTES = 8_192;
export const UTF8_TRUNCATION_FOOTER =
  "\n...[输出达 8KB 安全上限截断，请缩小 limit_chars 或用 offset/query 缩小范围]";

interface MinimalBlock {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  name?: unknown;
  arguments?: unknown;
}

function isBlockArray(content: unknown): content is MinimalBlock[] {
  return Array.isArray(content);
}

/**
 * Single source of truth for searchable plain text of a message.
 * FactFloor failure offsets and recall_history offsets BOTH use this exact string.
 * NEVER trims or truncates: offsets are indices into this returned string.
 *
 * Layout (blocks joined by "\n"):
 * - text block: block.text
 * - thinking block (only when includeThinking=true): `[thinking]\n<content>` (no closing tag needed; deterministic)
 * - toolCall block (assistant): `[toolCall] <name>(<JSON arguments>)` (full arguments, not truncated)
 */
export function entryPlainText(msg: unknown, includeThinking = false): string {
  if (!msg || typeof msg !== "object") return "";
  const m = msg as { role?: unknown; content?: unknown; command?: unknown; output?: unknown };
  const content = m.content;

  if (typeof content === "string") {
    if (m.role === "assistant" && includeThinking) return content;
    return content;
  }

  if (!isBlockArray(content)) {
    // Fallback for bashExecution custom message shape, if ever passed.
    if (m.role === "bashExecution") {
      const cmd = typeof m.command === "string" ? `$ ${m.command}` : "";
      const out = typeof m.output === "string" ? m.output : "";
      return [cmd, out].filter(Boolean).join("\n");
    }
    return "";
  }

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.length > 0) parts.push(block.text);
    } else if (block.type === "thinking" && includeThinking && typeof block.thinking === "string") {
      parts.push(`[thinking]\n${block.thinking}`);
    } else if (block.type === "toolCall") {
      const name = typeof block.name === "string" ? block.name : "tool";
      let argsText = "{}";
      try {
        argsText = block.arguments === undefined ? "{}" : JSON.stringify(block.arguments) ?? "{}";
      } catch {
        argsText = "{}";
      }
      parts.push(`[toolCall] ${name}(${argsText})`);
    }
  }
  return parts.join("\n");
}

/** Rough token estimate shared by prompt budget checks and FactFloor budgets (chars / 3.5). */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/**
 * Slice a UTF-8 string by BYTE offsets [startByte, startByte + maxBytes) without splitting
 * any multi-byte character (drops a partial character at either boundary). Never throws.
 */
export function utf8Slice(text: string, startByte = 0, maxBytes?: number): string {
  try {
    const str = typeof text === "string" ? text : String(text ?? "");
    const buf = Buffer.from(str, "utf8");
    const len = buf.length;
    let start = Number.isFinite(startByte) ? Math.floor(startByte) : 0;
    if (start < 0) start = 0;
    if (start > len) return "";

    while (start < len && isUtf8Continuation(buf[start])) start++;
    if (start >= len) return "";

    let end = len;
    if (maxBytes !== undefined && Number.isFinite(maxBytes)) {
      const span = Math.max(0, Math.floor(maxBytes));
      end = Math.min(len, start + span);
    }
    while (end > start && end < len && isUtf8Continuation(buf[end])) end--;
    if (end <= start) return "";
    return buf.subarray(start, end).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Largest character length n (0..text.length) such that utf8 bytes of text.slice(0, n) <= maxBytes,
 * never splitting a UTF-16 surrogate pair or UTF-8 multi-byte sequence. Pure JS binary search on UTF-8 byte length.
 */
export function utf8PrefixLength(text: string, maxBytes: number): number {
  if (maxBytes <= 0 || !text) return 0;
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text.length;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0 && end < text.length && isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) {
    end--;
  }
  return end;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Adjust a slice end (exclusive) so it never splits a UTF-16 surrogate pair (shrink left by 1).
 */
export function safeSurrogateEnd(text: string, start: number, end: number): number {
  if (end > start && end < text.length && isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) {
    return end - 1;
  }
  return end;
}

/**
 * Ensure UTF-8 byte length of the returned string is <= maxBytes.
 * When truncated, keeps the head and appends UTF8_TRUNCATION_FOOTER inside the budget.
 * Never throws.
 */
export function fitUtf8Bytes(text: string, maxBytes = DEFAULT_RECALL_MAX_BYTES): string {
  try {
    const limit =
      typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.floor(maxBytes)
        : DEFAULT_RECALL_MAX_BYTES;
    const str = typeof text === "string" ? text : String(text ?? "");
    const bytes = Buffer.byteLength(str, "utf8");
    if (bytes <= limit) return str;

    const footerBytes = Buffer.byteLength(UTF8_TRUNCATION_FOOTER, "utf8");
    if (limit <= footerBytes) {
      return utf8Slice(str, 0, limit);
    }
    const headBudget = limit - footerBytes;
    const head = utf8Slice(str, 0, headBudget);
    return head + UTF8_TRUNCATION_FOOTER;
  } catch {
    return "";
  }
}

export function clampChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 2) return "…".repeat(maxChars);
  const half = Math.floor((maxChars - 1) / 2);
  const headLen = maxChars - 1 - half;
  return `${text.slice(0, headLen)}…${text.slice(-half)}`;
}
