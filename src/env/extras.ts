import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { findPileHome } from "./config.js";

const DEFAULT_HISTORY_LIMIT = 200;
const MAX_HISTORY_ENTRY_BYTES = 16 * 1024;
const NATIVE_CLIPBOARD_TIMEOUT_MS = 2_000;
const MAX_OSC52_BYTES = 100 * 1024;
const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
const DEFAULT_SHELL_MAX_BYTES = 256 * 1024;
const KILL_GRACE_MS = 500;

const SECRET_ENV_PREFIXES = /^(?:AWS_|ANTHROPIC_|OPENAI_|MISTRAL_|GEMINI_)/i;
const SECRET_ENV_NAMES = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "SSH_AUTH_SOCK",
]);

function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) return input;
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (0b10xxxxxx) so we never split a codepoint.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function normalizeHistoryLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.floor(limit);
}

export function loadPromptHistory(
  pileHome = findPileHome(),
  limit = DEFAULT_HISTORY_LIMIT,
): string[] {
  const cap = normalizeHistoryLimit(limit);
  if (cap === 0) return [];
  const filePath = path.join(pileHome, "history.json");
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const items: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string" || item.trim().length === 0) continue;
    items.push(truncateUtf8Bytes(item, MAX_HISTORY_ENTRY_BYTES));
  }
  return items.length > cap ? items.slice(-cap) : items;
}

export function appendPromptHistory(
  entry: string,
  pileHome = findPileHome(),
  limit = DEFAULT_HISTORY_LIMIT,
): void {
  const cap = normalizeHistoryLimit(limit);
  if (cap === 0 || typeof entry !== "string" || entry.trim().length === 0) {
    return;
  }
  const bounded = truncateUtf8Bytes(entry, MAX_HISTORY_ENTRY_BYTES);
  const existing = loadPromptHistory(pileHome, cap);
  if (existing.length > 0 && existing[existing.length - 1] === bounded) {
    return;
  }
  existing.push(bounded);
  const next = existing.length > cap ? existing.slice(-cap) : existing;
  writeFileAtomic(
    path.join(pileHome, "history.json"),
    `${JSON.stringify(next, null, 2)}\n`,
    0o600,
  );
}

function tryNativeClipboard(
  cmd: string,
  args: string[],
  text: string,
  timeoutMs = NATIVE_CLIPBOARD_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    let child;
    try {
      child = spawn(cmd, args, {
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch {
      resolve(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures.
      }
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));

    if (child.stdin) {
      child.stdin.on("error", () => finish(false));
      try {
        child.stdin.end(text, "utf8");
      } catch {
        finish(false);
      }
    } else {
      finish(false);
    }
  });
}

export async function copyToClipboard(
  text: string,
  stream?: NodeJS.WriteStream,
): Promise<"native" | "osc52" | "none"> {
  try {
    if (process.platform === "darwin") {
      if (await tryNativeClipboard("pbcopy", [], text)) {
        return "native";
      }
    } else if (process.platform === "linux") {
      if (await tryNativeClipboard("wl-copy", [], text)) {
        return "native";
      }
      if (await tryNativeClipboard("xclip", ["-selection", "clipboard"], text)) {
        return "native";
      }
    }

    const target = stream ?? process.stdout;
    if (target?.isTTY) {
      const encoded = Buffer.from(text, "utf8").toString("base64");
      if (Buffer.byteLength(encoded, "ascii") <= MAX_OSC52_BYTES) {
        target.write(`\x1b]52;c;${encoded}\x07`);
        return "osc52";
      }
    }
    return "none";
  } catch {
    return "none";
  }
}

export interface TranscriptEntry {
  role: "user" | "assistant" | "tool" | "note";
  text: string;
}

export interface ExportTranscriptOptions {
  title?: string;
  agentName: string;
  model?: string;
  cwd: string;
  entries: TranscriptEntry[];
  outPath?: string;
}

function formatFilenameTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function isWithinDir(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveRealAncestor(targetPath: string): string {
  let current = targetPath;
  const tail: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return targetPath;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function fenceForContent(text: string): string {
  let maxTicks = 2;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  return "`".repeat(maxTicks + 1);
}

export function exportTranscriptMarkdown(opts: ExportTranscriptOptions): string {
  const resolvedCwd = path.resolve(opts.cwd);
  const realCwd = resolveRealAncestor(resolvedCwd);
  const now = new Date();

  let targetPath: string;
  if (opts.outPath !== undefined) {
    const trimmed = opts.outPath.trim();
    if (!trimmed) {
      throw new Error("Transcript output path cannot be empty");
    }
    const candidate = path.resolve(resolvedCwd, trimmed);
    if (!isWithinDir(resolvedCwd, candidate)) {
      throw new Error(`Transcript output path escapes working directory: ${opts.outPath}`);
    }
    const realCandidate = resolveRealAncestor(candidate);
    if (!isWithinDir(realCwd, realCandidate)) {
      throw new Error(`Transcript output path escapes working directory via symlink: ${opts.outPath}`);
    }
    targetPath = candidate;
  } else {
    targetPath = path.join(
      resolvedCwd,
      `pile-session-${formatFilenameTimestamp(now)}.md`,
    );
  }

  const title = opts.title?.trim() || "Pile Session";
  const metaLines = [
    `- **Date:** ${now.toISOString()}`,
    `- **Agent:** ${opts.agentName}`,
    ...(opts.model?.trim() ? [`- **Model:** ${opts.model.trim()}`] : []),
    `- **Directory:** \`${resolvedCwd}\``,
  ];

  const blocks: string[] = [`# ${title}`, "", ...metaLines];

  for (const entry of opts.entries) {
    blocks.push("", "---", "");
    if (entry.role === "user") {
      blocks.push("## User", "", entry.text);
    } else if (entry.role === "assistant") {
      blocks.push("## Assistant", "", entry.text);
    } else if (entry.role === "tool") {
      const fence = fenceForContent(entry.text);
      blocks.push("## Tool", "", fence, entry.text, fence);
    } else {
      const quoted = entry.text
        .split(/\r?\n/)
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n");
      blocks.push(`> **Note**`, ">", quoted);
    }
  }

  const markdown = `${blocks.join("\n").trimEnd()}\n`;
  writeFileAtomic(targetPath, markdown, 0o600);
  return targetPath;
}

export interface ShellCommandOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface ShellCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

function buildSanitizedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (SECRET_ENV_NAMES.has(key) || SECRET_ENV_NAMES.has(key.toUpperCase())) continue;
    if (SECRET_ENV_PREFIXES.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct pid if process group is already gone.
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
}

export function runShellCommand(
  command: string,
  opts: ShellCommandOptions,
): Promise<ShellCommandResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      stdout: "",
      stderr: "",
      truncated: false,
      timedOut: false,
      aborted: true,
    });
  }

  const timeoutMs =
    opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_SHELL_TIMEOUT_MS;
  const maxBytes =
    opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_SHELL_MAX_BYTES;

  const shell =
    process.platform === "win32"
      ? process.env.COMSPEC || "cmd.exe"
      : process.env.SHELL || "/bin/sh";
  const shellArgs =
    process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];

  return new Promise<ShellCommandResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const appendChunk = (target: Buffer[], chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.byteLength === 0) return;
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (buf.byteLength > remaining) {
        target.push(buf.subarray(0, remaining));
        totalBytes = maxBytes;
        truncated = true;
      } else {
        target.push(buf);
        totalBytes += buf.byteLength;
      }
    };

    const stopTimersAndListeners = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      stopTimersAndListeners();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
        timedOut,
        aborted,
      });
    };

    const terminate = (pid: number | undefined) => {
      killProcessGroup(pid, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killProcessGroup(pid, "SIGKILL");
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    let child;
    try {
      child = spawn(shell, shellArgs, {
        cwd: opts.cwd,
        env: buildSanitizedEnv(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendChunk(stderrChunks, msg);
      finish(null);
      return;
    }

    const onAbort = () => {
      aborted = true;
      terminate(child.pid);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate(child.pid);
    }, timeoutMs);
    timeoutTimer.unref?.();

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendChunk(stderrChunks, chunk));

    child.on("error", (err) => {
      appendChunk(stderrChunks, err.message);
      finish(null);
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}
