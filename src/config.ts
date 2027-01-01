import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type RelayMode = "hybrid" | "mechanical";

export interface RelayConfig {
  enabled: boolean;
  mode: RelayMode;
  summaryModel: string;
  upgradeModel: string;
  thinkingLevel: ThinkingLevel;
  allowMainModelFallback: boolean;
  maxUpgradePerDay: number;
  llmTimeoutMs: number;
  summaryMaxTokens: number;
  maxNarrativeChars: number;
  keepRecentTokens: number;
  coldInputGate: boolean;
  coldIdleMs: number;
  coldMinTokens: number;
  interceptAutoThreshold: boolean;
  interceptManualSlashCompact: boolean;
  autoReconcileOnColdResume: boolean;
  reconcileTimeoutMs: number;
  soLpiCompat: boolean;
}

export const DEFAULT_CONFIG: Readonly<RelayConfig> = Object.freeze({
  enabled: true,
  mode: "hybrid",
  summaryModel: "kimi-coding/k3.2-flash",
  upgradeModel: "kimi-coding/k3.1-pro",
  thinkingLevel: "low",
  allowMainModelFallback: false,
  maxUpgradePerDay: 3,
  llmTimeoutMs: 30_000,
  summaryMaxTokens: 16_384,
  maxNarrativeChars: 1_000,
  keepRecentTokens: 12_000,
  // coldInputGate 只控制冷会话非阻塞 notify 提醒，不在 input 自动触发 ctx.compact。
  coldInputGate: true,
  coldIdleMs: 30 * 60 * 1000,
  coldMinTokens: 50_000,
  interceptAutoThreshold: true,
  interceptManualSlashCompact: true,
  autoReconcileOnColdResume: true,
  reconcileTimeoutMs: 1_500,
  soLpiCompat: true,
});

const ALLOWED_THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function defaultAgentDir(): string {
  try {
    const dir = getAgentDir();
    if (typeof dir === "string" && dir.length > 0) return dir;
  } catch {
    // Fall back to ~/.pi/agent when getAgentDir is unavailable in a minimal host.
  }
  return join(homedir(), ".pi", "agent");
}

export function getConfigPath(agentDir?: string): string {
  return join(agentDir ?? defaultAgentDir(), "relay-handoff.json");
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Pure merge + validation: unknown keys are ignored, invalid values fall back to defaults.
 * Never mutates the input and never touches the filesystem.
 */
export function mergeConfig(raw: unknown): RelayConfig {
  const cfg: RelayConfig = { ...DEFAULT_CONFIG };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cfg;
  const obj = raw as Record<string, unknown>;

  for (const key of [
    "enabled",
    "coldInputGate",
    "interceptAutoThreshold",
    "interceptManualSlashCompact",
    "autoReconcileOnColdResume",
    "allowMainModelFallback",
    "soLpiCompat",
  ] as const) {
    if (typeof obj[key] === "boolean") cfg[key] = obj[key] as boolean;
  }

  if (obj.mode === "hybrid" || obj.mode === "mechanical") cfg.mode = obj.mode;
  if (isNonEmptyString(obj.summaryModel)) cfg.summaryModel = obj.summaryModel.trim();
  // Empty string is an explicit opt-out of upgrade retries; non-strings are invalid.
  if (typeof obj.upgradeModel === "string") cfg.upgradeModel = obj.upgradeModel.trim();

  if (
    typeof obj.thinkingLevel === "string" &&
    ALLOWED_THINKING_LEVELS.has(obj.thinkingLevel)
  ) {
    cfg.thinkingLevel = obj.thinkingLevel as ThinkingLevel;
  }

  if (isNonNegativeInt(obj.maxUpgradePerDay)) cfg.maxUpgradePerDay = obj.maxUpgradePerDay;
  if (isPositiveInt(obj.llmTimeoutMs)) cfg.llmTimeoutMs = obj.llmTimeoutMs;
  if (isPositiveInt(obj.summaryMaxTokens)) cfg.summaryMaxTokens = obj.summaryMaxTokens;
  if (isPositiveInt(obj.maxNarrativeChars)) cfg.maxNarrativeChars = obj.maxNarrativeChars;
  if (isPositiveInt(obj.keepRecentTokens)) cfg.keepRecentTokens = obj.keepRecentTokens;
  if (isPositiveInt(obj.coldIdleMs)) cfg.coldIdleMs = obj.coldIdleMs;
  if (isNonNegativeInt(obj.coldMinTokens)) cfg.coldMinTokens = obj.coldMinTokens;
  if (isPositiveInt(obj.reconcileTimeoutMs)) cfg.reconcileTimeoutMs = obj.reconcileTimeoutMs;

  return cfg;
}

/**
 * Read ~/.pi/agent/relay-handoff.json once (read-only). Missing, unreadable or invalid
 * JSON yields defaults. Never creates or writes this file.
 */
export function loadConfig(options?: { configPath?: string; agentDir?: string }): RelayConfig {
  const path = options?.configPath ?? getConfigPath(options?.agentDir);
  try {
    const text = readFileSync(path, "utf8");
    return mergeConfig(JSON.parse(text));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
