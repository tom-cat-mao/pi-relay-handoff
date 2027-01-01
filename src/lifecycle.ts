import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { fitUtf8Bytes, utf8PrefixLength } from "./text.ts";
import {
  collectChecksFromEntries,
  formatLastCheckReceipt,
  isCheckFailed,
  spawnCapture,
  type CheckRecord,
  type RelayState,
} from "./storage.ts";

export const RECONCILE_TAG_OPEN = "<relay-reconcile>";
export const RECONCILE_TAG_CLOSE = "</relay-reconcile>";
export const RECONCILE_CUSTOM_TYPE = "relay-reconcile";

const RECONCILE_BLOCK_RE = /<relay-reconcile\b[^>]*>[\s\S]*?<\/relay-reconcile>/gi;

/** Strip reconcile blocks from text (defensive helper; FactFloor only reads role==="user" anyway). */
export function stripReconcilePrefix(text: string): string {
  if (typeof text !== "string" || !text) return "";
  let out = text.replace(RECONCILE_BLOCK_RE, "");
  out = out.replace(/^\s*<relay-reconcile\b[^>]*>[\s\S]*$/i, "");
  out = out.replace(/^\s*用户本次输入[：:]\s*(?:\n|$)/, "");
  return out.trim();
}

export type NextActionKind =
  | "continue_authorized"
  | "closeout_verify_only"
  | "propose_and_wait";

export interface DecideNextActionInput {
  lastHumanInteractiveAt?: number | null;
  lastHumanText?: string | null;
  lastAssistantActivityAt?: number | null;
  hasRelayCompaction?: boolean;
  justResumed?: boolean;
  now?: number;
  coldIdleMs?: number;
  checks?: readonly CheckRecord[];
  currentInputText?: string;
}

export interface NextActionDecision {
  action: NextActionKind;
  reason: string;
}

const EXPLICIT_CONTINUE_RE = /(?:继续|接着做|接着干|继续完成)/;

/**
 * Mechanical-only next-step rule. NEVER parses assistant natural language for "done/TODO".
 * exitCode === null means unknown (not failure); failure = isError === true || numeric exitCode !== 0.
 */
export function decideNextAction(input: DecideNextActionInput): NextActionDecision {
  const checks = input.checks ?? [];
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : undefined;
  if (lastCheck && isCheckFailed(lastCheck)) {
    return {
      action: "continue_authorized",
      reason: `最后一次白名单检查失败（exitCode=${lastCheck.exitCode ?? "未知"}）且其后无成功检查；建议先核对该失败项现状，本次对账未重跑测试。`,
    };
  }

  const current = input.currentInputText ?? input.lastHumanText ?? "";
  if (EXPLICIT_CONTINUE_RE.test(current)) {
    return {
      action: "propose_and_wait",
      reason: `用户本次输入含明确继续执行意图，直接执行用户本次原话指令即可（这本身即用户指令，扩展不追加授权）；仍先核对现状。`,
    };
  }

  return {
    action: "propose_and_wait",
    reason: `未检出最近白名单检查失败（exitCode=null 视为未知而非失败）；默认保守建议：向用户简要汇报现状与 2–3 个可选下一步并等待指示，不擅自写新代码（不把助手 TODO 当用户授权）。`,
  };
}

export interface LifecycleSignals {
  lastHumanInteractiveAt: number | null;
  lastHumanText: string;
  lastAssistantActivityAt: number | null;
  lastAssistantEntryId: string | null;
}

export function extractLifecycleSignals(
  branch: readonly SessionEntry[],
  interactiveTexts?: ReadonlySet<string>,
  lastInteractiveInputAt?: number | null,
): LifecycleSignals {
  let lastHumanText = "";
  let lastHumanAt: number | null = null;
  let lastAssistantAt: number | null = null;
  let lastAssistantEntryId: string | null = null;

  for (const entry of branch) {
    if (entry.type !== "message") continue; // custom_message (role: custom) naturally excluded
    const msg = entry.message;
    const ts =
      typeof msg.timestamp === "number" && msg.timestamp > 0
        ? msg.timestamp
        : Number.isFinite(Date.parse(entry.timestamp))
          ? Date.parse(entry.timestamp)
          : 0;
    if (msg.role === "user") {
      const raw = stripReconcilePrefix(entryPlainTextSafe(msg));
      if (!raw) continue;
      if (interactiveTexts && interactiveTexts.size > 0 && !interactiveTexts.has(raw) && !interactiveTexts.has(entryPlainTextSafe(msg).trim())) {
        continue;
      }
      lastHumanText = raw;
      lastHumanAt = ts;
    } else if (msg.role === "assistant") {
      lastAssistantAt = ts;
      lastAssistantEntryId = entry.id;
    }
  }

  return {
    lastHumanInteractiveAt: lastInteractiveInputAt ?? lastHumanAt,
    lastHumanText,
    lastAssistantActivityAt: lastAssistantAt,
    lastAssistantEntryId,
  };
}

function entryPlainTextSafe(msg: unknown): string {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

// ============================================================================
// Read-only resume reconciliation
// ============================================================================

export interface ReconcileOptions {
  cwd: string;
  timeoutMs?: number;
  state?: RelayState | null;
  checks?: readonly CheckRecord[];
  openFailuresCount?: number;
  signals?: Partial<LifecycleSignals>;
  coldIdleMs?: number;
  currentInputText?: string;
  hasRelayCompaction?: boolean;
  now?: number;
  branchKeyHint?: string;
}

export interface ReconcileReport {
  ok: boolean;
  inGitRepo: boolean;
  gitAvailable: boolean;
  branchKey: string;
  head: string | null;
  headMatchesBaseline: boolean | null;
  diffStatLine: string;
  changedFilesCount: number;
  changedFilesPreview: string[];
  hashedCount: number;
  changedByHashes: string[];
  hashes: Record<string, string>;
  unchangedCount: number;
  unverifiableCount: number;
  timedOut: boolean;
  durationMs: number;
  decision: NextActionDecision;
  openFailuresCount: number;
  checks: CheckRecord[];
}

interface GitOut {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

const GIT_ENV_EXTRA: NodeJS.ProcessEnv = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_PAGER: "cat",
  LC_ALL: "C",
};

function safeRelPath(cwd: string, candidate: string): string | null {
  if (!candidate || candidate.includes("\0")) return null;
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate);
  const rel = relative(cwd, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.replace(/\\/g, "/");
}

export async function collectReconcile(options: ReconcileOptions): Promise<ReconcileReport> {
  const start = Date.now();
  const budget = Math.max(50, options.timeoutMs ?? 1_500);
  // Children time out slightly before the hard wall-clock cap so partial results settle inside budget.
  const childBudget = Math.max(30, budget - 80);
  const deadline = start + budget;

  const git = (args: readonly string[], timeoutMs: number): Promise<GitOut> =>
    spawnCapture("git", args, {
      cwd: options.cwd,
      timeoutMs,
      env: { ...process.env, ...GIT_ENV_EXTRA },
    });

  const now = () => options.now ?? Date.now();
  const buildDecision = (openFailuresCountFallback = 0): {
    decision: NextActionDecision;
    checks: CheckRecord[];
    openFailuresCount: number;
  } => {
    const checks = options.checks ? [...options.checks] : [];
    const s = options.signals ?? {};
    return {
      decision: decideNextAction({
        lastHumanInteractiveAt: s.lastHumanInteractiveAt ?? null,
        lastHumanText: options.currentInputText ?? s.lastHumanText ?? "",
        lastAssistantActivityAt: s.lastAssistantActivityAt ?? null,
        hasRelayCompaction: options.hasRelayCompaction,
        now: now(),
        coldIdleMs: options.coldIdleMs,
        checks,
        currentInputText: options.currentInputText,
      }),
      checks,
      openFailuresCount: options.openFailuresCount ?? openFailuresCountFallback,
    };
  };

  // Non-git short-circuit: rev-parse --is-inside-work-tree first; never write state.json in non-git.
  const inside = await git(["rev-parse", "--is-inside-work-tree"], Math.min(300, childBudget));
  if (inside.code !== 0 || !inside.stdout.includes("true")) {
    const base = buildDecision(0);
    return {
      ok: false,
      inGitRepo: false,
      gitAvailable: false,
      branchKey: options.branchKeyHint ?? "no-git",
      head: null,
      headMatchesBaseline: null,
      diffStatLine: "非 git 仓库（已短路，未运行其他 git 写操作或测试）",
      changedFilesCount: 0,
      changedFilesPreview: [],
      hashedCount: 0,
      changedByHashes: [],
      hashes: {},
      unchangedCount: 0,
      unverifiableCount: 0,
      timedOut: inside.timedOut,
      durationMs: Date.now() - start,
      ...base,
    };
  }

  const branchKey = options.branchKeyHint ?? "default";

  // Parallel git commands + hard wall-clock race (never hang past budget).
  const runParallel = async (): Promise<[GitOut, GitOut, GitOut, GitOut, GitOut]> => {
    return Promise.all([
      git(["rev-parse", "--verify", "HEAD"], Math.min(500, childBudget)),
      git(["symbolic-ref", "--short", "HEAD"], Math.min(300, childBudget)),
      git(["diff", "--stat", "--no-color", "HEAD", "--", "."], Math.min(900, childBudget)),
      git(["ls-files", "--modified", "--others", "--exclude-standard", "-z"], Math.min(900, childBudget)),
      git(["rev-parse", "HEAD"], Math.min(500, childBudget)),
    ]);
  };

  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutResult = new Promise<null>((res) => {
    wallTimer = setTimeout(() => res(null), Math.max(20, deadline - Date.now()));
    wallTimer.unref?.();
  });
  const parallelRes = await Promise.race([runParallel(), timeoutResult]);
  if (wallTimer) clearTimeout(wallTimer);

  let timedOut = parallelRes === null || inside.timedOut;
  let head: string | null = null;
  let branchName: string | null = null;
  let diffStat = "";
  let changedSafe: string[] = [];
  let hashes: Record<string, string> = {};
  let changedByHashes: string[] = [];
  let unchangedCount = 0;
  let unverifiableCount = 0;
  let hashedCount = 0;

  if (parallelRes) {
    const [headRes, symRes, diffRes, lsRes, fullHeadRes] = parallelRes;
    if (headRes.timedOut || diffRes.timedOut || lsRes.timedOut) timedOut = true;
    if (headRes.code === 0) head = headRes.stdout.trim().slice(0, 12) || null;
    if (symRes.code === 0 && symRes.stdout.trim()) branchName = symRes.stdout.trim();
    diffStat = (diffRes.stdout ?? "").trim().replace(/\s+/g, " ");
    // Compress diff stat summary to <= 500 bytes by keeping summary lines / short prefixes.
    diffStat = fitUtf8Bytes(diffStat, 500);

    if (lsRes.code === 0) {
      const seen = new Set<string>();
      for (const raw of lsRes.stdout.split("\0")) {
        const rel = safeRelPath(options.cwd, raw.trim());
        if (rel && !seen.has(rel)) {
          seen.add(rel);
          changedSafe.push(rel);
          if (changedSafe.length >= 200) break;
        }
      }
    }

    const resolvedKey = branchName || (head ? `detached:${head}` : branchKey);
    const bucket = options.state?.branches?.[resolvedKey] ?? options.state?.branches?.[branchKey] ?? options.state ?? null;
    const candidates: string[] = [];
    const cSeen = new Set<string>();
    for (const p of [...(bucket?.filesModified ?? []), ...changedSafe]) {
      const rel = safeRelPath(options.cwd, p);
      if (rel && !cSeen.has(rel)) {
        cSeen.add(rel);
        candidates.push(rel);
        if (candidates.length >= 24) break;
      }
    }

    const baseHashes = bucket?.touchedHashes ?? {};
    for (const rel of candidates) {
      if (Date.now() >= deadline - 10) {
        timedOut = true;
        break;
      }
      try {
        const abs = resolve(options.cwd, rel);
        const st = await stat(abs);
        if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
        const buf = await readFile(abs);
        const h = createHash("sha256").update(buf).digest("hex").slice(0, 12);
        hashes[rel] = h;
        hashedCount++;
        const baseH = baseHashes[rel];
        if (typeof baseH === "string" && baseH) {
          if (baseH === h) unchangedCount++;
          else changedByHashes.push(rel);
        } else {
          unverifiableCount++;
        }
      } catch {
        if (typeof baseHashes[rel] === "string" && baseHashes[rel]) {
          changedByHashes.push(rel);
          hashedCount++;
        }
      }
    }
    void fullHeadRes;
  }

  const resolvedBranchKey = branchName || (head ? `detached:${head}` : (options.branchKeyHint ?? "unknown"));
  const effectiveBucket = options.state?.branches?.[resolvedBranchKey] ?? options.state ?? null;
  const baselineHead = effectiveBucket?.lastHead ? effectiveBucket.lastHead.slice(0, 12) : undefined;
  const base = buildDecision();
  if (effectiveBucket?.checks && options.checks === undefined) {
    base.checks = effectiveBucket.checks;
  }

  return {
    ok: !timedOut || head !== null,
    inGitRepo: true,
    gitAvailable: true,
    branchKey: resolvedBranchKey,
    head,
    headMatchesBaseline: baselineHead ? head === baselineHead : null,
    diffStatLine: diffStat || (timedOut ? "采集超时/无 diff 摘要" : "无 diff --stat 输出"),
    changedFilesCount: changedSafe.length,
    changedFilesPreview: changedSafe.slice(0, 10).map((p) => p.slice(0, 120)),
    hashedCount,
    changedByHashes: changedByHashes.slice(0, 24),
    hashes,
    unchangedCount,
    unverifiableCount,
    timedOut,
    durationMs: Date.now() - start,
    ...base,
  };
}

/** Fixed-template reconcile card wrapped in <relay-reconcile> tags, UTF-8 <= 3,500 bytes. */
export function formatReconcileCard(report: ReconcileReport, now = Date.now()): string {
  const headCmp = !report.inGitRepo
    ? "非 git 仓库"
    : report.headMatchesBaseline === null ? "未记录上次基线" : report.headMatchesBaseline ? "一致" : "不一致";
  const headLine = !report.inGitRepo ? "非 git 仓库（已对账短路）" : `${report.head ?? "不可用"}（分支 ${report.branchKey}，与上次记录：${headCmp}）`;

  const changedLine = !report.inGitRepo
    ? "非 git 仓库，未采集 git diff"
    : report.changedFilesCount > 0
      ? `${report.changedFilesCount} 个文件；前 10 个：${report.changedFilesPreview.map((p) => `\`${p}\``).join("、")}${report.changedFilesCount > 10 ? " 等" : ""}`
      : "未检出变更文件";

  const hashChangeLine = report.changedByHashes.length > 0
    ? `内容 hash 已变 ${report.changedByHashes.length} 个：${report.changedByHashes.map((p) => `\`${p}\``).join("、")}`
    : report.inGitRepo
      ? "已核对基线的文件内容 hash 未变（未记录基线或跳过项不做断言）"
      : "非 git 仓库未做 hash 比对";

  const receipt = formatLastCheckReceipt(report.checks, now);
  const inner = [
    "RELAY 只读对账卡（代码机械生成）",
    `- HEAD：${headLine}`,
    `- git diff --stat HEAD 摘要：${fitUtf8Bytes(report.diffStatLine, 500)}`,
    `- 变更文件：${changedLine}`,
    `- 自上次记录后内容变化：${hashChangeLine}`,
    `- 下一步建议（${report.decision.action}）：${report.decision.reason}`,
    `- 历史未闭合失败锚点数：${report.openFailuresCount} 条`,
    `- ${receipt}`,
    "提示：不把助手旧 TODO 当用户新授权；旧检查是否仍有效请结合文件变化判断，可用 recall_history 核对原始记录。",
  ].join("\n");

  // Keep full <relay-reconcile>...</relay-reconcile> wrapper inside 3,500 bytes without cutting closing tag.
  const prefix = `${RECONCILE_TAG_OPEN}\n`;
  const suffix = `\n${RECONCILE_TAG_CLOSE}`;
  const overhead = Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(suffix, "utf8");
  const bodyBudget = 3_500 - overhead;
  const body = Buffer.byteLength(inner, "utf8") <= bodyBudget
    ? inner
    : inner.slice(0, utf8PrefixLength(inner, bodyBudget));
  return `${prefix}${body}${suffix}`;
}
