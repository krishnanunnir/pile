import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AgentCapabilities,
  InitializeResponse,
  PermissionOption,
  SessionConfigOption,
  SessionMode,
  ToolCallContent,
  ToolKind,
} from "@agentclientprotocol/sdk";
import {
  createFsHandlers,
  isPathDeniedRead,
  TerminalManager,
  type FsHandlers,
} from "../acp/handlers.js";
import type {
  AcpEvent,
  AgentDriver,
  AgentDriverOptions,
  PermissionRequestEvent,
  ResolvedAgent,
  SandboxOptions,
  SessionState,
  SessionSummary,
  ToolCallLocation,
  ToolCallState,
  UsageState,
} from "../types.js";

const MAX_TOOL_ITERATIONS = 16;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const MAX_ERROR_BODY_BYTES = 4096;
const BASH_TIMEOUT_MS = 120_000;
const DEFAULT_LIST_MAX_ENTRIES = 200;
const HARD_LIST_MAX_ENTRIES = 1000;

const MODES: SessionMode[] = [
  {
    id: "read-only",
    name: "Read-only",
    description: "Allow reads and listing only; block writes and bash",
  },
  {
    id: "workspace-write",
    name: "Workspace write",
    description: "Allow reads; ask permission for writes and bash",
  },
  {
    id: "full-access",
    name: "Full access",
    description: "Auto-approve all tools within sandbox rules",
  },
];

const VALID_MODE_IDS = new Set(MODES.map((m) => m.id));
const THOUGHT_LEVELS = ["none", "low", "medium", "high"] as const;
const VALID_THOUGHT_LEVELS = new Set<string>(THOUGHT_LEVELS);

function buildPermissionOptions(toolName: string): PermissionOption[] {
  return [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    {
      optionId: "allow_always",
      name: `Allow all ${toolName} this session`,
      kind: "allow_always",
    },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

interface OpenAiToolCallPayload {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

type OpenAiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCallPayload[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface SessionRuntime {
  state: SessionState;
  sandbox: SandboxOptions;
  fsHandlers: FsHandlers;
  terminalManager: TerminalManager;
  messages: OpenAiMessage[];
  model: string;
  models: string[];
  thoughtLevel: string;
  allowAlwaysTools: Set<string>;
  activeController: AbortController | null;
  pendingPermissions: Map<string, (optionId: string | null) => void>;
}

interface ParsedToolCallDelta {
  id: string;
  name: string;
  arguments: string;
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file from the workspace (subject to sandbox rules).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path (relative to cwd or absolute)." },
          line: { type: "number", description: "Optional 1-based start line." },
          limit: { type: "number", description: "Optional maximum number of lines to return." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a UTF-8 text file (subject to mode & sandbox rules).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path (relative to cwd or absolute)." },
          content: { type: "string", description: "Full UTF-8 file contents to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace a single unique occurrence of old_text with new_text in an existing file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path (relative to cwd or absolute)." },
          old_text: { type: "string", description: "Exact unique text to replace." },
          new_text: { type: "string", description: "Replacement text." },
        },
        required: ["path", "old_text", "new_text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and directories under a directory (relative to cwd).",
      parameters: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Directory path (defaults to '.')." },
          max_entries: {
            type: "number",
            description: "Maximum entries to return (default 200, max 1000).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command in the workspace directory (subject to mode & sandbox).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute." },
        },
        required: ["command"],
      },
    },
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseModelsEnv(raw: string | undefined, defaultModel: string): string[] {
  const out: string[] = [];
  if (raw && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.trim().length > 0) {
              out.push(item.trim());
            }
          }
        }
      } catch {
        // Fall through to comma-separated parsing.
      }
    }
    if (out.length === 0) {
      for (const item of trimmed.split(",")) {
        if (item.trim().length > 0) {
          out.push(item.trim());
        }
      }
    }
  }
  return Array.from(new Set([defaultModel, ...out]));
}

function clipText(text: string, maxLen = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function mapToolKind(name: string): ToolKind {
  switch (name) {
    case "read_file":
      return "read";
    case "write_file":
    case "edit_file":
      return "edit";
    case "list_files":
      return "search";
    case "bash":
      return "execute";
    default:
      return "other";
  }
}

function buildToolTitle(name: string, input: Record<string, unknown>): string {
  if (typeof input.path === "string" && input.path.trim()) {
    return `${name} ${clipText(input.path)}`;
  }
  if (typeof input.dir === "string" && input.dir.trim()) {
    return `${name} ${clipText(input.dir)}`;
  }
  if (typeof input.command === "string" && input.command.trim()) {
    return `${name} ${clipText(input.command)}`;
  }
  return name;
}

function mapFinishReason(reason: string | null | undefined): string {
  switch (reason) {
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    case "stop":
    case null:
    case undefined:
    case "":
      return "end_turn";
    default:
      return reason;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatThoughtLabel(level: string): string {
  return level === "none" ? "Off" : level[0].toUpperCase() + level.slice(1);
}

function formatModelDisplayName(model: string): string {
  const slashIdx = model.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx < model.length - 1) {
    return model.slice(slashIdx + 1);
  }
  return model;
}

function sanitizeEndpointUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return rawUrl
      .replace(/\/\/[^/@]+@/, "//")
      .replace(/[?#].*$/, "");
  }
}

function repairToolJsonConservative(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    // Drop trailing comma immediately preceding '}' or ']' (ignoring whitespace).
    if (ch === ",") {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j])) j++;
      if (j < raw.length && (raw[j] === "}" || raw[j] === "]")) {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

function parseToolArgumentsJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  let origErr: unknown;
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed;
    throw new Error("Tool arguments must be a JSON object.");
  } catch (err) {
    origErr = err;
  }

  try {
    const repaired = repairToolJsonConservative(trimmed);
    const parsed = JSON.parse(repaired);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Preserve original error if conservative repair does not succeed.
  }

  throw origErr instanceof Error ? origErr : new Error(String(origErr));
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string };
  return e.name === "AbortError" || e.code === "ABORT_ERR";
}

function buildConfigOptions(
  model: string,
  models: string[],
  defaultModel: string,
  thoughtLevel: string,
  supportsReasoning = true,
): SessionConfigOption[] {
  const uniqueModels = Array.from(new Set([model, ...models]));
  const options: SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: uniqueModels.map((m) => {
        const display = formatModelDisplayName(m);
        const descParts: string[] = [];
        if (display !== m) descParts.push(m);
        if (m === defaultModel) descParts.push("default");
        return {
          value: m,
          name: display,
          ...(descParts.length > 0 ? { description: descParts.join(" · ") } : {}),
        };
      }),
    },
  ];
  if (supportsReasoning) {
    options.push({
      id: "thought_level",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: thoughtLevel,
      options: THOUGHT_LEVELS.map((level) => ({
        value: level,
        name: formatThoughtLabel(level),
      })),
    });
  }
  return options;
}

/**
 * Zero-dependency OpenAI-compatible HTTP provider driver using native `fetch`,
 * SSE streaming, and Pile's sandboxed filesystem & terminal handlers.
 */
export class OpenAiCompatClient extends EventEmitter implements AgentDriver {
  private readonly agent: ResolvedAgent;
  private readonly sandbox: SandboxOptions;
  private readonly autoApprove: boolean;
  private readonly extraEnv?: Record<string, string>;

  private readonly providerId: string;
  private readonly baseUrl: string;
  private readonly apiKeyEnv?: string;
  private readonly requiresApiKey: boolean;
  private readonly defaultModel: string;
  private readonly defaultModels: string[];
  private readonly contextWindow: number;
  private readonly supportsReasoning: boolean;
  private readonly requestTimeoutMs: number;

  private readonly sessions = new Map<string, SessionRuntime>();
  private readonly capabilities: AgentCapabilities = {
    loadSession: false,
    promptCapabilities: { embeddedContext: true },
  };
  private closed = false;

  constructor(agent: ResolvedAgent, sandbox: SandboxOptions, opts?: AgentDriverOptions) {
    super();
    this.agent = agent;
    this.sandbox = sandbox;
    this.autoApprove = Boolean(opts?.autoApprove);
    this.extraEnv = opts?.extraEnv;

    const env = agent.env ?? {};
    this.providerId = env.PILE_PROVIDER_ID || agent.id;
    const rawBaseUrl =
      env.PILE_PROVIDER_BASE_URL || agent.args[0] || "https://api.openai.com/v1";
    this.baseUrl = rawBaseUrl.trim().replace(/\/+$/, "");
    this.apiKeyEnv = env.PILE_PROVIDER_API_KEY_ENV?.trim() || undefined;
    this.requiresApiKey = env.PILE_PROVIDER_REQUIRES_API_KEY !== "false";
    this.defaultModel = env.PILE_PROVIDER_MODEL?.trim() || "gpt-4.1";
    this.defaultModels = parseModelsEnv(env.PILE_PROVIDER_MODELS, this.defaultModel);

    const parsedCtx = env.PILE_PROVIDER_CONTEXT_WINDOW
      ? Number.parseInt(env.PILE_PROVIDER_CONTEXT_WINDOW, 10)
      : Number.NaN;
    this.contextWindow =
      Number.isFinite(parsedCtx) && parsedCtx > 0 ? parsedCtx : DEFAULT_CONTEXT_WINDOW;
    this.supportsReasoning = env.PILE_PROVIDER_SUPPORTS_REASONING !== "false";
    const parsedTimeout = env.PILE_PROVIDER_TIMEOUT_MS
      ? Number.parseInt(env.PILE_PROVIDER_TIMEOUT_MS, 10)
      : Number.NaN;
    this.requestTimeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 120_000;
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
    return this.capabilities;
  }

  supportsSystemPrompt(): boolean {
    return true;
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId)?.state;
  }

  async start(): Promise<InitializeResponse> {
    this.closed = false;
    return {
      protocolVersion: 1,
      agentCapabilities: this.capabilities,
      agentInfo: {
        name: this.agent.name,
        version: this.agent.version ?? "1.0.0",
      },
    };
  }

  async newSession(params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }): Promise<SessionState> {
    const sessionId = randomUUID();
    const resolvedCwd = path.resolve(params.cwd || this.sandbox.cwd);
    const sessionSandbox: SandboxOptions = {
      cwd: resolvedCwd,
      enabled: this.sandbox.enabled,
      extraWritableDirs: this.sandbox.extraWritableDirs,
    };
    const defaultMode = this.autoApprove ? "full-access" : "workspace-write";
    const model = this.defaultModel;
    const models = [...this.defaultModels];
    const thoughtLevel = "none";
    const configOptions = buildConfigOptions(
      model,
      models,
      this.defaultModel,
      thoughtLevel,
      this.supportsReasoning,
    );

    const state: SessionState = {
      sessionId,
      cwd: resolvedCwd,
      agentId: this.agent.id,
      agentName: this.agent.name,
      agentVersion: this.agent.version,
      currentModeId: defaultMode,
      availableModes: MODES.map((m) => ({ ...m })),
      configOptions,
      availableCommands: [],
      plan: [],
      tools: new Map(),
      busy: false,
    };

    const messages: OpenAiMessage[] = [];
    if (params.systemPromptAppend && params.systemPromptAppend.trim().length > 0) {
      messages.push({ role: "system", content: params.systemPromptAppend.trim() });
    }

    const runtime: SessionRuntime = {
      state,
      sandbox: sessionSandbox,
      fsHandlers: createFsHandlers(sessionSandbox),
      terminalManager: new TerminalManager(resolvedCwd, sessionSandbox),
      messages,
      model,
      models,
      thoughtLevel,
      allowAlwaysTools: new Set(),
      activeController: null,
      pendingPermissions: new Map(),
    };

    this.sessions.set(sessionId, runtime);
    return state;
  }

  async loadSession(_params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState> {
    throw new Error(
      `Session loading is not supported by OpenAI-compatible provider "${this.providerId}".`,
    );
  }

  async listSessions(_cwd?: string): Promise<SessionSummary[]> {
    return [];
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    if (!VALID_MODE_IDS.has(modeId)) {
      throw new Error(
        `Unsupported mode "${modeId}". Expected one of: ${MODES.map((m) => m.id).join(", ")}`,
      );
    }
    session.state.currentModeId = modeId;
    this.emitEvent({ type: "mode", sessionId, modeId });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    const session = this.requireSession(sessionId);
    if (configId === "model") {
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`Config option "model" requires a non-empty string value.`);
      }
      const nextModel = value.trim();
      session.model = nextModel;
      if (!session.models.includes(nextModel)) {
        session.models.push(nextModel);
      }
    } else if (configId === "thought_level") {
      if (typeof value !== "string" || !VALID_THOUGHT_LEVELS.has(value)) {
        throw new Error(
          `Config option "thought_level" must be one of: ${THOUGHT_LEVELS.join(", ")}`,
        );
      }
      session.thoughtLevel = value;
    } else {
      throw new Error(`Unknown config option "${configId}".`);
    }

    const updated = buildConfigOptions(
      session.model,
      session.models,
      this.defaultModel,
      session.thoughtLevel,
      this.supportsReasoning,
    );
    session.state.configOptions = updated;
    this.emitEvent({ type: "config_options", sessionId, options: updated });
    return updated;
  }

  async setTitle(sessionId: string, title: string): Promise<void> {
    const session = this.requireSession(sessionId);
    session.state.title = title;
    this.emitEvent({ type: "session_info", sessionId, title });
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.activeController?.abort();
    for (const [permId, resolve] of session.pendingPermissions) {
      session.pendingPermissions.delete(permId);
      resolve(null);
    }
    session.terminalManager.cleanup();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const cleanupPromises: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      session.activeController?.abort();
      for (const [permId, resolve] of session.pendingPermissions) {
        session.pendingPermissions.delete(permId);
        resolve(null);
      }
      cleanupPromises.push(session.terminalManager.cleanupAndWait());
    }
    await Promise.allSettled(cleanupPromises);
    this.emitEvent({ type: "exit", code: 0, signal: null });
  }

  async prompt(
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<{ stopReason: string }> {
    const session = this.requireSession(sessionId);
    if (session.state.busy) {
      throw new Error(`Session "${sessionId}" is already processing a prompt.`);
    }

    const apiKey = this.resolveApiKey();
    if (this.requiresApiKey && !apiKey) {
      const msg = this.apiKeyEnv
        ? `Missing API key: set environment variable ${this.apiKeyEnv} for provider "${this.providerId}".`
        : `Missing API key configuration for provider "${this.providerId}".`;
      this.emitEvent({
        type: "notice",
        sessionId,
        severity: "error",
        title: "Authentication error",
        description: msg,
      });
      return { stopReason: "error" };
    }

    const userContent = formatUserPrompt(text, resources);
    session.messages.push({ role: "user", content: userContent });

    const controller = new AbortController();
    session.activeController = controller;
    session.state.busy = true;

    try {
      for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
        if (controller.signal.aborted) {
          return { stopReason: "cancelled" };
        }

        const turn = await this.streamCompletion(session, apiKey, controller.signal);
        if (turn.error) {
          return { stopReason: turn.error };
        }
        if (controller.signal.aborted) {
          return { stopReason: "cancelled" };
        }

        if (turn.toolCalls.length === 0) {
          session.messages.push({ role: "assistant", content: turn.text });
          return { stopReason: mapFinishReason(turn.finishReason) };
        }

        const assistantToolCalls: OpenAiToolCallPayload[] = turn.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        }));

        session.messages.push({
          role: "assistant",
          content: turn.text.length > 0 ? turn.text : null,
          tool_calls: assistantToolCalls,
        });

        for (let i = 0; i < assistantToolCalls.length; i++) {
          const call = assistantToolCalls[i];
          if (controller.signal.aborted) {
            // Keep message history structurally valid for subsequent turns.
            for (let j = i; j < assistantToolCalls.length; j++) {
              session.messages.push({
                role: "tool",
                tool_call_id: assistantToolCalls[j].id,
                content: "Cancelled by user.",
              });
            }
            return { stopReason: "cancelled" };
          }
          const resultText = await this.executeToolCall(session, call, controller.signal);
          session.messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: this.redactSecrets(resultText, apiKey),
          });
        }
      }

      return { stopReason: "max_turn_requests" };
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        return { stopReason: "cancelled" };
      }
      const safeMsg = this.redactSecrets(
        err instanceof Error ? err.message : String(err),
        apiKey,
      );
      this.emitEvent({
        type: "notice",
        sessionId,
        severity: "error",
        title: "Provider request failed",
        description: safeMsg,
      });
      this.emitEvent({ type: "stderr", line: `[${this.providerId}] ${safeMsg}` });
      return { stopReason: "error" };
    } finally {
      if (session.activeController === controller) {
        session.activeController = null;
      }
      session.state.busy = false;
    }
  }

  private requireSession(sessionId: string): SessionRuntime {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown session "${sessionId}".`);
    }
    return session;
  }

  private resolveApiKey(): string | undefined {
    if (!this.apiKeyEnv) return undefined;
    const raw = this.extraEnv?.[this.apiKeyEnv] ?? process.env[this.apiKeyEnv];
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  private redactSecrets(text: string, apiKey?: string): string {
    let out = text;
    if (apiKey && apiKey.length > 0) {
      out = out.replace(new RegExp(escapeRegExp(apiKey), "g"), "[REDACTED]");
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
    // Strip embedded credentials and query strings from any HTTP(S) URLs in error messages.
    out = out.replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => sanitizeEndpointUrl(match));
    return out;
  }

  private async streamCompletion(
    session: SessionRuntime,
    apiKey: string | undefined,
    signal: AbortSignal,
  ): Promise<{
    text: string;
    toolCalls: ParsedToolCallDelta[];
    finishReason: string | null;
    error?: "error" | "cancelled";
  }> {
    const endpoint = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: session.model,
      messages: session.messages,
      tools: TOOL_DEFINITIONS,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (this.supportsReasoning && session.thoughtLevel && session.thoughtLevel !== "none") {
      body.reasoning_effort = session.thoughtLevel;
    }

    const reqController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => reqController.abort(signal.reason);
    if (signal.aborted) {
      return { text: "", toolCalls: [], finishReason: null, error: "cancelled" };
    }
    signal.addEventListener("abort", onParentAbort, { once: true });
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimeoutTimer = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };
    const resetTimeoutTimer = () => {
      clearTimeoutTimer();
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        reqController.abort();
      }, this.requestTimeoutMs);
      timeoutTimer.unref?.();
    };
    resetTimeoutTimer();

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: reqController.signal,
      });
    } catch (err) {
      clearTimeoutTimer();
      signal.removeEventListener("abort", onParentAbort);
      if (timedOut) {
        const safeMsg = `Request timed out after ${Math.round(this.requestTimeoutMs / 1000)}s at ${sanitizeEndpointUrl(endpoint)}`;
        this.emitEvent({
          type: "notice",
          sessionId: session.state.sessionId,
          severity: "error",
          title: "Timeout",
          description: safeMsg,
        });
        return { text: "", toolCalls: [], finishReason: null, error: "error" };
      }
      if (signal.aborted || isAbortError(err)) {
        return { text: "", toolCalls: [], finishReason: null, error: "cancelled" };
      }
      const baseMsg = err instanceof Error ? err.message : String(err);
      const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
      const causeParts: string[] = [];
      if (cause && typeof cause === "object") {
        const c = cause as { code?: unknown; message?: unknown };
        if (typeof c.code === "string" && c.code.length > 0) causeParts.push(c.code);
        if (typeof c.message === "string" && c.message.length > 0 && c.message !== baseMsg) {
          causeParts.push(c.message);
        }
      }
      const safeEndpoint = sanitizeEndpointUrl(endpoint);
      const detail = causeParts.length > 0 ? `${baseMsg} (${causeParts.join(": ")})` : baseMsg;
      const safeMsg = this.redactSecrets(
        `${detail} at ${safeEndpoint} — check baseUrl in ~/.pile/providers.json`,
        apiKey,
      );
      this.emitEvent({
        type: "notice",
        sessionId: session.state.sessionId,
        severity: "error",
        title: "Network error",
        description: safeMsg,
      });
      this.emitEvent({ type: "stderr", line: `[${this.providerId}] ${safeMsg}` });
      return { text: "", toolCalls: [], finishReason: null, error: "error" };
    }

    if (response.status >= 300 && response.status < 400) {
      clearTimeoutTimer();
      signal.removeEventListener("abort", onParentAbort);
      await response.body?.cancel().catch(() => {});
      const safeMsg = `Refusing HTTP ${response.status} redirect from ${sanitizeEndpointUrl(endpoint)}`;
      this.emitEvent({
        type: "notice",
        sessionId: session.state.sessionId,
        severity: "error",
        title: `HTTP ${response.status}`,
        description: safeMsg,
      });
      this.emitEvent({
        type: "stderr",
        line: `[${this.providerId}] ${safeMsg}`,
      });
      return { text: "", toolCalls: [], finishReason: null, error: "error" };
    }

    if (!response.ok) {
      let errorText = "";
      try {
        errorText = await readBoundedErrorBody(response);
      } finally {
        clearTimeoutTimer();
        signal.removeEventListener("abort", onParentAbort);
      }
      if (timedOut) {
        const safeMsg = `Request timed out after ${Math.round(this.requestTimeoutMs / 1000)}s reading error body at ${sanitizeEndpointUrl(endpoint)}`;
        this.emitEvent({
          type: "notice",
          sessionId: session.state.sessionId,
          severity: "error",
          title: "Timeout",
          description: safeMsg,
        });
        return { text: "", toolCalls: [], finishReason: null, error: "error" };
      }
      if (signal.aborted) {
        return { text: "", toolCalls: [], finishReason: null, error: "cancelled" };
      }
      const safeDetail = this.redactSecrets(extractErrorMessage(errorText, response.statusText), apiKey);
      this.emitEvent({
        type: "notice",
        sessionId: session.state.sessionId,
        severity: "error",
        title: `HTTP ${response.status}`,
        description: safeDetail,
      });
      this.emitEvent({
        type: "stderr",
        line: `[${this.providerId}] HTTP ${response.status}: ${safeDetail}`,
      });
      return { text: "", toolCalls: [], finishReason: null, error: "error" };
    }

    if (!response.body) {
      clearTimeoutTimer();
      signal.removeEventListener("abort", onParentAbort);
      const msg = "Empty response body from provider.";
      this.emitEvent({
        type: "notice",
        sessionId: session.state.sessionId,
        severity: "error",
        title: "Provider error",
        description: msg,
      });
      return { text: "", toolCalls: [], finishReason: null, error: "error" };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    let text = "";
    let finishReason: string | null = null;
    let streamError: string | null = null;
    let done = false;
    const toolCallMap = new Map<number, ParsedToolCallDelta>();
    let nextImplicitToolIdx = 0;
    let lastToolIdx = 0;

    const processEventBlock = () => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (!payload) return;
      if (payload === "[DONE]") {
        done = true;
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;

      if (parsed.error !== undefined && parsed.error !== null) {
        let rawErr: string | undefined;
        if (typeof parsed.error === "string") {
          rawErr = parsed.error;
        } else if (isRecord(parsed.error)) {
          rawErr =
            typeof parsed.error.message === "string"
              ? parsed.error.message
              : JSON.stringify(parsed.error);
        }
        if (rawErr !== undefined) {
          const errMsg = this.redactSecrets(rawErr, apiKey);
          streamError = errMsg;
          done = true;
          this.emitEvent({
            type: "notice",
            sessionId: session.state.sessionId,
            severity: "error",
            title: "Stream error",
            description: errMsg,
          });
          return;
        }
      }

      if (isRecord(parsed.usage)) {
        const total =
          typeof parsed.usage.total_tokens === "number"
            ? parsed.usage.total_tokens
            : (typeof parsed.usage.prompt_tokens === "number"
                ? parsed.usage.prompt_tokens
                : 0) +
              (typeof parsed.usage.completion_tokens === "number"
                ? parsed.usage.completion_tokens
                : 0);
        if (total > 0) {
          const usage: UsageState = { used: total, size: this.contextWindow };
          session.state.usage = usage;
          this.emitEvent({ type: "usage", sessionId: session.state.sessionId, usage });
        }
      }

      const choices = parsed.choices;
      if (!Array.isArray(choices) || choices.length === 0) return;
      const choice = choices[0];
      if (!isRecord(choice)) return;

      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        finishReason = choice.finish_reason;
      }

      const delta = choice.delta;
      if (!isRecord(delta)) return;

      const reasoningChunk =
        typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
          ? delta.reasoning_content
          : typeof delta.reasoning === "string" && delta.reasoning.length > 0
            ? delta.reasoning
            : undefined;
      if (reasoningChunk) {
        this.emitEvent({
          type: "thought_chunk",
          sessionId: session.state.sessionId,
          text: reasoningChunk,
        });
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        this.emitEvent({
          type: "agent_chunk",
          sessionId: session.state.sessionId,
          text: delta.content,
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!isRecord(rawTc)) continue;
          let idx: number;
          if (typeof rawTc.index === "number") {
            idx = rawTc.index;
            if (idx >= nextImplicitToolIdx) {
              nextImplicitToolIdx = idx + 1;
            }
            lastToolIdx = idx;
          } else if (typeof rawTc.id === "string" && rawTc.id.length > 0) {
            let existingIdx: number | undefined;
            for (const [k, v] of toolCallMap) {
              if (v.id === rawTc.id) {
                existingIdx = k;
                break;
              }
            }
            if (existingIdx !== undefined) {
              idx = existingIdx;
            } else {
              while (toolCallMap.has(nextImplicitToolIdx)) {
                nextImplicitToolIdx++;
              }
              idx = nextImplicitToolIdx++;
            }
            lastToolIdx = idx;
          } else {
            idx = lastToolIdx;
          }
          let entry = toolCallMap.get(idx);
          if (!entry) {
            entry = {
              id: typeof rawTc.id === "string" && rawTc.id ? rawTc.id : `call_${idx}_${randomUUID().slice(0, 8)}`,
              name: "",
              arguments: "",
            };
            toolCallMap.set(idx, entry);
          } else if (typeof rawTc.id === "string" && rawTc.id.length > 0) {
            entry.id = rawTc.id;
          }

          if (isRecord(rawTc.function)) {
            if (typeof rawTc.function.name === "string" && rawTc.function.name.length > 0) {
              entry.name += rawTc.function.name;
            }
            if (typeof rawTc.function.arguments === "string") {
              entry.arguments += rawTc.function.arguments;
            }
          }
        }
      }
    };

    const handleLine = (line: string) => {
      if (line === "") {
        processEventBlock();
        return;
      }
      if (line.startsWith(":")) {
        return; // SSE comment
      }
      if (line.startsWith("data:")) {
        const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        dataLines.push(value);
      }
    };

    try {
      while (!done) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return { text, toolCalls: [], finishReason: null, error: "cancelled" };
        }
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        resetTimeoutTimer();
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx: number;
        while ((newlineIdx = findLineBreak(buffer)) !== -1) {
          const line = buffer.slice(0, newlineIdx);
          const skip = buffer[newlineIdx] === "\r" && buffer[newlineIdx + 1] === "\n" ? 2 : 1;
          buffer = buffer.slice(newlineIdx + skip);
          handleLine(line);
          if (done) break;
        }
      }

      if (!done) {
        buffer += decoder.decode();
        if (buffer.length > 0) {
          handleLine(buffer);
        }
        processEventBlock();
      }
    } catch (err) {
      if (timedOut) {
        const safeMsg = `Stream timed out after ${Math.round(this.requestTimeoutMs / 1000)}s at ${sanitizeEndpointUrl(endpoint)}`;
        this.emitEvent({
          type: "notice",
          sessionId: session.state.sessionId,
          severity: "error",
          title: "Timeout",
          description: safeMsg,
        });
        return { text, toolCalls: [], finishReason: null, error: "error" };
      }
      if (signal.aborted || isAbortError(err)) {
        return { text, toolCalls: [], finishReason: null, error: "cancelled" };
      }
      throw err;
    } finally {
      clearTimeoutTimer();
      signal.removeEventListener("abort", onParentAbort);
      reader.releaseLock();
    }

    if (streamError !== null) {
      return { text, toolCalls: [], finishReason: null, error: "error" };
    }
    if (!done && finishReason === null) {
      const safeMsg = `Stream ended unexpectedly without [DONE] or finish_reason at ${sanitizeEndpointUrl(endpoint)}`;
      this.emitEvent({
        type: "notice",
        sessionId: session.state.sessionId,
        severity: "error",
        title: "Stream error",
        description: safeMsg,
      });
      this.emitEvent({
        type: "stderr",
        line: `[${this.providerId}] ${safeMsg}`,
      });
      return { text, toolCalls: [], finishReason: null, error: "error" };
    }

    const toolCalls = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc)
      .filter((tc) => tc.name.length > 0);

    return { text, toolCalls, finishReason };
  }

  private emitToolUpdate(session: SessionRuntime, tool: ToolCallState): void {
    session.state.tools.set(tool.toolCallId, tool);
    this.emitEvent({
      type: "tool_call",
      sessionId: session.state.sessionId,
      tool: { ...tool, content: [...tool.content], locations: [...tool.locations] },
    });
  }

  private async requestPermission(
    session: SessionRuntime,
    toolCallId: string,
    toolName: string,
    title: string,
    kind: string,
    locations: ToolCallLocation[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.autoApprove || session.state.currentModeId === "full-access") {
      return true;
    }
    if (session.allowAlwaysTools.has(toolName)) {
      return true;
    }
    if (signal.aborted) {
      return false;
    }

    const permId = randomUUID();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (optionId: string | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        session.pendingPermissions.delete(permId);
        if (optionId === "allow_always") {
          session.allowAlwaysTools.add(toolName);
          resolve(true);
        } else if (optionId === "allow_once") {
          resolve(true);
        } else {
          resolve(false);
        }
      };

      const onAbort = () => finish(null);
      signal.addEventListener("abort", onAbort, { once: true });
      session.pendingPermissions.set(permId, finish);

      const req: PermissionRequestEvent = {
        id: permId,
        sessionId: session.state.sessionId,
        title,
        kind,
        toolCallId,
        locations,
        options: buildPermissionOptions(toolName),
        resolve: finish,
      };
      this.emitEvent({ type: "permission_request", request: req });
    });
  }

  private async executeToolCall(
    session: SessionRuntime,
    call: OpenAiToolCallPayload,
    signal: AbortSignal,
  ): Promise<string> {
    const toolCallId = call.id;
    const name = call.function.name;
    let args: Record<string, unknown> = {};

    try {
      args = parseToolArgumentsJson(call.function.arguments);
    } catch (err) {
      const tool: ToolCallState = {
        toolCallId,
        name,
        title: name,
        kind: mapToolKind(name),
        status: "failed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
            },
          },
        ],
        locations: [],
        rawInput: call.function.arguments,
        startedAt: Date.now(),
        finishedAt: Date.now(),
      };
      this.emitToolUpdate(session, tool);
      return `Error: Invalid JSON arguments for ${name}.`;
    }

    const locations: ToolCallLocation[] = [];
    if (typeof args.path === "string" && args.path.trim().length > 0) {
      locations.push({
        path: args.path,
        line: typeof args.line === "number" ? args.line : undefined,
      });
    }

    const tool: ToolCallState = {
      toolCallId,
      name,
      title: buildToolTitle(name, args),
      kind: mapToolKind(name),
      status: "in_progress",
      content: [],
      locations,
      rawInput: args,
      startedAt: Date.now(),
    };
    this.emitToolUpdate(session, tool);

    const fail = (message: string): string => {
      tool.status = "failed";
      tool.finishedAt = Date.now();
      tool.rawOutput = { error: message };
      tool.content = [
        ...tool.content,
        { type: "content", content: { type: "text", text: message } },
      ];
      this.emitToolUpdate(session, tool);
      return `Error: ${message}`;
    };

    const succeed = (output: string, content?: ToolCallContent[]): string => {
      tool.status = "completed";
      tool.finishedAt = Date.now();
      tool.rawOutput = output;
      tool.content = content ?? [{ type: "content", content: { type: "text", text: output } }];
      this.emitToolUpdate(session, tool);
      return output;
    };

    try {
      switch (name) {
        case "read_file": {
          const filePath = typeof args.path === "string" ? args.path : "";
          if (!filePath) return fail("read_file requires a non-empty 'path'.");
          const line = typeof args.line === "number" ? args.line : undefined;
          const limit = typeof args.limit === "number" ? args.limit : undefined;
          const res = await session.fsHandlers.readTextFile({
            sessionId: session.state.sessionId,
            path: filePath,
            line,
            limit,
          });
          return succeed(res.content);
        }

        case "write_file": {
          const filePath = typeof args.path === "string" ? args.path : "";
          const content = typeof args.content === "string" ? args.content : undefined;
          if (!filePath) return fail("write_file requires a non-empty 'path'.");
          if (content === undefined) return fail("write_file requires a string 'content'.");

          if (session.state.currentModeId === "read-only") {
            return fail(`Blocked write_file to ${filePath} in read-only mode.`);
          }

          const allowed = await this.requestPermission(
            session,
            toolCallId,
            name,
            tool.title,
            "edit",
            locations,
            signal,
          );
          if (!allowed) {
            return fail(
              signal.aborted
                ? `Cancelled write_file to ${filePath}.`
                : `Permission denied for write_file ${filePath}.`,
            );
          }

          await session.fsHandlers.writeTextFile({
            sessionId: session.state.sessionId,
            path: filePath,
            content,
          });
          const bytes = Buffer.byteLength(content, "utf8");
          return succeed(`Wrote ${bytes} bytes to ${filePath}.`);
        }

        case "edit_file": {
          const filePath = typeof args.path === "string" ? args.path : "";
          const oldText = typeof args.old_text === "string" ? args.old_text : "";
          const newText = typeof args.new_text === "string" ? args.new_text : undefined;
          if (!filePath) return fail("edit_file requires a non-empty 'path'.");
          if (!oldText) return fail("edit_file requires a non-empty 'old_text'.");
          if (newText === undefined) return fail("edit_file requires a string 'new_text'.");

          if (session.state.currentModeId === "read-only") {
            return fail(`Blocked edit_file on ${filePath} in read-only mode.`);
          }

          const readRes = await session.fsHandlers.readTextFile({
            sessionId: session.state.sessionId,
            path: filePath,
          });
          const matches = countOccurrences(readRes.content, oldText);
          if (matches === 0) {
            return fail(`old_text not found in ${filePath}.`);
          }
          if (matches > 1) {
            return fail(
              `old_text appears ${matches} times in ${filePath}; provide more context to make it unique.`,
            );
          }

          const diffContent: ToolCallContent = {
            type: "diff",
            path: filePath,
            oldText,
            newText,
          };
          tool.content = [diffContent];
          this.emitToolUpdate(session, tool);

          const allowed = await this.requestPermission(
            session,
            toolCallId,
            name,
            tool.title,
            "edit",
            locations,
            signal,
          );
          if (!allowed) {
            return fail(
              signal.aborted
                ? `Cancelled edit_file on ${filePath}.`
                : `Permission denied for edit_file ${filePath}.`,
            );
          }

          const matchIdx = readRes.content.indexOf(oldText);
          const updatedContent =
            readRes.content.slice(0, matchIdx) +
            newText +
            readRes.content.slice(matchIdx + oldText.length);

          await session.fsHandlers.writeTextFile({
            sessionId: session.state.sessionId,
            path: filePath,
            content: updatedContent,
          });
          return succeed(`Edited ${filePath}.`, [diffContent]);
        }

        case "list_files": {
          const dir = typeof args.dir === "string" && args.dir.trim() ? args.dir.trim() : ".";
          const rawMax = typeof args.max_entries === "number" ? args.max_entries : DEFAULT_LIST_MAX_ENTRIES;
          const maxEntries = Math.max(1, Math.min(HARD_LIST_MAX_ENTRIES, Math.floor(rawMax)));
          const listing = await listFilesSandboxed(session.sandbox.cwd, dir, maxEntries);
          return succeed(listing);
        }

        case "bash": {
          const command = typeof args.command === "string" ? args.command : "";
          if (!command.trim()) return fail("bash requires a non-empty 'command'.");

          if (session.state.currentModeId === "read-only") {
            return fail("Blocked bash command in read-only mode.");
          }

          const allowed = await this.requestPermission(
            session,
            toolCallId,
            name,
            tool.title,
            "execute",
            [],
            signal,
          );
          if (!allowed) {
            return fail(
              signal.aborted
                ? "Cancelled bash command."
                : "Permission denied for bash command.",
            );
          }

          const shellCmd = process.platform === "win32" ? "cmd.exe" : "sh";
          const shellArgs = process.platform === "win32" ? ["/c", command] : ["-c", command];
          const { terminalId } = await session.terminalManager.create({
            sessionId: session.state.sessionId,
            command: shellCmd,
            args: shellArgs,
            cwd: session.state.cwd,
          });

          const onAbort = () => {
            void session.terminalManager.kill({
              sessionId: session.state.sessionId,
              terminalId,
            });
          };
          const timeout = setTimeout(onAbort, BASH_TIMEOUT_MS);
          timeout.unref?.();
          signal.addEventListener("abort", onAbort, { once: true });

          try {
            const exit = await session.terminalManager.waitForExit({
              sessionId: session.state.sessionId,
              terminalId,
            });
            const out = await session.terminalManager.output({
              sessionId: session.state.sessionId,
              terminalId,
            });
            const body = out.output || "(no output)";
            const suffix = out.truncated ? "\n…(output truncated)" : "";
            const formatted = `Exit code: ${exit.exitCode ?? "null"}\n${body}${suffix}`;
            if (signal.aborted) {
              return fail(`Command cancelled.\n${formatted}`);
            }
            if (exit.exitCode !== 0) {
              tool.status = "failed";
              tool.finishedAt = Date.now();
              tool.rawOutput = { exitCode: exit.exitCode, output: out.output };
              tool.content = [
                { type: "content", content: { type: "text", text: formatted } },
              ];
              this.emitToolUpdate(session, tool);
              return formatted;
            }
            return succeed(formatted);
          } finally {
            clearTimeout(timeout);
            signal.removeEventListener("abort", onAbort);
            await session.terminalManager.release({
              sessionId: session.state.sessionId,
              terminalId,
            });
          }
        }

        default:
          return fail(`Unknown tool "${name}".`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }
}

function findLineBreak(str: string): number {
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    if (ch === 10 || ch === 13) return i;
  }
  return -1;
}

function formatUserPrompt(
  text: string,
  resources?: Array<{ uri: string; text: string; mimeType?: string }>,
): string {
  if (!resources || resources.length === 0) return text;
  const blocks = resources.map(
    (res) => `<resource uri="${res.uri}">\n${res.text}\n</resource>`,
  );
  return `${text}\n\n${blocks.join("\n\n")}`;
}

async function readBoundedErrorBody(response: Response): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_BODY_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength > remaining) break;
    }
  } catch {
    // Ignore body read failures on error responses.
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function extractErrorMessage(body: string, fallback: string): string {
  const trimmed = body.trim();
  if (!trimmed) return fallback || "Request failed";
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      if (typeof parsed.error === "string") {
        return parsed.error;
      }
      if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
        return parsed.error.message;
      }
      if (typeof parsed.message === "string") {
        return parsed.message;
      }
    }
  } catch {
    // Plain text error response.
  }
  return trimmed.slice(0, 512);
}

async function listFilesSandboxed(
  cwd: string,
  dir: string,
  maxEntries: number,
): Promise<string> {
  const absDir = path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(cwd, dir);
  if (isPathDeniedRead(absDir)) {
    throw new Error(`Sandbox denied listing sensitive path: ${dir}`);
  }
  const realDir = await fs.promises.realpath(absDir);
  if (isPathDeniedRead(realDir)) {
    throw new Error(`Sandbox denied listing sensitive path: ${dir}`);
  }

  const results: string[] = [];
  let truncated = false;

  const walk = async (currentAbs: string, currentRel: string): Promise<void> => {
    if (results.length >= maxEntries) {
      truncated = true;
      return;
    }
    const entries = await fs.promises.readdir(currentAbs, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(entry.name)) continue;

      const entryAbs = path.join(currentAbs, entry.name);
      if (isPathDeniedRead(entryAbs)) continue;

      const entryRel = currentRel ? path.posix.join(currentRel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        results.push(`${entryRel}/`);
        await walk(entryAbs, entryRel);
      } else {
        results.push(entryRel);
      }
    }
  };

  await walk(realDir, "");
  if (results.length === 0) return "(empty directory)";
  return truncated ? `${results.join("\n")}\n…(truncated at ${maxEntries} entries)` : results.join("\n");
}
