import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  AgentCapabilities,
  AvailableCommand,
  InitializeResponse,
  PermissionOption,
  SessionConfigOption,
  SessionMode,
  ToolCallContent,
  ToolKind,
} from "@agentclientprotocol/sdk";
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

const CLOSE_SIGTERM_TIMEOUT_MS = 1500;
const CLOSE_SIGKILL_TIMEOUT_MS = 500;
const MAX_STDERR_RING_LINES = 20;
const MAX_STDERR_LINE_CHARS = 512;
const MAX_STDERR_REMAINDER_CHARS = 64 * 1024;
const STDERR_DRAIN_TIMEOUT_MS = 150;
const INIT_TIMEOUT_MS = 30_000;
const CONTROL_TIMEOUT_MS = 15_000;
const MAX_AVAILABLE_COMMANDS = 50;
const MAX_DIFF_TEXT_BYTES = 64 * 1024;
const DIFF_TRUNCATION_NOTICE = "\n…[truncated at 64 KiB]";
const DIFF_TRUNCATION_NOTICE_BYTES = Buffer.byteLength(DIFF_TRUNCATION_NOTICE, "utf8");

function capDiffText(text: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= MAX_DIFF_TEXT_BYTES) {
    return text;
  }
  let end = Math.max(0, MAX_DIFF_TEXT_BYTES - DIFF_TRUNCATION_NOTICE_BYTES);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8") + DIFF_TRUNCATION_NOTICE;
}

const DEFAULT_BASE_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--permission-prompt-tool",
  "stdio",
  "--allow-dangerously-skip-permissions",
];

const FLAGS_WITH_VALUE = new Set([
  "--append-system-prompt",
  "--resume",
  "-r",
  "--model",
  "--effort",
  "--permission-mode",
]);

const DEFAULT_MODES: SessionMode[] = [
  { id: "default", name: "Default", description: "Ask before running risky tools" },
  { id: "acceptEdits", name: "Accept edits", description: "Auto-approve file edits, ask for commands" },
  { id: "plan", name: "Plan", description: "Read-only planning mode" },
  { id: "auto", name: "Auto", description: "Automatically approve safe actions" },
  { id: "dontAsk", name: "Don't ask", description: "Deny actions that would require prompting" },
  { id: "bypassPermissions", name: "Bypass permissions", description: "Bypass all permission checks" },
];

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

interface ClaudeModelInfo {
  value: string;
  displayName?: string;
  description?: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

interface ClaudeCommandInfo {
  name: string;
  description?: string;
  argumentHint?: string;
}

interface ClaudeInitPayload {
  commands?: ClaudeCommandInfo[];
  models?: ClaudeModelInfo[];
  claude_code_version?: string;
  current_permission_mode?: string;
  capabilities?: unknown;
}

interface PendingControlRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

interface PendingPrompt {
  sessionId: string;
  resolve: (res: { stopReason: string }) => void;
  reject: (err: Error) => void;
  interrupted: boolean;
}

interface ToolJsonBuffer {
  toolCallId: string;
  json: string;
}

interface SpawnConfig {
  cwd: string;
  systemPromptAppend?: string;
  resumeSessionId?: string;
}

function signalChildProcess(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Process group may not exist; fall back to direct child kill.
    }
  }
  child.kill(signal);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapToolKind(name: string): ToolKind {
  const lower = name.toLowerCase();
  if (lower === "read" || lower === "view" || lower === "notebookread") return "read";
  if (
    lower === "edit" ||
    lower === "write" ||
    lower === "multiedit" ||
    lower === "notebookedit"
  ) {
    return "edit";
  }
  if (lower === "delete" || lower === "remove") return "delete";
  if (
    lower === "grep" ||
    lower === "glob" ||
    lower === "ls" ||
    lower === "find" ||
    lower === "search" ||
    lower === "toolsearch"
  ) {
    return "search";
  }
  if (
    lower === "bash" ||
    lower === "powershell" ||
    lower === "shell" ||
    lower === "terminal"
  ) {
    return "execute";
  }
  if (lower === "webfetch" || lower === "websearch" || lower === "fetch") return "fetch";
  if (lower === "task" || lower === "agent" || lower === "todowrite") return "think";
  return "other";
}

function buildToolTitle(name: string, input: unknown): string {
  if (isRecord(input)) {
    for (const key of [
      "file_path",
      "path",
      "command",
      "pattern",
      "query",
      "url",
      "description",
    ]) {
      const val = input[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const clean = val.replace(/\s+/g, " ").trim();
        const clipped = clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
        return `${name} ${clipped}`;
      }
    }
  }
  return name;
}

function buildPermissionTitle(
  name: string,
  input: unknown,
  decisionReason?: string,
): string {
  let detail = "";
  if (isRecord(input)) {
    for (const key of ["command", "file_path", "path", "pattern", "query", "url", "description"]) {
      const val = input[key];
      if (typeof val === "string" && val.trim().length > 0) {
        detail = val.replace(/\s+/g, " ").trim();
        break;
      }
    }
  }
  const base = detail ? `${name} ${detail}` : name;
  if (decisionReason && decisionReason.trim().length > 0) {
    const reason = decisionReason.trim();
    if (!base.includes(reason)) {
      return detail ? `${base} — ${reason}` : reason;
    }
  }
  return base;
}

function buildEditDiffContent(name: string, input: unknown): ToolCallContent[] {
  if (!isRecord(input)) return [];
  const filePath =
    typeof input.file_path === "string" && input.file_path.trim().length > 0
      ? input.file_path
      : typeof input.path === "string" && input.path.trim().length > 0
        ? input.path
        : undefined;
  if (!filePath) return [];
  const lower = name.toLowerCase();
  if (
    lower === "edit" &&
    typeof input.old_string === "string" &&
    typeof input.new_string === "string"
  ) {
    return [
      {
        type: "diff",
        path: filePath,
        oldText: capDiffText(input.old_string),
        newText: capDiffText(input.new_string),
      },
    ];
  }
  if (lower === "write" && typeof input.content === "string") {
    return [
      {
        type: "diff",
        path: filePath,
        oldText: null,
        newText: capDiffText(input.content),
      },
    ];
  }
  return [];
}

function capCommands(commands: AvailableCommand[]): AvailableCommand[] {
  if (commands.length <= MAX_AVAILABLE_COMMANDS) return commands;
  const core: AvailableCommand[] = [];
  const plugin: AvailableCommand[] = [];
  for (const cmd of commands) {
    if (cmd.name.includes(":")) plugin.push(cmd);
    else core.push(cmd);
  }
  plugin.sort(
    (a, b) => a.description.length - b.description.length || a.name.localeCompare(b.name),
  );
  return [...core, ...plugin].slice(0, MAX_AVAILABLE_COMMANDS);
}

function extractToolLocations(input: unknown, blockedPath?: string): ToolCallLocation[] {
  const locations: ToolCallLocation[] = [];
  if (isRecord(input)) {
    const filePath =
      typeof input.file_path === "string" && input.file_path.trim().length > 0
        ? input.file_path
        : typeof input.path === "string" && input.path.trim().length > 0
          ? input.path
          : undefined;
    if (filePath) {
      locations.push({ path: filePath });
    }
  }
  if (
    typeof blockedPath === "string" &&
    blockedPath.trim().length > 0 &&
    !locations.some((loc) => loc.path === blockedPath)
  ) {
    locations.push({ path: blockedPath });
  }
  return locations;
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          parts.push(String(item));
        }
      }
    }
    return parts.join("\n");
  }
  if (content === undefined || content === null) return "";
  try {
    return JSON.stringify(content, null, 2);
  } catch {
    return String(content);
  }
}

function stripManagedFlags(baseArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < baseArgs.length; i++) {
    const arg = baseArgs[i];
    if (FLAGS_WITH_VALUE.has(arg)) {
      i++; // skip flag value
      continue;
    }
    let matchedEquals = false;
    for (const flag of FLAGS_WITH_VALUE) {
      if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) {
        matchedEquals = true;
        break;
      }
    }
    if (matchedEquals) continue;
    out.push(arg);
  }
  return out;
}

function mapStopReason(msg: Record<string, unknown>, interrupted: boolean): string {
  if (interrupted) return "cancelled";
  const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
  if (subtype === "error_interrupted") return "cancelled";
  if (subtype === "error_max_turns") return "max_turn_requests";
  if (msg.is_error === true || subtype.startsWith("error_")) return "error";
  const raw = typeof msg.stop_reason === "string" ? msg.stop_reason : "";
  if (raw === "max_tokens") return "max_tokens";
  if (raw === "refusal") return "refusal";
  if (raw === "end_turn" || raw === "") return "end_turn";
  return raw;
}

function sumUsageTokens(rawUsage: Record<string, unknown>): number {
  const inputTokens =
    typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : 0;
  const cacheReadTokens =
    typeof rawUsage.cache_read_input_tokens === "number"
      ? rawUsage.cache_read_input_tokens
      : 0;
  const cacheCreateTokens =
    typeof rawUsage.cache_creation_input_tokens === "number"
      ? rawUsage.cache_creation_input_tokens
      : 0;
  const outputTokens =
    typeof rawUsage.output_tokens === "number" ? rawUsage.output_tokens : 0;
  return inputTokens + cacheReadTokens + cacheCreateTokens + outputTokens;
}

function extractContextWindow(modelUsage: unknown, preferredKeys: string[] = []): number {
  if (!isRecord(modelUsage)) return 0;
  for (const key of preferredKeys) {
    if (!key) continue;
    const entry = modelUsage[key];
    if (isRecord(entry) && typeof entry.contextWindow === "number" && entry.contextWindow > 0) {
      return entry.contextWindow;
    }
  }
  let maxWindow = 0;
  for (const entry of Object.values(modelUsage)) {
    if (isRecord(entry) && typeof entry.contextWindow === "number" && entry.contextWindow > maxWindow) {
      maxWindow = entry.contextWindow;
    }
  }
  return maxWindow;
}

function formatEffortLabel(level: string): string {
  if (!level) return level;
  return level[0].toUpperCase() + level.slice(1);
}

/**
 * Native Claude Code driver communicating directly with the local `claude` CLI
 * over bidirectional `stream-json` stdio (matching T3 Code's exact protocol).
 */
export class ClaudeStreamClient extends EventEmitter implements AgentDriver {
  private readonly agent: ResolvedAgent;
  private readonly sandbox: SandboxOptions;
  private readonly autoApprove: boolean;
  private readonly extraEnv?: Record<string, string>;
  private readonly sessions = new Map<string, SessionState>();
  private readonly pendingPermissions = new Map<string, (optionId: string | null) => void>();
  private readonly pendingControls = new Map<string, PendingControlRequest>();
  private readonly allowAlwaysTools = new Set<string>();
  private readonly inFlightPrompts = new Map<string, number>();

  // Streaming dedup state per turn/message
  private readonly streamedTextMsgIds = new Set<string>();
  private readonly streamedThinkingMsgIds = new Set<string>();
  private readonly toolJsonBuffers = new Map<number, ToolJsonBuffer>();
  private currentStreamMsgId: string | null = null;
  private currentStreamHasText = false;
  private currentStreamHasThinking = false;
  private lastMessageUsage: {
    input_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
    output_tokens: number;
  } | null = null;

  private child: ChildProcessWithoutNullStreams | null = null;
  private spawnGeneration = 0;
  private spawnChain: Promise<void> = Promise.resolve();
  private spawningCount = 0;
  private spawnConfig: SpawnConfig | null = null;
  private hasUsedConversation = false;
  private controlCounter = 0;
  private permissionCounter = 0;
  private stdoutRemainder = "";
  private stderrRemainder = "";
  private stderrLines: string[] = [];
  private closePromise: Promise<void> | null = null;
  private closed = false;

  private activeSessionId: string | null = null;
  private claudeSessionId: string | null = null;
  private pendingPrompt: PendingPrompt | null = null;

  private claudeVersion: string | undefined;
  private availableModels: ClaudeModelInfo[] = [];
  private availableCommands: AvailableCommand[] = [];
  private selectedModel = "default";
  private selectedEffort: string | undefined;
  private selectedPermissionMode = "default";

  constructor(
    agent: ResolvedAgent,
    sandbox: SandboxOptions,
    opts?: AgentDriverOptions,
  ) {
    super();
    this.agent = agent;
    this.sandbox = sandbox;
    this.autoApprove = opts?.autoApprove ?? false;
    this.extraEnv = opts?.extraEnv;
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

  getCapabilities(): AgentCapabilities {
    return {
      loadSession: true,
      promptCapabilities: { embeddedContext: true },
      sessionCapabilities: {
        systemPrompt: {},
        title: {},
        resume: {},
      },
    };
  }

  supportsSystemPrompt(): boolean {
    return true;
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  private getAvailableModes(): SessionMode[] {
    const modes = [...DEFAULT_MODES];
    if (
      this.selectedPermissionMode &&
      !modes.some((m) => m.id === this.selectedPermissionMode)
    ) {
      modes.push({
        id: this.selectedPermissionMode,
        name: this.selectedPermissionMode,
      });
    }
    return modes;
  }

  private findModelInfo(value: string): ClaudeModelInfo | undefined {
    return this.availableModels.find(
      (m) => m.value === value || m.resolvedModel === value,
    );
  }

  private getActiveModelInfo(): ClaudeModelInfo | undefined {
    const exact = this.findModelInfo(this.selectedModel);
    if (exact) return exact;
    return this.selectedModel === "default" ? this.availableModels[0] : undefined;
  }

  private reconcileEffortForActiveModel(): boolean {
    if (this.selectedEffort === undefined) return false;
    const modelInfo = this.getActiveModelInfo();
    const levels = modelInfo?.supportedEffortLevels ?? [];
    if (levels.length === 0) {
      this.selectedEffort = undefined;
      return true;
    }
    if (!levels.includes(this.selectedEffort)) {
      this.selectedEffort = levels.includes("medium") ? "medium" : levels[0];
      return true;
    }
    return false;
  }

  private permissionGrantKey(sessionId: string, toolName: string): string {
    const cwd =
      this.sessions.get(sessionId)?.cwd ?? this.spawnConfig?.cwd ?? this.sandbox.cwd;
    return `${sessionId}:${cwd}:${toolName}`;
  }

  private buildConfigOptions(): SessionConfigOption[] {
    const options: SessionConfigOption[] = [];

    if (this.availableModels.length > 0) {
      const currentModel = this.availableModels.some((m) => m.value === this.selectedModel)
        ? this.selectedModel
        : this.availableModels[0].value;
      options.push({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: this.availableModels.map((m) => ({
          value: m.value,
          name: m.displayName ?? m.value,
          ...(m.description ? { description: m.description } : {}),
        })),
      });
    }

    const activeModelInfo = this.getActiveModelInfo();
    const effortLevels = activeModelInfo?.supportedEffortLevels ?? [];
    if (effortLevels.length > 0) {
      const currentEffort =
        this.selectedEffort && effortLevels.includes(this.selectedEffort)
          ? this.selectedEffort
          : effortLevels.includes("medium")
            ? "medium"
            : effortLevels[0];
      options.push({
        id: "thought_level",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: currentEffort,
        options: effortLevels.map((lvl) => ({
          value: lvl,
          name: formatEffortLabel(lvl),
        })),
      });
    }

    return options;
  }

  private syncActiveSessionMetadata(session: SessionState): void {
    if (this.claudeVersion) {
      session.agentVersion = this.claudeVersion;
    }
    session.currentModeId = this.selectedPermissionMode;
    session.availableModes = this.getAvailableModes();
    session.configOptions = this.buildConfigOptions();
    session.availableCommands = [...this.availableCommands];
  }

  private ensureSession(sessionId: string, cwd?: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        cwd: cwd ?? this.sandbox.cwd,
        agentId: this.agent.id,
        agentName: this.agent.name,
        agentVersion: this.claudeVersion ?? this.agent.version,
        currentModeId: this.selectedPermissionMode,
        availableModes: this.getAvailableModes(),
        configOptions: this.buildConfigOptions(),
        availableCommands: [...this.availableCommands],
        plan: [],
        tools: new Map<string, ToolCallState>(),
        busy: false,
      };
      this.sessions.set(sessionId, session);
    } else if (cwd) {
      session.cwd = cwd;
    }
    return session;
  }

  private buildSpawnArgs(cfg: SpawnConfig): string[] {
    const rawBase =
      this.agent.args.length > 0 ? this.agent.args : DEFAULT_BASE_ARGS;
    const args = stripManagedFlags(rawBase);

    if (
      !args.includes("--allow-dangerously-skip-permissions") &&
      !args.includes("--dangerously-skip-permissions")
    ) {
      args.push("--allow-dangerously-skip-permissions");
    }

    if (cfg.systemPromptAppend) {
      args.push("--append-system-prompt", cfg.systemPromptAppend);
    }
    if (cfg.resumeSessionId) {
      args.push("--resume", cfg.resumeSessionId);
    }
    if (this.selectedModel && this.selectedModel !== "default") {
      args.push("--model", this.selectedModel);
    }
    if (this.selectedEffort) {
      args.push("--effort", this.selectedEffort);
    }
    if (this.selectedPermissionMode && this.selectedPermissionMode !== "default") {
      args.push("--permission-mode", this.selectedPermissionMode);
    }
    return args;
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

  private writeJson(payload: unknown): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("Claude subprocess stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendControlRequest(
    request: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const requestId = `req_${++this.controlCounter}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(requestId);
        reject(new Error(`Claude control request "${String(request.subtype)}" timed out`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingControls.set(requestId, { resolve, reject, timer });

      try {
        this.writeJson({
          type: "control_request",
          request_id: requestId,
          request,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingControls.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(err: Error): void {
    const controls = Array.from(this.pendingControls.values());
    this.pendingControls.clear();
    for (const entry of controls) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }

    if (this.pendingPrompt) {
      const prompt = this.pendingPrompt;
      this.pendingPrompt = null;
      prompt.reject(err);
    }
  }

  private cancelAllPermissions(): void {
    const resolvers = Array.from(this.pendingPermissions.values());
    this.pendingPermissions.clear();
    for (const resolve of resolvers) {
      resolve(null);
    }
  }

  private resetStreamDedupState(): void {
    this.streamedTextMsgIds.clear();
    this.streamedThinkingMsgIds.clear();
    this.toolJsonBuffers.clear();
    this.currentStreamMsgId = null;
    this.currentStreamHasText = false;
    this.currentStreamHasThinking = false;
    this.lastMessageUsage = null;
  }

  private recordMessageUsage(rawUsage: unknown, merge: boolean): void {
    if (!isRecord(rawUsage)) return;
    const hasNumeric =
      typeof rawUsage.input_tokens === "number" ||
      typeof rawUsage.cache_read_input_tokens === "number" ||
      typeof rawUsage.cache_creation_input_tokens === "number" ||
      typeof rawUsage.output_tokens === "number";
    if (!hasNumeric) return;

    if (merge && this.lastMessageUsage) {
      this.lastMessageUsage = {
        input_tokens:
          typeof rawUsage.input_tokens === "number"
            ? rawUsage.input_tokens
            : this.lastMessageUsage.input_tokens,
        cache_read_input_tokens:
          typeof rawUsage.cache_read_input_tokens === "number"
            ? rawUsage.cache_read_input_tokens
            : this.lastMessageUsage.cache_read_input_tokens,
        cache_creation_input_tokens:
          typeof rawUsage.cache_creation_input_tokens === "number"
            ? rawUsage.cache_creation_input_tokens
            : this.lastMessageUsage.cache_creation_input_tokens,
        output_tokens:
          typeof rawUsage.output_tokens === "number"
            ? rawUsage.output_tokens
            : this.lastMessageUsage.output_tokens,
      };
      return;
    }

    const next = {
      input_tokens:
        typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : 0,
      cache_read_input_tokens:
        typeof rawUsage.cache_read_input_tokens === "number"
          ? rawUsage.cache_read_input_tokens
          : 0,
      cache_creation_input_tokens:
        typeof rawUsage.cache_creation_input_tokens === "number"
          ? rawUsage.cache_creation_input_tokens
          : 0,
      output_tokens:
        typeof rawUsage.output_tokens === "number" ? rawUsage.output_tokens : 0,
    };
    if (sumUsageTokens(next) > 0) {
      this.lastMessageUsage = next;
    }
  }

  private async stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    try {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.end();
      }
    } catch {
      // Ignore broken pipe during teardown.
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    const waitForExit = (timeoutMs: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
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

    const exitedGracefully = await waitForExit(CLOSE_SIGTERM_TIMEOUT_MS);
    if (!exitedGracefully) {
      try {
        signalChildProcess(child, "SIGKILL");
      } catch {
        return;
      }
      await waitForExit(CLOSE_SIGKILL_TIMEOUT_MS);
    }
  }

  private spawnAndInitialize(cfg: SpawnConfig): Promise<InitializeResponse> {
    if (this.closed) {
      return Promise.reject(
        new Error("ClaudeStreamClient has been closed and cannot be restarted"),
      );
    }

    const generation = ++this.spawnGeneration;
    this.spawningCount++;
    this.cancelAllPermissions();
    this.rejectAllPending(new Error("Claude subprocess restarted"));

    const run = async (): Promise<InitializeResponse> => {
      try {
        if (this.closed) {
          throw new Error("ClaudeStreamClient was closed during restart");
        }
        if (generation !== this.spawnGeneration) {
          throw new Error("Claude subprocess spawn was superseded by a newer request");
        }

        const previousChild = this.child;
        this.child = null;
        this.stdoutRemainder = "";
        this.stderrRemainder = "";
        this.stderrLines = [];
        this.resetStreamDedupState();
        if (
          this.spawnConfig &&
          (this.spawnConfig.cwd !== cfg.cwd ||
            this.spawnConfig.resumeSessionId !== cfg.resumeSessionId)
        ) {
          this.allowAlwaysTools.clear();
        }

        if (previousChild) {
          await this.stopChild(previousChild);
        }

        if (this.closed) {
          throw new Error("ClaudeStreamClient was closed during restart");
        }
        if (generation !== this.spawnGeneration) {
          throw new Error("Claude subprocess spawn was superseded by a newer request");
        }

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...this.agent.env,
          ...this.extraEnv,
        };

        const args = this.buildSpawnArgs(cfg);
        const child = spawn(this.agent.command, args, {
          cwd: cfg.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });

        this.child = child;
        this.spawnConfig = { ...cfg };

        let spawnError: Error | null = null;
        let initSettled = false;
        let rejectStart!: (err: Error) => void;
        const startFailed = new Promise<never>((_resolve, reject) => {
          rejectStart = reject;
        });
        startFailed.catch(() => {});

        let resolveStderrClosed!: () => void;
        const stderrClosed = new Promise<void>((resolve) => {
          resolveStderrClosed = resolve;
        });

        child.stdin.on("error", (err: NodeJS.ErrnoException) => {
          if (generation !== this.spawnGeneration) return;
          if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
            return;
          }
          this.emitEvent({ type: "error", error: err });
        });

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (generation !== this.spawnGeneration) return;
          this.stdoutRemainder += chunk;
          const lines = this.stdoutRemainder.split(/\r?\n/);
          this.stdoutRemainder = lines.pop() ?? "";
          for (const line of lines) {
            this.handleStdoutLine(line);
          }
        });
        child.stdout.on("end", () => {
          if (generation !== this.spawnGeneration) return;
          if (this.stdoutRemainder.length > 0) {
            const tail = this.stdoutRemainder;
            this.stdoutRemainder = "";
            this.handleStdoutLine(tail);
          }
        });

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          if (generation !== this.spawnGeneration) return;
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
          if (generation !== this.spawnGeneration) return;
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
          if (generation !== this.spawnGeneration) return;
          spawnError = err;
          if (!initSettled) {
            rejectStart(err);
          }
          this.rejectAllPending(err);
          this.emitEvent({ type: "error", error: err });
        });

        child.on("exit", (code, signal) => {
          if (generation !== this.spawnGeneration) return;
          const detail =
            signal != null
              ? `Claude process exited with signal ${signal}`
              : `Claude process exited with code ${code}`;
          if (!initSettled) {
            rejectStart(new Error(`${detail} before initialize completed`));
          }
          this.cancelAllPermissions();
          this.rejectAllPending(this.formatErrorWithStderr(new Error(detail)));
          if (this.child === child) {
            this.child = null;
          }
          if (initSettled) {
            this.emitEvent({ type: "exit", code, signal });
          }
        });

        if (spawnError) {
          if (this.child === child) {
            this.child = null;
            this.spawnConfig = null;
          }
          await this.stopChild(child);
          throw spawnError;
        }

        try {
          const payload = (await Promise.race([
            this.sendControlRequest({ subtype: "initialize" }, INIT_TIMEOUT_MS),
            startFailed,
          ])) as ClaudeInitPayload;

          initSettled = true;

          if (this.closed || generation !== this.spawnGeneration) {
            if (this.child === child) {
              this.child = null;
              this.spawnConfig = null;
            }
            await this.stopChild(child);
            throw new Error(
              this.closed
                ? "ClaudeStreamClient was closed during restart"
                : "Claude subprocess spawn was superseded by a newer request",
            );
          }

          this.applyInitPayload(payload);

          return {
            protocolVersion: 1,
            agentCapabilities: this.getCapabilities(),
            agentInfo: {
              name: this.agent.id,
              title: this.agent.name,
              version: this.claudeVersion ?? this.agent.version ?? "unknown",
            },
          };
        } catch (err) {
          initSettled = true;
          await Promise.race([
            stderrClosed,
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, STDERR_DRAIN_TIMEOUT_MS);
              timer.unref?.();
            }),
          ]);
          const enriched = this.formatErrorWithStderr(err);
          if (this.child === child) {
            this.child = null;
            this.spawnConfig = null;
          }
          await this.stopChild(child);
          throw enriched;
        }
      } finally {
        this.spawningCount--;
      }
    };

    const next = this.spawnChain.then(run, run);
    this.spawnChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private applyInitPayload(payload: ClaudeInitPayload): void {
    if (typeof payload.claude_code_version === "string" && payload.claude_code_version) {
      this.claudeVersion = payload.claude_code_version;
    }

    if (
      typeof payload.current_permission_mode === "string" &&
      payload.current_permission_mode.length > 0
    ) {
      this.selectedPermissionMode = payload.current_permission_mode;
    }

    if (Array.isArray(payload.models)) {
      this.availableModels = payload.models
        .filter((m): m is ClaudeModelInfo => isRecord(m) && typeof m.value === "string")
        .map((m) => ({
          value: m.value,
          ...(typeof m.displayName === "string" ? { displayName: m.displayName } : {}),
          ...(typeof m.description === "string" ? { description: m.description } : {}),
          ...(typeof m.resolvedModel === "string" ? { resolvedModel: m.resolvedModel } : {}),
          ...(typeof m.supportsEffort === "boolean"
            ? { supportsEffort: m.supportsEffort }
            : {}),
          ...(Array.isArray(m.supportedEffortLevels)
            ? {
                supportedEffortLevels: m.supportedEffortLevels.filter(
                  (lvl): lvl is string => typeof lvl === "string",
                ),
              }
            : {}),
        }));
    }

    if (Array.isArray(payload.commands)) {
      const parsed = payload.commands
        .filter((c): c is ClaudeCommandInfo => isRecord(c) && typeof c.name === "string")
        .map((c) => ({
          name: c.name,
          description: typeof c.description === "string" ? c.description : "",
          ...(typeof c.argumentHint === "string" && c.argumentHint.trim().length > 0
            ? { input: { hint: c.argumentHint.trim() } }
            : {}),
        }));
      this.availableCommands = capCommands(parsed);
    }
  }

  async start(): Promise<InitializeResponse> {
    if (this.closed) {
      throw new Error("ClaudeStreamClient has been closed and cannot be restarted");
    }
    if (this.child) {
      throw new Error("ClaudeStreamClient is already started");
    }
    return this.spawnAndInitialize({ cwd: this.sandbox.cwd });
  }

  async newSession(params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }): Promise<SessionState> {
    const desired: SpawnConfig = {
      cwd: params.cwd,
      ...(params.systemPromptAppend
        ? { systemPromptAppend: params.systemPromptAppend }
        : {}),
    };

    const needsRespawn =
      this.spawningCount > 0 ||
      !this.child ||
      this.hasUsedConversation ||
      this.spawnConfig?.cwd !== desired.cwd ||
      this.spawnConfig?.systemPromptAppend !== desired.systemPromptAppend ||
      this.spawnConfig?.resumeSessionId !== undefined;

    if (needsRespawn) {
      await this.spawnAndInitialize(desired);
    }

    this.hasUsedConversation = false;
    this.claudeSessionId = null;
    this.allowAlwaysTools.clear();
    this.resetStreamDedupState();

    const sessionId = randomUUID();
    this.activeSessionId = sessionId;
    const session = this.ensureSession(sessionId, params.cwd);
    this.syncActiveSessionMetadata(session);

    if (session.availableCommands.length > 0) {
      this.emitEvent({
        type: "commands",
        sessionId,
        commands: session.availableCommands,
      });
    }
    return session;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState> {
    const prevConfig: SpawnConfig | null = this.spawnConfig
      ? {
          ...this.spawnConfig,
          ...(this.hasUsedConversation && this.claudeSessionId && !this.spawnConfig.resumeSessionId
            ? { resumeSessionId: this.claudeSessionId }
            : {}),
        }
      : null;
    const prevHasUsed = this.hasUsedConversation;
    const prevActiveSessionId = this.activeSessionId;
    const prevClaudeSessionId = this.claudeSessionId;
    const prevAllowAlways = new Set(this.allowAlwaysTools);

    const desired: SpawnConfig = {
      cwd: params.cwd,
      resumeSessionId: params.sessionId,
      ...(params.systemPromptAppend
        ? { systemPromptAppend: params.systemPromptAppend }
        : {}),
    };

    try {
      await this.spawnAndInitialize(desired);
    } catch (err) {
      if (!this.closed && prevConfig) {
        try {
          await this.spawnAndInitialize(prevConfig);
          this.hasUsedConversation = prevHasUsed;
          this.activeSessionId = prevActiveSessionId;
          this.claudeSessionId = prevClaudeSessionId;
          this.allowAlwaysTools.clear();
          for (const key of prevAllowAlways) {
            this.allowAlwaysTools.add(key);
          }
        } catch {
          // Best-effort recovery; preserve original load error.
        }
      }
      throw err;
    }

    this.hasUsedConversation = true;
    this.activeSessionId = params.sessionId;
    this.claudeSessionId = params.sessionId;
    this.allowAlwaysTools.clear();
    this.resetStreamDedupState();

    const session = this.ensureSession(params.sessionId, params.cwd);
    this.syncActiveSessionMetadata(session);

    if (session.availableCommands.length > 0) {
      this.emitEvent({
        type: "commands",
        sessionId: params.sessionId,
        commands: session.availableCommands,
      });
    }
    return session;
  }

  async listSessions(_cwd?: string): Promise<SessionSummary[]> {
    return [];
  }

  async prompt(
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<{ stopReason: string }> {
    if (!this.child) {
      throw new Error("ClaudeStreamClient is not started; call start() first");
    }
    if (this.pendingPrompt) {
      throw new Error("A Claude prompt is already in flight");
    }

    const session = this.ensureSession(sessionId);
    this.activeSessionId = sessionId;
    this.hasUsedConversation = true;
    this.resetStreamDedupState();

    const content: Array<{ type: "text"; text: string }> = [{ type: "text", text }];
    if (resources) {
      for (const r of resources) {
        content.push({
          type: "text",
          text: r.text.length > 0 ? `--- ${r.uri} ---\n${r.text}` : r.uri,
        });
      }
    }

    const active = this.inFlightPrompts.get(sessionId) ?? 0;
    this.inFlightPrompts.set(sessionId, active + 1);
    session.busy = true;

    try {
      const targetClaudeId = this.claudeSessionId ?? sessionId;
      const result = await new Promise<{ stopReason: string }>((resolve, reject) => {
        this.pendingPrompt = {
          sessionId,
          resolve,
          reject,
          interrupted: false,
        };

        try {
          this.writeJson({
            type: "user",
            message: { role: "user", content },
            session_id: targetClaudeId,
          });
        } catch (err) {
          this.pendingPrompt = null;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      return result;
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
    if (!this.child) {
      throw new Error("ClaudeStreamClient is not started; call start() first");
    }
    if (!this.pendingPrompt || this.pendingPrompt.sessionId !== sessionId) {
      // Do not send a stale interrupt when no prompt is active or for an unrelated session.
      return;
    }
    this.pendingPrompt.interrupted = true;
    this.cancelAllPermissions();
    await this.sendControlRequest({ subtype: "interrupt" }, CONTROL_TIMEOUT_MS);
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    if (!this.child) {
      throw new Error("ClaudeStreamClient is not started; call start() first");
    }
    const resp = await this.sendControlRequest(
      { subtype: "set_permission_mode", mode: modeId },
      CONTROL_TIMEOUT_MS,
    );
    const effectiveMode =
      typeof resp.mode === "string" && resp.mode.length > 0 ? resp.mode : modeId;
    this.selectedPermissionMode = effectiveMode;
    const session = this.ensureSession(sessionId);
    session.currentModeId = effectiveMode;
    session.availableModes = this.getAvailableModes();
    this.emitEvent({ type: "mode", sessionId, modeId: effectiveMode });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    if (typeof value !== "string") {
      throw new Error(`Unsupported boolean value for Claude config option "${configId}"`);
    }

    const session = this.ensureSession(sessionId);

    if (configId === "model") {
      if (this.child) {
        await this.sendControlRequest(
          { subtype: "set_model", model: value },
          CONTROL_TIMEOUT_MS,
        );
      }
      this.selectedModel = value;
      const effortChanged = this.reconcileEffortForActiveModel();
      if (this.child && effortChanged && this.selectedEffort !== undefined) {
        try {
          await this.sendControlRequest(
            {
              subtype: "apply_flag_settings",
              settings: { effortLevel: this.selectedEffort },
            },
            CONTROL_TIMEOUT_MS,
          );
        } catch {
          // Best-effort sync; respawn will apply --effort.
        }
      }
      session.configOptions = this.buildConfigOptions();
      this.emitEvent({
        type: "config_options",
        sessionId,
        options: session.configOptions,
      });
      return session.configOptions;
    }

    if (configId === "thought_level" || configId === "effort" || configId === "thinking") {
      const modelInfo = this.getActiveModelInfo();
      const levels = modelInfo?.supportedEffortLevels ?? [];
      if (levels.length === 0) {
        throw new Error(
          `Model "${this.selectedModel}" does not support effort levels`,
        );
      }
      if (!levels.includes(value)) {
        throw new Error(
          `Unsupported effort level "${value}" for model "${this.selectedModel}" (expected: ${levels.join(", ")})`,
        );
      }
      const prevEffort = this.selectedEffort;
      this.selectedEffort = value;
      if (this.child) {
        try {
          await this.sendControlRequest(
            {
              subtype: "apply_flag_settings",
              settings: { effortLevel: value },
            },
            CONTROL_TIMEOUT_MS,
          );
        } catch (err) {
          this.selectedEffort = prevEffort;
          const detail = err instanceof Error ? err.message : String(err);
          this.emitEvent({
            type: "notice",
            sessionId,
            severity: "warning",
            title: "Effort level not changed",
            description: `Failed to apply effort level "${value}" (${detail}); reverted to "${prevEffort ?? "default"}".`,
          });
        }
      }
      session.configOptions = this.buildConfigOptions();
      this.emitEvent({
        type: "config_options",
        sessionId,
        options: session.configOptions,
      });
      return session.configOptions;
    }

    throw new Error(`Unknown Claude config option "${configId}"`);
  }

  async setTitle(sessionId: string, title: string): Promise<void> {
    const session = this.ensureSession(sessionId);
    session.title = title;
    this.emitEvent({ type: "session_info", sessionId, title });
  }

  private resolveSessionId(incomingSessionId: unknown): string {
    if (this.activeSessionId) {
      return this.activeSessionId;
    }
    if (typeof incomingSessionId === "string" && incomingSessionId.length > 0) {
      return incomingSessionId;
    }
    return "default";
  }

  private handleStdoutLine(rawLine: string): void {
    const line = rawLine.trim();
    if (line.length === 0) return;

    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.recordStderrLine(`[non-json stdout] ${line}`);
      return;
    }

    if (!isRecord(msg) || typeof msg.type !== "string") {
      return;
    }

    switch (msg.type) {
      case "control_response":
        this.handleControlResponse(msg);
        break;
      case "control_request":
        void this.handleIncomingControlRequest(msg);
        break;
      case "system":
        this.handleSystemMessage(msg);
        break;
      case "stream_event":
        this.handleStreamEvent(msg);
        break;
      case "assistant":
        this.handleAssistantMessage(msg);
        break;
      case "user":
        this.handleUserMessage(msg);
        break;
      case "result":
        this.handleResultMessage(msg);
        break;
      default:
        break;
    }
  }

  private handleControlResponse(msg: Record<string, unknown>): void {
    const resp = msg.response;
    if (!isRecord(resp)) return;

    const requestId = typeof resp.request_id === "string" ? resp.request_id : "";
    const pending = this.pendingControls.get(requestId);
    if (!pending) return;

    this.pendingControls.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);

    if (resp.subtype === "success") {
      pending.resolve(isRecord(resp.response) ? resp.response : {});
      return;
    }

    const errText =
      typeof resp.error === "string"
        ? resp.error
        : isRecord(resp.error) && typeof resp.error.message === "string"
          ? resp.error.message
          : `Claude control request failed (${String(resp.subtype)})`;
    pending.reject(new Error(errText));
  }

  private async handleIncomingControlRequest(msg: Record<string, unknown>): Promise<void> {
    const generation = this.spawnGeneration;
    const requestId = typeof msg.request_id === "string" ? msg.request_id : "";
    const req = msg.request;
    if (!requestId || !isRecord(req)) return;

    if (req.subtype !== "can_use_tool") {
      this.sendControlResponseError(
        requestId,
        `Unsupported control request subtype: ${String(req.subtype)}`,
      );
      return;
    }

    const toolName = typeof req.tool_name === "string" ? req.tool_name : "tool";
    const input = req.input;
    const updatedInput = isRecord(input) ? input : {};
    const blockedPath =
      typeof req.blocked_path === "string" ? req.blocked_path : undefined;
    const decisionReason =
      typeof req.decision_reason === "string" ? req.decision_reason : undefined;
    const sessionId = this.resolveSessionId(msg.session_id);
    const grantKey = this.permissionGrantKey(sessionId, toolName);

    if (this.closed || generation !== this.spawnGeneration) {
      return;
    }

    if (this.autoApprove || this.allowAlwaysTools.has(grantKey)) {
      this.sendPermissionDecision(requestId, { behavior: "allow", updatedInput });
      return;
    }

    if (this.listenerCount("event") === 0) {
      this.sendPermissionDecision(requestId, { behavior: "deny", message: "Denied by user" });
      return;
    }

    const permId = `perm-${++this.permissionCounter}-${Date.now().toString(36)}`;
    const optionId = await new Promise<string | null>((resolve) => {
      let settled = false;
      const done = (choice: string | null) => {
        if (settled) return;
        settled = true;
        this.pendingPermissions.delete(permId);
        resolve(choice);
      };
      this.pendingPermissions.set(permId, done);

      const locations = extractToolLocations(input, blockedPath);
      const request: PermissionRequestEvent = {
        id: permId,
        sessionId,
        title: buildPermissionTitle(toolName, input, decisionReason),
        kind: mapToolKind(toolName),
        ...(locations.length > 0 ? { locations } : {}),
        options: buildPermissionOptions(toolName),
        resolve: done,
      };
      this.emitEvent({ type: "permission_request", request });
    });

    if (this.closed || generation !== this.spawnGeneration) return;

    if (optionId === "allow_always") {
      this.allowAlwaysTools.add(grantKey);
      this.sendPermissionDecision(requestId, { behavior: "allow", updatedInput });
    } else if (optionId === "allow_once") {
      this.sendPermissionDecision(requestId, { behavior: "allow", updatedInput });
    } else {
      this.sendPermissionDecision(requestId, { behavior: "deny", message: "Denied by user" });
    }
  }

  private sendPermissionDecision(
    requestId: string,
    decision:
      | { behavior: "allow"; updatedInput: Record<string, unknown> }
      | { behavior: "deny"; message: string },
  ): void {
    try {
      this.writeJson({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: decision,
        },
      });
    } catch {
      // Subprocess already closed.
    }
  }

  private sendControlResponseError(requestId: string, message: string): void {
    try {
      this.writeJson({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: message,
        },
      });
    } catch {
      // Subprocess already closed.
    }
  }

  private handleSystemMessage(msg: Record<string, unknown>): void {
    if (msg.subtype !== "init") return;

    if (typeof msg.session_id === "string" && msg.session_id.length > 0) {
      this.claudeSessionId = msg.session_id;
    }

    const sessionId = this.resolveSessionId(msg.session_id);
    const session = this.ensureSession(sessionId);

    if (
      typeof msg.permissionMode === "string" &&
      msg.permissionMode.length > 0 &&
      msg.permissionMode !== this.selectedPermissionMode
    ) {
      this.selectedPermissionMode = msg.permissionMode;
      session.currentModeId = msg.permissionMode;
      session.availableModes = this.getAvailableModes();
      this.emitEvent({ type: "mode", sessionId, modeId: msg.permissionMode });
    }

    if (
      typeof msg.model === "string" &&
      msg.model.length > 0 &&
      this.selectedModel === "default"
    ) {
      const matched = this.findModelInfo(msg.model);
      if (matched) {
        this.selectedModel = matched.value;
        this.reconcileEffortForActiveModel();
        session.configOptions = this.buildConfigOptions();
        this.emitEvent({
          type: "config_options",
          sessionId,
          options: session.configOptions,
        });
      }
    }

    if (
      this.availableCommands.length === 0 &&
      Array.isArray(msg.slash_commands) &&
      msg.slash_commands.length > 0
    ) {
      const parsed = msg.slash_commands
        .filter((name): name is string => typeof name === "string" && name.length > 0)
        .map((name) => ({ name, description: "" }));
      this.availableCommands = capCommands(parsed);
      session.availableCommands = [...this.availableCommands];
      this.emitEvent({
        type: "commands",
        sessionId,
        commands: session.availableCommands,
      });
    }
  }

  private handleStreamEvent(msg: Record<string, unknown>): void {
    const event = msg.event;
    if (!isRecord(event) || typeof event.type !== "string") return;

    const sessionId = this.resolveSessionId(msg.session_id);
    const session = this.ensureSession(sessionId);

    switch (event.type) {
      case "message_start": {
        const message = isRecord(event.message) ? event.message : undefined;
        this.currentStreamMsgId =
          message && typeof message.id === "string" ? message.id : null;
        this.currentStreamHasText = false;
        this.currentStreamHasThinking = false;
        if (message) {
          this.recordMessageUsage(message.usage, false);
        }
        break;
      }

      case "message_delta": {
        this.recordMessageUsage(event.usage, true);
        break;
      }

      case "content_block_start": {
        const block = event.content_block;
        if (!isRecord(block)) break;
        if (block.type === "tool_use" && typeof block.id === "string") {
          const name = typeof block.name === "string" ? block.name : "tool";
          const rawInput =
            isRecord(block.input) && Object.keys(block.input).length > 0
              ? block.input
              : undefined;
          const tool: ToolCallState = {
            toolCallId: block.id,
            title: buildToolTitle(name, rawInput),
            name,
            kind: mapToolKind(name),
            status: "in_progress",
            content: buildEditDiffContent(name, rawInput),
            locations: extractToolLocations(rawInput),
            ...(rawInput !== undefined ? { rawInput } : {}),
            startedAt: Date.now(),
          };
          session.tools.set(tool.toolCallId, tool);
          this.emitEvent({ type: "tool_call", sessionId, tool });

          if (typeof event.index === "number") {
            this.toolJsonBuffers.set(event.index, {
              toolCallId: block.id,
              json: "",
            });
          }
        }
        break;
      }

      case "content_block_delta": {
        const delta = event.delta;
        if (!isRecord(delta) || typeof delta.type !== "string") break;

        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
          this.currentStreamHasText = true;
          if (this.currentStreamMsgId) {
            this.streamedTextMsgIds.add(this.currentStreamMsgId);
          }
          this.emitEvent({ type: "agent_chunk", sessionId, text: delta.text });
        } else if (
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string" &&
          delta.thinking.length > 0
        ) {
          this.currentStreamHasThinking = true;
          if (this.currentStreamMsgId) {
            this.streamedThinkingMsgIds.add(this.currentStreamMsgId);
          }
          this.emitEvent({ type: "thought_chunk", sessionId, text: delta.thinking });
        } else if (
          delta.type === "input_json_delta" &&
          typeof delta.partial_json === "string" &&
          typeof event.index === "number"
        ) {
          const buf = this.toolJsonBuffers.get(event.index);
          if (buf) {
            buf.json += delta.partial_json;
          }
        }
        break;
      }

      case "content_block_stop": {
        if (typeof event.index !== "number") break;
        const buf = this.toolJsonBuffers.get(event.index);
        if (!buf) break;
        this.toolJsonBuffers.delete(event.index);

        if (buf.json.trim().length === 0) break;
        try {
          const parsed = JSON.parse(buf.json);
          const existing = session.tools.get(buf.toolCallId);
          if (existing) {
            const name = existing.name ?? "tool";
            const diffContent = buildEditDiffContent(name, parsed);
            const updated: ToolCallState = {
              ...existing,
              rawInput: parsed,
              title: buildToolTitle(name, parsed),
              locations: extractToolLocations(parsed),
              content: diffContent.length > 0 ? diffContent : existing.content,
            };
            session.tools.set(updated.toolCallId, updated);
            this.emitEvent({ type: "tool_call", sessionId, tool: updated });
          }
        } catch {
          // Wait for complete `assistant` message to supply parsed tool input.
        }
        break;
      }

      default:
        break;
    }
  }

  private handleAssistantMessage(msg: Record<string, unknown>): void {
    const message = msg.message;
    if (!isRecord(message) || !Array.isArray(message.content)) return;

    const sessionId = this.resolveSessionId(msg.session_id);
    const session = this.ensureSession(sessionId);
    const msgId = typeof message.id === "string" ? message.id : null;
    this.recordMessageUsage(message.usage, false);

    const alreadyStreamedText = msgId
      ? this.streamedTextMsgIds.has(msgId)
      : this.currentStreamHasText;
    const alreadyStreamedThinking = msgId
      ? this.streamedThinkingMsgIds.has(msgId)
      : this.currentStreamHasThinking;

    for (const block of message.content) {
      if (!isRecord(block) || typeof block.type !== "string") continue;

      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        if (!alreadyStreamedText) {
          this.emitEvent({ type: "agent_chunk", sessionId, text: block.text });
        }
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking.length > 0
      ) {
        if (!alreadyStreamedThinking) {
          this.emitEvent({ type: "thought_chunk", sessionId, text: block.thinking });
        }
      } else if (block.type === "tool_use" && typeof block.id === "string") {
        const name = typeof block.name === "string" ? block.name : "tool";
        const rawInput = block.input;
        const existing = session.tools.get(block.id);
        const diffContent = buildEditDiffContent(name, rawInput);
        const tool: ToolCallState = existing
          ? {
              ...existing,
              name,
              kind: mapToolKind(name),
              title: buildToolTitle(name, rawInput),
              locations: extractToolLocations(rawInput),
              content: diffContent.length > 0 ? diffContent : existing.content,
              ...(rawInput !== undefined ? { rawInput } : {}),
            }
          : {
              toolCallId: block.id,
              title: buildToolTitle(name, rawInput),
              name,
              kind: mapToolKind(name),
              status: "in_progress",
              content: diffContent,
              locations: extractToolLocations(rawInput),
              ...(rawInput !== undefined ? { rawInput } : {}),
              startedAt: Date.now(),
            };
        session.tools.set(tool.toolCallId, tool);
        this.emitEvent({ type: "tool_call", sessionId, tool });
      }
    }
  }

  private handleUserMessage(msg: Record<string, unknown>): void {
    const message = msg.message;
    if (!isRecord(message) || !Array.isArray(message.content)) return;

    const sessionId = this.resolveSessionId(msg.session_id);
    const session = this.ensureSession(sessionId);

    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      if (typeof block.tool_use_id !== "string") continue;

      const isError = block.is_error === true;
      const outputText = extractToolResultText(block.content);
      const existing = session.tools.get(block.tool_use_id);
      const now = Date.now();
      const existingDiffs =
        !isError && existing
          ? existing.content.filter((item) => item.type === "diff")
          : [];
      const content: ToolCallContent[] =
        existingDiffs.length > 0
          ? existingDiffs
          : outputText.length > 0
            ? [{ type: "content", content: { type: "text", text: outputText } }]
            : [];

      const tool: ToolCallState = existing
        ? {
            ...existing,
            status: isError ? "failed" : "completed",
            content,
            rawOutput: block.content,
            finishedAt: now,
          }
        : {
            toolCallId: block.tool_use_id,
            title: block.tool_use_id,
            status: isError ? "failed" : "completed",
            content,
            locations: [],
            rawOutput: block.content,
            startedAt: now,
            finishedAt: now,
          };

      session.tools.set(tool.toolCallId, tool);
      this.emitEvent({ type: "tool_call", sessionId, tool });
    }
  }

  private handleResultMessage(msg: Record<string, unknown>): void {
    if (typeof msg.session_id === "string" && msg.session_id.length > 0) {
      this.claudeSessionId = msg.session_id;
    }

    const sessionId = this.resolveSessionId(msg.session_id);
    const session = this.ensureSession(sessionId);

    const rawResultUsage = isRecord(msg.usage) ? msg.usage : undefined;
    const activeModelInfo = this.getActiveModelInfo();
    const preferredModels = [
      activeModelInfo?.resolvedModel ?? "",
      activeModelInfo?.value ?? "",
      this.selectedModel !== "default" ? this.selectedModel : "",
    ];
    const contextWindow = extractContextWindow(msg.modelUsage, preferredModels);
    const size = contextWindow > 0 ? contextWindow : (session.usage?.size ?? 0);
    const costAmount =
      typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined;
    const used =
      this.lastMessageUsage !== null
        ? sumUsageTokens(this.lastMessageUsage)
        : rawResultUsage
          ? sumUsageTokens(rawResultUsage)
          : (session.usage?.used ?? 0);

    if (this.lastMessageUsage !== null || rawResultUsage || costAmount !== undefined) {
      const usage: UsageState = {
        used,
        size,
        ...(costAmount !== undefined
          ? { costAmount, costCurrency: "USD" }
          : {}),
      };
      session.usage = usage;
      this.emitEvent({ type: "usage", sessionId, usage });
    }

    const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
    if (
      !this.pendingPrompt?.interrupted &&
      (msg.is_error === true ||
        (subtype.startsWith("error_") && subtype !== "error_interrupted"))
    ) {
      const errorText =
        typeof msg.result === "string" && msg.result.length > 0
          ? msg.result
          : Array.isArray(msg.errors) && msg.errors.length > 0
            ? msg.errors.map(String).join("; ")
            : subtype || "Unknown error";
      this.emitEvent({
        type: "notice",
        sessionId,
        severity: "error",
        title: "Claude error",
        description: errorText,
      });
    }

    const pending = this.pendingPrompt;
    this.pendingPrompt = null;
    this.resetStreamDedupState();
    if (pending) {
      pending.resolve({ stopReason: mapStopReason(msg, pending.interrupted) });
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closed = true;
    this.closePromise = (async () => {
      this.spawnGeneration++;
      this.cancelAllPermissions();
      this.rejectAllPending(new Error("ClaudeStreamClient closed"));

      const child = this.child;
      this.child = null;
      await Promise.all([
        child ? this.stopChild(child) : Promise.resolve(),
        this.spawnChain,
      ]);
    })();

    return this.closePromise;
  }
}
