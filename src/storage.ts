import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { extractFusedCommand } from "./commands.ts";
import { entryPlainText } from "./text.ts";

export { extractFusedCommand, hasFusedRun } from "./commands.ts";

export interface CheckRecord {
  label: string;
  command: string;
  exitCode: number | null;
  timestamp: number;
  touchedHashes: Record<string, string> | null;
  recordedAt: number;
  entryId?: string;
  isError?: boolean;
}

export interface OpenFailureMirror {
  id: string;
  offset: number;
  sig: string;
  totalChars: number;
  status?: string;
}

export interface BranchBucket {
  branchKey: string;
  updatedAt: number;
  lastHandoffAt?: number;
  coveredThroughEntryId?: string;
  userConstraintsCount?: number;
  openFailures: OpenFailureMirror[];
  filesModified: string[];
  checks: CheckRecord[];
  lastHead?: string;
  touchedHashes?: Record<string, string>;
}

export interface RelayState {
  version: 1;
  sessionId?: string;
  pid?: number;
  updatedAt: number;
  lastHandoffAt?: number;
  coveredThroughEntryId?: string;
  userConstraintsCount?: number;
  openFailures: OpenFailureMirror[];
  filesModified: string[];
  touchedPaths: string[];
  checks: CheckRecord[];
  lastHead?: string;
  touchedHashes?: Record<string, string>;
  lastAssistantEntryId?: string;
  lastActivityAt?: number;
  /** Per-git-branch buckets so switching branches never mixes openFailures. */
  branches?: Record<string, BranchBucket>;
}

export function getBranchBucket(state: RelayState | null, branchKey: string): BranchBucket | null {
  const b = state?.branches?.[branchKey];
  return b && typeof b === "object" ? b : null;
}

export function setBranchBucket(state: RelayState | null, branchKey: string, bucket: BranchBucket): RelayState {
  const base = state ?? defaultState();
  return {
    ...base,
    updatedAt: bucket.updatedAt,
    branches: { ...(base.branches ?? {}), [branchKey]: bucket },
  };
}

export function defaultState(now = Date.now()): RelayState {
  return {
    version: 1,
    updatedAt: now,
    openFailures: [],
    filesModified: [],
    touchedPaths: [],
    checks: [],
  };
}

interface SpawnResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

const MAX_STDOUT_BYTES = 512 * 1024;

/** Spawn with argv array only (never a shell string). Kills with SIGKILL on timeout. Never rejects. */
export function spawnCapture(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<SpawnResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdoutBytes = 0;
    const chunks: Buffer[] = [];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolvePromise({ code: null, stdout: "", timedOut: false });
      return;
    }

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(chunks, Math.min(stdoutBytes, MAX_STDOUT_BYTES)).toString("utf8");
      resolvePromise({ code, stdout: out, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may have already exited.
      }
      // Fallback resolution in case close never fires after SIGKILL.
      setTimeout(() => finish(null), 250).unref();
    }, Math.max(10, options.timeoutMs));
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (stdoutBytes < MAX_STDOUT_BYTES) {
        chunks.push(buf);
        stdoutBytes += buf.length;
      }
    });
    child.stderr?.on("data", () => {
      // Drain stderr so child never blocks on a full pipe; content is discarded.
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

export async function resolveRelayDir(
  cwd: string,
  options?: { timeoutMs?: number },
): Promise<string> {
  const fallback = () =>
    join(
      tmpdir(),
      `pi-relay-${createHash("sha256").update(cwd).digest("hex").slice(0, 16)}`,
    );

  const res = await spawnCapture("git", ["rev-parse", "--git-path", "pi-relay"], {
    cwd,
    timeoutMs: options?.timeoutMs ?? 1_000,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      LC_ALL: "C",
    },
  });

  if (res.code !== 0 || res.timedOut) return fallback();
  const raw = res.stdout.trim();
  if (!raw || raw.includes("\0") || raw.includes("\n") || raw.length > 4_096) return fallback();
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
  if (!abs || abs === resolve(cwd)) return fallback();
  return abs;
}

function normalizeState(raw: unknown): RelayState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const base = defaultState(typeof obj.updatedAt === "number" ? obj.updatedAt : Date.now());
  if (typeof obj.sessionId === "string") base.sessionId = obj.sessionId;
  if (typeof obj.pid === "number") base.pid = obj.pid;
  if (typeof obj.lastHandoffAt === "number") base.lastHandoffAt = obj.lastHandoffAt;
  if (typeof obj.coveredThroughEntryId === "string")
    base.coveredThroughEntryId = obj.coveredThroughEntryId;
  if (typeof obj.userConstraintsCount === "number")
    base.userConstraintsCount = obj.userConstraintsCount;
  if (typeof obj.lastHead === "string") base.lastHead = obj.lastHead;
  if (typeof obj.lastAssistantEntryId === "string")
    base.lastAssistantEntryId = obj.lastAssistantEntryId;
  if (typeof obj.lastActivityAt === "number") base.lastActivityAt = obj.lastActivityAt;
  if (Array.isArray(obj.openFailures)) {
    base.openFailures = obj.openFailures
      .filter((x): x is OpenFailureMirror => !!x && typeof x === "object" && typeof (x as OpenFailureMirror).id === "string")
      .slice(0, 50)
      .map((x) => ({
        id: x.id,
        offset: typeof x.offset === "number" ? x.offset : 0,
        sig: typeof x.sig === "string" ? x.sig.slice(0, 120) : "",
        totalChars: typeof x.totalChars === "number" ? x.totalChars : 0,
        ...(typeof x.status === "string" ? { status: x.status } : {}),
      }));
  }
  if (Array.isArray(obj.filesModified))
    base.filesModified = obj.filesModified.filter((p): p is string => typeof p === "string").slice(0, 500);
  if (Array.isArray(obj.touchedPaths))
    base.touchedPaths = obj.touchedPaths.filter((p): p is string => typeof p === "string").slice(0, 500);
  if (Array.isArray(obj.checks))
    base.checks = obj.checks
      .filter((c): c is CheckRecord => !!c && typeof c === "object" && typeof (c as CheckRecord).command === "string")
      .slice(0, 100)
      .map((c) => ({
        ...c,
        timestamp: typeof c.timestamp === "number" ? c.timestamp : (typeof c.recordedAt === "number" ? c.recordedAt : 0),
      }));
  if (obj.branches && typeof obj.branches === "object" && !Array.isArray(obj.branches)) {
    const branches: Record<string, BranchBucket> = {};
    for (const [k, v] of Object.entries(obj.branches as Record<string, unknown>)) {
      if (Object.keys(branches).length >= 50) break;
      if (v && typeof v === "object") {
        const b = v as Partial<BranchBucket>;
        branches[k] = {
          branchKey: k,
          updatedAt: typeof b.updatedAt === "number" ? b.updatedAt : 0,
          lastHandoffAt: typeof b.lastHandoffAt === "number" ? b.lastHandoffAt : undefined,
          coveredThroughEntryId: typeof b.coveredThroughEntryId === "string" ? b.coveredThroughEntryId : undefined,
          userConstraintsCount: typeof b.userConstraintsCount === "number" ? b.userConstraintsCount : undefined,
          openFailures: Array.isArray(b.openFailures) ? b.openFailures.slice(0, 50) : [],
          filesModified: Array.isArray(b.filesModified) ? b.filesModified.filter((x): x is string => typeof x === "string").slice(0, 500) : [],
          checks: Array.isArray(b.checks) ? b.checks.slice(0, 100) : [],
          lastHead: typeof b.lastHead === "string" ? b.lastHead : undefined,
          touchedHashes: b.touchedHashes && typeof b.touchedHashes === "object" ? b.touchedHashes : undefined,
        };
      }
    }
    base.branches = branches;
  }
  if (obj.touchedHashes && typeof obj.touchedHashes === "object" && !Array.isArray(obj.touchedHashes)) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.touchedHashes as Record<string, unknown>)) {
      if (typeof v === "string" && Object.keys(clean).length < 200) clean[k] = v;
    }
    base.touchedHashes = clean;
  }
  return base;
}

export async function readState(dir: string): Promise<RelayState | null> {
  try {
    const text = await readFile(join(dir, "state.json"), "utf8");
    return normalizeState(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function writeState(dir: string, state: RelayState): Promise<void> {
  await mkdir(dir, { recursive: true });
  const finalPath = join(dir, "state.json");
  const tmpPath = join(
    dir,
    `state.json.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  const payload = { ...state, pid: state.pid ?? process.pid };
  try {
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    await rename(tmpPath, finalPath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

/** Strict whitelist of numeric/enum metadata fields allowed in events.jsonl. Never logs raw text. */
const EVENT_NUMERIC_KEYS = new Set([
  "durationMs",
  "tokensBefore",
  "tokensAfterEst",
  "coveredCount",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "userAnchorCount",
  "openFailureCount",
  "modifiedFileCount",
]);

const EVENT_CODE_KEYS = new Set([
  "event",
  "reason",
  "model",
  "stage",
  "fallbackCode",
]);

export async function appendEvent(
  dir: string,
  event: Record<string, unknown>,
  now = Date.now(),
): Promise<void> {
  try {
    const lineObj: Record<string, string | number | boolean> = { ts: now };
    for (const [k, v] of Object.entries(event)) {
      if (EVENT_NUMERIC_KEYS.has(k) && typeof v === "number" && Number.isFinite(v)) {
        lineObj[k] = v;
      } else if (EVENT_CODE_KEYS.has(k) && typeof v === "string") {
        // Only allow short machine-ish identifiers (no chat text / spaces / newlines).
        const clean = v.replace(/[^A-Za-z0-9_.:/-]/g, "").slice(0, 80);
        if (clean) lineObj[k] = clean;
      } else if (
        (k === "llmUsed" || k === "llmFallback" || k === "ok") &&
        typeof v === "boolean"
      ) {
        lineObj[k] = v;
      }
    }
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, "events.jsonl"), JSON.stringify(lineObj) + "\n", "utf8");
  } catch {
    // Logging is best-effort and must never break compaction.
  }
}

// ============================================================================
// Mechanical checks ledger (pure functions over branch entries)
// ============================================================================

/** Whitelisted check commands; anchored at start so grep/echo strings cannot spoof a check. */
export const CHECK_COMMAND_RE =
  /^(?:npm (?:run )?test|pnpm (?:run )?test|bun test|vitest|pytest|go test|cargo test|make test|tsc --noEmit|npm run build|pnpm build)(?:\s|$)/;

export function isCheckCommand(command: unknown): command is string {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  // Exclude grep/echo/pipe-to-sed spoofing.
  if (/^(?:echo|printf|cat|grep|rg)\b/.test(trimmed)) return false;
  if (/\|\s*(?:sed|grep|rg)\b/.test(trimmed)) return false;
  return CHECK_COMMAND_RE.test(trimmed);
}

/** Source code paths (excludes tests, docs, lockfiles, build outputs, VCS metadata). */
export function isSourceCodePath(filePath: string): boolean {
  const p = filePath.replace(/\\/g, "/");
  const base = basename(p);
  if (/(^|\/)(node_modules|dist|build|coverage|\.git|\.next|out)(\/|$)/.test(p)) return false;
  if (/\.(?:md|mdx|txt|json\.md)$/i.test(base) && base.toLowerCase() !== "package.json") return false;
  if (/^(?:package-lock\.json|bun\.lock|bun\.lockb|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum)$/i.test(base))
    return false;
  if (base === ".gitignore" || base === ".gitattributes") return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) return false;
  if (/^test_.+\.py$|_test\.go$/.test(base)) return false;
  if (/(^|\/)__tests__(\/|$)/.test(p)) return false;
  return /\.(?:[cm]?[jt]sx?|py|go|rs|c|cc|cpp|h|hpp|java|rb|php|swift|kt|sh|css|scss|html|vue|svelte|toml|yaml|yml)$/i.test(base)
    || base === "package.json"
    || base === "tsconfig.json";
}

/** Exact failure rule: exitCode === null is UNKNOWN, never treated as failure by itself. */
export function isCheckFailed(c: CheckRecord): boolean {
  return c.isError === true || (typeof c.exitCode === "number" && c.exitCode !== 0);
}

/**
 * Read real exit code when Pi exposes it (details.exitCode or structuredContent.exit_code)
 * or its status line `Command exited with code N` (bash.js:339). Otherwise null (unknown).
 */
export function extractExitCode(msg: unknown, text: string): number | null {
  const m = msg as { details?: unknown; structuredContent?: unknown } | null;
  const d = m?.details as { exitCode?: unknown } | undefined;
  if (d && typeof d.exitCode === "number" && Number.isFinite(d.exitCode)) return d.exitCode;
  const sc = m?.structuredContent as { exit_code?: unknown } | undefined;
  if (sc && typeof sc.exit_code === "number" && Number.isFinite(sc.exit_code)) return sc.exit_code;
  if (text) {
    const tail = text.length > 4_000 ? text.slice(-4_000) : text;
    const re = /Command exited with code (-?\d+)/g;
    let last: string | undefined;
    for (const match of tail.matchAll(re)) last = match[1];
    if (last !== undefined) return Number.parseInt(last, 10);

    // SoL-Pi then_run wrappers or shell messages: "exited with code 1", "exit code 1", "code: 1".
    const failedIdx = tail.lastIndexOf("[then_run:failed]");
    if (failedIdx >= 0) {
      const scope = tail.slice(failedIdx + "[then_run:failed]".length);
      const patterns = [
        /exited with code (-?\d+)/gi,
        /exit code (-?\d+)/gi,
        /\bcode:\s*(-?\d+)/gi,
      ];
      for (const p of patterns) {
        let found: string | undefined;
        for (const match of scope.matchAll(p)) found = match[1];
        if (found !== undefined) return Number.parseInt(found, 10);
      }
    }
  }
  return null;
}

function humanAgo(ms: number, now: number): string {
  if (!ms || ms > now) return "未知时间";
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 60) return `${Math.max(1, sec)} 秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  return `${Math.floor(sec / 3600)} 小时前`;
}

/** Unified receipt line (immutable history, never claims current code still passes). */
export function formatLastCheckReceipt(checks: readonly CheckRecord[], now = Date.now()): string {
  if (!checks.length) {
    return "历史检查记录（仅记录发生过什么，不代表当前代码仍通过）：无白名单检查记录；本次对账未重跑测试。";
  }
  const last = checks[checks.length - 1];
  const res = last.exitCode === null ? "未知" : String(last.exitCode);
  return `历史检查记录（仅记录发生过什么，不代表当前代码仍通过）：最后一次 ${last.command} 在约 ${humanAgo(last.timestamp || last.recordedAt, now)} 前返回 ${res}；本次对账未重跑测试。`;
}

function entryTimeMs(entry: SessionEntry): number {
  const t = Date.parse(entry.timestamp);
  if (Number.isFinite(t)) return t;
  if (entry.type === "message" && typeof entry.message.timestamp === "number") return entry.message.timestamp;
  return 0;
}

export function collectChecksFromEntries(entries: readonly SessionEntry[]): CheckRecord[] {
  const commandCalls = new Map<string, { command: string }>();
  const pending: CheckRecord[] = [];

  entries.forEach((entry) => {
    if (entry.type !== "message") return;
    const msg = entry.message;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
        const args = (block.arguments ?? {}) as Record<string, unknown>;
        const command = extractFusedCommand(block.name, args);
        if (command !== undefined) {
          commandCalls.set(block.id, { command: command.trim() });
        }
      }
    } else if (msg.role === "toolResult") {
      const call = commandCalls.get(msg.toolCallId);
      if (!call || !isCheckCommand(call.command)) return;
      const text = entryPlainText(msg, false);
      const isError = msg.isError === true;
      const exitCode = extractExitCode(msg, text);
      const shortCommand = call.command.length > 120 ? `${call.command.slice(0, 117)}...` : call.command;
      const ts = msg.timestamp || entryTimeMs(entry) || 0;
      // Immutable historical receipt (no heuristic stale mutation).
      pending.push({
        label: shortCommand,
        command: shortCommand,
        exitCode,
        isError,
        touchedHashes: null,
        timestamp: ts,
        recordedAt: ts,
        entryId: entry.id,
      });
    }
  });

  return pending;
}

/**
 * Compute sha256[:12] baselines for up to maxFiles (<=2MB each) under cwd.
 * Paths outside cwd or inside .git are skipped. Never throws per-file.
 */
export async function computeFileHashes(
  cwd: string,
  paths: readonly string[],
  maxFiles = 24,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const raw of paths) {
    if (Object.keys(out).length >= maxFiles) break;
    if (!raw || raw.includes("\0")) continue;
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
    const rel = relative(cwd, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    const relNorm = rel.replace(/\\/g, "/");
    if (relNorm === ".git" || relNorm.startsWith(".git/")) continue;
    if (seen.has(relNorm)) continue;
    seen.add(relNorm);
    try {
      const st = await stat(abs);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const buf = await readFile(abs);
      out[relNorm] = createHash("sha256").update(buf).digest("hex").slice(0, 12);
    } catch {
      // Unreadable or deleted file: skip baseline.
    }
  }
  return out;
}

/** Extract edit/write file paths from an assistant message or tool_result input (pure). */
export function extractModifiedPathsFromToolCall(toolName: string, input: unknown): string[] {
  if (toolName !== "write" && toolName !== "edit" && toolName !== "multiEdit" && toolName !== "multi_edit")
    return [];
  if (!input || typeof input !== "object") return [];
  const p = (input as Record<string, unknown>).path;
  return typeof p === "string" && p.trim() ? [p.trim()] : [];
}
