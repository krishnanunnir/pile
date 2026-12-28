import type {
  AgentCapabilities,
  AvailableCommand,
  InitializeResponse,
  PlanEntry,
  PermissionOption,
  SessionConfigOption,
  SessionInfo,
  SessionMode,
  ToolCallContent,
  ToolKind,
  ToolCallStatus,
} from "@agentclientprotocol/sdk";

// ── Registry & Agents ───────────────────────────────────────────────────────

export type AgentSource = "registry" | "local" | "custom" | "provider";

export type AgentProtocol = "acp" | "codex-app-server" | "claude-stream-json" | "openai-compat";

export interface AgentDistribution {
  binary?: Record<string, { archive?: string; cmd?: string; args?: string[]; env?: Record<string, string> }>;
  npx?: { package: string; args?: string[]; env?: Record<string, string> };
  uvx?: { package: string; args?: string[]; env?: Record<string, string> };
}

export interface RegistryAgent {
  id: string;
  name: string;
  version?: string;
  description?: string;
  repository?: string;
  authors?: string[];
  distribution?: AgentDistribution;
}

export interface ResolvedAgent {
  id: string;
  name: string;
  version?: string;
  description?: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  source: AgentSource;
  protocol?: AgentProtocol;
  available: boolean;
  /** Human-readable note on how it will be launched or why unavailable */
  launchHint: string;
}

export interface CustomAgentConfig {
  id: string;
  name?: string;
  description?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  protocol?: AgentProtocol;
}

// ── Tool Calls & Session State ──────────────────────────────────────────────

export interface ToolCallLocation {
  path: string;
  line?: number | null;
}

export interface ToolCallState {
  toolCallId: string;
  title: string;
  name?: string | null;
  kind?: ToolKind | string;
  status: ToolCallStatus | "pending" | "in_progress" | "completed" | "failed";
  content: ToolCallContent[];
  locations: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  startedAt: number;
  finishedAt?: number;
}

export interface UsageState {
  used: number;
  size: number;
  costAmount?: number;
  costCurrency?: string;
}

export interface PermissionRequestEvent {
  id: string;
  sessionId: string;
  title: string;
  kind?: string;
  toolCallId?: string;
  locations?: ToolCallLocation[];
  options: PermissionOption[];
  resolve: (optionId: string | null) => void;
}

export interface SessionState {
  sessionId: string;
  cwd: string;
  title?: string;
  agentId: string;
  agentName: string;
  agentVersion?: string;
  currentModeId?: string;
  availableModes: SessionMode[];
  configOptions: SessionConfigOption[];
  availableCommands: AvailableCommand[];
  plan: PlanEntry[];
  usage?: UsageState;
  tools: Map<string, ToolCallState>;
  busy: boolean;
}

export type AcpEvent =
  | { type: "agent_chunk"; sessionId: string; text: string }
  | { type: "thought_chunk"; sessionId: string; text: string }
  | { type: "user_chunk"; sessionId: string; text: string }
  | { type: "tool_call"; sessionId: string; tool: ToolCallState }
  | { type: "plan"; sessionId: string; entries: PlanEntry[] }
  | { type: "usage"; sessionId: string; usage: UsageState }
  | { type: "mode"; sessionId: string; modeId: string }
  | { type: "config_options"; sessionId: string; options: SessionConfigOption[] }
  | { type: "commands"; sessionId: string; commands: AvailableCommand[] }
  | { type: "session_info"; sessionId: string; title?: string }
  | { type: "notice"; sessionId: string; severity: string; title: string; description?: string }
  | { type: "permission_request"; request: PermissionRequestEvent }
  | { type: "stderr"; line: string }
  | { type: "error"; error: Error }
  | { type: "exit"; code: number | null; signal: NodeJS.Signals | null };

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
}

export type { SessionInfo, SessionConfigOption, SessionMode, PermissionOption, AvailableCommand, PlanEntry, ToolCallContent };

// ── Environment, Context & Theme ────────────────────────────────────────────

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  source: "pile" | "extra" | "project";
}

export interface AgentProfile {
  name: string;
  description: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  path: string;
  body: string;
}

export interface PileContext {
  pileHome: string;
  extraConfigDir?: string;
  cwd: string;
  systemPromptAppend: string;
  agentsMd: string[];
  toolsMd?: string;
  skills: SkillEntry[];
  agents: AgentProfile[];
  themeName: string;
  themes: string[];
  keybindings: Record<string, string[]>;
}

export interface ThemePalette {
  name: string;
  accent: string;
  muted: string;
  dim: string;
  text: string;
  success: string;
  warning: string;
  error: string;
  toolBg?: string;
  userBg?: string;
  border: string;
  diffAdd: string;
  diffRemove: string;
}

export interface ThemeFns {
  name: string;
  palette: ThemePalette;
  accent: (s: string) => string;
  muted: (s: string) => string;
  dim: (s: string) => string;
  text: (s: string) => string;
  success: (s: string) => string;
  warning: (s: string) => string;
  error: (s: string) => string;
  border: (s: string) => string;
  bold: (s: string) => string;
  italic: (s: string) => string;
  diffAdd: (s: string) => string;
  diffRemove: (s: string) => string;
  userBg?: (s: string) => string;
  codeBg?: (s: string) => string;
}

// ── CLI Options ─────────────────────────────────────────────────────────────

export interface CliOptions {
  agent?: string;
  cwd: string;
  model?: string;
  mode?: string;
  theme?: string;
  configDir?: string;
  prompt?: string;
  resume?: string;
  listAgents: boolean;
  refreshRegistry: boolean;
  noSandbox: boolean;
  noSystemPrompt: boolean;
  autoApprove: boolean;
  showVersion: boolean;
  showHelp: boolean;
}

// ── Sandbox & Driver Options ────────────────────────────────────────────────

export interface SandboxOptions {
  cwd: string;
  enabled: boolean;
  extraWritableDirs?: string[];
}

export interface AgentDriverOptions {
  autoApprove?: boolean;
  extraEnv?: Record<string, string>;
}

export interface AgentDriver {
  emitEvent(ev: AcpEvent): void;
  onEvent(cb: (ev: AcpEvent) => void): () => void;
  getCapabilities(): AgentCapabilities | undefined;
  supportsSystemPrompt(): boolean;
  getSession(sessionId: string): SessionState | undefined;
  start(): Promise<InitializeResponse>;
  newSession(params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }): Promise<SessionState>;
  loadSession(params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState>;
  listSessions(cwd?: string): Promise<SessionSummary[]>;
  prompt(
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<{ stopReason: string }>;
  cancel(sessionId: string): Promise<void>;
  setMode(sessionId: string, modeId: string): Promise<void>;
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]>;
  setTitle(sessionId: string, title: string): Promise<void>;
  close(): Promise<void>;
}
