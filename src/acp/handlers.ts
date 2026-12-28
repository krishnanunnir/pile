import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const KILL_GRACE_MS = 2000;

const ALLOWED_ENV_BASENAMES = new Set([".env.example", ".env.sample"]);

/**
 * Resolve a path as far as existing ancestors allow so symlink escapes (including
 * dangling symlinks whose target does not yet exist) are caught reliably.
 */
function resolveRealPathBestEffort(targetPath: string, depth = 0): string {
  const abs = path.resolve(targetPath);
  if (depth > 16) {
    return abs;
  }
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk upward until an existing entry (possibly a dangling symlink) is found.
    const tail: string[] = [];
    let current = abs;
    while (true) {
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(current);
          const resolvedLink = path.resolve(path.dirname(current), linkTarget);
          const next = tail.length > 0 ? path.join(resolvedLink, ...tail) : resolvedLink;
          return resolveRealPathBestEffort(next, depth + 1);
        }
        const realCurrent = fs.realpathSync(current);
        return tail.length > 0 ? path.join(realCurrent, ...tail) : realCurrent;
      } catch {
        // Keep walking upward.
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const normalizedDir = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep;
  return targetPath === dirPath || targetPath.startsWith(normalizedDir);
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
    dirs.add(resolveRealPathBestEffort(dir));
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
 */
export function isPathDeniedRead(absPath: string): boolean {
  const normalized = path.resolve(absPath);
  const resolved = resolveRealPathBestEffort(normalized);
  const deniedDirs = getDeniedDirectories();
  return (
    isSinglePathDeniedRead(normalized, deniedDirs) ||
    isSinglePathDeniedRead(resolved, deniedDirs)
  );
}

/**
 * Returns true if writing `absPath` is permitted under `opts`.
 * Always rejects paths denied by `isPathDeniedRead`.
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
    if (isInsideDir(resolved, realRoot) || isInsideDir(resolved, normRoot)) {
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
        throw new Error(`Sandbox denied reading sensitive path: ${params.path}`);
      }
      const content = await fs.promises.readFile(targetPath, "utf8");
      return {
        content: sliceLines(content, params.line, params.limit),
      };
    },

    async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
      const targetPath = resolveRequestPath(params.path, sandbox.cwd);
      if (isPathDeniedRead(targetPath)) {
        throw new Error(`Sandbox denied writing to sensitive path: ${params.path}`);
      }
      if (!isPathAllowedWrite(targetPath, sandbox)) {
        throw new Error(`Sandbox denied writing outside allowed directories: ${params.path}`);
      }
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.promises.writeFile(targetPath, params.content, "utf8");
      return {};
    },
  };
}

/**
 * Trim the front of a UTF-8 buffer to at most `maxBytes`, advancing to the next
 * valid UTF-8 character boundary so returned strings are never corrupted.
 */
function truncateFrontUtf8(buf: Buffer, maxBytes: number): { buffer: Buffer; truncated: boolean } {
  if (buf.length <= maxBytes) {
    return { buffer: buf, truncated: false };
  }
  let start = buf.length - maxBytes;
  // Skip UTF-8 continuation bytes (0b10xxxxxx).
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return { buffer: buf.subarray(start), truncated: true };
}

interface ManagedTerminal {
  id: string;
  sessionId: string;
  child: ChildProcess;
  outputByteLimit: number;
  buffer: Buffer;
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
  private counter = 0;

  constructor(defaultCwd?: string) {
    this.defaultCwd = defaultCwd ?? process.cwd();
  }

  private getTerminal(terminalId: string): ManagedTerminal {
    const entry = this.terminals.get(terminalId);
    if (!entry) {
      throw new Error(`Unknown terminal: ${terminalId}`);
    }
    return entry;
  }

  private appendOutput(entry: ManagedTerminal, chunk: Buffer | string): void {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (next.length === 0) return;
    const combined = entry.buffer.length === 0 ? next : Buffer.concat([entry.buffer, next]);
    const result = truncateFrontUtf8(combined, entry.outputByteLimit);
    entry.buffer = result.buffer;
    if (result.truncated) {
      entry.truncated = true;
    }
  }

  async create(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    const id = `term-${++this.counter}-${Date.now().toString(36)}`;
    const cwd = params.cwd ? path.resolve(params.cwd) : this.defaultCwd;
    const outputByteLimit =
      params.outputByteLimit != null && params.outputByteLimit > 0
        ? params.outputByteLimit
        : DEFAULT_OUTPUT_BYTE_LIMIT;

    const env: NodeJS.ProcessEnv = { ...process.env };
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
      buffer: Buffer.alloc(0),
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
    return {
      output: entry.buffer.toString("utf8"),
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
}
