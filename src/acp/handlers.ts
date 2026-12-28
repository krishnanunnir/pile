import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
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
import {
  isPathAllowedWrite,
  isPathDeniedRead,
  resolveRealPathBestEffort,
  type RealPathResult,
} from "./path-guard.js";

export { isPathAllowedWrite, isPathDeniedRead, resolveRealPathBestEffort, type RealPathResult };

const DEFAULT_OUTPUT_BYTE_LIMIT = 1024 * 1024; // 1 MiB
const MAX_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024; // 4 MiB
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
const KILL_GRACE_MS = 2000;

function joinRequestPathRaw(rawPath: string, cwd: string): string {
  if (path.isAbsolute(rawPath)) return rawPath;
  const base = path.resolve(cwd);
  return base.endsWith(path.sep) ? `${base}${rawPath}` : `${base}${path.sep}${rawPath}`;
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
      const rawTargetPath = joinRequestPathRaw(params.path, sandbox.cwd);
      const targetPath = resolveRequestPath(params.path, sandbox.cwd);
      if (isPathDeniedRead(rawTargetPath) || isPathDeniedRead(targetPath)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied reading sensitive path: ${params.path}`,
        );
      }

      let st: fs.Stats;
      let realPath: string;
      try {
        // stat() follows symlinks without blocking on FIFOs.
        st = await fs.promises.stat(rawTargetPath);
        realPath = await fs.promises.realpath(rawTargetPath);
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

      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      const flags =
        process.platform === "win32"
          ? fs.constants.O_RDONLY
          : fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0);
      let fh: fs.promises.FileHandle;
      try {
        fh = await fs.promises.open(realPath, flags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ELOOP") {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Sandbox denied reading through symlink: ${params.path}`,
          );
        }
        throw acp.RequestError.internalError(
          { path: params.path, code },
          err instanceof Error ? err.message : String(err),
        );
      }

      try {
        const openStat = await fh.stat();
        if (openStat.dev !== st.dev || openStat.ino !== st.ino) {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `File changed during open: ${params.path}`,
          );
        }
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
      const rawTargetPath = joinRequestPathRaw(params.path, sandbox.cwd);
      const targetPath = resolveRequestPath(params.path, sandbox.cwd);
      if (isPathDeniedRead(rawTargetPath) || isPathDeniedRead(targetPath)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing to sensitive path: ${params.path}`,
        );
      }
      if (
        !isPathAllowedWrite(rawTargetPath, sandbox) ||
        !isPathAllowedWrite(targetPath, sandbox)
      ) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing outside allowed directories: ${params.path}`,
        );
      }
      const parentDir = path.dirname(targetPath);
      await fs.promises.mkdir(parentDir, { recursive: true });
      // Re-verify parent realpath and target after mkdir to tighten check-to-write race.
      let realParent: string;
      try {
        realParent = await fs.promises.realpath(parentDir);
      } catch (err) {
        throw acp.RequestError.internalError(
          { path: params.path, code: (err as NodeJS.ErrnoException)?.code },
          err instanceof Error ? err.message : String(err),
        );
      }
      const realTarget = path.join(realParent, path.basename(targetPath));
      if (isPathDeniedRead(targetPath) || isPathDeniedRead(realTarget)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing to sensitive path: ${params.path}`,
        );
      }
      if (!isPathAllowedWrite(targetPath, sandbox) || !isPathAllowedWrite(realTarget, sandbox)) {
        throw acp.RequestError.invalidParams(
          { path: params.path },
          `Sandbox denied writing outside allowed directories: ${params.path}`,
        );
      }

      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      const flags =
        process.platform === "win32"
          ? fs.constants.O_WRONLY | fs.constants.O_CREAT
          : fs.constants.O_WRONLY | fs.constants.O_CREAT | noFollow | (fs.constants.O_NONBLOCK ?? 0);
      let fh: fs.promises.FileHandle;
      try {
        fh = await fs.promises.open(realTarget, flags, 0o666);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ELOOP") {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Sandbox denied writing through symlink: ${params.path}`,
          );
        }
        if (code === "ENXIO") {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Cannot write to non-regular file (FIFO with no reader): ${params.path}`,
          );
        }
        throw acp.RequestError.internalError(
          { path: params.path, code },
          err instanceof Error ? err.message : String(err),
        );
      }
      try {
        const openStat = await fh.stat();
        if (!openStat.isFile()) {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Cannot write to non-regular file: ${params.path}`,
          );
        }
        if (process.platform === "win32") {
          const lst = await fs.promises.lstat(realTarget);
          const postReal = await fs.promises.realpath(realTarget);
          if (
            lst.isSymbolicLink() ||
            postReal.toLowerCase() !== realTarget.toLowerCase() ||
            isPathDeniedRead(postReal) ||
            !isPathAllowedWrite(postReal, sandbox)
          ) {
            throw acp.RequestError.invalidParams(
              { path: params.path },
              `Sandbox denied writing through redirected path: ${params.path}`,
            );
          }
        }
        // Final parent realpath check while holding the open handle.
        const verifyParent = await fs.promises.realpath(parentDir);
        const verifyTarget = path.join(verifyParent, path.basename(targetPath));
        if (isPathDeniedRead(verifyTarget) || !isPathAllowedWrite(verifyTarget, sandbox)) {
          throw acp.RequestError.invalidParams(
            { path: params.path },
            `Sandbox denied writing outside allowed directories: ${params.path}`,
          );
        }
        await fh.truncate(0);
        await fh.writeFile(params.content, "utf8");
      } finally {
        await fh.close();
      }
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

interface OutputChunk {
  stream: "stdout" | "stderr";
  buf: Buffer;
}

interface ManagedTerminal {
  id: string;
  sessionId: string;
  child: ChildProcess;
  outputByteLimit: number;
  chunks: OutputChunk[];
  totalBytes: number;
  truncated: boolean;
  exitStatus: TerminalExitStatus | null;
  exitPromise: Promise<TerminalExitStatus>;
  killTimer: NodeJS.Timeout | null;
  settled: boolean;
}

function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException)?.code === "ESRCH" &&
        (child.exitCode !== null || child.signalCode !== null)
      ) {
        return;
      }
      // Process group may not exist; fall back to direct child signal.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // Process may already have exited.
    }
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

  private appendOutput(
    entry: ManagedTerminal,
    chunk: Buffer | string,
    stream: "stdout" | "stderr" = "stdout",
  ): void {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (next.length === 0) return;
    entry.chunks.push({ stream, buf: next });
    entry.totalBytes += next.length;

    if (entry.totalBytes > entry.outputByteLimit) {
      entry.truncated = true;
      let excess = entry.totalBytes - entry.outputByteLimit;
      while (excess > 0 && entry.chunks.length > 0) {
        const first = entry.chunks[0];
        if (first.buf.length <= excess) {
          entry.chunks.shift();
          entry.totalBytes -= first.buf.length;
          excess -= first.buf.length;
        } else {
          entry.chunks[0] = { stream: first.stream, buf: first.buf.subarray(excess) };
          entry.totalBytes -= excess;
          excess = 0;
        }
      }
      // Advance past any leading UTF-8 continuation bytes (0b10xxxxxx).
      while (entry.chunks.length > 0) {
        const first = entry.chunks[0];
        let skip = 0;
        while (skip < first.buf.length && (first.buf[skip] & 0xc0) === 0x80) {
          skip++;
        }
        if (skip === 0) break;
        if (skip === first.buf.length) {
          entry.chunks.shift();
          entry.totalBytes -= skip;
        } else {
          entry.chunks[0] = { stream: first.stream, buf: first.buf.subarray(skip) };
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

    child.stdout?.on("data", (chunk: Buffer) => this.appendOutput(entry, chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => this.appendOutput(entry, chunk, "stderr"));

    child.on("error", (err) => {
      this.appendOutput(entry, `${err.message}\n`, "stderr");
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
    const parts: string[] = [];
    let currentStream: "stdout" | "stderr" | null = null;
    let pendingBufs: Buffer[] = [];
    let lastText = "";

    const flush = () => {
      if (pendingBufs.length === 0 || currentStream === null) return;
      const text = Buffer.concat(pendingBufs).toString("utf8");
      pendingBufs = [];
      if (currentStream === "stderr") {
        const sep = parts.length > 0 && !lastText.endsWith("\n") ? "\n" : "";
        parts.push(`${sep}[stderr]\n${text}`);
      } else {
        parts.push(text);
      }
      lastText = text;
    };

    for (const chunk of entry.chunks) {
      if (currentStream !== null && chunk.stream !== currentStream) {
        flush();
      }
      currentStream = chunk.stream;
      pendingBufs.push(chunk.buf);
    }
    flush();

    return {
      output: parts.join(""),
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
