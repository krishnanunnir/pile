import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentCapabilities,
  ClientConnection,
  ContentBlock,
  Implementation,
  InitializeResponse,
  LoadSessionRequest,
  NewSessionRequest,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  SetSessionConfigOptionRequest,
  ToolCallContent,
} from "@agentclientprotocol/sdk";
import type {
  AcpEvent,
  PermissionRequestEvent,
  ResolvedAgent,
  SandboxOptions,
  SessionState,
  SessionSummary,
  ToolCallLocation,
  ToolCallState,
} from "../types.js";
import { pickAutoApproveOption } from "../swarm/manager.js";
import { createFsHandlers, TerminalManager, type FsHandlers } from "./handlers.js";
import { resolveSpawnCommand } from "./registry.js";

const CLIENT_NAME = "pile";
const CLIENT_VERSION = "0.1.0";
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_INACTIVE_SESSIONS = 8;
const CLOSE_SIGTERM_TIMEOUT_MS = 1500;
const CLOSE_SIGKILL_TIMEOUT_MS = 500;
const MAX_STDERR_RING_LINES = 20;
const MAX_STDERR_LINE_CHARS = 512;
const MAX_STDERR_REMAINDER_CHARS = 64 * 1024;
const STDERR_DRAIN_TIMEOUT_MS = 150;

export interface AcpClientOptions {
  autoApprove?: boolean;
  extraEnv?: Record<string, string>;
  initTimeoutMs?: number;
}

function extractText(content: ContentBlock | undefined | null): string {
  if (!content) return "";
  if (content.type === "text") {
    return content.text;
  }
  return "";
}

function normalizeLocations(locations?: Array<{ path: string; line?: number | null }> | null): ToolCallLocation[] {
  if (!locations) return [];
  return locations.map((loc) => ({
    path: loc.path,
    ...(loc.line !== undefined ? { line: loc.line } : {}),
  }));
}

function isTerminalToolStatus(status: string): boolean {
  return status === "completed" || status === "failed";
}

function signalChildProcess(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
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
      // Process group may not exist; fall back to direct child kill.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill(signal);
  }
}

/**
 * Stateful ACP v1 client managing a single spawned agent subprocess,
 * sandboxed fs/terminal handlers, session state, updates, and permissions.
 */
export class AcpClient extends EventEmitter {
  private readonly agent: ResolvedAgent;
  private readonly sandbox: SandboxOptions;
  private readonly autoApprove: boolean;
  private readonly extraEnv?: Record<string, string>;
  private readonly initTimeoutMs: number;
  private readonly fsHandlers: FsHandlers;
  private readonly terminals: TerminalManager;
  private readonly sessions = new Map<string, SessionState>();
  private readonly pendingPermissions = new Map<string, (optionId: string | null) => void>();
  private readonly inFlightPrompts = new Map<string, number>();

  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientConnection | null = null;
  private agentCapabilities: AgentCapabilities | undefined;
  private agentInfo: Implementation | undefined;
  private permissionCounter = 0;
  private stderrRemainder = "";
  private stderrLines: string[] = [];
  private closePromise: Promise<void> | null = null;
  private terminalCleanupPromise: Promise<void> | null = null;

  constructor(
    agent: ResolvedAgent,
    sandbox: SandboxOptions,
    opts?: AcpClientOptions,
  ) {
    super();
    this.agent = agent;
    this.sandbox = sandbox;
    this.autoApprove = opts?.autoApprove ?? false;
    this.extraEnv = opts?.extraEnv;
    this.initTimeoutMs =
      opts?.initTimeoutMs !== undefined && Number.isFinite(opts.initTimeoutMs) && opts.initTimeoutMs > 0
        ? Math.min(Math.floor(opts.initTimeoutMs), MAX_TIMEOUT_MS)
        : DEFAULT_INIT_TIMEOUT_MS;
    this.fsHandlers = createFsHandlers(sandbox);
    this.terminals = new TerminalManager(sandbox.cwd, sandbox);
  }

  emitEvent(ev: AcpEvent): void {
    this.emit("event", ev);
  }

  onEvent(cb: (ev: AcpEvent) => void): () => void {
    this.on("event", cb);
    return () => {
      this.off("event", cb);
    };
  }

  getCapabilities(): AgentCapabilities | undefined {
    return this.agentCapabilities;
  }

  supportsSystemPrompt(): boolean {
    return this.agentCapabilities?.sessionCapabilities?.systemPrompt != null;
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  private isSessionActive(sessionId: string, session: SessionState): boolean {
    return session.busy || (this.inFlightPrompts.get(sessionId) ?? 0) > 0;
  }

  private evictInactiveSessions(): void {
    let inactiveCount = 0;
    for (const [id, session] of this.sessions) {
      if (!this.isSessionActive(id, session)) {
        inactiveCount++;
      }
    }
    if (inactiveCount <= MAX_INACTIVE_SESSIONS) return;
    for (const [id, session] of this.sessions) {
      if (inactiveCount <= MAX_INACTIVE_SESSIONS) break;
      if (this.isSessionActive(id, session)) continue;
      this.sessions.delete(id);
      inactiveCount--;
    }
  }

  private ensureSession(sessionId: string, cwd?: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        cwd: cwd ?? this.sandbox.cwd,
        agentId: this.agent.id,
        agentName: this.agentInfo?.title ?? this.agentInfo?.name ?? this.agent.name,
        agentVersion: this.agentInfo?.version ?? this.agent.version,
        availableModes: [],
        configOptions: [],
        availableCommands: [],
        plan: [],
        tools: new Map<string, ToolCallState>(),
        busy: false,
      };
      this.sessions.set(sessionId, session);
      this.evictInactiveSessions();
    } else {
      if (cwd) {
        session.cwd = cwd;
      }
      // Refresh LRU position.
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private requireConnection(): ClientConnection {
    if (!this.connection) {
      throw new Error("AcpClient is not started; call start() first");
    }
    return this.connection;
  }

  private recordStderrLine(line: string): void {
    const ringLine =
      line.length > MAX_STDERR_LINE_CHARS
        ? `${line.slice(0, MAX_STDERR_LINE_CHARS)}...`
        : line;
    this.stderrLines.push(ringLine);
    if (this.stderrLines.length > MAX_STDERR_RING_LINES) {
      this.stderrLines.shift();
    }
    this.emitEvent({ type: "stderr", line });
  }

  private formatErrorWithStderr(err: unknown): Error {
    const base = err instanceof Error ? err : new Error(String(err));
    if (this.stderrLines.length === 0) {
      return base;
    }
    const suffix = `\nRecent stderr:\n${this.stderrLines.join("\n")}`;
    return new Error(`${base.message}${suffix}`, { cause: base });
  }

  private closeConnection(): void {
    const conn = this.connection;
    this.connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignore errors when closing an already-closed connection.
      }
    }
  }

  async start(): Promise<InitializeResponse> {
    if (this.closePromise) {
      throw new Error("AcpClient has been closed and cannot be restarted");
    }
    if (this.connection) {
      throw new Error("AcpClient is already started");
    }

    this.stderrLines = [];
    this.stderrRemainder = "";

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.agent.env,
      ...this.extraEnv,
    };

    const spawnSpec = resolveSpawnCommand(this.agent.command, this.agent.args);
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: this.sandbox.cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.child = child;

    let spawnError: Error | null = null;
    let initSettled = false;
    let rejectStart!: (err: Error) => void;
    const startFailed = new Promise<never>((_resolve, reject) => {
      rejectStart = reject;
    });
    // Prevent unhandled rejection if initialize finishes or fails via another path.
    startFailed.catch(() => {});

    let resolveStderrClosed!: () => void;
    const stderrClosed = new Promise<void>((resolve) => {
      resolveStderrClosed = resolve;
    });

    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
        return;
      }
      this.emitEvent({ type: "error", error: err });
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrRemainder += chunk;
      const lines = this.stderrRemainder.split(/\r?\n/);
      this.stderrRemainder = lines.pop() ?? "";
      for (const line of lines) {
        this.recordStderrLine(line);
      }
      while (this.stderrRemainder.length > MAX_STDERR_REMAINDER_CHARS) {
        const slice = this.stderrRemainder.slice(0, MAX_STDERR_REMAINDER_CHARS);
        this.stderrRemainder = this.stderrRemainder.slice(MAX_STDERR_REMAINDER_CHARS);
        this.recordStderrLine(slice);
      }
    });
    child.stderr.on("end", () => {
      if (this.stderrRemainder.length > 0) {
        const line = this.stderrRemainder;
        this.stderrRemainder = "";
        this.recordStderrLine(line);
      }
      resolveStderrClosed();
    });
    child.stderr.on("close", () => {
      resolveStderrClosed();
    });

    child.on("error", (err) => {
      spawnError = err;
      if (!initSettled) {
        rejectStart(err);
      }
      this.emitEvent({ type: "error", error: err });
    });

    child.on("exit", (code, signal) => {
      if (!initSettled) {
        const detail =
          signal != null
            ? `Agent process exited with signal ${signal} before initialize completed`
            : `Agent process exited with code ${code} before initialize completed`;
        rejectStart(new Error(detail));
      }
      if (process.platform !== "win32" && child.pid) {
        try {
          signalChildProcess(child, "SIGTERM");
        } catch {
          // Best-effort cleanup of surviving grandchildren.
        }
      }
      this.cancelAllPermissions();
      this.terminalCleanupPromise = this.terminals
        .cleanupAndWait(CLOSE_SIGTERM_TIMEOUT_MS)
        .catch(() => {});
      this.closeConnection();
      this.emitEvent({ type: "exit", code, signal });
    });

    const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    const stream = acp.ndJsonStream(output, input);

    const connection = acp
      .client({ name: CLIENT_NAME })
      .onRequest(acp.methods.client.fs.readTextFile, ({ params }) =>
        this.fsHandlers.readTextFile(params),
      )
      .onRequest(acp.methods.client.fs.writeTextFile, ({ params }) =>
        this.fsHandlers.writeTextFile(params),
      )
      .onRequest(acp.methods.client.terminal.create, ({ params }) =>
        this.terminals.create(params),
      )
      .onRequest(acp.methods.client.terminal.output, ({ params }) =>
        this.terminals.output(params),
      )
      .onRequest(acp.methods.client.terminal.waitForExit, ({ params }) =>
        this.terminals.waitForExit(params),
      )
      .onRequest(acp.methods.client.terminal.kill, ({ params }) =>
        this.terminals.kill(params),
      )
      .onRequest(acp.methods.client.terminal.release, ({ params }) =>
        this.terminals.release(params),
      )
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) =>
        this.handlePermissionRequest(params, signal),
      )
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(params);
      })
      .connect(stream);

    this.connection = connection;
    connection.closed.then(
      () => this.cancelAllPermissions(),
      () => this.cancelAllPermissions(),
    );

    if (spawnError) {
      await this.close();
      throw spawnError;
    }

    let initTimer: NodeJS.Timeout | undefined;
    try {
      const initTimeout = new Promise<never>((_resolve, reject) => {
        initTimer = setTimeout(() => {
          reject(
            new Error(
              `Agent initialization timed out after ${this.initTimeoutMs}ms`,
            ),
          );
        }, this.initTimeoutMs);
        initTimer.unref?.();
      });
      const initRes = await Promise.race([
        connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
            terminal: true,
            session: {
              notices: {},
              configOptions: { boolean: {} },
            },
          },
          clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
        }),
        startFailed,
        initTimeout,
      ]);

      initSettled = true;
      this.agentCapabilities = initRes.agentCapabilities;
      this.agentInfo = initRes.agentInfo ?? undefined;
      return initRes;
    } catch (err) {
      initSettled = true;
      // Allow any final stderr bytes written right before exit to drain.
      await Promise.race([
        stderrClosed,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, STDERR_DRAIN_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      const enriched = this.formatErrorWithStderr(err);
      await this.close();
      throw enriched;
    } finally {
      if (initTimer !== undefined) {
        clearTimeout(initTimer);
      }
    }
  }

  async newSession(params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }): Promise<SessionState> {
    const conn = this.requireConnection();
    const request: NewSessionRequest = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    };
    if (params.systemPromptAppend && this.supportsSystemPrompt()) {
      request.systemPrompt = {
        mode: "append",
        content: [{ type: "text", text: params.systemPromptAppend }],
      };
    }

    const res = await conn.agent.request(acp.methods.agent.session.new, request);
    const session = this.ensureSession(res.sessionId, params.cwd);
    if (this.agentInfo?.title || this.agentInfo?.name) {
      session.agentName = this.agentInfo.title ?? this.agentInfo.name;
    }
    if (this.agentInfo?.version) {
      session.agentVersion = this.agentInfo.version;
    }
    if (res.modes) {
      session.currentModeId = res.modes.currentModeId;
      session.availableModes = [...res.modes.availableModes];
    }
    if (res.configOptions) {
      session.configOptions = [...res.configOptions];
    }
    return session;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState> {
    if (this.agentCapabilities?.loadSession !== true) {
      throw new Error("Agent does not support session/load capability");
    }
    const conn = this.requireConnection();
    const request: LoadSessionRequest = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: [],
    };
    if (params.systemPromptAppend && this.supportsSystemPrompt()) {
      request.systemPrompt = {
        mode: "append",
        content: [{ type: "text", text: params.systemPromptAppend }],
      };
    }
    const res = await conn.agent.request(acp.methods.agent.session.load, request);
    const session = this.ensureSession(params.sessionId, params.cwd);
    if (res && typeof res === "object") {
      if (res.modes) {
        session.currentModeId = res.modes.currentModeId;
        session.availableModes = [...res.modes.availableModes];
      }
      if (res.configOptions) {
        session.configOptions = [...res.configOptions];
      }
    }
    return session;
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    if (this.agentCapabilities?.sessionCapabilities?.list == null) {
      return [];
    }
    const conn = this.requireConnection();
    const res = await conn.agent.request(
      acp.methods.agent.session.list,
      cwd ? { cwd } : {},
    );
    return (res.sessions ?? []).map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      title: s.title ?? null,
      updatedAt: s.updatedAt ?? null,
    }));
  }

  async prompt(
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<{ stopReason: string }> {
    const conn = this.requireConnection();
    const session = this.ensureSession(sessionId);

    const blocks: ContentBlock[] = [{ type: "text", text }];
    if (resources) {
      const supportsEmbedded =
        this.agentCapabilities?.promptCapabilities?.embeddedContext === true;
      for (const r of resources) {
        if (supportsEmbedded) {
          blocks.push({
            type: "resource",
            resource: {
              uri: r.uri,
              text: r.text,
              ...(r.mimeType ? { mimeType: r.mimeType } : {}),
            },
          });
        } else if (r.text.length > 0) {
          blocks.push({
            type: "text",
            text: `--- ${r.uri} ---\n${r.text}`,
          });
        } else {
          blocks.push({
            type: "resource_link",
            uri: r.uri,
            name: path.basename(r.uri) || r.uri,
            ...(r.mimeType ? { mimeType: r.mimeType } : {}),
          });
        }
      }
    }

    const active = this.inFlightPrompts.get(sessionId) ?? 0;
    this.inFlightPrompts.set(sessionId, active + 1);
    session.busy = true;
    try {
      const res = await conn.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      });
      return { stopReason: res.stopReason };
    } finally {
      const remaining = (this.inFlightPrompts.get(sessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightPrompts.delete(sessionId);
        session.busy = false;
      } else {
        this.inFlightPrompts.set(sessionId, remaining);
      }
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const conn = this.requireConnection();
    await conn.agent.notify(acp.methods.agent.session.cancel, { sessionId });
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const conn = this.requireConnection();
    await conn.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId });
    const session = this.ensureSession(sessionId);
    session.currentModeId = modeId;
    this.emitEvent({ type: "mode", sessionId, modeId });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    const conn = this.requireConnection();
    const req: SetSessionConfigOptionRequest =
      typeof value === "boolean"
        ? { sessionId, configId, type: "boolean", value }
        : { sessionId, configId, value };
    const res = await conn.agent.request(acp.methods.agent.session.setConfigOption, req);
    const session = this.ensureSession(sessionId);
    session.configOptions = [...res.configOptions];
    this.emitEvent({ type: "config_options", sessionId, options: session.configOptions });
    return session.configOptions;
  }

  async setTitle(sessionId: string, title: string): Promise<void> {
    if (this.agentCapabilities?.sessionCapabilities?.title == null) {
      throw new Error("Agent does not support session/set_title capability");
    }
    const conn = this.requireConnection();
    const res = await conn.agent.request(acp.methods.agent.session.setTitle, {
      sessionId,
      title,
    });
    const session = this.ensureSession(sessionId);
    const storedTitle = res?.title ?? title;
    session.title = storedTitle;
    this.emitEvent({ type: "session_info", sessionId, title: storedTitle });
  }

  private handleSessionUpdate(params: SessionNotification): void {
    const { sessionId, update } = params;
    if (!sessionId || !update || typeof update !== "object") {
      return;
    }

    const session = this.ensureSession(sessionId);

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = extractText(update.content);
        if (text.length > 0) {
          this.emitEvent({ type: "agent_chunk", sessionId, text });
        }
        break;
      }

      case "agent_thought_chunk": {
        const text = extractText(update.content);
        if (text.length > 0) {
          this.emitEvent({ type: "thought_chunk", sessionId, text });
        }
        break;
      }

      case "user_message_chunk": {
        const text = extractText(update.content);
        if (text.length > 0) {
          this.emitEvent({ type: "user_chunk", sessionId, text });
        }
        break;
      }

      case "tool_call": {
        const now = Date.now();
        const status = update.status ?? "pending";
        const tool: ToolCallState = {
          toolCallId: update.toolCallId,
          title: update.title,
          name: update.name ?? undefined,
          kind: update.kind ?? undefined,
          status,
          content: update.content ? ([...update.content] as ToolCallContent[]) : [],
          locations: normalizeLocations(update.locations),
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
          startedAt: now,
          ...(isTerminalToolStatus(status) ? { finishedAt: now } : {}),
        };
        session.tools.set(tool.toolCallId, tool);
        this.emitEvent({ type: "tool_call", sessionId, tool });
        break;
      }

      case "tool_call_update": {
        const now = Date.now();
        const existing = session.tools.get(update.toolCallId);
        const tool: ToolCallState = existing
          ? { ...existing }
          : {
              toolCallId: update.toolCallId,
              title: update.title ?? update.name ?? update.toolCallId,
              status: "pending",
              content: [],
              locations: [],
              startedAt: now,
            };

        if (update.title != null) tool.title = update.title;
        if (update.name != null) tool.name = update.name;
        if (update.kind != null) tool.kind = update.kind;
        if (update.status != null) {
          tool.status = update.status;
          if (isTerminalToolStatus(update.status)) {
            if (tool.finishedAt === undefined) {
              tool.finishedAt = now;
            }
          } else {
            delete tool.finishedAt;
          }
        }
        if (update.content != null) {
          tool.content = [...update.content] as ToolCallContent[];
        }
        if (update.locations != null) {
          tool.locations = normalizeLocations(update.locations);
        }
        if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
        if (update.rawOutput !== undefined) tool.rawOutput = update.rawOutput;

        session.tools.set(tool.toolCallId, tool);
        this.emitEvent({ type: "tool_call", sessionId, tool });
        break;
      }

      case "plan": {
        session.plan = [...update.entries];
        this.emitEvent({ type: "plan", sessionId, entries: session.plan });
        break;
      }

      case "usage_update": {
        session.usage = {
          used: update.used,
          size: update.size,
          ...(update.cost
            ? { costAmount: update.cost.amount, costCurrency: update.cost.currency }
            : {}),
        };
        this.emitEvent({ type: "usage", sessionId, usage: session.usage });
        break;
      }

      case "current_mode_update": {
        session.currentModeId = update.currentModeId;
        this.emitEvent({ type: "mode", sessionId, modeId: update.currentModeId });
        break;
      }

      case "config_option_update": {
        session.configOptions = [...update.configOptions];
        this.emitEvent({ type: "config_options", sessionId, options: session.configOptions });
        break;
      }

      case "available_commands_update": {
        session.availableCommands = [...update.availableCommands];
        this.emitEvent({ type: "commands", sessionId, commands: session.availableCommands });
        break;
      }

      case "session_info_update": {
        if ("title" in update) {
          session.title = update.title ?? undefined;
        }
        this.emitEvent({ type: "session_info", sessionId, title: session.title });
        break;
      }

      case "notice": {
        this.emitEvent({
          type: "notice",
          sessionId,
          severity: update.severity,
          title: update.title,
          description: update.description ?? undefined,
        });
        break;
      }

      default:
        // Safely ignore unknown or unsupported session update variants.
        break;
    }
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (this.closePromise || signal?.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }

    if (this.autoApprove) {
      const chosen = pickAutoApproveOption(params.options);
      if (chosen) {
        return { outcome: { outcome: "selected", optionId: chosen.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }

    if (this.listenerCount("event") === 0) {
      return { outcome: { outcome: "cancelled" } };
    }

    const id = `perm-${++this.permissionCounter}-${Date.now().toString(36)}`;
    const optionId = await new Promise<string | null>((resolve) => {
      let settled = false;
      const onAbort = () => done(null);
      const done = (choice: string | null) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        this.pendingPermissions.delete(id);
        resolve(choice);
      };

      this.pendingPermissions.set(id, done);
      if (signal) {
        if (signal.aborted) {
          done(null);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const request: PermissionRequestEvent = {
        id,
        sessionId: params.sessionId,
        title: params.toolCall.title ?? params.toolCall.name ?? "Permission requested",
        kind: params.toolCall.kind ?? undefined,
        toolCallId: params.toolCall.toolCallId,
        locations: params.toolCall.locations
          ? normalizeLocations(params.toolCall.locations)
          : undefined,
        options: params.options,
        resolve: done,
      };

      this.emitEvent({ type: "permission_request", request });
    });

    if (optionId === null) {
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "selected", optionId } };
  }

  private cancelAllPermissions(): void {
    const resolvers = Array.from(this.pendingPermissions.values());
    this.pendingPermissions.clear();
    for (const resolve of resolvers) {
      resolve(null);
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = (async () => {
      this.cancelAllPermissions();
      if (this.terminalCleanupPromise) {
        await this.terminalCleanupPromise;
      }
      await this.terminals.cleanupAndWait(CLOSE_SIGTERM_TIMEOUT_MS);
      this.closeConnection();

      const child = this.child;
      this.child = null;
      if (!child) return;

      try {
        if (!child.stdin.destroyed && child.stdin.writable) {
          child.stdin.end();
        }
      } catch {
        // Ignore broken pipe during teardown.
      }

      if (child.exitCode !== null || child.signalCode !== null) {
        if (process.platform !== "win32" && child.pid) {
          try {
            signalChildProcess(child, "SIGTERM");
          } catch {
            // Best-effort cleanup of surviving grandchildren.
          }
        }
        return;
      }

      const waitForChildExit = (timeoutMs: number): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => {
            child.off("exit", onExit);
            resolve(false);
          }, timeoutMs);
          const onExit = () => {
            clearTimeout(timer);
            resolve(true);
          };
          child.once("exit", onExit);
        });

      try {
        signalChildProcess(child, "SIGTERM");
      } catch {
        return;
      }

      const exitedGracefully = await waitForChildExit(CLOSE_SIGTERM_TIMEOUT_MS);
      if (!exitedGracefully) {
        try {
          signalChildProcess(child, "SIGKILL");
        } catch {
          return;
        }
        await waitForChildExit(CLOSE_SIGKILL_TIMEOUT_MS);
      }
    })();

    return this.closePromise;
  }
}
