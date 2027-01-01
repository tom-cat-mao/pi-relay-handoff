import { entryPlainText } from "./text.ts";

/**
 * Resolve the command actually executed by a tool call, including SoL-Pi actionFusion's
 * edit/write `then_run: { command }` follow-up command.
 * Pure function; returns undefined when the tool does not run a shell command.
 */
export function extractFusedCommand(
  toolName: string | undefined,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!toolName || !args || typeof args !== "object") return undefined;
  if (toolName === "bash") {
    return typeof args.command === "string" && args.command.trim().length > 0
      ? args.command
      : undefined;
  }
  if (toolName === "edit" || toolName === "write") {
    const tr = args.then_run;
    if (tr && typeof tr === "object" && !Array.isArray(tr)) {
      const cmd = (tr as Record<string, unknown>).command;
      if (typeof cmd === "string" && cmd.trim().length > 0) return cmd;
    }
  }
  return undefined;
}

/** True when a toolResult carries a SoL-Pi then_run output marker or fused metadata marker. */
export function hasFusedRun(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as { content?: unknown; details?: unknown };
  if (entryPlainText(m, false).includes("[then_run:")) return true;
  if (m.details && typeof m.details === "object" && !Array.isArray(m.details)) {
    for (const k of Object.keys(m.details as Record<string, unknown>)) {
      if (/fused|then_?run/i.test(k)) return true;
    }
  }
  return false;
}
