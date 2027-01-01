#!/usr/bin/env node
/**
 * Real Pi CLI smoke test in an isolated temporary agent directory.
 * Set RELAY_SMOKE_MODEL="provider/model" to use any model you have credentials for
 * (default: kimi-coding/k3.2-flash).
 * Never writes to ~/.pi/agent: uses --agent-dir + PI_CODING_AGENT_DIR pointed at a temp dir,
 * writes minimal settings.json (no user packages/extensions), symlinks read-only model catalogs,
 * and COPIES auth.json so an OAuth token refresh can never touch the real ~/.pi/agent/auth.json.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME_AGENT = process.env.PI_SOURCE_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const EXT_PATH = new URL("../src/index.ts", import.meta.url).pathname;
const MODEL_SPEC = process.env.RELAY_SMOKE_MODEL || "kimi-coding/k3.2-flash";
const DEFAULT_PROVIDER = MODEL_SPEC.includes("/") ? MODEL_SPEC.split("/")[0] : "kimi-coding";
const realAuthHashBefore = createHash("sha256").update(fs.readFileSync(path.join(HOME_AGENT, "auth.json"))).digest("hex");

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-smoke-agent-"));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-smoke-cwd-"));
fs.writeFileSync(
  path.join(agentDir, "settings.json"),
  JSON.stringify({ defaultProvider: DEFAULT_PROVIDER, defaultModel: MODEL_SPEC.split("/").slice(1).join("/") || MODEL_SPEC }, null, 2),
  "utf8",
);
for (const name of ["models.json", "models-store.json"]) {
  const src = path.join(HOME_AGENT, name);
  if (fs.existsSync(src)) fs.symlinkSync(src, path.join(agentDir, name));
}
// Copy auth.json so Pi never writes refresh tokens back through a symlink to ~/.pi/agent.
fs.copyFileSync(path.join(HOME_AGENT, "auth.json"), path.join(agentDir, "auth.json"));
fs.chmodSync(path.join(agentDir, "auth.json"), 0o600);

function runPi(prompt) {
  const args = [
    "--agent-dir", agentDir,
    "-p",
    "--no-session",
    "--mode", "json",
    "--model", MODEL_SPEC,
    "--thinking", "low",
    "-e", EXT_PATH,
    prompt,
  ];
  const res = spawnSync("pi", args, {
    cwd: workDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 90_000,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: res.status, signal: res.signal, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error?.message };
}

function parseJsonLines(out) {
  const events = [];
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { events.push(JSON.parse(t)); } catch { /* ignore non-json lines */ }
  }
  return events;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === "text" ? b.text : "")).join("");
  return "";
}

console.log("Smoke agentDir:", agentDir);
const r1 = runPi("只回复 OK");
const ev1 = parseJsonLines(r1.stdout);
const extErrors1 = ev1.filter((e) => e.type === "extension_error" || (e.type === "error" && /extension/i.test(JSON.stringify(e))));
const assistantTexts1 = ev1
  .filter((e) => e.type === "message_end" && e.message?.role === "assistant")
  .map((e) => textFromContent(e.message.content));
const extStderrErrors1 = r1.stderr.split("\n").filter((l) => /extension/i.test(l) && /(error|failed|exception)/i.test(l));

let sessionsDirExists = fs.existsSync(path.join(agentDir, "sessions"));
let sessionFiles = [];
if (sessionsDirExists) {
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".jsonl")) sessionFiles.push(p);
    }
  };
  walk(path.join(agentDir, "sessions"));
}

console.log("\n[Smoke 1: load extension + model reply 'OK']");
console.log("exit code:", r1.status, "signal:", r1.signal, "spawn error:", r1.error ?? "none");
console.log("extension_error events:", extErrors1.length);
console.log("stderr extension error lines:", JSON.stringify(extStderrErrors1));
console.log("session jsonl files under --no-session:", sessionFiles.length);
console.log("assistant final texts:", JSON.stringify(assistantTexts1.slice(-2)));
if (extStderrErrors1.length) console.log("stderr sample:", r1.stderr.slice(0, 1500));

const r2 = runPi("请调用 recall_history 工具查询 keyword_xyz，然后把结果里的 unknown 或提示简短复述给我");
const ev2 = parseJsonLines(r2.stdout);
const toolCalls = [];
for (const e of ev2) {
  if (e.type === "tool_execution_start" && e.toolName) toolCalls.push(String(e.toolName));
  const msg = e.message;
  if (msg && Array.isArray(msg.content)) {
    for (const b of msg.content) if (b?.type === "toolCall") toolCalls.push(String(b.name));
  }
}
const toolResultTexts = ev2
  .filter((e) => e.type === "message_end" && e.message?.role === "toolResult")
  .map((e) => textFromContent(e.message.content));
const extStderrErrors2 = r2.stderr.split("\n").filter((l) => /extension/i.test(l) && /(error|failed|exception)/i.test(l));
const recallCalled = toolCalls.includes("recall_history");

console.log("\n[Smoke 2: real model invokes recall_history tool]");
console.log("exit code:", r2.status, "signal:", r2.signal);
console.log("tool calls seen:", JSON.stringify([...new Set(toolCalls)]));
console.log("recall_history called:", recallCalled);
console.log("tool result sample (first 240 chars):", JSON.stringify((toolResultTexts.find((t) => t.length > 0) ?? "").slice(0, 240)));
console.log("stderr extension error lines:", JSON.stringify(extStderrErrors2));

const realAuthHashAfter = createHash("sha256").update(fs.readFileSync(path.join(HOME_AGENT, "auth.json"))).digest("hex");
console.log("\n~/.pi/agent/auth.json sha256 unchanged:", realAuthHashBefore === realAuthHashAfter);

const ok1 = r1.status === 0 && extErrors1.length === 0 && extStderrErrors1.length === 0 && sessionFiles.length === 0 && assistantTexts1.some((t) => /OK/.test(t));
const ok2 = r2.status === 0 && recallCalled && extStderrErrors2.length === 0 && realAuthHashBefore === realAuthHashAfter;
console.log("\nSMOKE_RESULT:", JSON.stringify({ ok1, ok2, pass: ok1 && ok2, agentDir, workDir }));
process.exit(ok1 && ok2 ? 0 : 1);
