import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig, type RelayConfig } from "./config.ts";
import {
  CompactMutex,
  RELAY_COMPACT_INSTRUCTION,
  handleSessionBeforeCompact,
  safeNotify,
  type CompactionMetaReport,
} from "./compact.ts";
import { RelayInputGate } from "./gate.ts";
import type { RelayDetails } from "./fact-floor.ts";
import {
  collectReconcile,
  decideNextAction,
  extractLifecycleSignals,
  formatReconcileCard,
} from "./lifecycle.ts";
import {
  RECALL_HISTORY_DESCRIPTION,
  RecallHistoryParamsSchema,
  runRecallHistory,
} from "./recall.ts";
import { extractPreviousNarrative } from "./serialize.ts";
import { SolPiTurnTracker } from "./solpi-compat.ts";
import {
  appendEvent,
  collectChecksFromEntries,
  computeFileHashes,
  defaultState,
  formatLastCheckReceipt,
  getBranchBucket,
  readState,
  resolveRelayDir,
  setBranchBucket,
  spawnCapture,
  writeState,
  type BranchBucket,
  type CheckRecord,
  type RelayState,
} from "./storage.ts";

export interface RelayExtensionOptions {
  config?: Partial<RelayConfig>;
  now?: () => number;
  stateDirOverride?: string;
}

export function createRelayExtension(options?: RelayExtensionOptions) {
  return function piRelayHandoff(pi: ExtensionAPI): void {
    const config: RelayConfig = options?.config
      ? { ...DEFAULT_CONFIG, ...options.config }
      : loadConfig();
    const now = () => (options?.now ? options.now() : Date.now());

    const mutex = new CompactMutex();
    let relayCommandCompacting = false;
    let cachedState: RelayState | null = null;
    let cachedChecks: CheckRecord[] = [];
    let checksDirty = false;
    let activeBranchKey = "default";
    const extensionInputTexts = new Set<string>();
    const activeCommandTimers = new Set<ReturnType<typeof setTimeout>>();

    const relayDirByCwd = new Map<string, Promise<string>>();
    const getRelayDir = (cwd: string): Promise<string> => {
      if (options?.stateDirOverride) return Promise.resolve(options.stateDirOverride);
      const cached = relayDirByCwd.get(cwd);
      if (cached) return cached;
      const p = resolveRelayDir(cwd);
      relayDirByCwd.set(cwd, p);
      return p;
    };

    const gitCheckByCwd = new Map<string, Promise<boolean>>();
    const isGitWorkTree = (cwd: string): Promise<boolean> => {
      const cached = gitCheckByCwd.get(cwd);
      if (cached) return cached;
      const p = (async () => {
        try {
          const r = await spawnCapture("git", ["rev-parse", "--is-inside-work-tree"], {
            cwd,
            timeoutMs: 400,
            env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
          });
          return r.code === 0 && r.stdout.includes("true");
        } catch {
          return false;
        }
      })();
      gitCheckByCwd.set(cwd, p);
      return p;
    };

    const gitBranchName = async (cwd: string): Promise<string> => {
      try {
        const r = await spawnCapture("git", ["symbolic-ref", "--short", "HEAD"], { cwd, timeoutMs: 300, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } });
        if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
      } catch {
        // Ignore
      }
      return "default";
    };

    const solPiTurnTracker = new SolPiTurnTracker({ now });

    const gate = new RelayInputGate({
      config,
      getCachedState: () => cachedState,
      now,
      onReconcileReport: (report, branch) => {
        if (!report.inGitRepo) return; // Never create state.json for non-git repos.
        const baseBucket: BranchBucket = getBranchBucket(cachedState, report.branchKey) ?? {
          branchKey: report.branchKey,
          updatedAt: now(),
          openFailures: cachedState?.openFailures ?? [],
          filesModified: cachedState?.filesModified ?? [],
          checks: report.checks,
        };
        const nextBucket: BranchBucket = {
          ...baseBucket,
          lastHead: report.head ?? baseBucket.lastHead,
          touchedHashes: { ...(baseBucket.touchedHashes ?? {}), ...report.hashes },
          checks: report.checks,
          updatedAt: now(),
        };
        activeBranchKey = report.branchKey;
        cachedState = setBranchBucket(cachedState, report.branchKey, nextBucket);
        void persistStateForCwd(cwdRef, report.branchKey);
      },
    });

    let cwdRef = "";

    // Serialize state writes (atomic .tmp + rename in writeState).
    let writeChain: Promise<void> = Promise.resolve();
    const enqueueWrite = (job: () => Promise<void>): Promise<void> => {
      const next = writeChain.then(job).catch(() => {});
      writeChain = next;
      return next;
    };

    const persistStateForCwd = (cwd: string, branchKey: string): Promise<void> =>
      enqueueWrite(async () => {
        if (!cwd || !cachedState) return;
        if (!(await isGitWorkTree(cwd))) return; // No state.json in non-git directories.
        const dir = await getRelayDir(cwd);
        await writeState(dir, cachedState);
      });

    const handleCompactionMeta = (ctx: ExtensionContext, report: CompactionMetaReport) => {
      cwdRef = ctx.cwd;
      void (async () => {
        try {
          if (!(await isGitWorkTree(ctx.cwd))) return; // non-git: no state.json writes.
          const branchKey = await gitBranchName(ctx.cwd);
          activeBranchKey = branchKey;
          const branch = ctx.sessionManager.getBranch();
          cachedChecks = collectChecksFromEntries(branch);
          const prevBucket = getBranchBucket(cachedState, branchKey);
          const hashes = await computeFileHashes(ctx.cwd, report.modifiedFiles, 24);
          const bucket: BranchBucket = {
            branchKey,
            updatedAt: now(),
            lastHandoffAt: now(),
            coveredThroughEntryId: report.coveredThroughEntryId,
            userConstraintsCount: report.relayDetails.hardConstraints.length,
            openFailures: report.relayDetails.openFailures.map((f) => ({
              id: f.id,
              offset: f.offset,
              sig: f.sig,
              totalChars: f.totalChars,
            })),
            filesModified: report.modifiedFiles,
            checks: cachedChecks,
            lastHead: prevBucket?.lastHead,
            touchedHashes: { ...(prevBucket?.touchedHashes ?? {}), ...hashes },
          };
          cachedState = setBranchBucket(cachedState, branchKey, bucket);
          // Mirror active branch fields on top-level for backwards-compatible readers.
          cachedState = {
            ...cachedState,
            coveredThroughEntryId: bucket.coveredThroughEntryId,
            openFailures: bucket.openFailures,
            filesModified: bucket.filesModified,
            checks: cachedChecks,
          };
          const dir = await getRelayDir(ctx.cwd);
          await enqueueWrite(() => writeState(dir, cachedState!));
          // events.jsonl strictly metadata-only (whitelist inside appendEvent, never summary/chat text).
          await appendEvent(dir, {
            event: "compact",
            reason: report.reason,
            llmUsed: report.llmUsed,
            model: report.model,
            llmFallback: report.llmFallback,
            ...(report.fallbackCode ? { fallbackCode: report.fallbackCode } : {}),
            durationMs: report.durationMs,
            tokensBefore: report.tokensBefore,
            tokensAfterEst: report.tokensAfterEst,
            coveredCount: report.coveredCount,
            input: report.inputTokens,
            output: report.outputTokens,
            cacheRead: report.cacheRead,
            cacheWrite: report.cacheWrite,
          }, now());
        } catch {
          // Storage failures never break compaction.
        }
      })();
    };

    // =========================================================================
    // 1. Top-level one-time tool registration (never setActiveTools)
    // =========================================================================
    pi.registerTool({
      name: "recall_history",
      label: "Recall history",
      description: RECALL_HISTORY_DESCRIPTION,
      promptSnippet: "首选 entry_id+query 条目内定点搜索或 entry_id+offset 跳读原始会话记录（只读）",
      parameters: RecallHistoryParamsSchema,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const result = runRecallHistory(params, {
            entries: ctx.sessionManager.getEntries(),
            branch: ctx.sessionManager.getBranch(),
            sessionManager: ctx.sessionManager,
          });
          return { content: result.content, details: result.details };
        } catch (err) {
          return {
            content: [{ type: "text", text: `recall_history 异常已捕获：${err instanceof Error ? err.name : "Error"}（unknown/未查到，请缩小参数重试）` }],
            details: { ok: false, error: "tool_exception_caught" },
          };
        }
      },
    });

    // =========================================================================
    // 2. Hooks
    // =========================================================================
    pi.on("session_before_compact", (event, ctx) =>
      handleSessionBeforeCompact(event, ctx, {
        config,
        // Command-only marker: true only while /relay-compact or /relay compact is running ctx.compact.
        isColdGateCompacting: () => relayCommandCompacting,
        excludeUserTexts: extensionInputTexts,
        onCompactionMeta: (r) => handleCompactionMeta(ctx, r),
        shouldYieldThresholdToSolPi: (ev) => {
          let ctxAborted = false;
          try {
            ctxAborted = ctx.signal?.aborted === true;
          } catch {
            ctxAborted = false;
          }
          return solPiTurnTracker.shouldYieldThresholdToSolPi(ctxAborted || ev.signal?.aborted === true, ev.branchEntries);
        },
      }),
    );

    pi.on("input", async (event, ctx) => {
      cwdRef = ctx.cwd;
      if (event.source !== "extension") solPiTurnTracker.clear();
      if (event.source === "extension") {
        const t = event.text.trim();
        if (t) {
          extensionInputTexts.add(t);
          while (extensionInputTexts.size > 2_000) {
            const first = extensionInputTexts.values().next().value;
            if (typeof first === "string") extensionInputTexts.delete(first);
            else break;
          }
        }
      }
      // Never compacts here; returns continue unchanged.
      return gate.handleInput(event, ctx);
    });

    pi.on("before_agent_start", (event, ctx) => gate.handleBeforeAgentStart(event, ctx));

    pi.on("session_compact", (event, ctx) => {
      solPiTurnTracker.clear();
      cwdRef = ctx.cwd;
      gate.notifySessionCompact(event);
      if (event.compactionEntry?.details && typeof event.compactionEntry.details === "object" && "relay" in event.compactionEntry.details) {
        const r = (event.compactionEntry.details as { relay?: RelayDetails }).relay;
        if (r) {
          // In-memory mirror update (persisted by handleCompactionMeta if our compaction ran).
          cachedChecks = collectChecksFromEntries(ctx.sessionManager.getBranch());
        }
      }
    });

    pi.on("tool_result", (event, ctx) => {
      if (event.toolName !== "bash" && event.toolName !== "edit" && event.toolName !== "write") return undefined;
      if (event.toolName !== "bash") {
        const text = Array.isArray(event.content)
          ? event.content.map((b) => (b && b.type === "text" ? b.text : "")).join("\n")
          : "";
        if (!text.includes("[then_run:") && !text.trim()) return undefined;
      }
      cachedCwdUpdate(ctx);
      cachedChecks = collectChecksFromEntries(ctx.sessionManager.getBranch());
      checksDirty = true;
      return undefined;
    });

    function cachedCwdUpdate(ctx: ExtensionContext): void {
      cwdRef = ctx.cwd;
    }

    pi.on("turn_end", (event, ctx) => {
      solPiTurnTracker.onTurnEnd(event);
      if (!checksDirty) return undefined;
      checksDirty = false;
      cachedChecks = collectChecksFromEntries(ctx.sessionManager.getBranch());
      void (async () => {
        if (!(await isGitWorkTree(ctx.cwd))) return;
        const bk = await gitBranchName(ctx.cwd);
        activeBranchKey = bk;
        const prev = getBranchBucket(cachedState, bk);
        const bucket: BranchBucket = {
          branchKey: bk,
          updatedAt: now(),
          openFailures: prev?.openFailures ?? cachedState?.openFailures ?? [],
          filesModified: prev?.filesModified ?? cachedState?.filesModified ?? [],
          checks: cachedChecks,
          lastHead: prev?.lastHead,
          touchedHashes: prev?.touchedHashes,
        };
        cachedState = setBranchBucket(cachedState, bk, bucket);
        void persistStateForCwd(ctx.cwd, bk);
      })();
      return undefined;
    });

    pi.on("session_start", (event, ctx) => {
      cwdRef = ctx.cwd;
      gate.notifySessionStart(ctx, event?.reason);
      cachedChecks = collectChecksFromEntries(ctx.sessionManager.getBranch());
      void (async () => {
        try {
          if (!(await isGitWorkTree(ctx.cwd))) return;
          const dir = await getRelayDir(ctx.cwd);
          cachedState = await readState(dir);
        } catch {
          cachedState = null;
        }
      })();
    });

    pi.on("session_shutdown", async () => {
      solPiTurnTracker.clear();
      gate.dispose();
      for (const t of activeCommandTimers) clearTimeout(t);
      activeCommandTimers.clear();
      checksDirty = false;
      await Promise.race([
        writeChain,
        new Promise<void>((r) => {
          const t = setTimeout(r, 200);
          t.unref?.();
        }),
      ]);
    });

    // =========================================================================
    // 3. Commands: relay-compact (explicit safe compact), relay (status/export/reconcile + compact alias), relay-reconcile
    // =========================================================================
    const runRelayCompactSafely = async (ctx: ExtensionCommandContext): Promise<void> => {
      if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
        ctx.ui.notify("Relay: 当前会话仍在运行（!ctx.isIdle()），请等当前回合结束后再执行 /relay-compact", "warning");
        return;
      }
      if (!mutex.tryAcquire()) {
        ctx.ui.notify("Relay: 已有压缩任务正在进行，请稍候（compactMutex 已锁定）", "warning");
        return;
      }

      try {
        const outcome = await new Promise<{ ok: boolean; message: string; watchdog?: boolean }>((resolvePromise) => {
          let settled = false;
          const watchdogMs = config.llmTimeoutMs * 3 + 20_000;
          const finish = (r: { ok: boolean; message: string; watchdog?: boolean }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            activeCommandTimers.delete(timer);
            resolvePromise(r);
          };
          const timer = setTimeout(() => {
            // Watchdog only warns; never pretends cancelled or releases an input (none held here).
            safeNotify(
              ctx,
              "Relay: 后台压缩可能仍在完成，请勿立即发消息，可用 /session 查看（压缩看门狗已触发）",
              "warning",
            );
            finish({ ok: false, watchdog: true, message: "watchdog" });
          }, watchdogMs);
          timer.unref?.();
          activeCommandTimers.add(timer);

          relayCommandCompacting = true;
          try {
            // ctx.compact exists on ExtensionContext (types.d.ts:276), returns void and calls callbacks.
            ctx.compact({
              customInstructions: RELAY_COMPACT_INSTRUCTION,
              onComplete: (result) => {
                const relayInfo =
                  result?.details && typeof result.details === "object" && "relay" in result.details
                    ? (result.details as { relay?: RelayDetails }).relay
                    : undefined;
                const cov = relayInfo?.coveredThroughEntryId ? `，覆盖至 entry ${relayInfo.coveredThroughEntryId}` : "";
                const modeNote = relayInfo?.llmFallback ? "（纯机械 FactFloor）" : "";
                finish({ ok: true, message: `Relay 交接摘要已写入${modeNote}${cov}，tokensBefore=${result?.tokensBefore ?? "?"}` });
              },
              onError: (err) => {
                finish({ ok: false, message: err instanceof Error ? err.message : String(err ?? "unknown") });
              },
            });
          } catch (err) {
            finish({ ok: false, message: err instanceof Error ? err.message : String(err) });
          }
        });

        if (outcome.watchdog) return; // already notified with the exact watchdog warning
        if (outcome.ok) {
          safeNotify(ctx, outcome.message, "info");
        } else if (/cancel/i.test(outcome.message)) {
          safeNotify(ctx, `Relay 压缩已取消（${outcome.message}）`, "info");
        } else {
          safeNotify(ctx, `Relay 压缩未完成：${outcome.message.slice(0, 120)}`, "warning");
        }
      } finally {
        relayCommandCompacting = false;
        mutex.release();
      }
    };

    const runReadonlyReconcileCommand = async (ctx: ExtensionCommandContext): Promise<void> => {
      const branch = ctx.sessionManager.getBranch();
      const checks = collectChecksFromEntries(branch);
      const signals = extractLifecycleSignals(branch, undefined, gate.getLastInteractiveInputAt());
      const state = cachedState;
      const report = await collectReconcile({
        cwd: ctx.cwd,
        timeoutMs: config.reconcileTimeoutMs,
        state,
        checks,
        signals,
        coldIdleMs: config.coldIdleMs,
        now: now(),
      });

      if (report.inGitRepo) {
        activeBranchKey = report.branchKey;
        const prevBucket = getBranchBucket(cachedState, report.branchKey);
        const nextBucket: BranchBucket = {
          branchKey: report.branchKey,
          updatedAt: now(),
          lastHandoffAt: prevBucket?.lastHandoffAt,
          coveredThroughEntryId: prevBucket?.coveredThroughEntryId,
          openFailures: prevBucket?.openFailures ?? state?.openFailures ?? [],
          filesModified: prevBucket?.filesModified ?? state?.filesModified ?? [],
          checks,
          lastHead: report.head ?? prevBucket?.lastHead,
          touchedHashes: { ...(prevBucket?.touchedHashes ?? {}), ...report.hashes },
        };
        cachedState = setBranchBucket(cachedState, report.branchKey, nextBucket);
        void persistStateForCwd(ctx.cwd, report.branchKey);
      }
      ctx.ui.notify(formatReconcileCard(report, now()), "info");
    };

    pi.registerCommand("relay-compact", {
      description: "用配置的便宜摘要模型安全生成交接压缩摘要（手动显式触发，带回调与看门狗提示）",
      handler: async (_args, ctx) => runRelayCompactSafely(ctx),
    });

    pi.registerCommand("relay-reconcile", {
      description: "执行一次只读仓库对账并通知结果（不运行测试，不修改文件）",
      handler: async (_args, ctx) => runReadonlyReconcileCommand(ctx),
    });

    pi.registerCommand("relay", {
      description: "Relay 状态与只读账本：status | export [path] | reconcile | compact（转发到安全压缩）",
      getArgumentCompletions: (prefix) => {
        const subs = ["status", "export", "reconcile", "compact"].filter((s) => s.startsWith(prefix));
        return subs.length > 0 ? subs.map((s) => ({ value: s, label: `/relay ${s}` })) : null;
      },
      handler: async (args, ctx) => {
        const m = /^(\S*)(?:\s+([\s\S]*))?$/.exec(args.trim());
        const sub = (m?.[1] || "status").toLowerCase();
        const rest = (m?.[2] || "").trim();
        cwdRef = ctx.cwd;

        if (sub === "compact") {
          await runRelayCompactSafely(ctx);
          return;
        }

        if (sub === "status") {
          const branch = ctx.sessionManager.getBranch();
          const checks = collectChecksFromEntries(branch);
          const signals = extractLifecycleSignals(branch, undefined, gate.getLastInteractiveInputAt());
          const decision = decideNextAction({
            lastHumanInteractiveAt: signals.lastHumanInteractiveAt,
            lastHumanText: signals.lastHumanText,
            lastAssistantActivityAt: signals.lastAssistantActivityAt,
            now: now(),
            checks,
            coldIdleMs: config.coldIdleMs,
          });
          const bucket = getBranchBucket(cachedState, activeBranchKey);
          let tokensText = "未知";
          try {
            tokensText = String(ctx.getContextUsage()?.tokens ?? "null");
          } catch {
            tokensText = "不可用";
          }
          const text = [
            `Relay (pi-relay-handoff) 状态：enabled=${config.enabled} mode=${config.mode}`,
            `模型路由：summaryModel=${config.summaryModel}，upgradeModel=${config.upgradeModel || "（禁用升级）"}，thinking=${config.thinkingLevel}，llmTimeoutMs=${config.llmTimeoutMs}，maxUpgradePerDay=${config.maxUpgradePerDay}`,
            `接管开关：threshold=${config.interceptAutoThreshold}，manualSlash=${config.interceptManualSlashCompact}；冷会话提醒=${config.coldInputGate}（input 永不自动 compact）`,
            `当前上下文 tokens：${tokensText}；分支账本键：${activeBranchKey}`,
            `未闭合报错镜像：${(bucket?.openFailures ?? cachedState?.openFailures ?? []).length} 条；硬约束数：${(bucket as unknown as { hardConstraints?: unknown[] })?.hardConstraints?.length ?? "见 details.relay"}`,
            `下一步建议：${decision.action} — ${decision.reason}`,
            formatLastCheckReceipt(checks, now()),
            `提示：显式压缩请用 /relay-compact；只读对账请用 /relay reconcile 或 /relay-reconcile。`,
          ].join("\n");
          ctx.ui.notify(text, "info");
          return;
        }

        if (sub === "reconcile") {
          await runReadonlyReconcileCommand(ctx);
          return;
        }

        if (sub === "export") {
          const outPath = rest
            ? (isAbsolute(rest) ? resolve(rest) : resolve(ctx.cwd, rest))
            : join(ctx.cwd, "HANDOFF.md");
          if (outPath.replace(/\\/g, "/").split("/").includes(".git")) {
            ctx.ui.notify(`Relay: 拒绝导出到 .git 内部（${outPath}）`, "error");
            return;
          }
          const branch = ctx.sessionManager.getBranch();
          const checks = collectChecksFromEntries(branch);
          const decision = decideNextAction({
            lastHumanInteractiveAt: gate.getLastInteractiveInputAt(),
            checks,
            now: now(),
          });
          const latestComp = [...branch].reverse().find((e) => e.type === "compaction");
          const latestSummary = latestComp && latestComp.type === "compaction" ? latestComp.summary : "";
          const narrative = extractPreviousNarrative(latestSummary, 6_000);
          const openMirror = getBranchBucket(cachedState, activeBranchKey)?.openFailures ?? cachedState?.openFailures ?? [];
          const filesMirror = getBranchBucket(cachedState, activeBranchKey)?.filesModified ?? cachedState?.filesModified ?? [];

          const md = [
            "# HANDOFF（Relay 只读导出）",
            "",
            `- 导出日期（UTC）：${new Date(now()).toISOString().slice(0, 10)}`,
            `- 工作目录：${ctx.cwd}`,
            "",
            "## 下一步建议（机械证据规则；助手 TODO 不等于授权）",
            `**${decision.action}** — ${decision.reason}`,
            "",
            "## 未闭合报错镜像（供参考，状态可能已修复待核对）",
            ...(openMirror.length ? openMirror.slice(0, 20).map((f) => `- entry=${f.id} offset=${f.offset}（总长 ${f.totalChars}）：${f.sig}`) : ["- 无记录"]),
            "",
            "## 历史检查回执（仅记录发生过什么，未重跑测试）",
            formatLastCheckReceipt(checks, now()),
            "",
            "## 修改文件记录",
            ...(filesMirror.length ? filesMirror.slice(0, 80).map((p) => `- ${p}`) : ["- 无记录"]),
            "",
            "## 最近交接叙事",
            narrative || "（尚无交接叙事；可用 /relay-compact 生成）",
            "",
          ].join("\n");

          try {
            await mkdir(dirname(outPath), { recursive: true });
            await writeFile(outPath, md, "utf8");
            const rel = relative(ctx.cwd, outPath);
            let trackedNote = "未自动加入 git 跟踪";
            if (!rel.startsWith("..") && !isAbsolute(rel)) {
              const chk = await spawnCapture("git", ["ls-files", "--error-unmatch", "--", rel], { cwd: ctx.cwd, timeoutMs: 300 });
              trackedNote = chk.code === 0 ? "当前已被 git 跟踪" : chk.code !== null ? "当前未被 git 跟踪" : trackedNote;
            }
            ctx.ui.notify(
              `已导出 HANDOFF.md 到 ${outPath}\n${trackedNote}。Relay 不修改 .gitignore / .git/info/exclude，不自动 commit；是否提交由你决定。`,
              "info",
            );
          } catch (err) {
            ctx.ui.notify(`导出失败：${err instanceof Error ? err.message : String(err)}`, "error");
          }
          return;
        }

        ctx.ui.notify("用法：/relay [status|export [path]|reconcile|compact]；独立命令：/relay-compact、/relay-reconcile", "info");
      },
    });
  };
}

export default createRelayExtension();
