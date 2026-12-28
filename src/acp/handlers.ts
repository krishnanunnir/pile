import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  KillTerminalResponse,
  ReadTextFileRequest,
  ReadTextFileResponse,
  ReleaseTerminalRequest,
  ReleaseTerminalResponse,
  TerminalExitStatus,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from "@agentclientprotocol/sdk";
import type { SandboxOptions } from "../types.js";

const DEFAULT_OUTPUT_BYTE_LIMIT = 1024 * 1024; // 1 MiB
const MAX_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024; // 4 MiB
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_SYMLINK_DEPTH = 16;
const KILL_GRACE_MS = 2000;
const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

const ALLOWED_ENV_BASENAMES = new Set([".env.example", ".env.sample"]);

const realpathNative =
  typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;

function normalizeForCompare(targetPath: string): string {
  const abs = path.resolve(targetPath);
  return IS_CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

interface RealPathResult {
  path: string;
  ok: boolean;
}

/**
 * Resolve a path as far as existing ancestors allow so symlink escapes (including
 * dangling symlinks whose target does not yet exist) are caught reliably.
 * Returns `{ ok: false }` on symlink loops (`ELOOP`) or depth exhaustion so callers
 * can fail closed.
 */
function resolveRealPathBestEffort(
  targetPath: string,
  depth = 0,
  seen: Set<string> = new Set(),
): RealPathResult {
  const abs = path.resolve(targetPath);
  if (depth > MAX_SYMLINK_DEPTH) {
    return { path: abs, ok: false };
  }
  try {
    return { path: realpathNative(abs), ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      return { path: abs, ok: false };
    }
    // Walk upward until an existing entry (possibly a dangling symlink) is found.
    const tail: string[] = [];
    let current = abs;
    while (true) {
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) {
          const linkKey = normalizeForCompare(current);
          if (seen.has(linkKey)) {
            return { path: abs, ok: false };
          }
          seen.add(linkKey);
          const linkTarget = fs.readlinkSync(current);
          const resolvedLink = path.resolve(path.dirname(current), linkTarget);
          const next = tail.length > 0 ? path.join(resolvedLink, ...tail) : resolvedLink;
          return resolveRealPathBestEffort(next, depth + 1, seen);
        }
        const realCurrent = realpathNative(current);
        return {
          path: tail.length > 0 ? path.join(realCurrent, ...tail) : realCurrent,
          ok: true,
        };
      } catch (innerErr) {
        if ((innerErr as NodeJS.ErrnoException)?.code === "ELOOP") {
          return { path: abs, ok: false };
        }
        // Keep walking upward.
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return { path: abs, ok: true };
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const target = normalizeForCompare(targetPath);
  const dir = normalizeForCompare(dirPath);
  const normalizedDir = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return target === dir || target.startsWith(normalizedDir);
}

function getDeniedDirectories(): string[] {
  const home = os.homedir();
  const rawDirs = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
  ];
  const dirs = new Set<string>();
  for (const dir of rawDirs) {
    dirs.add(path.resolve(dir));
    const resolved = resolveRealPathBestEffort(dir);
    if (resolved.ok) {
      dirs.add(resolved.path);
    }
  }
  return Array.from(dirs);
}

function isDeniedBasename(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (ALLOWED_ENV_BASENAMES.has(base)) {
    return false;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return true;
  }
  if (base.startsWith("id_rsa") || base.startsWith("id_ed25519")) {
    return true;
  }
  return false;
}

function isSinglePathDeniedRead(candidate: string, deniedDirs: string[]): boolean {
  for (const dir of deniedDirs) {
    if (isInsideDir(candidate, dir)) {
      return true;
    }
  }
  return isDeniedBasename(candidate);
}

/**
 * Returns true if reading `absPath` is denied for security reasons.
 * Checks both the normalized path and best-effort realpath so symlinks cannot bypass the rule.
 * Fails closed on symlink loops or chains deeper than `MAX_SYMLINK_DEPTH`.
 */
export function isPathDeniedRead(absPath: string): boolean {
  const normalized = path.resolve(absPath);
  const resolved = resolveRealPathBestEffort(normalized);
  if (!resolved.ok) {
    return true;
  }
  const deniedDirs = getDeniedDirectories();
  return (
    isSinglePathDeniedRead(normalized, deniedDirs) ||
    isSinglePathDeniedRead(resolved.path, deniedDirs)
  );
}

/**
 * Returns true if writing `absPath` is permitted under `opts`.
 * Always rejects paths denied by `isPathDeniedRead` (including unresolvable symlink chains).
 */
export function isPathAllowedWrite(absPath: string, opts: SandboxOptions): boolean {
  const normalized = path.resolve(absPath);
  if (isPathDeniedRead(normalized)) {
    return false;
  }
  if (!opts.enabled) {
    return true;
  }

  const resolved = resolveRealPathBestEffort(normalized);
  if (!resolved.ok) {
    return false;
  }
  const candidateRoots = [
    opts.cwd,
    "/tmp",
    os.tmpdir(),
    "/private/tmp",
    ...(opts.extraWritableDirs ?? []),
  ];

  for (const root of candidateRoots) {
    if (!root) continue;
    const normRoot = path.resolve(root);
    const realRoot = resolveRealPathBestEffort(normRoot);
    if (
      (realRoot.ok && isInsideDir(resolved.path, realRoot.path)) ||
      isInsideDir(resolved.path, normRoot)
    ) {
      return true;
    }
  }
  return false;
}

function resolveRequestPath(rawPath: string, cwd: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
}

function sliceLines(content: string, line?: number | null, limit?: number | null): string {
  if (line == null && limit == null) {
    return content;
  }
  const lines = content.split("\n");
  const start = line != null && line > 1 ? line - 1 : 0;
  if (start >= lines.length) {
    return "";
  }
  if (limit == null) {
    return lines.slice(start).join("\n");
  }
  if (limit <= 0) {
    return "";
  }
  return lines.slice(start, start + limit).join("\n");
}

async function readFileBoundedUtf8(
  fh: fs.promises.FileHandle,
  maxBytes: number,
  displayPath: string,
): Promise<string> {
  const chunks: Buffer[] = [];
  const buf = Buffer.allocUnsafe(64 * 1024);
  let total = 0;

  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(buf.length, remaining);
    const { bytesRead } = await fh.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw acp.RequestError.invalidParams(
        { path: displayPath, maxBytes },
        `File exceeds maximum readable size (${maxBytes} bytes): ${displayPath}`,
      );
    }
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }

  return Buffer.concat(chunks, total).toString("utf8");
}

export interface FsHandlers {
  readTextFile: (params: ReadTextFileRequest) => Promise<ReadTextFileResponse>;
  writeTextFile: (params: WriteTextFileRequest) => Promise<WriteTextFileResponse>;
}

/**
 * Creates sandboxed ACP `fs/read_text_file` and `fs/write_text_file` handlers.
 */
export function createFsHandlers(sandbox: SandboxOptions): FsHandlers {
  return {
    async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
      const targetPath = resolveRequestPath(params.path, sandbox.cwd);
      if (isPathDeniedRead(targetPath)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied reading sensitive path: ${params.path}`,
        );
      }

      let st: fs.Stats;
      let realPath: string;
      try {
        // stat() follows symlinks without blocking on FIFOs.
        st = await fs.promises.stat(targetPath);
        realPath = await fs.promises.realpath(targetPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ELOOP") {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Sandbox denied reading unresolvable symlink loop: ${params.path}`,
          );
        }
        throw acp.RequestError.internalError(
          { path: params.path, code },
          err instanceof Error ? err.message : String(err),
        );
      }

      if (isPathDeniedRead(realPath)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied reading sensitive path: ${params.path}`,
        );
      }
      if (!st.isFile()) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Cannot read non-regular file: ${params.path}`,
        );
      }
      if (st.size > MAX_READ_FILE_BYTES) {
        throw acp.RequestError.invalidParams(
          { path: params.path, size: st.size, maxBytes: MAX_READ_FILE_BYTES },
          `File exceeds maximum readable size (${MAX_READ_FILE_BYTES} bytes): ${params.path}`,
        );
      }

      const flags =
        process.platform === "win32"
          ? fs.constants.O_RDONLY
          : fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
      let fh: fs.promises.FileHandle;
      try {
        fh = await fs.promises.open(realPath, flags);
      } catch (err) {
        throw acp.RequestError.internalError(
          { path: params.path, code: (err as NodeJS.ErrnoException)?.code },
          err instanceof Error ? err.message : String(err),
        );
      }

      try {
        const openStat = await fh.stat();
        if (!openStat.isFile()) {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Cannot read non-regular file: ${params.path}`,
          );
        }
        if (openStat.size > MAX_READ_FILE_BYTES) {
          throw acp.RequestError.invalidParams(
            { path: params.path, size: openStat.size, maxBytes: MAX_READ_FILE_BYTES },
            `File exceeds maximum readable size (${MAX_READ_FILE_BYTES} bytes): ${params.path}`,
          );
        }
        const content = await readFileBoundedUtf8(fh, MAX_READ_FILE_BYTES, params.path);
        return {
          content: sliceLines(content, params.line, params.limit),
        };
      } finally {
        await fh.close();
      }
    },

    async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
      const targetPath = resolveRequestPath(params.path, sandbox.cwd);
      if (isPathDeniedRead(targetPath)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing to sensitive path: ${params.path}`,
        );
      }
      if (!isPathAllowedWrite(targetPath, sandbox)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing outside allowed directories: ${params.path}`,
        );
      }
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      // Re-verify after mkdir to reduce TOCTOU window.
      if (isPathDeniedRead(targetPath)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing to sensitive path: ${params.path}`,
        );
      }
      if (!isPathAllowedWrite(targetPath, sandbox)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing outside allowed directories: ${params.path}`,
        );
      }
      await fs.promises.writeFile(targetPath, params.content, "utf8");
      return {};
    },
  };
}

function isSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (
    upper.startsWith("AWS_") ||
    upper.startsWith("OPENAI_") ||
    upper.startsWith("ANTHROPIC_") ||
    upper.startsWith("MISTRAL_") ||
    upper.startsWith("GEMINI_")
  ) {
    return true;
  }
  if (
    upper === "GITHUB_TOKEN" ||
    upper === "GH_TOKEN" ||
    upper === "NPM_TOKEN" ||
    upper === "SSH_AUTH_SOCK"
  ) {
    return true;
  }
  if (
    upper.endsWith("_API_KEY") ||
    upper.endsWith("_SECRET") ||
    upper.endsWith("_TOKEN")
  ) {
    return true;
  }
  return false;
}

interface ManagedTerminal {
  id: string;
  sessionId: string;
  child: ChildProcess;
  outputByteLimit: number;
  chunks: Buffer[];
  totalBytes: number;
  truncated: boolean;
  exitStatus: TerminalExitStatus | null;
  exitPromise: Promise<TerminalExitStatus>;
  killTimer: NodeJS.Timeout | null;
  settled: boolean;
}

function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Process group may not exist; fall back to direct child signal.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already have exited.
  }
}

/**
 * Manages client-side ACP terminals with rolling UTF-8-safe output truncation
 * and clean SIGTERM/SIGKILL teardown.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly defaultCwd: string;
  private readonly sandbox?: SandboxOptions;
  private counter = 0;

  constructor(defaultCwd?: string, sandbox?: SandboxOptions) {
    this.defaultCwd = defaultCwd ? path.resolve(defaultCwd) : process.cwd();
    this.sandbox = sandbox;
  }

  private getTerminal(terminalId: string): ManagedTerminal {
    const entry = this.terminals.get(terminalId);
    if (!entry) {
      throw acp.RequestError.invalidParams(
        { terminalId },
        `Unknown terminal: ${terminalId}`,
      );
    }
    return entry;
  }

  private appendOutput(entry: ManagedTerminal, chunk: Buffer | string): void {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (next.length === 0) return;
    entry.chunks.push(next);
    entry.totalBytes += next.length;

    if (entry.totalBytes > entry.outputByteLimit) {
      entry.truncated = true;
      let excess = entry.totalBytes - entry.outputByteLimit;
      while (excess > 0 && entry.chunks.length > 0) {
        const first = entry.chunks[0];
        if (first.length <= excess) {
          entry.chunks.shift();
          entry.totalBytes -= first.length;
          excess -= first.length;
        } else {
          entry.chunks[0] = first.subarray(excess);
          entry.totalBytes -= excess;
          excess = 0;
        }
      }
      // Advance past any leading UTF-8 continuation bytes (0b10xxxxxx).
      while (entry.chunks.length > 0) {
        const first = entry.chunks[0];
        let skip = 0;
        while (skip < first.length && (first[skip] & 0xc0) === 0x80) {
          skip++;
        }
        if (skip === 0) break;
        if (skip === first.length) {
          entry.chunks.shift();
          entry.totalBytes -= skip;
        } else {
          entry.chunks[0] = first.subarray(skip);
          entry.totalBytes -= skip;
          break;
        }
      }
    }
  }

  async create(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const id = `term-${++this.counter}-${Date.now().toString(36)}`;
    const cwd = params.cwd ? path.resolve(this.defaultCwd, params.cwd) : this.defaultCwd;

    if (this.sandbox) {
      if (isPathDeniedRead(cwd)) {
        throw acp.RequestError.invalidParams(
          { cwd: params.cwd },
          `Sandbox denied terminal cwd in sensitive path: ${cwd}`,
        );
      }
      if (this.sandbox.enabled && !isPathAllowedWrite(cwd, this.sandbox)) {
        throw acp.RequestError.invalidParams(
          { cwd: params.cwd },
          `Sandbox denied terminal cwd outside allowed directories: ${cwd}`,
        );
      }
    }

    const rawLimit = params.outputByteLimit;
    const outputByteLimit =
      rawLimit != null && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), MAX_OUTPUT_BYTE_LIMIT)
        : DEFAULT_OUTPUT_BYTE_LIMIT;

    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !isSecretEnvKey(key)) {
        env[key] = value;
      }
    }
    if (params.env) {
      for (const item of params.env) {
        env[item.name] = item.value;
      }
    }

    const child = spawn(params.command, params.args ?? [], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let resolveExit!: (status: TerminalExitStatus) => void;
    const exitPromise = new Promise<TerminalExitStatus>((resolve) => {
      resolveExit = resolve;
    });

    const entry: ManagedTerminal = {
      id,
      sessionId: params.sessionId,
      child,
      outputByteLimit,
      chunks: [],
      totalBytes: 0,
      truncated: false,
      exitStatus: null,
      exitPromise,
      killTimer: null,
      settled: false,
    };

    const settle = (status: TerminalExitStatus) => {
      if (entry.settled) return;
      entry.settled = true;
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      entry.exitStatus = status;
      resolveExit(status);
    };

    child.stdout?.on("data", (chunk: Buffer) => this.appendOutput(entry, chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.appendOutput(entry, chunk));

    child.on("error", (err) => {
      this.appendOutput(entry, `${err.message}\n`);
      settle({ exitCode: -1, signal: null });
    });

    child.on("close", (code, signal) => {
      settle({ exitCode: code ?? null, signal: signal ?? null });
    });

    this.terminals.set(id, entry);
    return { terminalId: id };
  }

  async output(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const entry = this.getTerminal(params.terminalId);
    const output =
      entry.chunks.length === 0
        ? ""
        : entry.chunks.length === 1
          ? entry.chunks[0].toString("utf8")
          : Buffer.concat(entry.chunks, entry.totalBytes).toString("utf8");
    return {
      output,
      truncated: entry.truncated,
      exitStatus: entry.exitStatus,
    };
  }

  async waitForExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse> {
    const entry = this.getTerminal(params.terminalId);
    const status = await entry.exitPromise;
    return {
      exitCode: status.exitCode ?? null,
      signal: status.signal ?? null,
    };
  }

  async kill(params: KillTerminalRequest): Promise<KillTerminalResponse> {
    const entry = this.getTerminal(params.terminalId);
    this.terminateEntry(entry);
    return {};
  }

  async release(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    const entry = this.terminals.get(params.terminalId);
    if (!entry) {
      return {};
    }
    this.terminals.delete(params.terminalId);
    this.terminateEntry(entry);
    return {};
  }

  private terminateEntry(entry: ManagedTerminal): void {
    if (entry.settled) return;
    signalProcess(entry.child, "SIGTERM");
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        if (!entry.settled) {
          signalProcess(entry.child, "SIGKILL");
        }
      }, KILL_GRACE_MS);
      entry.killTimer.unref();
    }
  }

  /**
   * Terminate all active terminals and clear tracking state.
   */
  cleanup(): void {
    for (const entry of this.terminals.values()) {
      this.terminateEntry(entry);
    }
    this.terminals.clear();
  }

  /**
   * Terminate all active terminals, escalating to SIGKILL after `timeoutMs`,
   * and wait for them to exit.
   */
  async cleanupAndWait(timeoutMs = 1500): Promise<void> {
    const entries = Array.from(this.terminals.values());
    this.terminals.clear();
    const active = entries.filter((e) => !e.settled);
    if (active.length === 0) return;

    for (const entry of active) {
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      signalProcess(entry.child, "SIGTERM");
    }

    const waitAll = (list: ManagedTerminal[], ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const pending = list.filter((e) => !e.settled);
        if (pending.length === 0) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
        Promise.allSettled(pending.map((e) => e.exitPromise)).then(() => {
          clearTimeout(timer);
          resolve();
        });
      });

    await waitAll(active, timeoutMs);

    const stubborn = active.filter((e) => !e.settled);
    if (stubborn.length === 0) return;

    for (const entry of stubborn) {
      signalProcess(entry.child, "SIGKILL");
    }
    await waitAll(stubborn, 500);
  }
}
