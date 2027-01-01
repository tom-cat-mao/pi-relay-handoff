import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const SOL_RECEIPT_MARKER = "sol_pi_evidence_receipt_v1";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface ReceiptInfo {
  sourceSha256: string;
  sourceBytes?: number;
  status?: string;
  uncertain?: string;
  sourceArtifact?: string;
  quotes: Array<{ kind?: string; line?: number; text: string }>;
}

/** Quick check: text carries the SoL-Pi reducer receipt header marker. */
export function isReceiptCandidate(text: string): boolean {
  return typeof text === "string" && text.indexOf(SOL_RECEIPT_MARKER) >= 0;
}

function detailsSourceSha256(details: unknown): string | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const reducer = (details as Record<string, unknown>).evidencePreservingReducer;
  if (!reducer || typeof reducer !== "object" || Array.isArray(reducer)) return undefined;
  const sha = (reducer as Record<string, unknown>).sourceSha256;
  return typeof sha === "string" && SHA256_HEX_RE.test(sha) ? sha : undefined;
}

function detailsSourceBytes(details: unknown): number | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const reducer = (details as Record<string, unknown>).evidencePreservingReducer;
  if (!reducer || typeof reducer !== "object" || Array.isArray(reducer)) return undefined;
  const bytes = (reducer as Record<string, unknown>).sourceBytes;
  return typeof bytes === "number" && Number.isInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

/**
 * Parse a SoL-Pi evidence-preserving-reducer receipt into structured fields using
 * plain line/indexOf slicing (no backtracking regexes on untrusted content).
 * Returns null if text is not a receipt, hashes are malformed, or text/details sha256 disagree.
 */
export function parseReceiptInfo(text: string, details?: unknown): ReceiptInfo | null {
  if (!isReceiptCandidate(text)) return null;
  const lines = text.split("\n");
  let startIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(SOL_RECEIPT_MARKER)) {
      startIdx = i;
      break;
    }
  }

  let hashFromText: string | undefined;
  let sourceBytes: number | undefined;
  let status: string | undefined;
  let uncertain: string | undefined;
  let sourceArtifact: string | undefined;
  const quotes: Array<{ kind?: string; line?: number; text: string }> = [];

  for (let i = startIdx; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("source_sha256=")) {
      const v = line.slice("source_sha256=".length).trim();
      if (SHA256_HEX_RE.test(v)) hashFromText = v;
    } else if (line.startsWith("source_bytes=")) {
      const n = Number(line.slice("source_bytes=".length).trim());
      if (Number.isInteger(n) && n >= 0) sourceBytes = n;
    } else if (line.startsWith("status=")) {
      status = line.slice("status=".length).trim();
    } else if (line.startsWith("uncertain=")) {
      uncertain = line.slice("uncertain=".length).trim();
    } else if (line.startsWith("source_artifact=")) {
      sourceArtifact = line.slice("source_artifact=".length).trim();
    }

    const qi = line.indexOf("quote=");
    if (qi >= 0 && line.trimStart().startsWith("- kind=")) {
      const rawQuote = line.slice(qi + "quote=".length).trim();
      try {
        const parsed: unknown = JSON.parse(rawQuote);
        if (typeof parsed === "string" && parsed.length > 0) {
          let kind: string | undefined;
          const ki = line.indexOf("kind=");
          if (ki >= 0) {
            const rest = line.slice(ki + "kind=".length);
            const sp = rest.indexOf(" ");
            const token = (sp < 0 ? rest : rest.slice(0, sp)).trim();
            if (token) kind = token;
          }
          let lineNum: number | undefined;
          const li = line.indexOf("line=");
          if (li >= 0) {
            const rest = line.slice(li + "line=".length);
            const sp = rest.indexOf(" ");
            const token = (sp < 0 ? rest : rest.slice(0, sp)).trim();
            const n = Number(token);
            if (token && Number.isInteger(n) && n >= 0) lineNum = n;
          }
          quotes.push({
            ...(kind !== undefined ? { kind } : {}),
            ...(lineNum !== undefined ? { line: lineNum } : {}),
            text: parsed,
          });
        }
      } catch {
        // Skip malformed quote lines rather than guessing.
      }
    }
  }

  const hashFromDetails = detailsSourceSha256(details);
  if (hashFromText && hashFromDetails && hashFromText !== hashFromDetails) {
    return null;
  }
  const sourceSha256 = hashFromDetails ?? hashFromText;
  if (!sourceSha256 || !SHA256_HEX_RE.test(sourceSha256)) return null;

  const bytes = sourceBytes ?? detailsSourceBytes(details);
  return {
    sourceSha256,
    ...(bytes !== undefined ? { sourceBytes: bytes } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(uncertain !== undefined ? { uncertain } : {}),
    ...(sourceArtifact !== undefined ? { sourceArtifact } : {}),
    quotes,
  };
}

function isSafeSessionId(sessionId: string | undefined): sessionId is string {
  if (typeof sessionId !== "string" || !sessionId) return false;
  if (sessionId.length > 200) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return false;
  if (sessionId.includes("..")) return false;
  return true;
}

/** Objects root directory: <sessionDir>/sol-pi/<sessionId>/evidence-preserving-reducer/objects */
export function resolveArchiveObjectsRoot(
  sessionDir: string | undefined,
  sessionId: string | undefined,
): string | null {
  if (typeof sessionDir !== "string" || !sessionDir.trim()) return null;
  if (!isSafeSessionId(sessionId)) return null;
  return path.resolve(sessionDir, "sol-pi", sessionId, "evidence-preserving-reducer", "objects");
}

/** Deterministic SoL-Pi archive path derived only from hash + session location (never model input paths). */
export function resolveArchivePath(
  sessionDir: string | undefined,
  sessionId: string | undefined,
  hash: string,
): string | null {
  if (typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) return null;
  const root = resolveArchiveObjectsRoot(sessionDir, sessionId);
  if (!root) return null;
  return path.resolve(root, hash.slice(0, 2), `${hash}.txt`);
}

/**
 * Read an archived log only after verifying realpath sandbox containment, exact basename,
 * size cap, sha256 digest, expected byte length, and clean UTF-8 round-trip.
 */
export function readVerifiedArchive(
  absPath: string,
  expectedRootDir: string,
  expectedSha256: string,
  expectedBytes?: number,
  maxBytes = 32 * 1024 * 1024,
): { ok: true; text: string } | { ok: false; reason: string } {
  try {
    if (typeof absPath !== "string" || !absPath || typeof expectedRootDir !== "string" || !expectedRootDir) {
      return { ok: false, reason: "invalid_path" };
    }
    if (!SHA256_HEX_RE.test(expectedSha256)) return { ok: false, reason: "invalid_hash" };
    if (path.basename(absPath) !== `${expectedSha256}.txt`) {
      return { ok: false, reason: "basename_mismatch" };
    }

    const realRoot = realpathSync(expectedRootDir);
    const realAbs = realpathSync(absPath);
    if (!realAbs.startsWith(realRoot + path.sep)) {
      return { ok: false, reason: "path_outside_sandbox" };
    }
    if (path.basename(realAbs) !== `${expectedSha256}.txt`) {
      return { ok: false, reason: "basename_mismatch" };
    }

    const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 32 * 1024 * 1024;
    const st = statSync(realAbs);
    if (!st.isFile()) return { ok: false, reason: "not_a_file" };
    if (st.size > limit) return { ok: false, reason: "too_large" };

    const buf = readFileSync(realAbs);
    if (buf.length > limit) return { ok: false, reason: "too_large" };
    if (createHash("sha256").update(buf).digest("hex") !== expectedSha256) {
      return { ok: false, reason: "hash_mismatch" };
    }
    if (expectedBytes !== undefined && buf.length !== expectedBytes) {
      return { ok: false, reason: "hash_mismatch" };
    }

    const text = buf.toString("utf8");
    if (Buffer.byteLength(text, "utf8") !== buf.length || !Buffer.from(text, "utf8").equals(buf)) {
      return { ok: false, reason: "invalid_utf8" };
    }
    return { ok: true, text };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "archive_missing" };
    return { ok: false, reason: "read_failed" };
  }
}
