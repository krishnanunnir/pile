import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentCapabilities,
  InitializeResponse,
  PermissionOption,
  PlanEntry,
  SessionConfigOption,
  SessionMode,
  ToolCallContent,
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
} from "../types.js";

const CLIENT_NAME = "pile";
const CLIENT_TITLE = "Pile";
const CLIENT_VERSION = "0.1.0";
const DEFAULT_CODEX_COMMAND = "codex";
const DEFAULT_CODEX_ARGS = ["app-server", "--listen", "stdio://"];
const CLOSE_SIGTERM_TIMEOUT_MS = 1500;
const CLOSE_SIGKILL_TIMEOUT_MS = 500;
const MAX_STDERR_RING_LINES = 20;
const MAX_STDERR_LINE_CHARS = 512;
const MAX_STDERR_REMAINDER_CHARS = 64 * 1024;
const STDERR_DRAIN_TIMEOUT_MS = 150;
const MAX_COMMAND_OUTPUT_CHARS = 1024 * 1024;
const MAX_EARLY_COMPLETED_TURNS = 64;
const DEFAULT_THREAD_LIST_LIMIT = 50;
const MAX_LIST_PAGES = 5;
const MAX_THREAD_LIST_PAGES = 10;
const MAX_INACTIVE_SESSIONS = 8;
const MAX_DATE_MS = 8.64e15;
const STRIPPED_ENV_PREFIXES = ["ANTHROPIC_", "MISTRAL_", "GEMINI_", "AWS_"];
const STRIPPED_ENV_KEYS = new Set(["GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "SSH_AUTH_SOCK"]);

class CodexRpcError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "CodexRpcError";
    this.code = code;
  }
}

type CodexApprovalPolicy = "on-request" | "never" | "untrusted";
type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
type CodexSandboxPolicy =
  | { type: "readOnly" }
  | { type: "workspaceWrite"; writableRoots?: string[] }
  | { type: "dangerFullAccess" };

interface CodexReasoningEffortOption {
  reasoningEffort: string;
  description: string;
}

interface CodexModelEntry {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: CodexReasoningEffortOption[];
}

interface CodexThreadItem {
  type?: string;
  id?: string;
  text?: string;
  content?: unknown;
  summary?: unknown;
  command?: string;
  cwd?: string;
  status?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  aggregatedOutput?: string | null;
  changes?: Array<{
    path: string;
    kind?: { type?: string; move_path?: string | null } | string;
    diff?: string;
  }>;
  server?: string;
  tool?: string;
  namespace?: string | null;
  arguments?: unknown;
  result?: unknown;
  error?: { message?: string } | null;
  contentItems?: unknown;
  success?: boolean | null;
  query?: string;
  action?: unknown;
  results?: unknown;
  prompt?: string;
  path?: string;
}

interface CodexTurn {
  id: string;
  status: string;
  items?: CodexThreadItem[];
  error?: {
    message?: string;
    additionalDetails?: string | null;
  } | null;
}

interface CodexThread {
  id: string;
  cwd?: string;
  name?: string | null;
  preview?: string | null;
  updatedAt?: number | string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  turns?: CodexTurn[];
}

interface CodexInitializeResult {
  userAgent?: string;
  codexHome?: string;
  platformFamily?: string;
  platformOs?: string;
}

interface CodexModelListResult {
  data?: CodexModelEntry[];
  nextCursor?: string | null;
}

interface CodexThreadStartResult {
  thread: CodexThread;
  model?: string;
  reasoningEffort?: string | null;
  approvalPolicy?: unknown;
  sandbox?: unknown;
}

interface CodexThreadResumeResult {
  thread: CodexThread;
  model?: string;
  reasoningEffort?: string | null;
  approvalPolicy?: unknown;
  sandbox?: unknown;
}

interface CodexThreadListResult {
  data?: CodexThread[];
  threads?: CodexThread[];
  nextCursor?: string | null;
}

interface CodexTurnStartResult {
  turn: CodexTurn;
}

interface PendingRpcRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface PendingTurn {
  sessionId: string;
  turnId?: string;
  cancelRequested?: boolean;
  resolve: (res: { stopReason: string }) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

interface PendingPermissionEntry {
  sessionId: string;
  turnId?: string;
  resolve: (optionId: string | null) => void;
}

type CodexUserInput =
  | { type: "text"; text: string }
  | { type: "image"; url: string }
  | { type: "localImage"; path: string };

interface ModePolicy {
  modeId: "read-only" | "workspace-write" | "full-access";
  approvalPolicy: CodexApprovalPolicy;
  sandbox: CodexSandboxMode;
  sandboxPolicy: CodexSandboxPolicy;
}

interface SessionSelection {
  model?: string;
  effort?: string;
}

const CODEX_AVAILABLE_MODES: SessionMode[] = [
  {
    id: "read-only",
    name: "Read-only",
    description: "Read files without modifying the workspace; asks for approval",
  },
  {
    id: "workspace-write",
    name: "Workspace write",
    description: "Edit files in the workspace; asks for approvals outside policy",
  },
  {
    id: "full-access",
    name: "Full access",
    description: "Unrestricted sandbox with no approval prompts",
  },
];

const CODEX_CAPABILITIES: AgentCapabilities = {
  loadSession: true,
  promptCapabilities: { embeddedContext: true },
  sessionCapabilities: {
    list: {},
    title: {},
    resume: {},
    systemPrompt: {},
  },
};

const V2_COMMAND_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: "accept", name: "Allow once", kind: "allow_once" },
  { optionId: "acceptForSession", name: "Allow for session", kind: "allow_always" },
  { optionId: "decline", name: "Decline", kind: "reject_once" },
  { optionId: "cancel", name: "Cancel turn", kind: "reject_always" },
];

const V2_PERMISSION_GRANT_OPTIONS: PermissionOption[] = [
  { optionId: "accept", name: "Allow for turn", kind: "allow_once" },
  { optionId: "acceptForSession", name: "Allow for session", kind: "allow_always" },
  { optionId: "decline", name: "Decline", kind: "reject_once" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function parseVersionFromUserAgent(userAgent?: string): string | undefined {
  if (!userAgent) return undefined;
  const match = userAgent.match(/codex[^\s/]*\/([0-9][^\s)]*)/i) ?? userAgent.match(/([0-9]+\.[0-9]+\.[0-9][^\s)]*)/);
  return match?.[1];
}

function parseModeId(
  modeId: string,
): "read-only" | "workspace-write" | "full-access" | undefined {
  switch (modeId) {
    case "read-only":
    case "readOnly":
      return "read-only";
    case "full-access":
    case "danger-full-access":
    case "dangerFullAccess":
      return "full-access";
    case "default":
    case "workspace-write":
    case "workspaceWrite":
      return "workspace-write";
    default:
      return undefined;
  }
}

function normalizeModeId(modeId?: string): "read-only" | "workspace-write" | "full-access" {
  if (modeId === undefined) return "workspace-write";
  return parseModeId(modeId) ?? "workspace-write";
}

function policyForMode(
  modeId: string | undefined,
  cwd: string,
  extraWritableDirs?: string[],
): ModePolicy {
  const normalized = normalizeModeId(modeId);
  if (normalized === "read-only") {
    return {
      modeId: "read-only",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly" },
    };
  }
  if (normalized === "full-access") {
    return {
      modeId: "full-access",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  const absCwd = path.isAbsolute(cwd) ? cwd : path.resolve(cwd);
  const extra = (extraWritableDirs ?? [])
    .filter((dir) => dir.length > 0)
    .map((dir) => (path.isAbsolute(dir) ? dir : path.resolve(absCwd, dir)));
  const writableRoots = extra.length > 0 ? Array.from(new Set([absCwd, ...extra])) : undefined;
  return {
    modeId: "workspace-write",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    sandboxPolicy: writableRoots
      ? { type: "workspaceWrite", writableRoots }
      : { type: "workspaceWrite" },
  };
}

function modeIdFromServerPolicy(
  approvalPolicy: unknown,
  sandbox: unknown,
): "read-only" | "workspace-write" | "full-access" | undefined {
  const sandboxType =
    typeof sandbox === "string"
      ? sandbox
      : isRecord(sandbox) && typeof sandbox.type === "string"
        ? sandbox.type
        : undefined;
  if (sandboxType === "read-only" || sandboxType === "readOnly") {
    return "read-only";
  }
  if (sandboxType === "danger-full-access" || sandboxType === "dangerFullAccess") {
    return "full-access";
  }
  if (sandboxType === "workspace-write" || sandboxType === "workspaceWrite") {
    return "workspace-write";
  }
  if (approvalPolicy === "never") {
    return "full-access";
  }
  return undefined;
}

function mapStopReason(status: string): string {
  switch (status) {
    case "completed":
      return "end_turn";
    case "interrupted":
      return "cancelled";
    case "failed":
      return "error";
    default:
      return "end_turn";
  }
}

function mapItemStatus(
  status: string | undefined,
  phase: "started" | "completed",
  exitCode?: number | null,
  success?: boolean | null,
): ToolCallState["status"] {
  switch (status) {
    case "inProgress":
    case "in_progress":
      return "in_progress";
    case "completed":
      if (exitCode != null && exitCode !== 0) return "failed";
      if (success === false) return "failed";
      return "completed";
    case "failed":
    case "declined":
    case "interrupted":
      return "failed";
    default:
      return phase === "completed" ? "completed" : "in_progress";
  }
}

function mapPlanStatus(status: string | undefined): PlanEntry["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "inProgress":
    case "in_progress":
      return "in_progress";
    case "pending":
    default:
      return "pending";
  }
}

function isTerminalToolStatus(status: string): boolean {
  return status === "completed" || status === "failed";
}

function textContent(text: string): ToolCallContent {
  return {
    type: "content",
    content: { type: "text", text },
  };
}

function formatUpdatedAt(value: number | string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (!Number.isFinite(value)) return null;
  // Codex timestamps are Unix seconds; guard in case a server sends milliseconds.
  const ms = value > 1e12 ? value : value * 1000;
  if (Math.abs(ms) > MAX_DATE_MS) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function extractTextFromArray(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry.length > 0) parts.push(entry);
    } else if (isRecord(entry) && entry.type === "text" && typeof entry.text === "string") {
      if (entry.text.length > 0) parts.push(entry.text);
    }
  }
  return parts.join("\n");
}

function extractReasoningText(item: CodexThreadItem): string {
  const parts = [
    extractTextFromArray(item.summary),
    extractTextFromArray(item.content),
  ].filter((part) => part.length > 0);
  return parts.join("\n");
}

function extractUserInputText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry.length > 0) parts.push(entry);
    } else if (isRecord(entry)) {
      switch (entry.type) {
        case "text":
          if (typeof entry.text === "string" && entry.text.length > 0) {
            parts.push(entry.text);
          }
          break;
        case "image":
          parts.push(
            typeof entry.url === "string" && entry.url.length > 0
              ? `[image: ${entry.url}]`
              : typeof entry.fileId === "string" && entry.fileId.length > 0
                ? `[image: ${entry.fileId}]`
                : "[image]",
          );
          break;
        case "localImage":
          parts.push(
            typeof entry.path === "string" && entry.path.length > 0
              ? `[image: ${entry.path}]`
              : "[image]",
          );
          break;
        case "audio":
          parts.push("[audio]");
          break;
        case "localAudio":
          parts.push(
            typeof entry.path === "string" && entry.path.length > 0
              ? `[audio: ${entry.path}]`
              : "[audio]",
          );
          break;
        case "skill":
          if (typeof entry.name === "string" && entry.name.length > 0) {
            parts.push(`[skill: ${entry.name}]`);
          }
          break;
        case "mention":
          if (typeof entry.name === "string" && entry.name.length > 0) {
            parts.push(`@${entry.name}`);
          }
          break;
        default:
          break;
      }
    }
  }
  return parts.join("\n");
}

function formatEffortLabel(level: string): string {
  if (!level) return level;
  return level[0].toUpperCase() + level.slice(1);
}

function parseSimpleUnifiedDiff(
  diff: string,
): { oldText: string; newText: string; hasDeletions: boolean } | null {
  const lines = diff.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length === 0) return null;

  const oldLines: string[] = [];
  const newLines: string[] = [];
  let sawHunk = false;
  let sawChangeLine = false;
  let hasDeletions = false;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      if (sawHunk) {
        // Multi-hunk diffs would lose hunk boundaries if flattened.
        return null;
      }
      sawHunk = true;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }
    if (
      !sawHunk &&
      (line.startsWith("diff ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ "))
    ) {
      continue;
    }
    if (line.startsWith("+")) {
      newLines.push(line.slice(1));
      sawChangeLine = true;
    } else if (line.startsWith("-")) {
      oldLines.push(line.slice(1));
      sawChangeLine = true;
      hasDeletions = true;
    } else if (line.startsWith(" ")) {
      const ctx = line.slice(1);
      oldLines.push(ctx);
      newLines.push(ctx);
    } else {
      return null;
    }
  }

  if (!sawChangeLine) return null;
  return {
    oldText: oldLines.join("\n"),
    newText: newLines.join("\n"),
    hasDeletions,
  };
}

function buildSanitizedEnv(
  agentEnv?: Record<string, string>,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      STRIPPED_ENV_KEYS.has(key) ||
      STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      continue;
    }
    env[key] = value;
  }
  if (agentEnv) {
    Object.assign(env, agentEnv);
  }
  if (extraEnv) {
    Object.assign(env, extraEnv);
  }
  return env;
}

function formatMcpOutput(item: CodexThreadItem): string {
  if (item.error && typeof item.error.message === "string" && item.error.message.length > 0) {
    return item.error.message;
  }
  if (item.result == null) return "";
  if (typeof item.result === "string") return item.result;
  if (isRecord(item.result) && Array.isArray(item.result.content)) {
    const text = extractTextFromArray(item.result.content);
    if (text.length > 0) return text;
  }
  try {
    return JSON.stringify(item.result, null, 2);
  } catch {
    return String(item.result);
  }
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
 * Native Codex App Server driver speaking JSON-RPC over stdio
 * (`codex app-server --listen stdio://`), matching T3 Code's integration directly.
 */
export class CodexAppServerClient extends EventEmitter implements AgentDriver {
  private readonly agent: ResolvedAgent;
  private readonly sandbox: SandboxOptions;
  private readonly autoApprove: boolean;
  private readonly extraEnv?: Record<string, string>;
  private readonly sessions = new Map<string, SessionState>();
  private readonly selections = new Map<string, SessionSelection>();
  private readonly pendingRequests = new Map<string | number, PendingRpcRequest>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
  private readonly activeTurnIds = new Map<string, Set<string>>();
  private readonly interruptedTurnIds = new Set<string>();
  private readonly earlyCompletedTurns = new Map<string, CodexTurn>();
  private readonly inFlightPrompts = new Map<string, number>();
  private readonly commandOutputs = new Map<string, string>();
  private readonly streamedAgentItems = new Set<string>();
  private readonly streamedReasoningItems = new Set<string>();
  private readonly lastReasoningSummaryKey = new Map<string, string>();

  private child: ChildProcessWithoutNullStreams | null = null;
  private agentVersion: string | undefined;
  private models: CodexModelEntry[] = [];
  private defaultSelection: SessionSelection = {};
  private rpcCounter = 0;
  private turnWaiterCounter = 0;
  private permissionCounter = 0;
  private stdoutRemainder = "";
  private stderrRemainder = "";
  private stderrLines: string[] = [];
  private started = false;
  private closePromise: Promise<void> | null = null;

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

  getCapabilities(): AgentCapabilities | undefined {
    if (!this.started) return undefined;
    return CODEX_CAPABILITIES;
  }

  supportsSystemPrompt(): boolean {
    return true;
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  private isSessionActive(sessionId: string, session: SessionState): boolean {
    if (session.busy) return true;
    if ((this.inFlightPrompts.get(sessionId) ?? 0) > 0) return true;
    if ((this.activeTurnIds.get(sessionId)?.size ?? 0) > 0) return true;
    for (const entry of this.pendingPermissions.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  private evictInactiveSessions(): void {
    let inactiveCount = 0;
    for (const [id, session] of this.sessions) {
      if (!this.isSessionActive(id, session)) inactiveCount++;
    }
    if (inactiveCount <= MAX_INACTIVE_SESSIONS) return;
    for (const [id, session] of this.sessions) {
      if (inactiveCount <= MAX_INACTIVE_SESSIONS) break;
      if (this.isSessionActive(id, session)) continue;
      this.sessions.delete(id);
      this.selections.delete(id);
      this.deleteSessionCaches(id);
      inactiveCount--;
    }
  }

  private ensureSession(sessionId: string, cwd?: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const selection: SessionSelection = { ...this.defaultSelection };
      this.selections.set(sessionId, selection);
      session = {
        sessionId,
        cwd: cwd ?? this.sandbox.cwd,
        agentId: this.agent.id,
        agentName: this.agent.name || "Codex",
        agentVersion: this.agentVersion ?? this.agent.version,
        currentModeId: "workspace-write",
        availableModes: [...CODEX_AVAILABLE_MODES],
        configOptions: this.buildConfigOptions(selection),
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
      const sel = this.selections.get(sessionId);
      if (sel) {
        this.selections.delete(sessionId);
        this.selections.set(sessionId, sel);
      }
    }
    return session;
  }

  private findModelEntry(value: string | undefined): CodexModelEntry | undefined {
    if (!value) return undefined;
    return this.models.find((m) => m.model === value || m.id === value);
  }

  private visibleModels(): CodexModelEntry[] {
    const nonHidden = this.models.filter((m) => !m.hidden);
    return nonHidden.length > 0 ? nonHidden : this.models;
  }

  private buildConfigOptions(selection: SessionSelection): SessionConfigOption[] {
    const options: SessionConfigOption[] = [];
    const catalog = this.visibleModels();
    const selectedModel =
      this.findModelEntry(selection.model) ??
      catalog.find((m) => m.isDefault) ??
      catalog[0];

    if (catalog.length > 0 && selectedModel) {
      const currentModelValue = selectedModel.model || selectedModel.id;
      options.push({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelValue,
        options: catalog.map((m) => {
          const baseDesc = m.description ?? "";
          const description = m.isDefault
            ? baseDesc
              ? `${baseDesc} (default)`
              : "default"
            : baseDesc;
          return {
            value: m.model || m.id,
            name: m.displayName || m.model || m.id,
            ...(description ? { description } : {}),
          };
        }),
      });
    } else if (selection.model) {
      options.push({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: selection.model,
        options: [{ value: selection.model, name: selection.model }],
      });
    }

    const efforts = selectedModel?.supportedReasoningEfforts ?? [];
    if (efforts.length > 0) {
      const preferred =
        selection.effort && efforts.some((e) => e.reasoningEffort === selection.effort)
          ? selection.effort
          : selectedModel?.defaultReasoningEffort &&
              efforts.some((e) => e.reasoningEffort === selectedModel.defaultReasoningEffort)
            ? selectedModel.defaultReasoningEffort
            : efforts[0].reasoningEffort;
      options.push({
        id: "thought_level",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: preferred,
        options: efforts.map((e) => ({
          value: e.reasoningEffort,
          name: formatEffortLabel(e.reasoningEffort),
          ...(e.description ? { description: e.description } : {}),
        })),
      });
    } else if (selection.effort) {
      options.push({
        id: "thought_level",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: selection.effort,
        options: [{ value: selection.effort, name: formatEffortLabel(selection.effort) }],
      });
    }

    return options;
  }

  private getSelection(sessionId: string): SessionSelection {
    let sel = this.selections.get(sessionId);
    if (!sel) {
      sel = { ...this.defaultSelection };
      this.selections.set(sessionId, sel);
    }
    return sel;
  }

  private reconcileSelectionEffort(selection: SessionSelection): void {
    const matched = this.findModelEntry(selection.model);
    if (!matched) return;
    const efforts = matched.supportedReasoningEfforts ?? [];
    if (efforts.length === 0) {
      delete selection.effort;
      return;
    }
    if (!selection.effort || !efforts.some((e) => e.reasoningEffort === selection.effort)) {
      selection.effort =
        matched.defaultReasoningEffort &&
        efforts.some((e) => e.reasoningEffort === matched.defaultReasoningEffort)
          ? matched.defaultReasoningEffort
          : efforts[0].reasoningEffort;
    }
  }

  private addActiveTurnId(sessionId: string, turnId: string): void {
    let set = this.activeTurnIds.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.activeTurnIds.set(sessionId, set);
    }
    set.add(turnId);
  }

  private removeActiveTurnId(sessionId: string, turnId: string): void {
    const set = this.activeTurnIds.get(sessionId);
    if (!set) return;
    set.delete(turnId);
    if (set.size === 0) {
      this.activeTurnIds.delete(sessionId);
    }
  }

  private deleteSessionCaches(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of Array.from(this.commandOutputs.keys())) {
      if (key.startsWith(prefix)) this.commandOutputs.delete(key);
    }
    for (const key of Array.from(this.streamedAgentItems)) {
      if (key.startsWith(prefix)) this.streamedAgentItems.delete(key);
    }
    for (const key of Array.from(this.streamedReasoningItems)) {
      if (key.startsWith(prefix)) this.streamedReasoningItems.delete(key);
    }
    this.lastReasoningSummaryKey.delete(sessionId);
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
    return new Error(`${base.message}\nRecent stderr:\n${this.stderrLines.join("\n")}`, {
      cause: base,
    });
  }

  private requireChild(): ChildProcessWithoutNullStreams {
    if (!this.child || this.closePromise) {
      throw new Error("CodexAppServerClient is not running");
    }
    return this.child;
  }

  private sendMessage(payload: Record<string, unknown>): void {
    const child = this.requireChild();
    if (child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("Codex app-server stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closePromise || !this.child) {
      return Promise.reject(new Error("CodexAppServerClient is not running"));
    }
    const id = ++this.rpcCounter;
    return new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        const msg: Record<string, unknown> = { id, method };
        if (params !== undefined) msg.params = params;
        this.sendMessage(msg);
      } catch (err) {
        this.pendingRequests.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    const msg: Record<string, unknown> = { method };
    if (params !== undefined) msg.params = params;
    this.sendMessage(msg);
  }

  private sendResponse(id: string | number, result: unknown): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify({ id, result })}\n`);
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private sendErrorResponse(id: string | number, code: number, message: string): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private rejectAllPending(err: Error): void {
    const requests = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();
    for (const req of requests) {
      req.reject(err);
    }

    const turns = Array.from(this.pendingTurns.values());
    this.pendingTurns.clear();
    for (const turn of turns) {
      if (!turn.settled) {
        turn.settled = true;
        turn.reject(err);
      }
    }
    this.activeTurnIds.clear();
    this.interruptedTurnIds.clear();
  }

  private cancelSessionPermissions(sessionId: string, turnId?: string): void {
    for (const [id, entry] of Array.from(this.pendingPermissions.entries())) {
      if (entry.sessionId !== sessionId) continue;
      if (turnId !== undefined && entry.turnId !== undefined && entry.turnId !== turnId) {
        continue;
      }
      this.pendingPermissions.delete(id);
      entry.resolve(null);
    }
  }

  private cancelAllPermissions(): void {
    const entries = Array.from(this.pendingPermissions.values());
    this.pendingPermissions.clear();
    for (const entry of entries) {
      entry.resolve(null);
    }
  }

  async start(): Promise<InitializeResponse> {
    if (this.closePromise) {
      throw new Error("CodexAppServerClient has been closed and cannot be restarted");
    }
    if (this.child) {
      throw new Error("CodexAppServerClient is already started");
    }

    this.stderrLines = [];
    this.stderrRemainder = "";
    this.stdoutRemainder = "";

    const command = this.agent.command || DEFAULT_CODEX_COMMAND;
    const args = this.agent.args && this.agent.args.length > 0
      ? this.agent.args
      : DEFAULT_CODEX_ARGS;

    const env = buildSanitizedEnv(this.agent.env, this.extraEnv);

    const child = spawn(command, args, {
      cwd: this.sandbox.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;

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
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
        return;
      }
      this.emitEvent({ type: "error", error: err });
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.stdoutRemainder += chunk;
      const lines = this.stdoutRemainder.split(/\r?\n/);
      this.stdoutRemainder = lines.pop() ?? "";
      for (const line of lines) {
        this.handleStdoutLine(line);
      }
    });
    child.stdout.on("end", () => {
      if (this.stdoutRemainder.trim().length > 0) {
        const line = this.stdoutRemainder;
        this.stdoutRemainder = "";
        this.handleStdoutLine(line);
      }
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
      this.cancelAllPermissions();
      this.rejectAllPending(err);
      this.emitEvent({ type: "error", error: err });
    });

    child.on("exit", (code, signal) => {
      const detail =
        signal != null
          ? `Codex app-server exited with signal ${signal}`
          : `Codex app-server exited with code ${code}`;
      if (!initSettled) {
        rejectStart(new Error(`${detail} before initialize completed`));
      }
      this.cancelAllPermissions();
      this.rejectAllPending(this.formatErrorWithStderr(new Error(detail)));
      if (this.child === child) {
        this.child = null;
      }
      this.emitEvent({ type: "exit", code, signal });
    });

    if (spawnError) {
      await this.close();
      throw spawnError;
    }

    try {
      const initResult = await Promise.race([
        this.sendRequest<CodexInitializeResult>("initialize", {
          clientInfo: {
            name: CLIENT_NAME,
            title: CLIENT_TITLE,
            version: CLIENT_VERSION,
          },
          capabilities: {
            experimentalApi: true,
          },
        }),
        startFailed,
      ]);

      this.sendNotification("initialized");

      this.agentVersion =
        parseVersionFromUserAgent(initResult?.userAgent) ?? this.agent.version;
      this.started = true;

      try {
        const collectedModels: CodexModelEntry[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const params: Record<string, unknown> = { includeHidden: false };
          if (cursor) params.cursor = cursor;
          const modelRes = await Promise.race([
            this.sendRequest<CodexModelListResult>("model/list", params),
            startFailed,
          ]);
          if (modelRes && Array.isArray(modelRes.data)) {
            collectedModels.push(...modelRes.data);
          }
          const nextCursor =
            modelRes && typeof modelRes.nextCursor === "string" && modelRes.nextCursor.length > 0
              ? modelRes.nextCursor
              : undefined;
          if (!nextCursor || nextCursor === cursor) {
            break;
          }
          cursor = nextCursor;
        }
        if (collectedModels.length > 0) {
          this.models = collectedModels;
          const catalog = this.visibleModels();
          const def = catalog.find((m) => m.isDefault) ?? catalog[0];
          if (def) {
            this.defaultSelection = {
              model: def.model || def.id,
              effort:
                def.defaultReasoningEffort ??
                def.supportedReasoningEfforts?.[0]?.reasoningEffort,
            };
          }
        }
      } catch (err) {
        const childExited =
          this.child === null ||
          this.child.exitCode !== null ||
          this.child.signalCode !== null;
        if (this.closePromise || childExited || !(err instanceof CodexRpcError)) {
          throw err;
        }
        // model/list RPC error is non-fatal; Codex can still start threads with defaults.
      }

      initSettled = true;
      return {
        protocolVersion: 1,
        agentCapabilities: CODEX_CAPABILITIES,
        agentInfo: {
          name: "codex",
          version: this.agentVersion ?? "unknown",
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
      await this.close();
      throw enriched;
    }
  }

  async newSession(params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }): Promise<SessionState> {
    this.requireChild();
    const policy = policyForMode("workspace-write", params.cwd, this.sandbox.extraWritableDirs);
    const req: Record<string, unknown> = {
      cwd: params.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    };
    if (params.systemPromptAppend) {
      req.developerInstructions = params.systemPromptAppend;
    }
    if (this.defaultSelection.model) {
      req.model = this.defaultSelection.model;
    }

    const res = await this.sendRequest<CodexThreadStartResult>("thread/start", req);
    const threadId = res.thread.id;
    const session = this.ensureSession(threadId, res.thread.cwd ?? params.cwd);
    session.title = res.thread.name ?? undefined;
    session.currentModeId =
      modeIdFromServerPolicy(res.approvalPolicy, res.sandbox) ?? policy.modeId;
    session.availableModes = [...CODEX_AVAILABLE_MODES];

    const selection = this.getSelection(threadId);
    const prevModel = selection.model;
    const serverModel = res.model || res.thread.model || undefined;
    if (serverModel) {
      selection.model = serverModel;
    }
    const serverEffort = res.reasoningEffort || res.thread.reasoningEffort || undefined;
    if (serverEffort) {
      selection.effort = serverEffort;
    } else if (serverModel && prevModel && serverModel !== prevModel) {
      delete selection.effort;
    }
    this.reconcileSelectionEffort(selection);
    session.configOptions = this.buildConfigOptions(selection);
    return session;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState> {
    this.requireChild();
    const req: Record<string, unknown> = {
      threadId: params.sessionId,
      cwd: params.cwd,
    };
    if (params.systemPromptAppend) {
      req.developerInstructions = params.systemPromptAppend;
    }
    const res = await this.sendRequest<CodexThreadResumeResult>("thread/resume", req);
    const thread = res.thread;
    const threadId = thread?.id ?? params.sessionId;
    const session = this.ensureSession(threadId, thread?.cwd ?? params.cwd);
    session.title = thread?.name ?? session.title;
    session.currentModeId =
      modeIdFromServerPolicy(res.approvalPolicy, res.sandbox) ??
      session.currentModeId ??
      "workspace-write";
    session.availableModes = [...CODEX_AVAILABLE_MODES];

    const selection = this.getSelection(threadId);
    const prevModel = selection.model;
    const serverModel = res.model || thread?.model || undefined;
    if (serverModel) {
      selection.model = serverModel;
    }
    const serverEffort = res.reasoningEffort || thread?.reasoningEffort || undefined;
    if (serverEffort) {
      selection.effort = serverEffort;
    } else if (serverModel && prevModel && serverModel !== prevModel) {
      delete selection.effort;
    }
    this.reconcileSelectionEffort(selection);
    session.configOptions = this.buildConfigOptions(selection);

    session.tools.clear();
    session.plan = [];
    session.usage = undefined;
    this.deleteSessionCaches(threadId);

    if (session.title) {
      this.emitEvent({ type: "session_info", sessionId: threadId, title: session.title });
    }

    if (Array.isArray(thread?.turns)) {
      for (const turn of thread.turns) {
        if (!Array.isArray(turn?.items)) continue;
        for (const item of turn.items) {
          this.replayThreadItem(threadId, session, item);
        }
      }
    }

    return session;
  }

  private replayThreadItem(
    sessionId: string,
    session: SessionState,
    item: CodexThreadItem,
  ): void {
    if (!item || typeof item.type !== "string") return;
    switch (item.type) {
      case "userMessage": {
        const text = extractUserInputText(item.content);
        if (text.length > 0) {
          this.emitEvent({ type: "user_chunk", sessionId, text });
        }
        break;
      }
      case "agentMessage": {
        if (typeof item.text === "string" && item.text.length > 0) {
          this.emitEvent({ type: "agent_chunk", sessionId, text: item.text });
        }
        break;
      }
      case "plan": {
        if (typeof item.text === "string" && item.text.length > 0) {
          this.emitEvent({ type: "agent_chunk", sessionId, text: item.text });
          session.plan.push({
            content: item.text,
            priority: "medium",
            status: mapPlanStatus(item.status),
          });
          this.emitEvent({ type: "plan", sessionId, entries: [...session.plan] });
        }
        break;
      }
      case "reasoning": {
        const text = extractReasoningText(item);
        if (text.length > 0) {
          this.emitEvent({ type: "thought_chunk", sessionId, text });
        }
        break;
      }
      default: {
        const tool = this.mapToolItem(sessionId, session, item, "completed");
        if (tool) {
          session.tools.set(tool.toolCallId, tool);
          this.emitEvent({ type: "tool_call", sessionId, tool });
        }
        break;
      }
    }
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    this.requireChild();
    const seen = new Set<string>();
    const summaries: SessionSummary[] = [];
    let cursor: string | undefined;
    let truncated = false;

    for (let page = 0; page < MAX_THREAD_LIST_PAGES; page++) {
      const params: Record<string, unknown> = { limit: DEFAULT_THREAD_LIST_LIMIT };
      if (cwd) {
        params.cwd = cwd;
      }
      if (cursor) {
        params.cursor = cursor;
      }
      const res = await this.sendRequest<CodexThreadListResult>("thread/list", params);
      const threads = res?.data ?? res?.threads ?? [];
      for (const t of threads) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        summaries.push({
          sessionId: t.id,
          cwd: t.cwd ?? "",
          title: t.name ?? (t.preview ? t.preview.slice(0, 120) : null),
          updatedAt: formatUpdatedAt(t.updatedAt),
        });
      }
      const nextCursor =
        res && typeof res.nextCursor === "string" && res.nextCursor.length > 0
          ? res.nextCursor
          : undefined;
      if (!nextCursor || nextCursor === cursor) {
        truncated = false;
        break;
      }
      truncated = true;
      cursor = nextCursor;
    }

    if (truncated) {
      this.emitEvent({
        type: "notice",
        sessionId: "",
        severity: "warning",
        title: "Session list truncated",
        description: `Showing the first ${summaries.length} sessions (cap: ${MAX_THREAD_LIST_PAGES * DEFAULT_THREAD_LIST_LIMIT}).`,
      });
    }

    return summaries;
  }

  async prompt(
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<{ stopReason: string }> {
    this.requireChild();
    const session = this.ensureSession(sessionId);
    const selection = this.getSelection(sessionId);
    const policy = policyForMode(
      session.currentModeId,
      session.cwd,
      this.sandbox.extraWritableDirs,
    );

    const input: CodexUserInput[] = [{ type: "text", text }];
    if (resources) {
      for (const r of resources) {
        if (r.mimeType?.startsWith("image/")) {
          if (/^(https?:|data:)/i.test(r.uri)) {
            input.push({ type: "image", url: r.uri });
          } else if (r.text.startsWith("data:")) {
            input.push({ type: "image", url: r.text });
          } else if (r.uri.startsWith("file://")) {
            try {
              input.push({ type: "localImage", path: fileURLToPath(r.uri) });
            } catch {
              input.push({ type: "text", text: r.uri });
            }
          } else if (path.isAbsolute(r.uri)) {
            input.push({ type: "localImage", path: r.uri });
          } else if (r.text.length > 0) {
            input.push({ type: "image", url: `data:${r.mimeType};base64,${r.text}` });
          } else {
            input.push({ type: "text", text: r.uri });
          }
        } else if (r.text.length > 0) {
          input.push({ type: "text", text: `--- ${r.uri} ---\n${r.text}` });
        } else {
          input.push({ type: "text", text: r.uri });
        }
      }
    }

    const req: Record<string, unknown> = {
      threadId: sessionId,
      input,
      cwd: session.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
    };
    if (selection.model) {
      req.model = selection.model;
    }
    if (selection.effort) {
      req.effort = selection.effort;
    }

    const active = this.inFlightPrompts.get(sessionId) ?? 0;
    this.inFlightPrompts.set(sessionId, active + 1);
    session.busy = true;

    const waiterKey = `wait-${++this.turnWaiterCounter}`;
    try {
      let resolveTurn!: (res: { stopReason: string }) => void;
      let rejectTurn!: (err: Error) => void;
      const turnDone = new Promise<{ stopReason: string }>((resolve, reject) => {
        resolveTurn = resolve;
        rejectTurn = reject;
      });
      // Prevent unhandledRejection if exit rejects both turn/start and pendingTurns concurrently.
      turnDone.catch(() => {});

      const waiter: PendingTurn = {
        sessionId,
        resolve: resolveTurn,
        reject: rejectTurn,
        settled: false,
      };
      this.pendingTurns.set(waiterKey, waiter);

      let startRes: CodexTurnStartResult;
      try {
        startRes = await this.sendRequest<CodexTurnStartResult>("turn/start", req);
      } catch (err) {
        this.pendingTurns.delete(waiterKey);
        throw err;
      }

      const turnId = startRes?.turn?.id;
      if (!turnId) {
        this.pendingTurns.delete(waiterKey);
        return { stopReason: mapStopReason(startRes?.turn?.status ?? "completed") };
      }

      waiter.turnId = turnId;

      // Handle case where turn/completed arrived before turn/start's response.
      const earlyKey = `${sessionId}:${turnId}`;
      const early = this.earlyCompletedTurns.get(earlyKey);
      if (early) {
        this.earlyCompletedTurns.delete(earlyKey);
        this.finishTurn(sessionId, early, false);
      } else {
        this.addActiveTurnId(sessionId, turnId);
        if (waiter.cancelRequested) {
          void this.interruptTurn(sessionId, turnId).catch(() => {});
        }
      }

      return await turnDone;
    } finally {
      this.pendingTurns.delete(waiterKey);
      const remaining = (this.inFlightPrompts.get(sessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightPrompts.delete(sessionId);
        session.busy = false;
      } else {
        this.inFlightPrompts.set(sessionId, remaining);
      }
    }
  }

  private async interruptTurn(sessionId: string, turnId: string): Promise<void> {
    if (!this.child || this.closePromise) return;
    const key = `${sessionId}:${turnId}`;
    if (this.interruptedTurnIds.has(key)) return;
    this.interruptedTurnIds.add(key);
    try {
      await this.sendRequest("turn/interrupt", { threadId: sessionId, turnId });
    } catch (err) {
      this.interruptedTurnIds.delete(key);
      throw err;
    }
  }

  private finishTurn(sessionId: string, turn: CodexTurn, emitNotice = true): void {
    const turnId = turn.id;
    this.removeActiveTurnId(sessionId, turnId);
    if (turnId) {
      this.interruptedTurnIds.delete(`${sessionId}:${turnId}`);
    }
    this.cancelSessionPermissions(sessionId, turnId);

    if (emitNotice && turn.status === "failed" && turn.error?.message) {
      this.emitEvent({
        type: "notice",
        sessionId,
        severity: "error",
        title: turn.error.message,
        description: turn.error.additionalDetails ?? undefined,
      });
    }

    let matched = false;
    for (const [key, waiter] of this.pendingTurns.entries()) {
      if (waiter.sessionId === sessionId && waiter.turnId === turnId && !waiter.settled) {
        waiter.settled = true;
        this.pendingTurns.delete(key);
        waiter.resolve({ stopReason: mapStopReason(turn.status) });
        matched = true;
      }
    }

    if (!matched && turnId) {
      const earlyKey = `${sessionId}:${turnId}`;
      this.earlyCompletedTurns.set(earlyKey, turn);
      if (this.earlyCompletedTurns.size > MAX_EARLY_COMPLETED_TURNS) {
        const oldest = this.earlyCompletedTurns.keys().next().value;
        if (oldest !== undefined) {
          this.earlyCompletedTurns.delete(oldest);
        }
      }
    }
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelSessionPermissions(sessionId);
    for (const waiter of this.pendingTurns.values()) {
      if (waiter.sessionId === sessionId && !waiter.settled && !waiter.turnId) {
        waiter.cancelRequested = true;
      }
    }
    if (!this.child || this.closePromise) return;
    const turnIds = Array.from(this.activeTurnIds.get(sessionId) ?? []);
    if (turnIds.length === 0) return;
    await Promise.allSettled(turnIds.map((turnId) => this.interruptTurn(sessionId, turnId)));
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const normalized = parseModeId(modeId);
    if (!normalized) {
      throw new Error(
        `Unsupported Codex mode "${modeId}". Allowed: read-only, workspace-write, full-access`,
      );
    }
    const session = this.ensureSession(sessionId);
    session.currentModeId = normalized;
    this.emitEvent({ type: "mode", sessionId, modeId: normalized });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    const session = this.ensureSession(sessionId);
    const selection = this.getSelection(sessionId);

    if (configId === "model") {
      if (typeof value !== "string" || value.length === 0) {
        throw new Error("Model config option requires a non-empty string value");
      }
      if (this.models.length > 0) {
        const matched = this.findModelEntry(value);
        if (!matched) {
          const valid = this.visibleModels().map((m) => m.model || m.id).join(", ");
          throw new Error(`Unknown Codex model "${value}". Available: ${valid}`);
        }
        selection.model = matched.model || matched.id;
        const efforts = matched.supportedReasoningEfforts ?? [];
        if (efforts.length > 0) {
          if (!selection.effort || !efforts.some((e) => e.reasoningEffort === selection.effort)) {
            selection.effort =
              matched.defaultReasoningEffort ?? efforts[0].reasoningEffort;
          }
        } else {
          delete selection.effort;
        }
      } else {
        selection.model = value;
      }
    } else if (
      configId === "thought_level" ||
      configId === "effort" ||
      configId === "reasoning_effort" ||
      configId === "thinking"
    ) {
      if (typeof value !== "string" || value.length === 0) {
        throw new Error("Reasoning effort config option requires a non-empty string value");
      }
      const catalog = this.visibleModels();
      const currentModel =
        this.findModelEntry(selection.model) ??
        catalog.find((m) => m.isDefault) ??
        catalog[0];
      const efforts = currentModel?.supportedReasoningEfforts ?? [];
      if (efforts.length > 0 && !efforts.some((e) => e.reasoningEffort === value)) {
        const allowed = efforts.map((e) => e.reasoningEffort).join(", ");
        throw new Error(
          `Unsupported reasoning effort "${value}" for model "${currentModel?.model ?? "default"}". Allowed: ${allowed}`,
        );
      }
      selection.effort = value;
    } else {
      throw new Error(`Unsupported Codex config option "${configId}"`);
    }

    session.configOptions = this.buildConfigOptions(selection);
    this.emitEvent({ type: "config_options", sessionId, options: session.configOptions });
    return [...session.configOptions];
  }

  async setTitle(sessionId: string, title: string): Promise<void> {
    this.requireChild();
    await this.sendRequest("thread/name/set", {
      threadId: sessionId,
      name: title,
    });
    const session = this.ensureSession(sessionId);
    session.title = title;
    this.emitEvent({ type: "session_info", sessionId, title });
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;

    const hasId = isRpcId(msg.id);
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      // Response to a client-initiated request.
      const pending = this.pendingRequests.get(msg.id as string | number);
      if (!pending) return;
      this.pendingRequests.delete(msg.id as string | number);

      if (isRecord(msg.error)) {
        const message =
          typeof msg.error.message === "string"
            ? msg.error.message
            : `Codex RPC error (${pending.method})`;
        const code = typeof msg.error.code === "number" ? msg.error.code : undefined;
        pending.reject(new CodexRpcError(message, code));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      // Server-initiated request (e.g. approval prompt).
      void this.handleServerRequest(msg.id as string | number, msg.method as string, msg.params);
      return;
    }

    if (hasMethod) {
      // Server notification.
      this.handleNotification(msg.method as string, msg.params);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return;

    switch (method) {
      case "item/agentMessage/delta": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (sessionId && delta.length > 0) {
          this.ensureSession(sessionId);
          if (typeof params.itemId === "string") {
            this.streamedAgentItems.add(`${sessionId}:${params.itemId}`);
          }
          this.emitEvent({ type: "agent_chunk", sessionId, text: delta });
        }
        break;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (sessionId && delta.length > 0) {
          this.ensureSession(sessionId);
          if (typeof params.itemId === "string") {
            this.streamedReasoningItems.add(`${sessionId}:${params.itemId}`);
          }
          let outText = delta;
          if (method === "item/reasoning/summaryTextDelta") {
            const itemId = typeof params.itemId === "string" ? params.itemId : "";
            const summaryIdx =
              typeof params.summaryIndex === "number" ? params.summaryIndex : 0;
            const nextKey = `${itemId}:${summaryIdx}`;
            const prevKey = this.lastReasoningSummaryKey.get(sessionId);
            if (prevKey && prevKey !== nextKey) {
              outText = `\n\n${delta}`;
            }
            this.lastReasoningSummaryKey.set(sessionId, nextKey);
          }
          this.emitEvent({ type: "thought_chunk", sessionId, text: outText });
        }
        break;
      }

      case "item/started":
      case "item/completed": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (!sessionId || !isRecord(params.item)) return;
        const phase = method === "item/started" ? "started" : "completed";
        const item = params.item as unknown as CodexThreadItem;
        const session = this.ensureSession(sessionId);

        if (item.type === "plan") {
          if (phase === "completed" && typeof item.text === "string" && item.text.length > 0) {
            this.emitEvent({ type: "agent_chunk", sessionId, text: item.text });
          }
          return;
        }
        if (phase === "completed" && item.type === "agentMessage") {
          const itemId = typeof item.id === "string" ? item.id : undefined;
          const streamKey = itemId ? `${sessionId}:${itemId}` : undefined;
          const alreadyStreamed = streamKey ? this.streamedAgentItems.has(streamKey) : false;
          if (streamKey) this.streamedAgentItems.delete(streamKey);
          if (!alreadyStreamed && typeof item.text === "string" && item.text.length > 0) {
            this.emitEvent({ type: "agent_chunk", sessionId, text: item.text });
          }
          return;
        }
        if (phase === "completed" && item.type === "reasoning") {
          const itemId = typeof item.id === "string" ? item.id : undefined;
          const streamKey = itemId ? `${sessionId}:${itemId}` : undefined;
          const alreadyStreamed = streamKey ? this.streamedReasoningItems.has(streamKey) : false;
          if (streamKey) this.streamedReasoningItems.delete(streamKey);
          if (!alreadyStreamed) {
            const text = extractReasoningText(item);
            if (text.length > 0) {
              this.emitEvent({ type: "thought_chunk", sessionId, text });
            }
          }
          return;
        }

        const tool = this.mapToolItem(sessionId, session, item, phase);
        if (tool) {
          session.tools.set(tool.toolCallId, tool);
          this.emitEvent({ type: "tool_call", sessionId, tool });
        }
        break;
      }

      case "item/commandExecution/outputDelta": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!sessionId || !itemId || delta.length === 0) return;
        const session = this.ensureSession(sessionId);
        const existing = session.tools.get(itemId);
        if (existing && isTerminalToolStatus(existing.status)) {
          return;
        }
        const key = `${sessionId}:${itemId}`;
        const prev = this.commandOutputs.get(key) ?? "";
        let next = prev + delta;
        if (next.length > MAX_COMMAND_OUTPUT_CHARS) {
          next = next.slice(-MAX_COMMAND_OUTPUT_CHARS);
        }
        this.commandOutputs.set(key, next);

        const tool: ToolCallState = existing
          ? {
              ...existing,
              content: [textContent(next)],
            }
          : {
              toolCallId: itemId,
              title: "shell",
              name: "shell",
              kind: "execute",
              status: "in_progress",
              content: [textContent(next)],
              locations: [],
              startedAt: Date.now(),
            };
        session.tools.set(itemId, tool);
        this.emitEvent({ type: "tool_call", sessionId, tool });
        break;
      }

      case "turn/started": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (sessionId && isRecord(params.turn) && typeof params.turn.id === "string") {
          const turnId = params.turn.id;
          if (!this.earlyCompletedTurns.has(`${sessionId}:${turnId}`)) {
            this.addActiveTurnId(sessionId, turnId);
            const hasPendingCancel = Array.from(this.pendingTurns.values()).some(
              (w) => w.sessionId === sessionId && !w.settled && !w.turnId && w.cancelRequested,
            );
            if (hasPendingCancel) {
              void this.interruptTurn(sessionId, turnId).catch(() => {});
            }
          }
        }
        break;
      }

      case "turn/completed": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (sessionId && isRecord(params.turn) && typeof params.turn.id === "string") {
          this.finishTurn(sessionId, params.turn as unknown as CodexTurn, true);
        }
        break;
      }

      case "turn/plan/updated": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (!sessionId || !Array.isArray(params.plan)) return;
        const session = this.ensureSession(sessionId);
        const entries: PlanEntry[] = params.plan
          .filter(isRecord)
          .map((step) => ({
            content: typeof step.step === "string" ? step.step : "",
            priority: "medium" as const,
            status: mapPlanStatus(typeof step.status === "string" ? step.status : undefined),
          }));
        session.plan = entries;
        this.emitEvent({ type: "plan", sessionId, entries });
        break;
      }

      case "thread/tokenUsage/updated": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (!sessionId || !isRecord(params.tokenUsage)) return;
        const session = this.ensureSession(sessionId);
        const tu = params.tokenUsage;
        const last = isRecord(tu.last) ? tu.last : undefined;
        const total = isRecord(tu.total) ? tu.total : undefined;
        const usedRaw = last?.totalTokens ?? total?.totalTokens ?? 0;
        const used = typeof usedRaw === "number" && Number.isFinite(usedRaw) ? usedRaw : 0;
        const sizeRaw = tu.modelContextWindow;
        const size = typeof sizeRaw === "number" && Number.isFinite(sizeRaw) ? sizeRaw : 0;
        session.usage = { used, size };
        this.emitEvent({ type: "usage", sessionId, usage: session.usage });
        break;
      }

      case "thread/name/updated": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (!sessionId) return;
        const session = this.ensureSession(sessionId);
        const title = typeof params.threadName === "string" ? params.threadName : undefined;
        session.title = title;
        this.emitEvent({ type: "session_info", sessionId, title });
        break;
      }

      case "error": {
        const sessionId = typeof params.threadId === "string" ? params.threadId : "";
        const errObj = isRecord(params.error) ? params.error : undefined;
        const title =
          errObj && typeof errObj.message === "string"
            ? errObj.message
            : "Codex error";
        const willRetry = params.willRetry === true;
        const details =
          errObj && typeof errObj.additionalDetails === "string" && errObj.additionalDetails.trim().length > 0
            ? errObj.additionalDetails
            : undefined;
        const description = details
          ? willRetry
            ? `${details}\nRetrying…`
            : details
          : willRetry
            ? "Retrying…"
            : undefined;
        this.emitEvent({
          type: "notice",
          sessionId,
          severity: willRetry ? "warning" : "error",
          title,
          description,
        });
        break;
      }

      default:
        break;
    }
  }

  private mapToolItem(
    sessionId: string,
    session: SessionState,
    item: CodexThreadItem,
    phase: "started" | "completed",
  ): ToolCallState | null {
    const id = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
    if (!id || typeof item.type !== "string") return null;

    const existing = session.tools.get(id);
    const now = Date.now();
    const startedAt = existing?.startedAt ?? now;

    switch (item.type) {
      case "commandExecution": {
        const outputKey = `${sessionId}:${id}`;
        const streamed = this.commandOutputs.get(outputKey) ?? "";
        const aggregated =
          typeof item.aggregatedOutput === "string" && item.aggregatedOutput.length > 0
            ? item.aggregatedOutput
            : "";
        const output = aggregated || streamed;
        const status = mapItemStatus(item.status, phase, item.exitCode);
        if (isTerminalToolStatus(status)) {
          this.commandOutputs.delete(outputKey);
        }
        const locations: ToolCallLocation[] = item.cwd ? [{ path: item.cwd }] : [];
        return {
          toolCallId: id,
          title: item.command || existing?.title || "shell",
          name: "shell",
          kind: "execute",
          status,
          content: output ? [textContent(output)] : existing?.content ?? [],
          locations: locations.length > 0 ? locations : existing?.locations ?? [],
          rawInput: { command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) },
          ...(phase === "completed"
            ? {
                rawOutput: {
                  exitCode: item.exitCode ?? null,
                  durationMs: item.durationMs ?? null,
                  ...(output ? { output } : {}),
                },
                finishedAt: existing?.finishedAt ?? now,
              }
            : {}),
          startedAt,
        };
      }

      case "fileChange": {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const locations: ToolCallLocation[] = [];
        const diffBlocks: ToolCallContent[] = [];

        for (const c of changes) {
          const filePath = typeof c.path === "string" && c.path.length > 0 ? c.path : undefined;
          const kindObj = isRecord(c.kind) ? c.kind : undefined;
          const rawKind =
            typeof c.kind === "string"
              ? c.kind
              : typeof kindObj?.type === "string"
                ? kindObj.type
                : undefined;
          const movePath =
            kindObj && typeof kindObj.move_path === "string" && kindObj.move_path.length > 0
              ? kindObj.move_path
              : undefined;
          const kindLabel = movePath ? "move" : rawKind;

          if (filePath) {
            locations.push({ path: filePath });
          }
          if (movePath && movePath !== filePath) {
            locations.push({ path: movePath });
          }

          const headerPath =
            filePath && movePath
              ? `${filePath} -> ${movePath}`
              : filePath ?? movePath ?? "file";
          const header = kindLabel ? `${kindLabel} ${headerPath}` : headerPath;

          if (typeof c.diff === "string" && c.diff.length > 0) {
            const cleanedDiff = c.diff.replace(/\r?\n\r?\nMoved to:[^\r\n]*\r?\n?$/, "");
            const targetPath = movePath ?? filePath ?? "file";
            const parsed = parseSimpleUnifiedDiff(cleanedDiff);
            if (rawKind === "add") {
              diffBlocks.push({
                type: "diff",
                path: targetPath,
                oldText: null,
                newText: parsed ? parsed.newText : cleanedDiff,
              });
            } else if (rawKind === "delete") {
              diffBlocks.push({
                type: "diff",
                path: targetPath,
                oldText: parsed ? parsed.oldText : cleanedDiff,
                newText: "",
              });
            } else if (parsed) {
              diffBlocks.push({
                type: "diff",
                path: targetPath,
                oldText: parsed.oldText,
                newText: parsed.newText,
              });
              if (movePath && filePath && movePath !== filePath) {
                diffBlocks.push(textContent(`diff -- ${header}`));
              }
            } else {
              diffBlocks.push(textContent(`diff -- ${header}\n${cleanedDiff}`));
            }
          } else if (movePath || rawKind === "delete" || rawKind === "add") {
            diffBlocks.push(textContent(`diff -- ${header}`));
          }
        }

        const title =
          changes.length === 1 && locations.length > 0
            ? locations.length === 2
              ? `${locations[0].path} -> ${locations[1].path}`
              : locations[0].path
            : locations.length > 1
              ? `${changes.length} files`
              : existing?.title ?? "file change";
        const status = mapItemStatus(item.status, phase);
        return {
          toolCallId: id,
          title,
          name: "fileChange",
          kind: "edit",
          status,
          content: diffBlocks.length > 0 ? diffBlocks : existing?.content ?? [],
          locations: locations.length > 0 ? locations : existing?.locations ?? [],
          rawInput: { changes },
          ...(phase === "completed" ? { finishedAt: existing?.finishedAt ?? now } : {}),
          startedAt,
        };
      }

      case "mcpToolCall": {
        const server = item.server ?? "mcp";
        const toolName = item.tool ?? "tool";
        const out = formatMcpOutput(item);
        const status = mapItemStatus(item.status, phase);
        return {
          toolCallId: id,
          title: `${server}:${toolName}`,
          name: `${server}/${toolName}`,
          kind: "other",
          status,
          content: out ? [textContent(out)] : existing?.content ?? [],
          locations: existing?.locations ?? [],
          rawInput: item.arguments,
          ...(phase === "completed"
            ? { rawOutput: item.error ?? item.result, finishedAt: existing?.finishedAt ?? now }
            : {}),
          startedAt,
        };
      }

      case "dynamicToolCall": {
        const toolName = item.tool ?? "tool";
        const title = item.namespace ? `${item.namespace}:${toolName}` : toolName;
        const status = mapItemStatus(item.status, phase, undefined, item.success);
        return {
          toolCallId: id,
          title,
          name: toolName,
          kind: "other",
          status,
          content: existing?.content ?? [],
          locations: existing?.locations ?? [],
          rawInput: item.arguments,
          ...(phase === "completed"
            ? { rawOutput: item.contentItems, finishedAt: existing?.finishedAt ?? now }
            : {}),
          startedAt,
        };
      }

      case "webSearch": {
        const status = phase === "completed" ? "completed" : "in_progress";
        return {
          toolCallId: id,
          title: item.query || "web search",
          name: "webSearch",
          kind: "fetch",
          status,
          content: existing?.content ?? [],
          locations: [],
          rawInput: { query: item.query, ...(item.action ? { action: item.action } : {}) },
          ...(phase === "completed"
            ? { rawOutput: item.results, finishedAt: existing?.finishedAt ?? now }
            : {}),
          startedAt,
        };
      }

      case "collabAgentToolCall": {
        const toolName = item.tool ?? "agent";
        const title = item.prompt ? `${toolName}: ${item.prompt.slice(0, 60)}` : toolName;
        const status = mapItemStatus(item.status, phase);
        return {
          toolCallId: id,
          title,
          name: toolName,
          kind: "other",
          status,
          content: existing?.content ?? [],
          locations: [],
          ...(phase === "completed" ? { finishedAt: existing?.finishedAt ?? now } : {}),
          startedAt,
        };
      }

      case "imageView": {
        const status = phase === "completed" ? "completed" : "in_progress";
        return {
          toolCallId: id,
          title: item.path || "view image",
          name: "imageView",
          kind: "read",
          status,
          content: existing?.content ?? [],
          locations: item.path ? [{ path: item.path }] : [],
          ...(phase === "completed" ? { finishedAt: existing?.finishedAt ?? now } : {}),
          startedAt,
        };
      }

      default:
        return null;
    }
  }

  private async requestPermissionDecision(params: {
    sessionId: string;
    turnId?: string;
    title: string;
    kind: string;
    toolCallId?: string;
    locations?: ToolCallLocation[];
    options: PermissionOption[];
  }): Promise<string | null> {
    if (this.closePromise) {
      return null;
    }
    if (this.autoApprove) {
      return params.options[0]?.optionId ?? "accept";
    }
    if (this.listenerCount("event") === 0) {
      return null;
    }

    const id = `perm-${++this.permissionCounter}-${Date.now().toString(36)}`;
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const done = (choice: string | null) => {
        if (settled) return;
        settled = true;
        this.pendingPermissions.delete(id);
        resolve(choice);
      };
      this.pendingPermissions.set(id, {
        sessionId: params.sessionId,
        turnId: params.turnId,
        resolve: done,
      });

      const request: PermissionRequestEvent = {
        id,
        sessionId: params.sessionId,
        title: params.title,
        kind: params.kind,
        ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
        ...(params.locations && params.locations.length > 0
          ? { locations: params.locations }
          : {}),
        options: params.options,
        resolve: done,
      };

      this.emitEvent({ type: "permission_request", request });
    });
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): Promise<void> {
    const p = isRecord(params) ? params : {};

    switch (method) {
      case "item/commandExecution/requestApproval": {
        const sessionId = typeof p.threadId === "string" ? p.threadId : "";
        const turnId = typeof p.turnId === "string" ? p.turnId : undefined;
        const title =
          (typeof p.command === "string" && p.command) ||
          (typeof p.reason === "string" && p.reason) ||
          "Run command";
        const locations =
          typeof p.cwd === "string" && p.cwd ? [{ path: p.cwd }] : undefined;
        const choice = await this.requestPermissionDecision({
          sessionId,
          turnId,
          title,
          kind: "execute",
          toolCallId: typeof p.itemId === "string" ? p.itemId : undefined,
          locations,
          options: V2_COMMAND_PERMISSION_OPTIONS,
        });
        const decision =
          choice === "accept" ||
          choice === "acceptForSession" ||
          choice === "decline" ||
          choice === "cancel"
            ? choice
            : "decline";
        this.sendResponse(id, { decision });
        return;
      }

      case "item/fileChange/requestApproval": {
        const sessionId = typeof p.threadId === "string" ? p.threadId : "";
        const turnId = typeof p.turnId === "string" ? p.turnId : undefined;
        const grantRoot = typeof p.grantRoot === "string" ? p.grantRoot : undefined;
        const title =
          (typeof p.reason === "string" && p.reason) ||
          (grantRoot ? `Edit files in ${grantRoot}` : "Apply file changes");
        const locations = grantRoot ? [{ path: grantRoot }] : undefined;
        const choice = await this.requestPermissionDecision({
          sessionId,
          turnId,
          title,
          kind: "edit",
          toolCallId: typeof p.itemId === "string" ? p.itemId : undefined,
          locations,
          options: V2_COMMAND_PERMISSION_OPTIONS,
        });
        const decision =
          choice === "accept" ||
          choice === "acceptForSession" ||
          choice === "decline" ||
          choice === "cancel"
            ? choice
            : "decline";
        this.sendResponse(id, { decision });
        return;
      }

      case "item/permissions/requestApproval": {
        const sessionId = typeof p.threadId === "string" ? p.threadId : "";
        const turnId = typeof p.turnId === "string" ? p.turnId : undefined;
        const title =
          (typeof p.reason === "string" && p.reason) ||
          "Grant additional permissions";
        const locations =
          typeof p.cwd === "string" && p.cwd ? [{ path: p.cwd }] : undefined;
        const choice = await this.requestPermissionDecision({
          sessionId,
          turnId,
          title,
          kind: "other",
          toolCallId: typeof p.itemId === "string" ? p.itemId : undefined,
          locations,
          options: V2_PERMISSION_GRANT_OPTIONS,
        });
        if (choice === "accept" || choice === "acceptForSession") {
          this.sendResponse(id, {
            permissions: isRecord(p.permissions) ? p.permissions : {},
            scope: choice === "acceptForSession" ? "session" : "turn",
          });
        } else {
          this.sendResponse(id, {
            permissions: {},
            scope: "turn",
          });
        }
        return;
      }

      case "execCommandApproval": {
        const sessionId = typeof p.conversationId === "string" ? p.conversationId : "";
        const cmd = Array.isArray(p.command)
          ? p.command.join(" ")
          : typeof p.command === "string"
            ? p.command
            : "";
        const title = cmd || (typeof p.reason === "string" && p.reason) || "Run command";
        const locations =
          typeof p.cwd === "string" && p.cwd ? [{ path: p.cwd }] : undefined;
        const choice = await this.requestPermissionDecision({
          sessionId,
          title,
          kind: "execute",
          toolCallId: typeof p.callId === "string" ? p.callId : undefined,
          locations,
          options: V2_PERMISSION_GRANT_OPTIONS.map((o) =>
            o.optionId === "accept" ? { ...o, name: "Allow once" } : o,
          ),
        });
        const decision =
          choice === "accept"
            ? "approved"
            : choice === "acceptForSession"
              ? "approved_for_session"
              : { denied: { rejection: "Denied by user" } };
        this.sendResponse(id, { decision });
        return;
      }

      case "applyPatchApproval": {
        const sessionId = typeof p.conversationId === "string" ? p.conversationId : "";
        const fileChanges = isRecord(p.fileChanges) ? p.fileChanges : {};
        const paths = Object.keys(fileChanges);
        const title =
          (typeof p.reason === "string" && p.reason) ||
          `Apply patch (${paths.length} file${paths.length === 1 ? "" : "s"})`;
        const locations = paths.slice(0, 5).map((filePath) => ({ path: filePath }));
        const choice = await this.requestPermissionDecision({
          sessionId,
          title,
          kind: "edit",
          toolCallId: typeof p.callId === "string" ? p.callId : undefined,
          locations,
          options: V2_PERMISSION_GRANT_OPTIONS.map((o) =>
            o.optionId === "accept" ? { ...o, name: "Allow once" } : o,
          ),
        });
        const decision =
          choice === "accept"
            ? "approved"
            : choice === "acceptForSession"
              ? "approved_for_session"
              : { denied: { rejection: "Denied by user" } };
        this.sendResponse(id, { decision });
        return;
      }

      default:
        this.sendErrorResponse(id, -32601, `Method not found: ${method}`);
        return;
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = (async () => {
      this.cancelAllPermissions();
      this.rejectAllPending(new Error("CodexAppServerClient closed"));
      this.commandOutputs.clear();
      this.streamedAgentItems.clear();
      this.streamedReasoningItems.clear();
      this.lastReasoningSummaryKey.clear();
      this.earlyCompletedTurns.clear();
      this.interruptedTurnIds.clear();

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
        try {
          signalChildProcess(child, "SIGTERM");
        } catch {
          // Best-effort cleanup of surviving grandchildren.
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
