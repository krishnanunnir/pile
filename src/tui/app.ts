import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./ansi.js";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  Editor,
  type EditorTheme,
} from "./editor.js";
import {
  type Component,
  Container,
  Loader,
  ProcessTerminal,
  type Terminal,
  TuiMainScreen,
} from "./engine.js";
import { Key, matchesKey } from "./keys.js";
import { Markdown, type MarkdownTheme } from "./markdown.js";
import { isPathDeniedRead } from "../acp/path-guard.js";
import { T3_FALLBACK_REGISTRY_PATH, findAgent, refreshRegistry, resolveAgents } from "../acp/registry.js";
import { saveSettings } from "../env/config.js";
import {
  appendPromptHistory,
  copyToClipboard,
  exportTranscriptMarkdown,
  loadPromptHistory,
  redactSecrets,
  runShellCommand,
  type TranscriptEntry,
} from "../env/extras.js";
import type { FileIndex } from "../env/files.js";
import { TabTitleController, notifyTurnComplete, sessionEmoji } from "../env/notify.js";
import { listThemeNames, loadTheme } from "../env/theme.js";
import { formatBoardLines, listSwarms, openSwarmBoard } from "../swarm/board.js";
import {
  SwarmManager,
  renderSwarmBar,
  splitEscapedPipes,
  type SwarmRunOptions,
  type SwarmTaskResult,
  type SwarmTaskSpec,
} from "../swarm/manager.js";
import {
  getRepoRoot,
  getWorktreeStatus,
  removeWorktree,
} from "../swarm/worktree.js";
import type {
  AcpEvent,
  AgentDriver,
  AgentProfile,
  PermissionRequestEvent,
  PileContext,
  ResolvedAgent,
  SessionConfigOption,
  SessionState,
  ThemeFns,
  ToolCallState,
} from "../types.js";
import {
  BUILTIN_COMMANDS,
  commandRequiresArg,
  matchSlashCommands,
  parseSlashCommand,
} from "./commands.js";
import { DropdownPicker, type DropdownItem, type DropdownOptions } from "./dropdown.js";
import { FooterBar } from "./footer.js";
import {
  formatDuration,
  renderPermissionPrompt,
  renderToolLine,
  sanitizeTerminalText,
} from "./tool-view.js";

export interface PileAppConnectResult {
  client: AgentDriver;
  session: SessionState;
  needsPromptPrefix?: boolean;
  replayEvents?: AcpEvent[];
}

export interface PileAppOptions {
  client?: AgentDriver;
  session?: SessionState;
  connect?: () => Promise<PileAppConnectResult>;
  initialAgent?: ResolvedAgent;
  compat: PileContext;
  theme: ThemeFns;
  fileIndex: FileIndex;
  availableAgents: ResolvedAgent[];
  needsPromptPrefix?: boolean;
  systemPromptAppend?: string;
  sandboxEnabled?: boolean;
  swarmManager?: SwarmManager;
  swarmDriverFactory?: SwarmRunOptions["driverFactory"];
  outputStream?: NodeJS.WriteStream;
  onSwitchAgent?: (agent: ResolvedAgent) => Promise<PileAppConnectResult>;
  onQuit?: () => void;
  terminal?: Terminal;
}

const CONNECTING_SESSION_ID = "__connecting__";
const CONNECT_TICK_MS = 120;

const MAX_ATTACH_BYTES = 200 * 1024;
const BINARY_SNIFF_BYTES = 8192;
const DOUBLE_CTRL_C_MS = 1500;
const APPROVAL_GRACE_MS = 500;
const TITLE_SPINNER_MS = 500;
const SWARM_SPINNER_MS = 120;
const SHELL_COLLAPSED_MAX_LINES = 24;
const SHELL_EXPANDED_MAX_LINES = 120;
const MAX_PROSE_WIDTH = 100;
const MAX_CARD_WIDTH = 120;
const MAX_STDERR_LINES = 5;

const AUTH_ERROR_RE = /\b(auth(?:entication|orization)?|unauth(?:orized|enticated)?|login|sign[\s-]?in|api[\s_-]?key|401|403|token\s+expired|credentials?)\b/i;

function formatActionError(msg: string): string {
  if (AUTH_ERROR_RE.test(msg)) {
    return `${msg}\nsign in with the agent's own CLI, then retry`;
  }
  return msg;
}

function stripUnsafeKeepingTabs(text: string): string {
  // Preserve \t and \n while stripping ANSI/CSI/OSC/DCS/APC/PM/SOS and dangerous C0/C1 controls.
  const normalized = text.replace(/\r\n?/g, "\n");
  return normalized
    .replace(/\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b[P^_X][^\x1b\n]*(?:\x1b\\)?/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

function shortenDisplayPath(p: string): string {
  const clean = sanitizeTerminalText(p, { multiline: false });
  const home = os.homedir();
  if (clean === home) return "~";
  if (clean.startsWith(home + path.sep)) return `~${clean.slice(home.length)}`;
  return clean;
}

function defaultPermissionIndex(req: PermissionRequestEvent): number {
  const opts = req.options;
  if (opts.length === 0) return 0;
  const allowOnce = opts.findIndex((o) => o.kind === "allow_once");
  if (allowOnce !== -1) return allowOnce;
  const rejectOnce = opts.findIndex((o) => o.kind === "reject_once");
  if (rejectOnce !== -1) return rejectOnce;
  const anyReject = opts.findIndex((o) => o.kind.startsWith("reject"));
  if (anyReject !== -1) return anyReject;
  const nonAlways = opts.findIndex((o) => o.kind !== "allow_always");
  return nonAlways !== -1 ? nonAlways : 0;
}

function makeMarkdownTheme(getTheme: () => ThemeFns): MarkdownTheme {
  return {
    heading: (s) => getTheme().bold(getTheme().accent(s)),
    link: (s) => getTheme().accent(s),
    linkUrl: (s) => getTheme().dim(s),
    code: (s) => {
      const t = getTheme();
      return t.codeBg ? t.codeBg(s) : t.accent(s);
    },
    codeBlock: (s) => getTheme().text(s),
    codeBlockBorder: (s) => getTheme().border(s),
    quote: (s) => getTheme().muted(s),
    quoteBorder: (s) => getTheme().dim(s),
    hr: (s) => getTheme().dim(s),
    listBullet: (s) => getTheme().accent(s),
    bold: (s) => getTheme().bold(s),
    italic: (s) => getTheme().italic(s),
    strikethrough: (s) => getTheme().dim(s),
    underline: (s) => s,
    codeBlockIndent: "  ",
  };
}

function makeEditorTheme(getTheme: () => ThemeFns): EditorTheme {
  return {
    borderColor: (s) => getTheme().border(s),
    prompt: (s) => getTheme().accent(s),
    placeholder: (s) => getTheme().dim(s),
    selectList: {
      selectedPrefix: (s) => getTheme().accent(s),
      selectedText: (s) => getTheme().bold(getTheme().accent(s)),
      description: (s) => getTheme().muted(s),
      scrollInfo: (s) => getTheme().dim(s),
      noMatch: (s) => getTheme().dim(s),
    },
  };
}

function realpathBest(p: string): string {
  return typeof fs.realpathSync.native === "function"
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function normalizeForCase(p: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

function isPathInsideRoot(target: string, root: string): boolean {
  const normTarget = normalizeForCase(target);
  const normRoot = normalizeForCase(root);
  const withSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normTarget === normRoot || normTarget.startsWith(withSep);
}

function getConfigOptionValue(options: SessionConfigOption[], kind: "model" | "thinking"): string | undefined {
  for (const opt of options) {
    const id = opt.id.toLowerCase();
    const cat = ("category" in opt && typeof opt.category === "string" ? opt.category : "").toLowerCase();
    const matches =
      kind === "model"
        ? cat === "model" || id === "model" || id.includes("model")
        : cat === "thought_level" || id.includes("think") || id.includes("thought") || id.includes("effort");
    if (matches && "currentValue" in opt && opt.currentValue != null) {
      return String(opt.currentValue);
    }
  }
  return undefined;
}

function findConfigOption(options: SessionConfigOption[], kind: "model" | "thinking"): SessionConfigOption | undefined {
  for (const opt of options) {
    const id = opt.id.toLowerCase();
    const cat = ("category" in opt && typeof opt.category === "string" ? opt.category : "").toLowerCase();
    const matches =
      kind === "model"
        ? cat === "model" || id === "model" || id.includes("model")
        : cat === "thought_level" || id.includes("think") || id.includes("thought") || id.includes("effort");
    if (matches) return opt;
  }
  return undefined;
}

interface OptionChoiceMeta {
  value: string;
  name: string;
  description?: string;
  group?: string;
}

function optionChoicesWithMeta(opt: SessionConfigOption): OptionChoiceMeta[] {
  if (!("options" in opt) || !Array.isArray(opt.options)) return [];
  const out: OptionChoiceMeta[] = [];
  for (const entry of opt.options) {
    if ("value" in entry && typeof entry.value === "string") {
      out.push({
        value: entry.value,
        name: "name" in entry && typeof entry.name === "string" ? entry.name : entry.value,
        description:
          "description" in entry && typeof entry.description === "string"
            ? entry.description
            : undefined,
      });
    } else if ("options" in entry && Array.isArray(entry.options)) {
      const group = "name" in entry && typeof entry.name === "string" ? entry.name : undefined;
      for (const nested of entry.options) {
        if ("value" in nested && typeof nested.value === "string") {
          out.push({
            value: nested.value,
            name: "name" in nested && typeof nested.name === "string" ? nested.name : nested.value,
            description:
              "description" in nested && typeof nested.description === "string"
                ? nested.description
                : undefined,
            group,
          });
        }
      }
    }
  }
  return out;
}

function formatRelativeTime(value: string | null | undefined): string {
  if (!value) return "";
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatProtocolLabel(agent: ResolvedAgent | undefined): string {
  if (!agent) return "acp";
  switch (agent.protocol) {
    case "codex-app-server":
      return "native codex";
    case "claude-stream-json":
      return "native claude";
    case "openai-compat":
      return "openai-compat";
    default:
      return "acp";
  }
}

function agentGroupLabel(agent: ResolvedAgent): string {
  if (!agent.available) return "Unavailable";
  if (agent.protocol === "codex-app-server" || agent.protocol === "claude-stream-json") {
    return "Native";
  }
  if (agent.source === "provider") return "Providers";
  if (agent.source === "custom") return "Custom";
  if (agent.source === "local") return "Local";
  return "Registry";
}

const AGENT_GROUP_ORDER = ["Native", "Local", "Providers", "Custom", "Registry", "Unavailable"];

function renderBoxCard(
  title: string,
  rightMeta: string | undefined,
  bodyLines: string[],
  theme: ThemeFns,
  width: number,
): string[] {
  const safeWidth = Number.isFinite(width) ? Math.min(Math.floor(width), MAX_CARD_WIDTH) : 0;
  if (safeWidth <= 0) return [];
  if (safeWidth < 6) {
    return fitLines([title, ...bodyLines], safeWidth);
  }
  const inner = safeWidth - 2;
  const cleanTitle = sanitizeTerminalText(title, { multiline: false });
  const cleanMeta = rightMeta ? sanitizeTerminalText(rightMeta, { multiline: false }) : "";

  let top: string;
  if (cleanMeta && inner >= 8 + visibleWidth(cleanMeta)) {
    const metaTok = ` ${cleanMeta} `;
    const maxTitle = Math.max(1, inner - visibleWidth(metaTok) - 5);
    const titleTok = ` ${truncateToWidth(cleanTitle, maxTitle, "…")} `;
    const fill = Math.max(1, inner - 1 - visibleWidth(titleTok) - visibleWidth(metaTok) - 1);
    top =
      theme.border("╭─") +
      theme.bold(theme.text(titleTok)) +
      theme.border("─".repeat(fill)) +
      theme.dim(metaTok) +
      theme.border("─╮");
  } else {
    const maxTitle = Math.max(1, inner - 4);
    const titleTok = ` ${truncateToWidth(cleanTitle, maxTitle, "…")} `;
    const fill = Math.max(0, inner - 1 - visibleWidth(titleTok));
    top = theme.border("╭─") + theme.bold(theme.text(titleTok)) + theme.border("─".repeat(fill) + "╮");
  }

  const rows = bodyLines.flatMap((raw) => {
    const wrapped = wrapTextWithAnsi(raw, Math.max(1, inner - 2));
    return wrapped.map((chunk) => {
      const clamped = visibleWidth(chunk) > inner - 2 ? truncateToWidth(chunk, inner - 2, "…") : chunk;
      const pad = Math.max(0, inner - 2 - visibleWidth(clamped));
      return `${theme.border("│")} ${clamped}${" ".repeat(pad)} ${theme.border("│")}`;
    });
  });

  const bottom = theme.border(`╰${"─".repeat(inner)}╯`);
  return fitLines([top, ...rows, bottom], safeWidth);
}

function fitLines(lines: string[], width: number): string[] {
  if (width <= 0) return [];
  return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
}

function wrapLines(text: string, width: number): string[] {
  if (width <= 0) return [];
  return fitLines(wrapTextWithAnsi(text, width), width);
}

class ToolCallComponent implements Component {
  tool: ToolCallState;
  private getTheme: () => ThemeFns;
  private isExpanded: () => boolean;
  private cachedLines?: string[];
  private cacheKey?: {
    tool: ToolCallState;
    status: ToolCallState["status"];
    finishedAt?: number;
    width: number;
    theme: ThemeFns;
    expanded: boolean;
  };

  constructor(tool: ToolCallState, getTheme: () => ThemeFns, isExpanded: () => boolean) {
    this.tool = tool;
    this.getTheme = getTheme;
    this.isExpanded = isExpanded;
  }

  invalidate(): void {
    this.cachedLines = undefined;
    this.cacheKey = undefined;
  }

  render(width: number): string[] {
    const theme = this.getTheme();
    const expanded = this.isExpanded();
    const isFinished = this.tool.status !== "in_progress" && this.tool.status !== "pending";
    if (
      isFinished &&
      this.cachedLines &&
      this.cacheKey &&
      this.cacheKey.tool === this.tool &&
      this.cacheKey.status === this.tool.status &&
      this.cacheKey.finishedAt === this.tool.finishedAt &&
      this.cacheKey.width === width &&
      this.cacheKey.theme === theme &&
      this.cacheKey.expanded === expanded
    ) {
      return this.cachedLines;
    }
    const lines = renderToolLine(this.tool, theme, width, expanded);
    if (isFinished) {
      this.cachedLines = lines;
      this.cacheKey = {
        tool: this.tool,
        status: this.tool.status,
        finishedAt: this.tool.finishedAt,
        width,
        theme,
        expanded,
      };
    } else {
      this.cachedLines = undefined;
      this.cacheKey = undefined;
    }
    return lines;
  }
}

class ThoughtComponent implements Component {
  text = "";
  private startedAt?: number;
  private finishedAt?: number;
  private finished = false;
  private getTheme: () => ThemeFns;
  private isExpanded: () => boolean;

  constructor(getTheme: () => ThemeFns, isExpanded: () => boolean) {
    this.getTheme = getTheme;
    this.isExpanded = isExpanded;
  }

  append(chunk: string): void {
    if (this.startedAt === undefined && chunk.trim().length > 0) {
      this.startedAt = Date.now();
    }
    this.text += chunk;
  }

  finish(): void {
    if (!this.finished) {
      this.finished = true;
      this.finishedAt = Date.now();
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (width <= 0 || !this.text.trim()) return [];
    const theme = this.getTheme();
    const start = this.startedAt ?? Date.now();
    const elapsedMs = Math.max(0, (this.finishedAt ?? Date.now()) - start);
    const elapsed = formatDuration(elapsedMs);
    const elapsedSuffix = elapsedMs >= 100 ? ` · ${elapsed}` : "";
    if (!this.isExpanded()) {
      const line = this.finished
        ? theme.dim(`◇ Thought${elapsedSuffix}  (Ctrl+O)`)
        : theme.dim(`◌ Thinking… ${elapsed}`);
      return [visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line];
    }
    const header = this.finished
      ? theme.dim(`◇ Thought${elapsedSuffix}`)
      : theme.dim(`◌ Thinking… ${elapsed}`);
    const body = this.text.replace(/^\n+|\s+$/g, "");
    const proseWidth = Math.min(width, MAX_PROSE_WIDTH);
    const rail = theme.dim("│ ");
    const wrapped = wrapTextWithAnsi(theme.dim(body), Math.max(1, proseWidth - 2)).map(
      (l) => `${rail}${l}`,
    );
    return fitLines([header, ...wrapped], width);
  }
}

class PlainLinesComponent implements Component {
  private build: (width: number) => string[];

  constructor(build: (width: number) => string[]) {
    this.build = build;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return fitLines(this.build(width), width);
  }
}

class PileAutocompleteProvider implements AutocompleteProvider {
  private fileIndex: FileIndex;
  private getSession: () => SessionState;

  constructor(fileIndex: FileIndex, getSession: () => SessionState) {
    this.fileIndex = fileIndex;
    this.getSession = getSession;
  }

  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): AutocompleteSuggestions | null {
    const line = lines[cursorLine] ?? "";
    const before = line.slice(0, cursorCol);

    // Slash command completion at start of first line (only at end of token so /mo|del never corrupts)
    const after = line.slice(cursorCol);
    if (cursorLine === 0 && /^\/[^\s]*$/.test(before) && (after.length === 0 || /^\s/.test(after))) {
      const query = before.slice(1);
      const matches = matchSlashCommands(query, this.getSession().availableCommands);
      if (matches.length === 0) return null;
      const items: AutocompleteItem[] = matches.map((cmd) => ({
        value: `/${cmd.name}`,
        label: `/${cmd.name}`,
        description: cmd.hint ? `${cmd.description}  ${cmd.hint}` : cmd.description,
        requiresArg: commandRequiresArg(cmd),
      }));
      return { items, prefix: before };
    }

    // @ file fuzzy completion
    const atMatch = /(?:^|\s)(@(?:"([^"]*)|([^\s]*)))$/.exec(before);
    if (atMatch) {
      const token = atMatch[1];
      const query = atMatch[2] ?? atMatch[3] ?? "";
      const hits = this.fileIndex.search(query, 12);
      if (hits.length === 0) return null;
      const items: AutocompleteItem[] = hits.map((filePath) => ({
        value: /\s/.test(filePath) ? `@"${filePath}"` : `@${filePath}`,
        label: filePath,
      }));
      return { items, prefix: token };
    }

    return null;
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    const nextLines = [...lines];
    const line = nextLines[cursorLine] ?? "";
    const start = Math.max(0, cursorCol - prefix.length);
    const suffix = line.slice(cursorCol);
    const insertion = item.value.startsWith("/") ? `${item.value} ` : `${item.value} `;
    nextLines[cursorLine] = `${line.slice(0, start)}${insertion}${suffix}`;
    return {
      lines: nextLines,
      cursorLine,
      cursorCol: start + insertion.length,
    };
  }
}

export class PileApp {
  private client?: AgentDriver;
  private session: SessionState;
  private connectFn?: () => Promise<PileAppConnectResult>;
  private connecting = false;
  private connectFailed = false;
  private connectError?: string;
  private connectStartedAt?: number;
  private connectTimer?: ReturnType<typeof setInterval>;
  private connectGeneration = 0;
  private connectStarted = false;
  private queuedPrompts: Array<{
    text: string;
    resources?: Array<{ uri: string; text: string; mimeType?: string }>;
    echoed?: boolean;
  }> = [];
  private pendingOp: string | null = null;
  private recentStderr: string[] = [];
  private approvalReadyAt = 0;
  private readonly markdownTheme: MarkdownTheme;
  private compat: PileContext;
  private theme: ThemeFns;
  private fileIndex: FileIndex;
  private availableAgents: ResolvedAgent[];
  private onSwitchAgent?: (agent: ResolvedAgent) => Promise<PileAppConnectResult>;
  private onQuit?: () => void;

  private terminal: Terminal;
  private tui: TuiMainScreen;
  private transcript: Container;
  private header: PlainLinesComponent;
  private emptyHint: PlainLinesComponent;
  private statusContainer: Container;
  private permissionContainer: Container;
  private swarmContainer: Container;
  private dropdownContainer: Container;
  private editor: Editor;
  private footer: FooterBar;
  private loader: Loader;
  private tabTitle: TabTitleController;

  private sandboxEnabled: boolean;
  private swarm: SwarmManager;
  private swarmDriverFactory?: SwarmRunOptions["driverFactory"];
  private outputStream: NodeJS.WriteStream;
  private unsubscribeSwarm?: () => void;
  private swarmSpinnerTimer?: ReturnType<typeof setInterval>;
  private swarmSpinnerFrame = 0;

  private activeDropdown: DropdownPicker | null = null;
  private activeDropdownOnCancel?: () => void;
  private conversationLog: TranscriptEntry[] = [];
  private loggedToolIds = new Set<string>();
  private lastAssistantMessage = "";
  private currentTurnAssistantText = "";
  private activeShellAbort: AbortController | null = null;
  private historyLoaded = false;

  private unsubscribeClient?: () => void;
  private removeInputListener?: () => void;
  private stopped = false;
  private toolsExpanded = false;
  private transcriptEmpty = true;
  private activeThought: ThoughtComponent | null = null;
  private activeMarkdown: Markdown | null = null;
  private activeMarkdownText = "";
  private toolComponents = new Map<string, ToolCallComponent>();
  private permissionQueue: PermissionRequestEvent[] = [];
  private permissionIndex = 0;
  private lastCtrlCAt = 0;
  private turnToken = 0;
  private loadingSessionId: string | null = null;
  private replayBuffer: AcpEvent[] | null = null;
  private modeEventReceived = false;
  private busyStartedAt?: number;
  private systemPromptAppend: string;
  private needsPromptPrefix: boolean;
  private promptPrefixPending: boolean;
  private titleSpinnerTimer?: ReturnType<typeof setInterval>;
  private resolveDone?: () => void;

  constructor(opts: PileAppOptions) {
    if (!opts.connect && (!opts.client || !opts.session)) {
      throw new Error("PileApp requires either { client, session } or connect");
    }
    this.client = opts.client;
    this.connectFn = opts.connect;
    this.connecting = !opts.client && Boolean(opts.connect);
    const initialAgentId = opts.initialAgent?.id ?? "agent";
    const initialAgentName = opts.initialAgent?.name ?? initialAgentId;
    this.session = opts.session ?? {
      sessionId: CONNECTING_SESSION_ID,
      cwd: opts.compat.cwd,
      agentId: initialAgentId,
      agentName: initialAgentName,
      agentVersion: opts.initialAgent?.version,
      availableModes: [],
      configOptions: [],
      availableCommands: [],
      plan: [],
      tools: new Map(),
      busy: false,
    };
    this.compat = opts.compat;
    this.theme = opts.theme;
    this.markdownTheme = makeMarkdownTheme(() => this.theme);
    this.fileIndex = opts.fileIndex;
    this.availableAgents = opts.availableAgents;
    this.onSwitchAgent = opts.onSwitchAgent;
    this.onQuit = opts.onQuit;
    this.systemPromptAppend =
      opts.systemPromptAppend !== undefined
        ? opts.systemPromptAppend
        : opts.compat.systemPromptAppend;
    this.needsPromptPrefix = opts.needsPromptPrefix ?? false;
    this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);
    this.sandboxEnabled = opts.sandboxEnabled ?? true;
    this.swarm = opts.swarmManager ?? new SwarmManager();
    this.swarmDriverFactory = opts.swarmDriverFactory;
    this.outputStream = opts.outputStream ?? process.stdout;

    this.terminal = opts.terminal ?? new ProcessTerminal();
    this.tui = new TuiMainScreen(this.terminal);

    this.tabTitle = new TabTitleController(
      this.session.sessionId,
      sanitizeTerminalText(this.session.title ?? path.basename(this.session.cwd), {
        multiline: false,
      }),
    );

    this.header = new PlainLinesComponent((width) => this.renderHeader(width));
    this.emptyHint = new PlainLinesComponent((width) => this.renderEmptyHint(width));
    this.transcript = new Container();
    this.statusContainer = new Container();
    this.permissionContainer = new Container();
    this.swarmContainer = new Container();
    this.dropdownContainer = new Container();

    this.loader = new Loader(
      this.tui,
      (s) => this.theme.accent(s),
      (s) => this.theme.dim(s),
      "thinking…",
    );

    this.editor = new Editor(
      this.tui,
      () => makeEditorTheme(() => this.theme),
      {
        paddingX: 2,
        autocompleteMaxVisible: 6,
      },
    );
    this.editor.setAutocompleteProvider(
      new PileAutocompleteProvider(this.fileIndex, () => this.session),
    );
    this.editor.onSubmit = (text) => {
      void this.handleSubmit(text);
    };

    this.footer = new FooterBar({ ...this.buildFooterInfo(), dirty: false }, this.theme, () => {
      this.tui.requestRender();
    });

    this.tui.addChild(this.header);
    this.tui.addChild(this.emptyHint);
    this.tui.addChild(this.transcript);
    this.tui.addChild(this.statusContainer);
    this.tui.addChild(new PlainLinesComponent(() => [""]));
    this.tui.addChild(this.permissionContainer);
    this.tui.addChild(this.swarmContainer);
    this.tui.addChild(this.editor);
    this.tui.addChild(this.dropdownContainer);
    this.tui.addChild(this.footer);
    this.tui.setFocus(this.editor);

    this.swarmContainer.addChild(
      new PlainLinesComponent((width) => {
        const tasks = this.swarm.listTasks();
        if (tasks.length === 0) return [];
        const board = this.swarm.getBoard();
        return renderSwarmBar(tasks, this.theme, width, this.swarmSpinnerFrame, {
          swarmId: this.swarm.getActiveSwarmId(),
          boardCount: board?.getMessageCount(),
        });
      }),
    );

    this.unsubscribeSwarm = this.swarm.onUpdate(() => {
      if (this.stopped) return;
      if (this.swarm.hasRunning()) {
        this.startSwarmSpinner();
      } else {
        this.stopSwarmSpinner();
      }
      this.tui.requestRender();
    });

    this.permissionContainer.addChild(
      new PlainLinesComponent((width) => {
        const active = this.permissionQueue[0];
        if (!active) return [];
        return renderPermissionPrompt(
          active,
          this.permissionIndex,
          this.theme,
          width,
          this.permissionQueue.length,
        );
      }),
    );

    this.bindClientEvents();
    this.removeInputListener = this.tui.addInputListener((data) => this.handleGlobalInput(data));
  }

  private buildFooterInfo() {
    const elapsedMs = this.session.busy
      ? this.busyStartedAt != null
        ? Math.max(0, Date.now() - this.busyStartedAt)
        : undefined
      : this.connecting && this.connectStartedAt != null
        ? Math.max(0, Date.now() - this.connectStartedAt)
        : undefined;
    return {
      cwd: this.session.cwd,
      agentId: this.session.agentId,
      model: getConfigOptionValue(this.session.configOptions, "model"),
      thinking: getConfigOptionValue(this.session.configOptions, "thinking"),
      usedTokens: this.session.usage?.used,
      maxTokens: this.session.usage?.size,
      costAmount: this.session.usage?.costAmount,
      costCurrency: this.session.usage?.costCurrency,
      mode: this.session.currentModeId,
      busy: this.session.busy,
      busyStartedAt: this.session.busy ? this.busyStartedAt : undefined,
      connecting: this.connecting,
      statusText: this.connectFailed ? "offline" : undefined,
      elapsedMs,
    };
  }

  private renderEmptyHint(width: number): string[] {
    if (!this.transcriptEmpty || width <= 0) return [];
    const tiers = [
      "Ask anything · / commands · @ files · Ctrl+P palette · Ctrl+O details",
      "Ask anything · / commands · @ files · Ctrl+P",
      "Ask anything · /help",
    ];
    const picked = tiers.find((t) => visibleWidth(t) <= width) ?? tiers[tiers.length - 1];
    return [truncateToWidth(this.theme.dim(picked), width, "…")];
  }

  private addTranscriptChild(child: Component): void {
    this.transcriptEmpty = false;
    this.transcript.addChild(child);
  }

  private clearTranscriptView(): void {
    this.transcript.clear();
    this.transcriptEmpty = true;
  }

  private syncFooter(): void {
    this.footer.update(this.buildFooterInfo());
    this.tui.requestRender();
  }

  private renderHeader(width: number): string[] {
    const version = this.session.agentVersion
      ? ` v${sanitizeTerminalText(this.session.agentVersion, { multiline: false })}`
      : "";
    const agentName = sanitizeTerminalText(this.session.agentName, { multiline: false });
    const rawModel = getConfigOptionValue(this.session.configOptions, "model");
    const model = rawModel ? sanitizeTerminalText(rawModel, { multiline: false }) : undefined;
    const mode = this.session.currentModeId
      ? sanitizeTerminalText(this.session.currentModeId, { multiline: false })
      : undefined;
    const rawCwd = sanitizeTerminalText(this.session.cwd, { multiline: false });
    const home = os.homedir();
    const cwd =
      rawCwd === home
        ? "~"
        : rawCwd.startsWith(home + path.sep)
          ? `~${rawCwd.slice(home.length)}`
          : rawCwd;
    const skillsCount = this.compat.skills.length;
    const agentsCount = this.compat.agents.length;

    const brand = `${this.theme.accent("◆")} ${this.theme.bold(this.theme.accent("pile"))} ${this.theme.dim("·")} ${this.theme.text(agentName + version)}`;
    const cwdPart = this.theme.dim(cwd);
    const modelPart = model ? this.theme.muted(model) : undefined;
    const modePart = mode ? this.theme.dim(mode) : undefined;
    const skillsLabel =
      skillsCount > 0 ? `${skillsCount} skill${skillsCount === 1 ? "" : "s"}` : undefined;
    const agentsLabel =
      agentsCount > 0 ? `${agentsCount} agent${agentsCount === 1 ? "" : "s"}` : undefined;
    const countsText = [skillsLabel, agentsLabel].filter((p): p is string => Boolean(p)).join(" · ");
    const rightCounts = countsText ? this.theme.dim(countsText) : undefined;
    const sep = this.theme.dim(" · ");

    const leftCandidates: Array<Array<string | undefined>> = [
      [brand, modelPart, cwdPart, modePart],
      [brand, modelPart, cwdPart],
      [brand, cwdPart],
      [brand, modelPart],
      [brand],
    ];

    let summary = brand;
    if (rightCounts) {
      let matched = false;
      for (const parts of leftCandidates) {
        const left = parts.filter((p): p is string => Boolean(p)).join(sep);
        const gap = width - visibleWidth(left) - visibleWidth(rightCounts);
        if (gap >= 2) {
          summary = `${left}${" ".repeat(gap)}${rightCounts}`;
          matched = true;
          break;
        }
      }
      if (!matched) {
        for (const parts of [...leftCandidates, [brand]]) {
          const line = parts.filter((p): p is string => Boolean(p)).join(sep);
          if (visibleWidth(line) <= width) {
            summary = line;
            break;
          }
        }
      }
    } else {
      for (const parts of leftCandidates) {
        const line = parts.filter((p): p is string => Boolean(p)).join(sep);
        if (visibleWidth(line) <= width) {
          summary = line;
          break;
        }
      }
    }
    if (visibleWidth(summary) > width) {
      summary = truncateToWidth(summary, width, "…");
    }

    return [summary, ""];
  }

  private appendNotice(text: string, style: "dim" | "warning" | "error" | "success" = "dim"): void {
    const safe = sanitizeTerminalText(text, { multiline: true });
    if (!safe) return;
    this.conversationLog.push({ role: "note", text: safe });
    const marker =
      style === "error"
        ? "✗ "
        : style === "warning"
          ? "! "
          : style === "success"
            ? "✓ "
            : "· ";
    const styled = () => {
      const lines = safe.split("\n");
      return lines
        .map((line, i) => this.theme[style](`${i === 0 ? marker : "  "}${line}`))
        .join("\n");
    };
    this.addTranscriptChild(new PlainLinesComponent((width) => wrapLines(styled(), width)));
    this.tui.requestRender();
  }

  private appendUserMessage(text: string): void {
    const safe = sanitizeTerminalText(text, { multiline: true });
    if (!safe) return;
    this.conversationLog.push({ role: "user", text: safe });
    const needsLeadBlank = !this.transcriptEmpty;
    this.addTranscriptChild(
      new PlainLinesComponent((width) => {
        const bubbleWidth = Math.max(1, Math.min(width, MAX_PROSE_WIDTH));
        const hasBg = Boolean(this.theme.userBg && this.theme.userBg(" ") !== " ");
        const contentWidth = Math.max(1, bubbleWidth - (hasBg ? 4 : 2));
        const wrapped = wrapTextWithAnsi(safe, contentWidth);
        const body = wrapped.map((line, i) => {
          if (hasBg && this.theme.userBg) {
            const lead = i === 0 ? this.theme.accent(" ❯ ") : "   ";
            const rawLen = 3 + visibleWidth(line);
            const padRight = Math.max(1, bubbleWidth - rawLen);
            return this.theme.userBg(`${lead}${this.theme.bold(line)}${" ".repeat(padRight)}`);
          }
          const prefix = i === 0 ? this.theme.accent("❯ ") : "  ";
          return `${prefix}${this.theme.bold(line)}`;
        });
        const out = needsLeadBlank ? ["", ...body] : [...body];
        if (hasBg) out.push("");
        return out;
      }),
    );
    this.tui.requestRender();
  }

  private endCurrentAssistantBlocks(): void {
    if (this.activeMarkdown && this.activeMarkdownText.trim()) {
      this.conversationLog.push({ role: "assistant", text: this.activeMarkdownText });
      this.lastAssistantMessage = this.currentTurnAssistantText.trim() || this.activeMarkdownText.trim();
    }
    this.activeThought?.finish();
    this.activeThought = null;
    this.activeMarkdown = null;
    this.activeMarkdownText = "";
  }

  private startSwarmSpinner(): void {
    if (this.stopped || this.swarmSpinnerTimer !== undefined) return;
    this.swarmSpinnerTimer = setInterval(() => {
      if (this.stopped || !this.swarm.hasRunning()) {
        this.stopSwarmSpinner();
        return;
      }
      this.swarmSpinnerFrame = (this.swarmSpinnerFrame + 1) % 10;
      this.tui.requestRender();
    }, SWARM_SPINNER_MS);
    if (typeof this.swarmSpinnerTimer.unref === "function") {
      this.swarmSpinnerTimer.unref();
    }
  }

  private stopSwarmSpinner(): void {
    if (this.swarmSpinnerTimer !== undefined) {
      clearInterval(this.swarmSpinnerTimer);
      this.swarmSpinnerTimer = undefined;
    }
  }

  private resetConversationLog(): void {
    this.conversationLog = [];
    this.loggedToolIds.clear();
    this.lastAssistantMessage = "";
    this.currentTurnAssistantText = "";
  }

  private applyThemeObject(nextTheme: ThemeFns): void {
    this.theme = nextTheme;
    this.compat.themeName = nextTheme.name;
    this.footer.setTheme(nextTheme);
    this.tui.invalidate();
    this.tui.requestRender();
  }

  private openDropdown(
    options: Omit<DropdownOptions, "onCancel"> & { onCancel?: () => void },
  ): void {
    this.closeDropdown({ invokeCancel: true });
    (this.editor as { resetPaste?: () => void }).resetPaste?.();
    this.activeDropdownOnCancel = options.onCancel;
    const picker = new DropdownPicker(() => this.theme, {
      ...options,
      onSelect: (item) => {
        this.closeDropdown({ invokeCancel: false });
        options.onSelect(item);
      },
      onCancel: () => {
        this.closeDropdown({ invokeCancel: true });
      },
    });
    this.activeDropdown = picker;
    this.dropdownContainer.clear();
    this.dropdownContainer.addChild(picker);
    this.tui.requestRender();
  }

  private closeDropdown(opts: { invokeCancel: boolean } = { invokeCancel: false }): void {
    const onCancel = this.activeDropdownOnCancel;
    const hadDropdown = this.activeDropdown !== null;
    this.activeDropdown = null;
    this.activeDropdownOnCancel = undefined;
    this.dropdownContainer.clear();
    if (opts.invokeCancel && onCancel) {
      onCancel();
    }
    if (hadDropdown) {
      this.tui.requestRender();
    }
  }

  private startTitleSpinner(): void {
    if (this.stopped || this.titleSpinnerTimer !== undefined) return;
    this.titleSpinnerTimer = setInterval(() => {
      if (this.stopped || !this.session.busy || this.permissionQueue.length > 0) {
        this.stopTitleSpinner();
        return;
      }
      this.tabTitle.setState("busy");
      this.tabTitle.write();
    }, TITLE_SPINNER_MS);
    if (typeof this.titleSpinnerTimer.unref === "function") {
      this.titleSpinnerTimer.unref();
    }
  }

  private stopTitleSpinner(): void {
    if (this.titleSpinnerTimer !== undefined) {
      clearInterval(this.titleSpinnerTimer);
      this.titleSpinnerTimer = undefined;
    }
  }

  private beginPendingOp(label: string): boolean {
    if (this.pendingOp) {
      this.appendNotice(`already ${this.pendingOp} — please wait`, "warning");
      return false;
    }
    this.pendingOp = label;
    if (!this.activeShellAbort) {
      this.statusContainer.clear();
      this.loader.setMessage(label);
      this.loader.start();
      this.statusContainer.addChild(this.loader);
    }
    this.tui.requestRender();
    return true;
  }

  private endPendingOp(): void {
    this.pendingOp = null;
    if (!this.activeShellAbort) {
      if (this.session.busy) {
        this.loader.setMessage(
          this.permissionQueue.length > 0 ? "waiting for permission…" : "thinking…",
        );
        this.statusContainer.clear();
        this.loader.start();
        this.statusContainer.addChild(this.loader);
      } else {
        this.loader.stop();
        this.statusContainer.clear();
      }
    }
    this.tui.requestRender();
    if (
      !this.stopped &&
      !this.connecting &&
      !this.session.busy &&
      this.hasClient() &&
      this.queuedPrompts.length > 0
    ) {
      void this.flushQueuedPrompts(this.connectGeneration);
    }
  }

  private setBusy(busy: boolean, message?: string): void {
    this.session.busy = busy;
    this.busyStartedAt = busy ? Date.now() : undefined;
    this.editor.setPlaceholder(busy ? "Queue follow-up…" : undefined);
    if (busy) {
      if (!this.activeShellAbort && !this.pendingOp) {
        const label =
          message ?? (this.permissionQueue.length > 0 ? "waiting for permission…" : "thinking…");
        this.statusContainer.clear();
        this.loader.setMessage(label);
        this.loader.start();
        this.statusContainer.addChild(this.loader);
      }
      if (this.permissionQueue.length > 0) {
        this.stopTitleSpinner();
        this.tabTitle.setState("blocked");
      } else {
        this.tabTitle.setState("busy");
        this.startTitleSpinner();
      }
    } else {
      this.stopTitleSpinner();
      if (!this.activeShellAbort && !this.pendingOp) {
        this.loader.stop();
        this.statusContainer.clear();
      }
      this.tabTitle.setState(this.permissionQueue.length > 0 ? "blocked" : "idle");
    }
    this.tabTitle.write();
    this.syncFooter();
  }

  private matchesActiveSession(sessionId: string): boolean {
    if (this.loadingSessionId !== null) {
      return sessionId === this.loadingSessionId;
    }
    return sessionId === this.session.sessionId;
  }

  private hasClient(): boolean {
    return this.client !== undefined;
  }

  private ensureConnectedForAction(): AgentDriver | undefined {
    if (this.connecting) {
      this.appendNotice(`still connecting to ${this.session.agentName}…`, "dim");
      return undefined;
    }
    if (!this.client) {
      this.appendNotice("not connected to an agent — run /agent to switch or /quit to exit", "warning");
      return undefined;
    }
    return this.client;
  }

  private startConnectTimer(): void {
    this.connectStartedAt = Date.now();
    this.tabTitle.setState("busy");
    this.tabTitle.write();
    this.syncFooter();
    if (this.stopped || this.connectTimer !== undefined) return;
    this.connectTimer = setInterval(() => {
      if (this.stopped || !this.connecting) {
        this.stopConnectTimer();
        return;
      }
      this.tabTitle.setState("busy");
      this.tabTitle.write();
      this.syncFooter();
    }, CONNECT_TICK_MS);
    if (typeof this.connectTimer.unref === "function") {
      this.connectTimer.unref();
    }
  }

  private stopConnectTimer(): void {
    if (this.connectTimer !== undefined) {
      clearInterval(this.connectTimer);
      this.connectTimer = undefined;
    }
  }

  private async runInitialConnect(): Promise<void> {
    const connectFn = this.connectFn;
    if (!connectFn || this.stopped) return;
    const myGen = ++this.connectGeneration;
    try {
      const result = await connectFn();
      if (this.stopped || myGen !== this.connectGeneration) {
        await result.client.close().catch(() => {});
        return;
      }
      this.stopConnectTimer();
      this.connecting = false;
      this.connectFailed = false;
      this.connectError = undefined;
      this.recentStderr = [];
      this.client = result.client;
      this.session = result.session;
      this.needsPromptPrefix = result.needsPromptPrefix ?? !result.client.supportsSystemPrompt();
      this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);
      if (result.replayEvents !== undefined) {
        this.loadingSessionId = result.session.sessionId;
        try {
          for (const ev of result.replayEvents) {
            this.handleAcpEvent(ev);
          }
          this.endCurrentAssistantBlocks();
        } finally {
          this.loadingSessionId = null;
        }
        const hasHistory = result.replayEvents.some(
          (e) =>
            e.type === "user_chunk" ||
            e.type === "agent_chunk" ||
            e.type === "thought_chunk" ||
            e.type === "tool_call",
        );
        if (!hasHistory) {
          this.appendNotice(
            `resumed session ${result.session.sessionId} (earlier messages aren't shown; the agent keeps them)`,
            "success",
          );
        } else {
          this.appendNotice(`resumed session ${result.session.sessionId}`, "success");
        }
      }
      this.bindClientEvents();
      this.tabTitle = new TabTitleController(
        this.session.sessionId,
        sanitizeTerminalText(this.session.title ?? path.basename(this.session.cwd), {
          multiline: false,
        }),
      );
      this.tabTitle.setState("idle");
      this.tabTitle.write();
      this.syncFooter();
      if (this.queuedPrompts.length > 0) {
        void this.flushQueuedPrompts(myGen);
      }
    } catch (err) {
      if (this.stopped || myGen !== this.connectGeneration) {
        return;
      }
      this.stopConnectTimer();
      this.connecting = false;
      this.connectFailed = true;
      const msg = err instanceof Error ? err.message : String(err);
      this.connectError = msg;
      this.tabTitle.setState("idle");
      this.tabTitle.write();
      if (this.queuedPrompts.length > 0) {
        const dropped = this.queuedPrompts.length;
        this.queuedPrompts = [];
        this.appendNotice(
          `dropped ${dropped} queued prompt${dropped === 1 ? "" : "s"} because connection failed`,
          "warning",
        );
      }
      this.appendNotice(
        `failed to connect to ${this.session.agentName}: ${formatActionError(msg)}\nrun /agent to switch or /quit to exit`,
        "error",
      );
      this.syncFooter();
    }
  }

  private async flushQueuedPrompts(expectedGen: number): Promise<void> {
    while (
      this.queuedPrompts.length > 0 &&
      !this.stopped &&
      !this.connecting &&
      !this.pendingOp &&
      this.hasClient() &&
      this.connectGeneration === expectedGen
    ) {
      if (this.session.busy) break;
      const next = this.queuedPrompts.shift()!;
      if (!next.echoed) {
        this.currentTurnAssistantText = "";
        this.appendUserMessage(next.text);
        this.endCurrentAssistantBlocks();
      }
      await this.runPrompt(next.text, next.resources);
    }
  }

  private bindClientEvents(): void {
    if (this.unsubscribeClient) {
      this.unsubscribeClient();
      this.unsubscribeClient = undefined;
    }
    if (!this.client) return;
    this.unsubscribeClient = this.client.onEvent((ev) => this.handleAcpEvent(ev));
  }

  private handleAcpEvent(ev: AcpEvent): void {
    if (this.stopped) return;

    // While /resume is awaiting loadSession(), buffer target-session replay events
    // so a failed loadSession() leaves the previous transcript completely untouched.
    if (this.replayBuffer !== null) {
      if (
        ev.type === "agent_chunk" ||
        ev.type === "thought_chunk" ||
        ev.type === "user_chunk" ||
        ev.type === "tool_call" ||
        ev.type === "usage" ||
        ev.type === "mode" ||
        ev.type === "config_options" ||
        ev.type === "commands" ||
        ev.type === "session_info" ||
        ev.type === "notice"
      ) {
        if (this.matchesActiveSession(ev.sessionId)) {
          this.replayBuffer.push(ev);
        }
        return;
      }
    }

    switch (ev.type) {
      case "agent_chunk": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        const safe = sanitizeTerminalText(ev.text, { multiline: true });
        if (!safe) return;
        const tabSafe = stripUnsafeKeepingTabs(ev.text);
        this.currentTurnAssistantText += tabSafe;
        this.lastAssistantMessage = this.currentTurnAssistantText.trim();
        this.activeThought?.finish();
        this.activeThought = null;
        if (!this.activeMarkdown) {
          this.activeMarkdownText = safe;
          this.activeMarkdown = new Markdown(
            this.activeMarkdownText,
            0,
            0,
            this.markdownTheme,
          );
          this.addTranscriptChild(this.activeMarkdown);
        } else {
          this.activeMarkdownText += safe;
          this.activeMarkdown.setText(this.activeMarkdownText);
        }
        this.tui.requestRender();
        break;
      }

      case "thought_chunk": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        const safe = sanitizeTerminalText(ev.text, { multiline: true });
        if (!safe) return;
        if (!this.activeThought) {
          this.activeThought = new ThoughtComponent(
            () => this.theme,
            () => this.toolsExpanded,
          );
          this.addTranscriptChild(this.activeThought);
        }
        this.activeThought.append(safe);
        this.tui.requestRender();
        break;
      }

      case "user_chunk": {
        // Only render user_chunk during session history replay (/resume) so live turns aren't doubled.
        if (this.loadingSessionId === null || ev.sessionId !== this.loadingSessionId) return;
        this.endCurrentAssistantBlocks();
        this.appendUserMessage(ev.text);
        break;
      }

      case "tool_call": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        if (ev.sessionId === this.session.sessionId) {
          this.session.tools.set(ev.tool.toolCallId, ev.tool);
        }
        if (
          (ev.tool.status === "completed" || ev.tool.status === "failed") &&
          !this.loggedToolIds.has(ev.tool.toolCallId)
        ) {
          this.loggedToolIds.add(ev.tool.toolCallId);
          const safeTitle = sanitizeTerminalText(ev.tool.title || ev.tool.name || "tool", {
            multiline: false,
          });
          this.conversationLog.push({
            role: "tool",
            text: `${ev.tool.status}: ${safeTitle}`,
          });
        }
        const existing = this.toolComponents.get(ev.tool.toolCallId);
        if (existing) {
          existing.tool = ev.tool;
        } else {
          this.endCurrentAssistantBlocks();
          const comp = new ToolCallComponent(
            ev.tool,
            () => this.theme,
            () => this.toolsExpanded,
          );
          this.toolComponents.set(ev.tool.toolCallId, comp);
          this.addTranscriptChild(comp);
        }
        this.tui.requestRender();
        break;
      }

      case "usage": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        this.session.usage = ev.usage;
        this.syncFooter();
        break;
      }

      case "mode": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        this.modeEventReceived = true;
        this.session.currentModeId = ev.modeId;
        this.syncFooter();
        break;
      }

      case "config_options": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        this.session.configOptions = ev.options;
        this.syncFooter();
        break;
      }

      case "commands": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        this.session.availableCommands = ev.commands;
        break;
      }

      case "session_info": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        if (ev.title) {
          const safeTitle = sanitizeTerminalText(ev.title, { multiline: false });
          if (safeTitle) {
            this.session.title = safeTitle;
            this.tabTitle.setName(safeTitle);
            this.tabTitle.write();
          }
        }
        break;
      }

      case "notice": {
        if (!this.matchesActiveSession(ev.sessionId)) return;
        const style =
          ev.severity === "error" ? "error" : ev.severity === "warning" ? "warning" : "dim";
        const safeTitle = sanitizeTerminalText(ev.title, { multiline: false });
        const safeDesc = ev.description
          ? sanitizeTerminalText(ev.description, { multiline: true })
          : "";
        const msg = safeDesc ? `${safeTitle}: ${safeDesc}` : safeTitle;
        this.appendNotice(msg, style);
        break;
      }

      case "permission_request": {
        if (ev.request.sessionId !== this.session.sessionId) {
          ev.request.resolve(null);
          return;
        }
        this.permissionQueue.push(ev.request);
        if (this.permissionQueue.length === 1) {
          this.permissionIndex = defaultPermissionIndex(ev.request);
          this.approvalReadyAt = Date.now() + APPROVAL_GRACE_MS;
          // Prevent any in-progress bracketed paste in Editor from wedging when modal steals focus.
          (this.editor as { resetPaste?: () => void }).resetPaste?.();
          if (this.session.busy && !this.activeShellAbort && !this.pendingOp) {
            this.loader.setMessage("waiting for permission…");
          }
        }
        this.stopTitleSpinner();
        this.tabTitle.setState("blocked");
        this.tabTitle.write();
        this.tui.requestRender();
        break;
      }

      case "stderr": {
        const line = sanitizeTerminalText(ev.line, { multiline: false }).trim();
        if (line) {
          this.recentStderr.push(line);
          if (this.recentStderr.length > MAX_STDERR_LINES) {
            this.recentStderr.splice(0, this.recentStderr.length - MAX_STDERR_LINES);
          }
        }
        break;
      }

      case "error": {
        this.appendNotice(`error: ${formatActionError(ev.error.message)}`, "error");
        break;
      }

      case "exit": {
        if (!this.stopped) {
          const detail = ev.signal ? `signal ${ev.signal}` : `code ${ev.code ?? 0}`;
          this.client = undefined;
          this.connectFailed = true;
          this.connectError = `agent exited (${detail})`;
          this.unsubscribeClient?.();
          this.unsubscribeClient = undefined;
          const now = Date.now();
          for (const tool of this.session.tools.values()) {
            if (tool.status === "in_progress") {
              tool.status = "cancelled" as ToolCallState["status"];
              tool.finishedAt = now;
              this.toolComponents.get(tool.toolCallId)?.invalidate();
            }
          }
          this.endCurrentAssistantBlocks();
          this.drainPermissionQueue("agent exited");
          const stderrLines =
            this.recentStderr.length > 0 ? `\n${this.recentStderr.join("\n")}` : "";
          this.appendNotice(
            `agent exited (${detail})${stderrLines}\nrun /agent to reconnect or /quit`,
            "warning",
          );
          this.setBusy(false);
        }
        break;
      }

      default:
        break;
    }
  }

  private drainPermissionQueue(reason?: string): void {
    if (this.permissionQueue.length === 0) return;
    const pending = this.permissionQueue.splice(0, this.permissionQueue.length);
    this.permissionIndex = 0;
    this.approvalReadyAt = 0;
    for (const req of pending) {
      req.resolve(null);
    }
    if (this.session.busy && !this.activeShellAbort && !this.pendingOp) {
      this.loader.setMessage("thinking…");
    }
    if (reason) {
      this.appendNotice(
        `cancelled ${pending.length} pending permission request${pending.length === 1 ? "" : "s"} (${reason})`,
        "warning",
      );
    }
  }

  private resolvePermission(optionId: string | null): void {
    const req = this.permissionQueue.shift();
    if (!req) return;
    if (this.permissionQueue.length > 0) {
      this.permissionIndex = defaultPermissionIndex(this.permissionQueue[0]);
      this.approvalReadyAt = Date.now() + APPROVAL_GRACE_MS;
      this.stopTitleSpinner();
      this.tabTitle.setState("blocked");
      if (this.session.busy && !this.activeShellAbort && !this.pendingOp) {
        this.loader.setMessage("waiting for permission…");
      }
    } else if (this.session.busy) {
      this.permissionIndex = 0;
      this.approvalReadyAt = 0;
      this.tabTitle.setState("busy");
      if (!this.activeShellAbort && !this.pendingOp) {
        this.loader.setMessage("thinking…");
      }
      this.startTitleSpinner();
    } else {
      this.permissionIndex = 0;
      this.approvalReadyAt = 0;
      this.stopTitleSpinner();
      this.tabTitle.setState("idle");
    }
    this.tabTitle.write();
    req.resolve(optionId);
    const chosen = optionId ? req.options.find((o) => o.optionId === optionId)?.name : "cancelled";
    this.appendNotice(`permission: ${chosen ?? "cancelled"}`, optionId ? "dim" : "warning");
    this.tui.requestRender();
  }

  private matchesExpandKey(data: string): boolean {
    if (matchesKey(data, Key.ctrl("o"))) return true;
    const mapped = this.compat.keybindings?.["app.tools.expand"];
    if (!mapped || mapped.length === 0) return false;
    return mapped.some((k) => {
      try {
        return matchesKey(data, k as Parameters<typeof matchesKey>[1]);
      } catch {
        return false;
      }
    });
  }

  private handleGlobalInput(data: string): { consume?: boolean } | undefined {
    // 1. Permission modal captures all keyboard input when active.
    const activePermission = this.permissionQueue[0];
    if (activePermission) {
      const opts = activePermission.options;
      const inGrace = Date.now() < this.approvalReadyAt;
      if (matchesKey(data, Key.up) || data === "k") {
        this.permissionIndex = (this.permissionIndex - 1 + opts.length) % Math.max(1, opts.length);
        this.tui.requestRender();
        return { consume: true };
      }
      if (matchesKey(data, Key.down) || data === "j") {
        this.permissionIndex = (this.permissionIndex + 1) % Math.max(1, opts.length);
        this.tui.requestRender();
        return { consume: true };
      }
      if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
        if (!inGrace) {
          this.resolvePermission(opts[this.permissionIndex]?.optionId ?? null);
        }
        return { consume: true };
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        this.resolvePermission(null);
        return { consume: true };
      }
      if (/^[1-9]$/.test(data)) {
        if (!inGrace) {
          const idx = Number(data) - 1;
          if (idx < opts.length) {
            this.resolvePermission(opts[idx].optionId);
          }
        }
        return { consume: true };
      }
      const lower = data.toLowerCase();
      if (lower === "y") {
        if (!inGrace) {
          const opt = opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind.startsWith("allow"));
          this.resolvePermission(opt?.optionId ?? opts[0]?.optionId ?? null);
        }
        return { consume: true };
      }
      if (lower === "a") {
        if (!inGrace) {
          const opt = opts.find((o) => o.kind === "allow_always") ?? opts.find((o) => o.kind.startsWith("allow"));
          this.resolvePermission(opt?.optionId ?? null);
        }
        return { consume: true };
      }
      if (lower === "n") {
        const opt = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => o.kind.startsWith("reject"));
        this.resolvePermission(opt?.optionId ?? null);
        return { consume: true };
      }
      return { consume: true };
    }

    // 2. Active dropdown picker captures all keyboard input until dismissed/selected.
    if (this.activeDropdown) {
      this.activeDropdown.handleInput(data);
      this.tui.requestRender();
      return { consume: true };
    }

    // 3. Ctrl+O (or configured app.tools.expand) toggles expand/collapse of tool details and thoughts.
    if (this.matchesExpandKey(data)) {
      this.setExpanded(!this.toolsExpanded);
      return { consume: true };
    }

    // 4. Ctrl+P opens the Command Palette dropdown.
    if (matchesKey(data, Key.ctrl("p"))) {
      this.openCommandPalette();
      return { consume: true };
    }

    // 5. Ctrl+M opens the Model picker dropdown (guard against legacy Enter '\r' aliasing ctrl+m).
    if (data !== "\r" && matchesKey(data, Key.ctrl("m"))) {
      this.openModelDropdown();
      return { consume: true };
    }

    // 6. Shift+Tab cycles session mode.
    if (matchesKey(data, Key.shift("tab"))) {
      void this.cycleMode();
      return { consume: true };
    }

    // 6b. Alt+S opens the live swarm message board (also Alt+Shift+S for Caps Lock in legacy terminals).
    if (matchesKey(data, Key.alt("s")) || matchesKey(data, "alt+shift+s")) {
      this.openBoardView("");
      return { consume: true };
    }

    // 7. Ctrl+C aborts active shell command, exits while connecting, cancels active turn or subagents, clears draft, or quits on double-press.
    if (matchesKey(data, Key.ctrl("c"))) {
      if (this.activeShellAbort) {
        this.activeShellAbort.abort();
        this.appendNotice("cancelling shell command…", "warning");
        return { consume: true };
      }
      if (this.connecting) {
        void this.stop();
        return { consume: true };
      }
      const now = Date.now();
      if (this.session.busy && this.client) {
        if (now - this.lastCtrlCAt > DOUBLE_CTRL_C_MS) {
          this.lastCtrlCAt = now;
          if (!this.activeShellAbort && !this.pendingOp) {
            this.loader.setMessage("cancelling…");
          }
          void this.client.cancel(this.session.sessionId).catch(() => {});
          this.appendNotice("cancelling turn… (Ctrl+C again to quit)", "warning");
          return { consume: true };
        }
        void this.stop();
        return { consume: true };
      }
      if (this.swarm.hasLive() && now - this.lastCtrlCAt > DOUBLE_CTRL_C_MS) {
        this.lastCtrlCAt = now;
        void this.swarm.cancelAll().catch(() => {});
        this.appendNotice("stopped swarm workers — press Ctrl+C again to quit", "warning");
        return { consume: true };
      }
      if (this.editor.getText().length > 0) {
        this.editor.setText("");
        this.lastCtrlCAt = 0;
        this.appendNotice("draft cleared (press Ctrl+C again to quit)", "dim");
        return { consume: true };
      }
      if (now - this.lastCtrlCAt > DOUBLE_CTRL_C_MS) {
        this.lastCtrlCAt = now;
        this.appendNotice("press Ctrl+C again to quit", "dim");
        return { consume: true };
      }
      void this.stop();
      return { consume: true };
    }

    return undefined;
  }

  private setExpanded(expanded: boolean): void {
    this.toolsExpanded = expanded;
    this.tui.invalidate();
    this.tui.requestRender();
  }

  private resolveAttachedResources(text: string): Array<{ uri: string; text: string; mimeType?: string }> {
    const resources: Array<{ uri: string; text: string; mimeType?: string }> = [];
    const seen = new Set<string>();
    const cwdResolved = path.resolve(this.session.cwd);
    let cwdReal = cwdResolved;
    try {
      cwdReal = realpathBest(cwdResolved);
    } catch {
      // Fall back to resolved path if cwd itself cannot be realpath'd.
    }

    const matches = text.matchAll(/(?:^|\s)@(?:"([^"]+)"|(\S+))/g);

    for (const m of matches) {
      const rel = m[1] ?? m[2];
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);

      const abs = path.resolve(cwdResolved, rel);
      if (!isPathInsideRoot(abs, cwdResolved)) {
        this.appendNotice(`skipped @${rel}: path is outside workspace`, "warning");
        continue;
      }

      if (isPathDeniedRead(abs)) {
        this.appendNotice(`skipped @${rel}: access denied for sensitive path`, "warning");
        continue;
      }

      let realTarget: string;
      try {
        realTarget = realpathBest(abs);
      } catch {
        // Distinguish dangling symlinks (warn) from plain non-file @tokens (ignore).
        try {
          if (fs.lstatSync(abs).isSymbolicLink()) {
            this.appendNotice(`skipped @${rel}: broken or unresolvable symlink`, "warning");
          }
        } catch {
          // Non-existent token such as @username; ignore silently.
        }
        continue;
      }

      if (!isPathInsideRoot(realTarget, cwdReal)) {
        this.appendNotice(`skipped @${rel}: symlink escapes workspace`, "warning");
        continue;
      }

      if (isPathDeniedRead(realTarget)) {
        this.appendNotice(`skipped @${rel}: access denied for sensitive path`, "warning");
        continue;
      }

      try {
        const stat = fs.statSync(realTarget);
        if (!stat.isFile()) {
          this.appendNotice(`skipped @${rel}: not a regular file`, "warning");
          continue;
        }
        if (stat.size > MAX_ATTACH_BYTES) {
          this.appendNotice(
            `skipped @${rel}: exceeds ${Math.round(MAX_ATTACH_BYTES / 1024)} KB attachment limit`,
            "warning",
          );
          continue;
        }
        const buf = fs.readFileSync(realTarget);
        if (buf.length > MAX_ATTACH_BYTES) {
          this.appendNotice(
            `skipped @${rel}: exceeds ${Math.round(MAX_ATTACH_BYTES / 1024)} KB attachment limit`,
            "warning",
          );
          continue;
        }
        const sample = buf.subarray(0, Math.min(buf.length, BINARY_SNIFF_BYTES));
        if (sample.includes(0)) {
          this.appendNotice(`skipped @${rel}: binary file not attached`, "warning");
          continue;
        }
        resources.push({ uri: pathToFileURL(realTarget).href, text: buf.toString("utf8") });
      } catch {
        this.appendNotice(`skipped @${rel}: failed to read file`, "warning");
      }
    }
    return resources;
  }

  private async handleSubmit(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (!text) return;

    this.editor.addToHistory(text);
    try {
      appendPromptHistory(text, this.compat.pileHome);
    } catch {
      // Ignore history write failures so prompts still submit on read-only paths.
    }

    if (text.startsWith("!")) {
      const shellCmd = text.slice(1).trim();
      if (!shellCmd) {
        this.appendNotice("usage: !<command>", "warning");
        return;
      }
      await this.runShellEscape(shellCmd);
      return;
    }

    const cmd = parseSlashCommand(text);
    if (cmd) {
      const handled = await this.handleSlashCommand(cmd.name, cmd.args, text);
      if (handled) return;
    }

    if (this.pendingOp) {
      this.appendNotice(`currently ${this.pendingOp} — please wait`, "warning");
      return;
    }

    if (this.session.busy) {
      const resources = this.resolveAttachedResources(text);
      const attached = resources.length > 0 ? resources : undefined;
      this.queuedPrompts.push({ text, resources: attached, echoed: false });
      this.appendNotice(
        `queued (${this.queuedPrompts.length} pending — will send when current turn finishes)`,
        "dim",
      );
      return;
    }

    if (!this.connecting && this.hasClient() && this.queuedPrompts.length > 0) {
      const resources = this.resolveAttachedResources(text);
      const attached = resources.length > 0 ? resources : undefined;
      this.queuedPrompts.push({ text, resources: attached, echoed: false });
      await this.flushQueuedPrompts(this.connectGeneration);
      return;
    }

    this.currentTurnAssistantText = "";
    this.appendUserMessage(text);
    this.endCurrentAssistantBlocks();
    const resources = this.resolveAttachedResources(text);
    const attached = resources.length > 0 ? resources : undefined;
    if (this.connecting) {
      this.queuedPrompts.push({ text, resources: attached, echoed: true });
      this.appendNotice(`queued — connecting to ${this.session.agentName}…`, "dim");
      return;
    }
    if (!this.hasClient()) {
      this.appendNotice("not connected to an agent — run /agent to switch or /quit to exit", "warning");
      return;
    }
    await this.runPrompt(text, attached);
  }

  private async runPrompt(
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    const myToken = ++this.turnToken;
    const mySessionId = this.session.sessionId;
    const startedAt = Date.now();
    let wireText = text;
    const parsedSlash = parseSlashCommand(text);
    const isAgentSlashCommand = Boolean(
      parsedSlash &&
        this.session.availableCommands.some(
          (c) => c.name.replace(/^\/+/, "").toLowerCase() === parsedSlash.name,
        ),
    );
    if (this.promptPrefixPending && this.systemPromptAppend && !isAgentSlashCommand) {
      wireText = `${this.systemPromptAppend}\n\n---\n\n${text}`;
      this.promptPrefixPending = false;
    }

    let promptSucceeded = false;
    let stopReason: string | undefined;
    this.setBusy(true, "thinking…");
    try {
      const res = await client.prompt(mySessionId, wireText, resources);
      stopReason = res?.stopReason;
      promptSucceeded = true;
    } catch (err) {
      if (myToken === this.turnToken && !this.stopped) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendNotice(`prompt failed: ${formatActionError(msg)}`, "error");
      }
    } finally {
      if (myToken === this.turnToken && !this.stopped) {
        const elapsed = Date.now() - startedAt;
        this.endCurrentAssistantBlocks();
        this.setBusy(false);

        if (elapsed >= 60_000) {
          notifyTurnComplete({
            emoji: sessionEmoji(this.session.sessionId),
            sessionName: this.session.title ?? path.basename(this.session.cwd),
            elapsedMs: elapsed,
          });
        }
        if (
          promptSucceeded &&
          stopReason !== "cancelled" &&
          stopReason !== "error" &&
          elapsed >= 1000
        ) {
          this.appendNotice(`done in ${formatDuration(elapsed)}`, "dim");
        }
        void this.fileIndex.refresh().catch(() => {});
        if (this.queuedPrompts.length > 0) {
          if (stopReason === "cancelled") {
            const dropped = this.queuedPrompts.length;
            this.queuedPrompts = [];
            this.appendNotice(
              `cleared ${dropped} queued prompt${dropped === 1 ? "" : "s"} after cancel`,
              "dim",
            );
          } else if (promptSucceeded && stopReason !== "error") {
            void this.flushQueuedPrompts(this.connectGeneration);
          } else {
            this.appendNotice(
              `${this.queuedPrompts.length} queued prompt${this.queuedPrompts.length === 1 ? "" : "s"} paused after error`,
              "dim",
            );
          }
        }
      }
    }
  }

  private async applyConfigOption(
    configId: string,
    value: string | boolean,
    label?: string,
  ): Promise<void> {
    const client = this.ensureConnectedForAction();
    if (!client) return;
    const prevEffort =
      label === "model" ? getConfigOptionValue(this.session.configOptions, "thinking") : undefined;
    try {
      const updated = await client.setConfigOption(this.session.sessionId, configId, value);
      this.session.configOptions = updated;
      this.syncFooter();
      const nextEffort =
        label === "model" ? getConfigOptionValue(updated, "thinking") : undefined;
      const effortNote =
        label === "model" && prevEffort !== nextEffort
          ? ` (effort adjusted: ${prevEffort ?? "none"} → ${nextEffort ?? "none"})`
          : "";
      this.appendNotice(
        label
          ? `${label} set to ${String(value)}${effortNote}`
          : `${configId} = ${String(value)}`,
        "success",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendNotice(
        label ? `failed to set ${label}: ${msg}` : `config failed: ${msg}`,
        "error",
      );
    }
  }

  private async applyMode(modeId: string): Promise<void> {
    const client = this.ensureConnectedForAction();
    if (!client) return;
    try {
      this.modeEventReceived = false;
      await client.setMode(this.session.sessionId, modeId);
      if (!this.modeEventReceived) {
        this.session.currentModeId = modeId;
      }
      this.syncFooter();
      this.appendNotice(`mode set to ${this.session.currentModeId ?? modeId}`, "success");
    } catch (err) {
      this.appendNotice(
        `failed to set mode: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  }

  private async cycleMode(): Promise<void> {
    if (!this.ensureConnectedForAction()) return;
    const modes = this.session.availableModes;
    if (modes.length === 0) {
      this.appendNotice(`mode: ${this.session.currentModeId ?? "default"}`, "dim");
      return;
    }
    if (modes.length === 1) {
      this.openModeDropdown();
      return;
    }
    const idx = modes.findIndex((m) => m.id === this.session.currentModeId);
    const next = modes[(idx + 1) % modes.length];
    await this.applyMode(next.id);
  }

  private async switchToAgent(target: ResolvedAgent): Promise<void> {
    if (!this.onSwitchAgent) {
      this.appendNotice("agent switching is not configured", "warning");
      return;
    }
    if (!target.available) {
      this.appendNotice(`agent unavailable: ${target.launchHint}`, "error");
      return;
    }
    if (this.client && target.id === this.session.agentId) {
      this.appendNotice(`already using ${target.name}`, "dim");
      return;
    }
    if (!this.beginPendingOp(`switching to ${target.name}…`)) return;
    this.appendNotice(`switching to ${target.name}…`, "dim");
    try {
      const next = await this.onSwitchAgent(target);
      const prevClient = this.client;
      const prevSessionId = this.session.sessionId;
      const wasBusy = this.session.busy;

      this.connectGeneration++;
      this.stopConnectTimer();
      this.connecting = false;
      this.connectFailed = false;
      this.connectError = undefined;
      this.recentStderr = [];
      if (this.queuedPrompts.length > 0) {
        const dropped = this.queuedPrompts.length;
        this.queuedPrompts = [];
        this.appendNotice(
          `cleared ${dropped} queued prompt${dropped === 1 ? "" : "s"} after switching agent`,
          "dim",
        );
      }
      this.turnToken++;
      if (prevClient && prevClient !== next.client) {
        if (wasBusy) {
          await prevClient.cancel(prevSessionId).catch(() => {});
        }
        this.drainPermissionQueue("switched agent");
        this.unsubscribeClient?.();
        await prevClient.close().catch(() => {});
      } else {
        this.drainPermissionQueue("switched agent");
        this.unsubscribeClient?.();
      }

      this.client = next.client;
      this.session = next.session;
      this.needsPromptPrefix = next.needsPromptPrefix ?? !next.client.supportsSystemPrompt();
      this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);
      this.toolComponents.clear();
      this.endCurrentAssistantBlocks();
      this.setBusy(false);
      this.bindClientEvents();
      this.tabTitle = new TabTitleController(
        this.session.sessionId,
        sanitizeTerminalText(this.session.title ?? path.basename(this.session.cwd), {
          multiline: false,
        }),
      );
      this.tabTitle.write();
      this.syncFooter();
      const contextNote =
        prevClient && prevSessionId !== CONNECTING_SESSION_ID
          ? ` (new session — earlier messages above aren't in this agent's context; prev: ${prevSessionId})`
          : "";
      this.appendNotice(`connected to ${target.name}${contextNote}`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendNotice(`switch failed: ${formatActionError(msg)}`, "error");
    } finally {
      this.endPendingOp();
    }
  }

  private async resumeSession(sessionId: string): Promise<void> {
    const client = this.ensureConnectedForAction();
    if (!client) return;
    if (this.session.busy) {
      this.appendNotice("agent is busy — press Ctrl+C to cancel first", "warning");
      return;
    }
    const caps = client.getCapabilities?.();
    if (caps !== undefined && caps.loadSession !== true) {
      this.appendNotice("agent does not support resuming sessions", "warning");
      return;
    }

    if (!this.beginPendingOp(`resuming session ${sessionId.slice(0, 8)}…`)) return;
    const buffered: AcpEvent[] = [];
    this.loadingSessionId = sessionId;
    this.replayBuffer = buffered;
    try {
      const next = await client.loadSession({
        sessionId,
        cwd: this.session.cwd,
        systemPromptAppend: this.systemPromptAppend || undefined,
      });
      this.replayBuffer = null;

      this.turnToken++;
      if (this.queuedPrompts.length > 0) {
        const dropped = this.queuedPrompts.length;
        this.queuedPrompts = [];
        this.appendNotice(
          `cleared ${dropped} queued prompt${dropped === 1 ? "" : "s"} after resuming session`,
          "dim",
        );
      }
      this.drainPermissionQueue("resuming session");
      this.setBusy(false);
      this.toolComponents.clear();
      this.clearTranscriptView();
      this.endCurrentAssistantBlocks();
      this.resetConversationLog();
      this.session = next;
      this.needsPromptPrefix = !client.supportsSystemPrompt();
      this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);

      for (const ev of buffered) {
        this.handleAcpEvent(ev);
      }
      this.endCurrentAssistantBlocks();

      this.tabTitle = new TabTitleController(
        this.session.sessionId,
        sanitizeTerminalText(this.session.title ?? path.basename(this.session.cwd), {
          multiline: false,
        }),
      );
      this.tabTitle.write();
      this.syncFooter();
      const hasHistory = buffered.some(
        (e) =>
          e.type === "user_chunk" ||
          e.type === "agent_chunk" ||
          e.type === "thought_chunk" ||
          e.type === "tool_call",
      );
      if (!hasHistory) {
        this.appendNotice(
          `resumed session ${next.sessionId} (earlier messages aren't shown; the agent keeps them)`,
          "success",
        );
      } else {
        this.appendNotice(`resumed session ${next.sessionId}`, "success");
      }
    } catch (err) {
      this.replayBuffer = null;
      this.appendNotice(
        `resume failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    } finally {
      this.replayBuffer = null;
      this.loadingSessionId = null;
      this.endPendingOp();
    }
  }

  private openModelDropdown(): void {
    if (!this.ensureConnectedForAction()) return;
    const opt = findConfigOption(this.session.configOptions, "model");
    if (!opt) {
      this.appendNotice("agent does not expose a model config option", "dim");
      return;
    }
    const choices = optionChoicesWithMeta(opt);
    if (choices.length === 0) {
      const cur = "currentValue" in opt ? String(opt.currentValue ?? "default") : "default";
      this.appendNotice(`model: ${cur}`, "dim");
      return;
    }
    const cur = "currentValue" in opt ? String(opt.currentValue ?? "") : "";
    const items: DropdownItem[] = choices.map((c) => {
      const isDefault = Boolean(c.description && /\bdefault\b/i.test(c.description));
      const cleanDesc =
        c.description && c.description !== c.value && c.description.toLowerCase() !== "default"
          ? c.description
          : undefined;
      const metaParts: string[] = [];
      if (c.name !== c.value) metaParts.push(c.value);
      if (isDefault) metaParts.push("default");
      return {
        id: c.value,
        label: c.name,
        description: cleanDesc,
        meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
        group: c.group,
        active: c.value === cur,
        keywords: `${c.value} ${c.name} ${c.description ?? ""} ${c.group ?? ""}`,
      };
    });
    this.openDropdown({
      title: "Model",
      placeholder: "Filter models…",
      items,
      onSelect: (item) => {
        void this.applyConfigOption(opt.id, item.id, "model");
      },
    });
  }

  private openModeDropdown(): void {
    if (!this.ensureConnectedForAction()) return;
    if (this.session.availableModes.length === 0) {
      this.appendNotice(`mode: ${this.session.currentModeId ?? "default"}`, "dim");
      return;
    }
    const items: DropdownItem[] = this.session.availableModes.map((m) => ({
      id: m.id,
      label: m.name || m.id,
      description: m.description ?? (m.name !== m.id ? m.id : undefined),
      active: m.id === this.session.currentModeId,
      keywords: `${m.id} ${m.name}`,
    }));
    this.openDropdown({
      title: "Mode",
      placeholder: "Filter modes…",
      items,
      searchable: items.length > 6,
      onSelect: (item) => {
        void this.applyMode(item.id);
      },
    });
  }

  private openEffortDropdown(): void {
    if (!this.ensureConnectedForAction()) return;
    const opt = findConfigOption(this.session.configOptions, "thinking");
    if (!opt) {
      this.appendNotice("agent does not expose an effort/thinking config option", "dim");
      return;
    }
    const choices = optionChoicesWithMeta(opt);
    if (choices.length === 0) {
      const cur = "currentValue" in opt ? String(opt.currentValue ?? "default") : "default";
      this.appendNotice(`effort: ${cur}`, "dim");
      return;
    }
    const cur = "currentValue" in opt ? String(opt.currentValue ?? "") : "";
    const items: DropdownItem[] = choices.map((c) => ({
      id: c.value,
      label: c.name,
      description: c.description ?? (c.name !== c.value ? c.value : undefined),
      group: c.group,
      active: c.value === cur,
    }));
    this.openDropdown({
      title: "Effort / Thinking",
      placeholder: "Filter levels…",
      items,
      searchable: items.length > 6,
      onSelect: (item) => {
        void this.applyConfigOption(opt.id, item.id, "effort");
      },
    });
  }

  private openAgentDropdown(onPick?: (agent: ResolvedAgent) => void): void {
    if (this.availableAgents.length === 0) {
      this.appendNotice("no agents discovered", "dim");
      return;
    }
    const sorted = [...this.availableAgents].sort((a, b) => {
      const ga = AGENT_GROUP_ORDER.indexOf(agentGroupLabel(a));
      const gb = AGENT_GROUP_ORDER.indexOf(agentGroupLabel(b));
      if (ga !== gb) return ga - gb;
      return a.name.localeCompare(b.name);
    });
    const items: DropdownItem[] = sorted.map((a) => ({
      id: a.id,
      label: a.name || a.id,
      description: !a.available ? a.launchHint : (a.description ?? a.launchHint),
      meta: a.protocol ?? a.source,
      group: agentGroupLabel(a),
      active: a.id === this.session.agentId,
      disabled: !a.available,
      keywords: `${a.id} ${a.name} ${a.source} ${a.protocol ?? ""}`,
    }));
    this.openDropdown({
      title: onPick ? "Select Subagent" : "Agent",
      placeholder: "Filter agents…",
      items,
      onSelect: (item) => {
        const target = this.availableAgents.find((a) => a.id === item.id);
        if (!target) return;
        if (onPick) {
          onPick(target);
        } else {
          void this.switchToAgent(target);
        }
      },
    });
  }

  private openThemeDropdown(): void {
    const available = listThemeNames(this.compat.pileHome, this.compat.extraConfigDir);
    this.compat.themes = available;
    if (available.length === 0) {
      this.appendNotice("no themes available", "dim");
      return;
    }
    const originalTheme = this.theme;
    const items: DropdownItem[] = available.map((name) => ({
      id: name,
      label: name,
      active: name === originalTheme.name,
    }));
    this.openDropdown({
      title: "Theme",
      placeholder: "Filter themes (live preview)…",
      items,
      onHighlight: (item) => {
        if (!item) {
          this.applyThemeObject(originalTheme);
          return;
        }
        const preview = loadTheme(item.id, this.compat.pileHome, this.compat.extraConfigDir);
        this.applyThemeObject(preview);
      },
      onSelect: (item) => {
        const nextTheme = loadTheme(item.id, this.compat.pileHome, this.compat.extraConfigDir);
        this.applyThemeObject(nextTheme);
        this.appendNotice(`theme set to ${nextTheme.name}`, "success");
      },
      onCancel: () => {
        this.applyThemeObject(originalTheme);
      },
    });
  }

  private openConfigDropdown(): void {
    if (!this.ensureConnectedForAction()) return;
    if (this.session.configOptions.length === 0) {
      this.appendNotice("no session config options", "dim");
      return;
    }
    const items: DropdownItem[] = this.session.configOptions.map((opt) => {
      const cur = "currentValue" in opt ? String(opt.currentValue ?? "") : "";
      const isBool = opt.type === "boolean";
      const hasChoices = isBool || optionChoicesWithMeta(opt).length > 0;
      return {
        id: opt.id,
        label: opt.name || opt.id,
        description: opt.description ?? opt.id,
        meta: isBool ? `[${cur}]` : cur,
        disabled: !hasChoices,
        keywords: `${opt.id} ${opt.name} ${opt.description ?? ""}`,
      };
    });
    this.openDropdown({
      title: "Config",
      placeholder: "Filter options…",
      items,
      onSelect: (item) => {
        const opt = this.session.configOptions.find((o) => o.id === item.id);
        if (!opt) return;
        if (opt.type === "boolean") {
          const nextVal = !Boolean("currentValue" in opt ? opt.currentValue : false);
          void this.applyConfigOption(opt.id, nextVal);
          return;
        }
        const choices = optionChoicesWithMeta(opt);
        if (choices.length === 0) {
          this.appendNotice(`${opt.id} has no selectable choices`, "dim");
          return;
        }
        const cur = "currentValue" in opt ? String(opt.currentValue ?? "") : "";
        this.openDropdown({
          title: `Config · ${opt.name || opt.id}`,
          placeholder: "Filter values…",
          items: choices.map((c) => ({
            id: c.value,
            label: c.name,
            description: c.description ?? (c.name !== c.value ? c.value : undefined),
            group: c.group,
            active: c.value === cur,
          })),
          onSelect: (choice) => {
            void this.applyConfigOption(opt.id, choice.id);
          },
        });
      },
    });
  }

  private async openSessionsDropdown(): Promise<void> {
    const client = this.ensureConnectedForAction();
    if (!client) return;
    const prevSessionId = this.session.sessionId;
    const prevDropdown = this.activeDropdown;
    const prevEditorText = this.editor.getText();
    const myGen = this.connectGeneration;
    try {
      const caps = client.getCapabilities?.();
      if (caps !== undefined && caps.sessionCapabilities?.list == null) {
        this.appendNotice("agent does not support listing sessions", "dim");
        return;
      }
      const sessions = await client.listSessions(this.session.cwd);
      if (
        this.stopped ||
        this.connectGeneration !== myGen ||
        this.session.sessionId !== prevSessionId ||
        this.activeDropdown !== prevDropdown ||
        this.editor.getText() !== prevEditorText
      ) {
        return;
      }
      if (sessions.length === 0) {
        this.appendNotice("no saved sessions", "dim");
        return;
      }
      const items: DropdownItem[] = sessions.map((s) => {
        const rel = formatRelativeTime(s.updatedAt);
        const shortId = s.sessionId.length > 12 ? `${s.sessionId.slice(0, 10)}…` : s.sessionId;
        const meta = [rel, shortId].filter(Boolean).join(" · ");
        return {
          id: s.sessionId,
          label: s.title?.trim() || "(untitled)",
          description: shortenDisplayPath(s.cwd),
          meta,
          active: s.sessionId === this.session.sessionId,
          keywords: `${s.sessionId} ${s.title ?? ""} ${s.cwd}`,
        };
      });
      this.openDropdown({
        title: "Sessions",
        placeholder: "Filter sessions…",
        items,
        onSelect: (item) => {
          void this.resumeSession(item.id);
        },
      });
    } catch (err) {
      if (
        this.stopped ||
        this.connectGeneration !== myGen ||
        this.session.sessionId !== prevSessionId ||
        this.activeDropdown !== prevDropdown ||
        this.editor.getText() !== prevEditorText
      ) {
        return;
      }
      this.appendNotice(
        `sessions failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  }

  private openSkillsDropdown(): void {
    if (this.compat.skills.length === 0) {
      this.appendNotice("no skills discovered", "dim");
      return;
    }
    const items: DropdownItem[] = this.compat.skills.map((s) => ({
      id: s.name,
      label: s.name,
      description: s.description,
      meta: s.source,
      keywords: `${s.name} ${s.description} ${s.source}`,
    }));
    this.openDropdown({
      title: "Skills",
      placeholder: "Filter skills…",
      items,
      onSelect: (item) => {
        this.editor.setText(`Use skill ${item.id}: `);
        this.tui.requestRender();
      },
    });
  }

  private openProfilesDropdown(): void {
    if (this.compat.agents.length === 0) {
      this.appendNotice("no subagent profiles discovered in ~/.pile/agents/", "dim");
      return;
    }
    const items: DropdownItem[] = this.compat.agents.map((p) => {
      const meta = [p.model, p.thinking].filter(Boolean).join(" · ") || undefined;
      return {
        id: p.name,
        label: p.name,
        description: p.description,
        meta,
        keywords: `${p.name} ${p.description} ${p.model ?? ""} ${p.thinking ?? ""}`,
      };
    });
    this.openDropdown({
      title: "Subagent Profiles",
      placeholder: "Filter profiles…",
      items,
      onSelect: (item) => {
        const profile = this.compat.agents.find((p) => p.name === item.id);
        if (!profile) return;
        const details = [
          `profile: ${profile.name}`,
          profile.description ? `description: ${profile.description}` : "",
          profile.model ? `model: ${profile.model}` : "",
          profile.thinking ? `thinking: ${profile.thinking}` : "",
          `path: ${profile.path}`,
          `run: /subagent ${profile.name} <task>`,
        ].filter(Boolean);
        this.appendNotice(details.join("\n"), "dim");
      },
    });
  }

  private showRegistryStatus(): void {
    const primaryPath = path.join(this.compat.pileHome, "registry.json");
    const cachePath = fs.existsSync(primaryPath)
      ? primaryPath
      : fs.existsSync(T3_FALLBACK_REGISTRY_PATH)
        ? T3_FALLBACK_REGISTRY_PATH
        : primaryPath;
    const cached = fs.existsSync(cachePath);
    let registryCount = 0;
    if (cached) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as { agents?: unknown[] } | unknown[];
        if (Array.isArray(parsed)) registryCount = parsed.length;
        else if (parsed && Array.isArray(parsed.agents)) registryCount = parsed.agents.length;
      } catch {
        // Ignore malformed cache file when counting.
      }
    }
    const totalCount = this.availableAgents.length;
    const availableCount = this.availableAgents.filter((a) => a.available).length;
    const lines = [
      `ACP registry: ${cachePath}${cached ? "" : " (not cached yet)"}`,
      `agents: ${totalCount} total (${registryCount} in registry) · ${availableCount} available`,
      "run /registry refresh to update from the official CDN",
    ];
    this.appendNotice(lines.join("\n"), "dim");
  }

  private openRegistryDropdown(): void {
    this.openDropdown({
      title: "Registry",
      searchable: false,
      items: [
        {
          id: "refresh",
          label: "Refresh official registry",
          description: "Fetch latest agents into ~/.pile/registry.json",
        },
        {
          id: "status",
          label: "Show status",
          description: "Show cache path and discovered agent counts",
        },
        {
          id: "switch",
          label: "Switch agent",
          description: "Open the agent picker",
        },
      ],
      onSelect: (item) => {
        if (item.id === "refresh") {
          void this.handleSlashCommand("registry", "refresh", "/registry refresh");
        } else if (item.id === "status") {
          this.showRegistryStatus();
        } else if (item.id === "switch") {
          this.openAgentDropdown();
        }
      },
    });
  }

  private openSubagentsDropdown(): void {
    const tasks = this.swarm.listTasks();
    if (tasks.length === 0) {
      this.appendNotice("no subagent or swarm tasks yet — use /subagent or /swarm", "dim");
      return;
    }
    const items: DropdownItem[] = tasks.map((t) => {
      const displayName = t.name ? `@${t.name}` : t.agentName;
      const wtTag = t.worktreePath ? " [wt]" : "";
      return {
        id: t.id,
        label: `${displayName}${wtTag} — ${t.title}`,
        description: t.lastLine ?? t.error ?? (t.branch ? `branch ${t.branch}` : ""),
        meta: `${t.agentName} · ${t.status}`,
        active: t.status === "running" || t.status === "waiting",
        keywords: `${t.id} ${t.name ?? ""} ${t.title} ${t.agentName} ${t.status} ${t.branch ?? ""}`,
      };
    });
    if (this.swarm.getBoard()) {
      items.push({
        id: "__open_board__",
        label: "Open swarm board",
        description: `View shared messages (${this.swarm.getBoard()!.getMessageCount()})`,
        meta: "Alt+S",
      });
    }
    const hasFinished = tasks.some(
      (t) => t.status === "completed" || t.status === "failed" || t.status === "cancelled",
    );
    if (hasFinished) {
      items.push({
        id: "__clear_finished__",
        label: "Clear finished tasks",
        description: "Remove completed, failed, and cancelled tasks from the bar",
      });
    }
    this.openDropdown({
      title: "Subagents & Swarm",
      placeholder: "Filter tasks…",
      items,
      onSelect: (item) => {
        if (item.id === "__open_board__") {
          this.openBoardView("");
          return;
        }
        if (item.id === "__clear_finished__") {
          this.swarm.clearFinished();
          this.appendNotice("cleared finished subagent tasks", "dim");
          return;
        }
        const task = this.swarm.getTask(item.id);
        if (!task) return;
        this.openSubagentActions(task);
      },
    });
  }

  private openSubagentActions(task: SwarmTaskResult): void {
    const isActive =
      task.status === "running" || task.status === "pending" || task.status === "waiting";
    const handle = task.name ?? task.id;
    const items: DropdownItem[] = [
      {
        id: "view",
        label: "View full output",
        description: task.logPath ? `${task.agentName} · ${task.status} · log saved` : `${task.agentName} · ${task.status}`,
      },
    ];
    if (task.status === "waiting" || (task.status === "running" && task.name)) {
      items.push({
        id: "msg",
        label: `Send follow-up to @${handle}`,
        description: `Prefills /msg ${handle} …`,
      });
    }
    if (task.swarmId) {
      items.push({ id: "board", label: "View swarm board", description: `Swarm ${task.swarmId}` });
    }
    if (task.worktreePath) {
      items.push({
        id: "wt-diff",
        label: "Inspect worktree diff",
        description: task.branch ?? task.worktreePath,
      });
      if (!isActive) {
        items.push({
          id: "wt-remove",
          label: "Remove worktree",
          description: "Refuses if uncommitted changes exist",
        });
      }
    }
    items.push({ id: "insert", label: "Insert result into editor", description: "Paste output into composer" });
    if (isActive) {
      items.push({
        id: "cancel",
        label: task.status === "waiting" ? "Kill worker" : "Cancel task",
        description: task.worktreePath ? "Close worker (keeps dirty worktree)" : "Stop worker cleanly",
      });
    }
    items.push({ id: "clear", label: "Clear finished tasks", description: "Clean up completed entries" });
    this.openDropdown({
      title: `Worker · ${task.name ? `@${task.name}` : task.title}`,
      searchable: false,
      items,
      onSelect: (action) => {
        if (action.id === "view") {
          const header = `[${task.status}] ${task.name ? `@${task.name} · ` : ""}${task.agentName} — ${task.title}`;
          const parts: string[] = [];
          if (task.branch) parts.push(`branch: ${task.branch}`);
          if (task.worktreePath) parts.push(`worktree: ${task.worktreePath}`);
          if (task.logPath) parts.push(`log: ${task.logPath}`);
          if (task.error) parts.push(`error: ${task.error}`);
          if (task.output.trim()) parts.push(task.output.trim());
          const body = parts.length > 0 ? parts.join("\n") : "(no output yet)";
          const style = task.status === "failed" ? "error" : task.error ? "warning" : "dim";
          this.appendNotice(`${header}\n${body}`, style);
        } else if (action.id === "msg") {
          this.editor.setText(`/msg ${task.id} `);
          this.tui.requestRender();
        } else if (action.id === "board") {
          this.openBoardView(task.swarmId ?? "");
        } else if (action.id === "wt-diff" && task.worktreePath) {
          void this.inspectWorkerWorktree(task);
        } else if (action.id === "wt-remove" && task.worktreePath) {
          void this.removeWorkerWorktree(task);
        } else if (action.id === "insert") {
          this.editor.setText(task.output.trim() || task.error || "");
          this.tui.requestRender();
        } else if (action.id === "cancel") {
          void this.swarm.killWorker(task.id).then((ok) => {
            this.appendNotice(
              ok ? `stopped worker ${handle}` : `worker ${handle} already finished`,
              "warning",
            );
          });
        } else if (action.id === "clear") {
          this.swarm.clearFinished();
          this.appendNotice("cleared finished subagent tasks", "dim");
        }
      },
    });
  }

  private async inspectWorkerWorktree(task: SwarmTaskResult): Promise<void> {
    if (!task.worktreePath) return;
    try {
      const status = await getWorktreeStatus(task.worktreePath);
      const stateText = !status.exists
        ? this.theme.warning("missing")
        : status.dirty
          ? this.theme.warning(sanitizeTerminalText(status.summary, { multiline: false }))
          : this.theme.success("clean");
      const bodyParts = [
        `${this.theme.dim("path")}    ${sanitizeTerminalText(status.path, { multiline: false })}`,
        `${this.theme.dim("branch")}  ${sanitizeTerminalText(status.branch ?? task.branch ?? "(detached)", { multiline: false })}`,
        `${this.theme.dim("state")}   ${stateText}`,
      ];
      if (status.changedFiles.length > 0) {
        bodyParts.push(
          `${this.theme.dim("files")}   ${sanitizeTerminalText(status.changedFiles.slice(0, 8).join(", "), { multiline: false })}${status.changedFiles.length > 8 ? ` (+${status.changedFiles.length - 8} more)` : ""}`,
        );
      }
      if (status.diffStat) {
        bodyParts.push("", this.theme.muted(sanitizeTerminalText(status.diffStat, { multiline: true })));
      }
      if (status.diffPreview) {
        bodyParts.push("", sanitizeTerminalText(status.diffPreview, { multiline: true }));
      }
      const lines = bodyParts.join("\n").split("\n");
      this.addTranscriptChild(
        new PlainLinesComponent((width) =>
          renderBoxCard(
            `Worktree · @${task.name ?? task.id}`,
            !status.exists ? "missing" : status.dirty ? "dirty" : "clean",
            lines,
            this.theme,
            width,
          ),
        ),
      );
      this.tui.requestRender();
    } catch (err) {
      this.appendNotice(
        `failed to inspect worktree: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  }

  private async removeWorkerWorktree(task: SwarmTaskResult): Promise<void> {
    if (!task.worktreePath) return;
    if (task.status === "running" || task.status === "pending" || task.status === "waiting") {
      this.appendNotice(
        `cannot remove worktree for @${task.name ?? task.id} while worker is ${task.status}`,
        "warning",
      );
      return;
    }
    try {
      const repoRoot = task.repoRoot ?? (await getRepoRoot(this.session.cwd)) ?? this.session.cwd;
      const result = await removeWorktree({
        repoRoot,
        path: task.worktreePath,
        branch: task.branch,
      });
      if (!result.removed) {
        this.appendNotice(`kept worktree for @${task.name ?? task.id}: ${result.reason}`, "warning");
        return;
      }
      this.swarm.clearWorktreePath(task.id);
      this.appendNotice(
        `removed worktree for @${task.name ?? task.id}${result.branchDeleted ? " and branch" : ""}`,
        "success",
      );
    } catch (err) {
      this.appendNotice(
        `failed to remove worktree: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  }

  private openBoardView(rawArgs: string): void {
    const trimmed = rawArgs.trim();
    let limit = 20;
    let targetSwarmId: string | undefined;
    if (trimmed) {
      if (/^\d+$/.test(trimmed)) {
        limit = Math.max(1, Math.min(200, Number(trimmed)));
      } else {
        targetSwarmId = trimmed;
      }
    }

    let board = targetSwarmId
      ? openSwarmBoard(targetSwarmId, { pileHome: this.compat.pileHome })
      : this.swarm.getBoard();

    if (!board && !targetSwarmId) {
      const recent = listSwarms({ pileHome: this.compat.pileHome, limit: 1 })[0];
      if (recent) {
        board = openSwarmBoard(recent.id, { pileHome: this.compat.pileHome });
      }
    }

    if (!board) {
      this.appendNotice(
        targetSwarmId
          ? `swarm board not found: ${targetSwarmId}`
          : "no swarm board yet — start one with /swarm [--worktree] [--keep] <task1> | <task2>",
        "dim",
      );
      return;
    }

    const activeBoard = board;
    const messages = activeBoard.read({ limit });
    const title = `Swarm Board · ${activeBoard.swarmId}`;
    const rightMeta = `${activeBoard.getMessageCount()} msgs`;
    this.addTranscriptChild(
      new PlainLinesComponent((width) => {
        const innerWidth = Math.max(20, Math.min(width, 100) - 4);
        const body = formatBoardLines(messages, this.theme, innerWidth);
        return renderBoxCard(title, rightMeta, body, this.theme, width);
      }),
    );
    this.tui.requestRender();
  }

  private async handleMsgCommand(rawArgs: string): Promise<void> {
    const trimmed = rawArgs.trim();
    const match = /^@?(\S+)\s+([\s\S]+)$/.exec(trimmed);
    if (!match) {
      this.appendNotice("usage: /msg <worker> <message>", "warning");
      return;
    }
    const target = match[1];
    const message = match[2].trim();
    if (!message) {
      this.appendNotice("usage: /msg <worker> <message>", "warning");
      return;
    }
    const ok = await this.swarm.sendMessage(target, message, { from: "user", hop: 0 });
    if (!ok) {
      const worker = this.swarm.getWorker(target);
      const hint = worker
        ? ` (status: ${worker.status}; start swarm with --keep for live follow-ups)`
        : " (use /subagents to list workers)";
      this.appendNotice(`cannot message @${target}${hint}`, "warning");
      return;
    }
    this.appendNotice(`sent message to @${target}: ${message.slice(0, 100)}`, "dim");
  }

  private async handleKillCommand(rawArgs: string): Promise<void> {
    const target = rawArgs.trim().replace(/^@+/, "");
    if (!target) {
      this.appendNotice("usage: /kill <worker>", "warning");
      return;
    }
    const ok = await this.swarm.killWorker(target);
    this.appendNotice(
      ok ? `killed worker @${target}` : `no live worker named @${target}`,
      ok ? "warning" : "dim",
    );
  }

  private openCommandPalette(): void {
    const quick: DropdownItem[] = [
      { id: "model", label: "Model", description: "Switch active model", meta: "Ctrl+M", group: "Quick Actions" },
      { id: "mode", label: "Mode", description: "Switch session mode", meta: "Shift+Tab", group: "Quick Actions" },
      { id: "effort", label: "Effort", description: "Change reasoning/thinking level", group: "Quick Actions" },
      { id: "agent", label: "Agent", description: "Switch active agent", group: "Quick Actions" },
      { id: "theme", label: "Theme", description: "Switch color theme (live preview)", group: "Quick Actions" },
      { id: "config", label: "Config", description: "Edit session config options", group: "Quick Actions" },
      { id: "resume", label: "Resume", description: "Browse and resume saved sessions", group: "Quick Actions" },
      { id: "subagent", label: "Subagent", description: "Spawn an isolated subagent task", group: "Quick Actions" },
      { id: "swarm", label: "Swarm", description: "Run parallel workers on a shared board", group: "Quick Actions" },
      { id: "board", label: "Swarm Board", description: "View shared swarm messages", meta: "Alt+S", group: "Quick Actions" },
      { id: "subagents", label: "Subagents", description: "Inspect, message, diff, or kill workers", group: "Quick Actions" },
      { id: "status", label: "Status", description: "Show session status, context, and cost", group: "Quick Actions" },
      { id: "copy", label: "Copy", description: "Copy last assistant message", group: "Quick Actions" },
      { id: "export", label: "Export", description: "Export transcript as Markdown", group: "Quick Actions" },
      { id: "clear", label: "Clear", description: "Clear transcript view", group: "Quick Actions" },
      { id: "registry", label: "Registry", description: "Refresh or inspect ACP registry", group: "Quick Actions" },
    ];
    const builtinNames = new Set(BUILTIN_COMMANDS.map((c) => c.name.toLowerCase()));
    const seen = new Set(quick.map((i) => i.id));
    const allCmds = matchSlashCommands("", this.session.availableCommands);
    for (const cmd of allCmds) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      quick.push({
        id: cmd.name,
        label: `/${cmd.name}`,
        description: cmd.description,
        meta: cmd.hint,
        group: builtinNames.has(cmd.name.toLowerCase()) ? "Commands" : "Agent Commands",
      });
    }
    this.openDropdown({
      title: "Command Palette",
      placeholder: "Search commands & actions…",
      items: quick,
      onSelect: (item) => {
        const draft = this.editor.getText().trim();
        if (item.id === "compact" || item.id === "fork") {
          void this.handleSubmit(`/${item.id}`);
          return;
        }
        if (
          item.id === "swarm" ||
          item.id === "subagent" ||
          item.id === "rename" ||
          item.id === "msg" ||
          item.id === "kill"
        ) {
          this.editor.setText(draft ? `/${item.id} ${draft}` : `/${item.id} `);
          this.tui.requestRender();
          return;
        }
        if (!builtinNames.has(item.id.toLowerCase())) {
          const cmdDef = allCmds.find((c) => c.name === item.id);
          if (cmdDef && commandRequiresArg(cmdDef)) {
            this.editor.setText(draft ? `/${item.id} ${draft}` : `/${item.id} `);
            this.tui.requestRender();
            return;
          }
          void this.handleSubmit(`/${item.id}`);
          return;
        }
        void this.handleSlashCommand(item.id, "", `/${item.id}`);
      },
    });
  }

  private async runShellEscape(cmd: string): Promise<void> {
    if (this.activeShellAbort) {
      this.appendNotice("a shell command is already running — press Ctrl+C to cancel it", "warning");
      return;
    }
    const controller = new AbortController();
    this.activeShellAbort = controller;
    const redactedCmd = redactSecrets(cmd);
    this.conversationLog.push({ role: "user", text: `!${redactedCmd}` });

    const startedAt = Date.now();
    this.statusContainer.clear();
    this.loader.setMessage(`$ ${sanitizeTerminalText(redactedCmd, { multiline: false })}`);
    this.loader.start();
    this.statusContainer.addChild(this.loader);
    this.tui.requestRender();

    try {
      const result = await runShellCommand(cmd, {
        cwd: this.session.cwd,
        signal: controller.signal,
      });
      const elapsed = formatDuration(Math.max(0, Date.now() - startedAt));
      const statusTag = result.aborted
        ? "aborted"
        : result.timedOut
          ? `timeout · ${elapsed}`
          : `exit ${result.exitCode ?? "?"} · ${elapsed}`;
      const shortCwd = shortenDisplayPath(this.session.cwd);
      const rightMeta = `${shortCwd} · ${statusTag}`;

      const combined = [
        result.stdout.trimEnd(),
        result.stderr.trimEnd() ? `[stderr]\n${result.stderr.trimEnd()}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const safeBody = combined
        ? sanitizeTerminalText(redactSecrets(combined), { multiline: true })
        : "(no output)";
      const allLines = safeBody.split("\n");
      const noteText = `$ ${redactedCmd} (${statusTag})\n${safeBody}`;
      this.conversationLog.push({ role: "note", text: noteText });

      const failed = result.aborted || result.timedOut || (result.exitCode ?? 0) !== 0;
      const truncatedNote = result.truncated;
      this.addTranscriptChild(
        new PlainLinesComponent((width) => {
          const cap = this.toolsExpanded ? SHELL_EXPANDED_MAX_LINES : SHELL_COLLAPSED_MAX_LINES;
          const visible = allLines.slice(0, cap).map((l) => (failed ? this.theme.warning(l) : this.theme.text(l)));
          if (allLines.length > cap) {
            visible.push(this.theme.dim(`… +${allLines.length - cap} more lines (Ctrl+O to expand)`));
          }
          if (truncatedNote) {
            visible.push(this.theme.dim("… (output truncated at 256 KiB)"));
          }
          return renderBoxCard(`$ ${redactedCmd}`, rightMeta, visible, this.theme, width);
        }),
      );
      this.tui.requestRender();
    } catch (err) {
      this.appendNotice(`shell error: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      if (this.activeShellAbort === controller) {
        this.activeShellAbort = null;
      }
      if (this.pendingOp) {
        this.loader.setMessage(this.pendingOp);
      } else if (!this.session.busy) {
        this.loader.stop();
        this.statusContainer.clear();
      } else {
        this.loader.setMessage(
          this.permissionQueue.length > 0 ? "waiting for permission…" : "thinking…",
        );
      }
      void this.fileIndex.refresh().catch(() => {});
      this.tui.requestRender();
    }
  }

  private renderStatusCard(): void {
    const activeAgent = this.availableAgents.find((a) => a.id === this.session.agentId);
    const protocol = formatProtocolLabel(activeAgent);
    const model = getConfigOptionValue(this.session.configOptions, "model") ?? "default";
    const effort = getConfigOptionValue(this.session.configOptions, "thinking") ?? "default";
    const mode = this.session.currentModeId ?? "default";
    const usage = this.session.usage;
    const ctxText =
      usage && Number.isFinite(usage.used) && Number.isFinite(usage.size) && usage.size > 0
        ? `${usage.used.toLocaleString()} / ${usage.size.toLocaleString()} (${Math.round((usage.used / usage.size) * 100)}%)`
        : "n/a";
    const costText =
      usage?.costAmount !== undefined && Number.isFinite(usage.costAmount) && usage.costAmount >= 0
        ? `${usage.costCurrency === "USD" || !usage.costCurrency ? "$" : `${usage.costCurrency} `}${usage.costAmount.toFixed(4)}`
        : "n/a";
    const runningSubagents = this.swarm.listTasks().filter((t) => t.status === "running").length;
    const firstConnectError = this.connectError?.split(/\r?\n/)[0];
    const connState = this.connecting
      ? "connecting…"
      : this.connectFailed
        ? `offline${firstConnectError ? ` (${firstConnectError})` : ""}`
        : undefined;

    const skillCount = this.compat.skills.length;
    const profileCount = this.compat.agents.length;
    const shortCwd = shortenDisplayPath(this.session.cwd);

    this.addTranscriptChild(
      new PlainLinesComponent((width) => {
        const compact = width < 72;
        const rows = compact
          ? [
              `${this.theme.dim("agent")}    ${this.theme.bold(this.session.agentName)} (${this.session.agentId}) · ${protocol}${connState ? ` · ${connState}` : ""}`,
              `${this.theme.dim("model")}    ${model}`,
              `${this.theme.dim("effort")}   ${effort}  ·  ${this.theme.dim("mode")} ${mode}`,
              `${this.theme.dim("context")}  ${ctxText}`,
              `${this.theme.dim("cost")}     ${costText}  ·  ${this.theme.dim("sandbox")} ${this.sandboxEnabled ? "on" : "off"}`,
              `${this.theme.dim("session")}  ${this.session.sessionId}`,
              `${this.theme.dim("cwd")}      ${shortCwd}`,
              `${this.theme.dim("loaded")}   ${skillCount} skill${skillCount === 1 ? "" : "s"} · ${profileCount} profile${profileCount === 1 ? "" : "s"} · ${runningSubagents} running`,
            ]
          : [
              `${this.theme.dim("agent")}     ${this.theme.bold(this.session.agentName)} (${this.session.agentId}) · ${protocol}${connState ? ` · ${connState}` : ""}`,
              `${this.theme.dim("model")}     ${model}  ·  ${this.theme.dim("effort")} ${effort}  ·  ${this.theme.dim("mode")} ${mode}`,
              `${this.theme.dim("context")}   ${ctxText}  ·  ${this.theme.dim("cost")} ${costText}`,
              `${this.theme.dim("session")}   ${this.session.sessionId}  ·  ${this.theme.dim("sandbox")} ${this.sandboxEnabled ? "on" : "off"}`,
              `${this.theme.dim("cwd")}       ${shortCwd}`,
              `${this.theme.dim("loaded")}    ${skillCount} skill${skillCount === 1 ? "" : "s"} · ${profileCount} profile${profileCount === 1 ? "" : "s"} · ${runningSubagents} running`,
            ];
        return renderBoxCard("Session Status", this.theme.name, rows, this.theme, width);
      }),
    );
    this.tui.requestRender();
  }

  private resolveAgentForSwarm(idOrAlias: string): ResolvedAgent | undefined {
    return findAgent(idOrAlias, this.availableAgents);
  }

  private launchSubagent(rawArgs: string): void {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      this.openAgentDropdown((agent) => {
        this.editor.setText(`/subagent ${agent.id} `);
        this.tui.requestRender();
      });
      return;
    }

    let rest = trimmed;
    let autoApprove = false;
    while (true) {
      const flagMatch = /^(--yes|--auto-approve|--yolo)\s+([\s\S]+)$/.exec(rest);
      if (!flagMatch) break;
      autoApprove = true;
      rest = flagMatch[2].trim();
    }

    const spaceIdx = rest.search(/\s/);
    if (spaceIdx === -1) {
      this.appendNotice("usage: /subagent [--yes] <agent> <task>", "warning");
      return;
    }

    const targetToken = rest.slice(0, spaceIdx);
    const taskPrompt = rest.slice(spaceIdx).trim();
    if (!taskPrompt) {
      this.appendNotice("usage: /subagent [--yes] <agent> <task>", "warning");
      return;
    }

    let targetAgent = this.resolveAgentForSwarm(targetToken);
    let profile: AgentProfile | undefined;
    if (!targetAgent) {
      profile = this.compat.agents.find((p) => p.name.toLowerCase() === targetToken.toLowerCase());
      if (profile) {
        targetAgent = this.resolveAgentForSwarm(this.session.agentId);
      }
    }
    if (!targetAgent) {
      this.appendNotice(`unknown subagent "${targetToken}" — run pile --list-agents to see available agents`, "error");
      return;
    }
    if (!targetAgent.available) {
      this.appendNotice(`agent unavailable: ${targetAgent.launchHint}`, "error");
      return;
    }

    const title = taskPrompt.length > 48 ? `${taskPrompt.slice(0, 47)}…` : taskPrompt;
    const spec: SwarmTaskSpec = {
      title,
      prompt: taskPrompt,
      agent: targetAgent,
      profile,
      cwd: this.session.cwd,
      autoApprove,
    };

    this.appendNotice(
      `started subagent ${targetAgent.id}${profile ? ` (${profile.name})` : ""}: ${title}`,
      "dim",
    );

    void this.swarm
      .runSubagent(spec, {
        sandbox: { cwd: this.session.cwd, enabled: this.sandboxEnabled },
        systemPromptAppend: this.systemPromptAppend || undefined,
        driverFactory: this.swarmDriverFactory,
      })
      .then((res) => {
        if (this.stopped) return;
        const parts: string[] = [];
        if (res.error) {
          const hint = /permission|denied/i.test(res.error)
            ? " (re-run with --yes to allow tool permissions)"
            : "";
          parts.push(`error: ${res.error}${hint}`);
        }
        if (res.output.trim()) {
          const trimmed = res.output.trim();
          parts.push(`${trimmed.slice(0, 600)}${trimmed.length > 600 ? "…" : ""}`);
        }
        const preview = parts.length > 0 ? `\n${parts.join("\n")}` : "";
        const style =
          res.status === "completed" && !res.error
            ? "success"
            : res.status === "cancelled" || (res.status === "completed" && res.error)
              ? "warning"
              : "error";
        this.appendNotice(`subagent ${res.agentName} [${res.status}]: ${res.title}${preview}`, style);
      })
      .catch((err) => {
        if (this.stopped) return;
        this.appendNotice(`subagent failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      });
  }

  private launchSwarm(rawArgs: string): void {
    let rest = rawArgs.trim();
    if (!rest) {
      this.appendNotice(
        "usage: /swarm [--worktree] [--keep] [--yes] [@name=agent:|@agent:] <task1> | <task2> [| ...]",
        "warning",
      );
      return;
    }

    let autoApprove = false;
    let worktree = false;
    let keepAlive = false;
    while (true) {
      const flagMatch = /^(--yes|--auto-approve|--yolo|--worktree|-w|--keep|-k)\s+([\s\S]+)$/.exec(rest);
      if (!flagMatch) break;
      const flag = flagMatch[1];
      if (flag === "--worktree" || flag === "-w") worktree = true;
      else if (flag === "--keep" || flag === "-k") keepAlive = true;
      else autoApprove = true;
      rest = flagMatch[2].trim();
    }

    const parts = splitEscapedPipes(rest);
    if (parts.length === 0) {
      this.appendNotice(
        "usage: /swarm [--worktree] [--keep] [--yes] [@name=agent:|@agent:] <task1> | <task2> [| ...]",
        "warning",
      );
      return;
    }

    const specs: SwarmTaskSpec[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let workerName: string | undefined;
      let agentId = this.session.agentId;
      let taskPrompt = part;
      const namedMatch = /^@([\w.-]+)=([\w.-]+):\s*([\s\S]+)$/.exec(part);
      const prefixMatch = !namedMatch ? /^@([\w.-]+):\s*([\s\S]+)$/.exec(part) : null;
      if (namedMatch) {
        workerName = namedMatch[1];
        agentId = namedMatch[2];
        taskPrompt = namedMatch[3].trim();
      } else if (prefixMatch) {
        agentId = prefixMatch[1];
        taskPrompt = prefixMatch[2].trim();
      }
      if (!taskPrompt) continue;

      const resolved = this.resolveAgentForSwarm(agentId);
      if (!resolved) {
        this.appendNotice(`swarm: unknown agent "${agentId}" — run pile --list-agents to see available agents`, "error");
        return;
      }
      if (!resolved.available) {
        this.appendNotice(`swarm: agent "${agentId}" unavailable (${resolved.launchHint})`, "error");
        return;
      }
      const title = taskPrompt.length > 44 ? `${taskPrompt.slice(0, 43)}…` : taskPrompt;
      specs.push({
        ...(workerName ? { name: workerName } : { name: `worker-${i + 1}` }),
        title,
        prompt: taskPrompt,
        agent: resolved,
        cwd: this.session.cwd,
        autoApprove,
        worktree,
        keepAlive,
      });
    }

    if (specs.length === 0) {
      this.appendNotice(
        "usage: /swarm [--worktree] [--keep] [--yes] [@name=agent:|@agent:] <task1> | <task2> [| ...]",
        "warning",
      );
      return;
    }

    const flags: string[] = [autoApprove ? "auto-approve" : "safe mode"];
    if (worktree) flags.push("worktrees");
    if (keepAlive) flags.push("live");
    this.appendNotice(
      `started swarm (${specs.length} worker${specs.length === 1 ? "" : "s"}, ${flags.join(", ")}) — /board or Alt+S`,
      "dim",
    );

    void this.swarm
      .runSwarm(specs, {
        sandbox: { cwd: this.session.cwd, enabled: this.sandboxEnabled },
        systemPromptAppend: this.systemPromptAppend || undefined,
        pileHome: this.compat.pileHome,
        worktree,
        keepAlive,
        driverFactory: this.swarmDriverFactory,
      })
      .then((results) => {
        if (this.stopped) return;
        let sawPermError = false;
        let sawError = false;
        const lines = results.map((r) => {
          const glyph =
            r.status === "waiting"
              ? "◇"
              : r.status === "running"
                ? "⠋"
                : r.status === "pending"
                  ? "○"
                  : r.status === "completed"
                    ? r.error
                      ? "!"
                      : "✓"
                    : r.status === "cancelled"
                      ? "⊘"
                      : "✗";
          if (r.error) {
            sawError = true;
            if (/permission|denied/i.test(r.error)) sawPermError = true;
          }
          const who = r.name ? `@${r.name} (${r.agentName})` : r.agentName;
          const wtInfo = r.branch ? ` [${r.branch}]` : "";
          const rawSummary = r.error ?? (r.status === "running" ? "running" : r.lastLine ?? "");
          const summary = rawSummary.slice(0, 120);
          return `  ${glyph} ${who}${wtInfo} — ${r.title}${summary ? `: ${summary}` : ""}`;
        });
        const okCount = results.filter(
          (r) =>
            (r.status === "completed" || r.status === "waiting" || r.status === "running") &&
            !r.error,
        ).length;
        const permHint = sawPermError ? "\n(re-run with --yes to allow tool permissions)" : "";
        const liveHint = results.some((r) => r.status === "waiting")
          ? "\nuse /msg <worker> <text> to follow up, /board (Alt+S) for history, or /kill <worker> to stop"
          : "\nuse /board (Alt+S) to view the shared board";
        this.appendNotice(
          `swarm ${keepAlive ? "ready" : "finished"} (${okCount}/${results.length} ${keepAlive ? "ok" : "completed"}):\n${lines.join("\n")}${permHint}${liveHint}`,
          okCount === results.length && !sawError ? "success" : "warning",
        );
      })
      .catch((err) => {
        if (this.stopped) return;
        this.appendNotice(`swarm failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      });
  }

  private async handleSlashCommand(name: string, args: string, _rawText: string): Promise<boolean> {
    switch (name) {
      case "help": {
        const builtinNames = new Set(BUILTIN_COMMANDS.map((c) => c.name.toLowerCase()));
        const agentCmds = this.session.availableCommands.filter(
          (c) => !builtinNames.has(c.name.replace(/^\/+/, "").toLowerCase()),
        );
        const groups: Array<{ title: string; names: string[] }> = [
          { title: "Core", names: ["agent", "agents", "model", "mode", "effort", "config", "theme"] },
          { title: "Sessions", names: ["sessions", "resume", "new", "rename", "status", "usage", "default", "compact", "fork"] },
          { title: "Swarm", names: ["swarm", "board", "msg", "kill", "subagent", "subagents", "profiles"] },
          { title: "Utilities", names: ["skills", "registry", "tools", "expand", "collapse", "copy", "export", "clear", "quit"] },
        ];
        const byName = new Map(BUILTIN_COMMANDS.map((c) => [c.name, c]));
        const cardLines: string[] = [];
        const fmtCmd = (cmdName: string, desc: string, hint?: string) => {
          const left = `/${cmdName}${hint ? ` ${hint}` : ""}`;
          const pad = Math.max(2, 24 - visibleWidth(left));
          return `  ${this.theme.accent(left)}${" ".repeat(pad)}${this.theme.muted(desc)}`;
        };
        for (const group of groups) {
          if (cardLines.length > 0) cardLines.push("");
          cardLines.push(this.theme.bold(group.title));
          for (const cmdName of group.names) {
            const def = byName.get(cmdName);
            if (!def) continue;
            const compactHint =
              def.name === "swarm"
                ? "[--worktree] [--keep]"
                : def.hint;
            cardLines.push(fmtCmd(def.name, def.description, compactHint));
          }
        }
        if (agentCmds.length > 0) {
          cardLines.push("", this.theme.bold("Agent Commands"));
          for (const c of agentCmds) {
            const cleanName = c.name.replace(/^\/+/, "").trim();
            cardLines.push(fmtCmd(cleanName, c.description || "Agent command"));
          }
        }
        cardLines.push(
          "",
          this.theme.bold("Shortcuts"),
          `  ${this.theme.dim("Ctrl+P palette · Ctrl+M model · Shift+Tab mode · Alt+S board · Ctrl+O details")}`,
          `  ${this.theme.dim("Shift+Enter/Ctrl+J newline · Ctrl+S stash · Ctrl+C cancel/clear/quit · @file · !shell")}`,
        );
        this.addTranscriptChild(
          new PlainLinesComponent((width) =>
            renderBoxCard("Commands & Shortcuts", "pile", cardLines, this.theme, width),
          ),
        );
        this.tui.requestRender();
        return true;
      }

      case "agents": {
        if (this.availableAgents.length === 0) {
          this.appendNotice("no agents discovered", "dim");
          return true;
        }
        const query = args.trim().toLowerCase();
        if (query) {
          const matches = this.availableAgents.filter(
            (a) =>
              a.id.toLowerCase().includes(query) ||
              a.name.toLowerCase().includes(query),
          );
          if (matches.length === 0) {
            this.appendNotice(`no agents matching "${args.trim()}"`, "dim");
            return true;
          }
          const lines = matches.map((a) => {
            const mark = a.id === this.session.agentId ? "▸ " : "  ";
            const state = a.available ? a.source : "unavailable";
            return `${mark}${a.id} (${state}) — ${a.launchHint}`;
          });
          this.appendNotice(lines.join("\n"), "dim");
          return true;
        }
        const available = this.availableAgents.filter((a) => a.available);
        const unavailable = this.availableAgents.filter((a) => !a.available);
        const lines: string[] = [
          `agents (${available.length} available / ${this.availableAgents.length} total):`,
        ];
        if (available.length > 0) {
          const items = available.map((a) => {
            const mark = a.id === this.session.agentId ? "▸ " : "";
            return `${mark}${a.id} (${a.source})`;
          });
          lines.push(`  available: ${items.join(" · ")}`);
        }
        if (unavailable.length > 0) {
          lines.push(
            `  unavailable (${unavailable.length}): ${unavailable.map((a) => a.id).join(" · ")}`,
          );
        }
        this.appendNotice(lines.join("\n"), "dim");
        return true;
      }

      case "registry": {
        const sub = args.trim().toLowerCase();
        if (!sub) {
          this.openRegistryDropdown();
          return true;
        }
        if (sub === "status") {
          this.showRegistryStatus();
          return true;
        }
        if (sub === "refresh") {
          this.appendNotice("refreshing ACP registry…", "dim");
          try {
            const result = await refreshRegistry();
            this.availableAgents = resolveAgents({
              registryPath: result.path,
              customConfigPath: path.join(this.compat.pileHome, "agents.json"),
            });
            const availableCount = this.availableAgents.filter((a) => a.available).length;
            this.appendNotice(
              `updated ACP registry: ${result.count} agents -> ${result.path} (${availableCount} available)`,
              "success",
            );
          } catch (err) {
            this.appendNotice(
              `registry refresh failed: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
          }
          return true;
        }
        this.appendNotice("usage: /registry [refresh|status]", "warning");
        return true;
      }

      case "agent": {
        if (!args) {
          this.openAgentDropdown();
          return true;
        }
        const target = findAgent(args, this.availableAgents);
        if (!target) {
          this.appendNotice(`unknown agent "${args}" — run pile --list-agents to see available agents`, "error");
          return true;
        }
        await this.switchToAgent(target);
        return true;
      }

      case "model": {
        if (!this.ensureConnectedForAction()) return true;
        if (!args) {
          this.openModelDropdown();
          return true;
        }
        const opt = findConfigOption(this.session.configOptions, "model");
        if (!opt) {
          this.appendNotice("agent does not expose a model config option", "dim");
          return true;
        }
        await this.applyConfigOption(opt.id, args, "model");
        return true;
      }

      case "effort":
      case "thinking": {
        if (!this.ensureConnectedForAction()) return true;
        if (!args) {
          this.openEffortDropdown();
          return true;
        }
        const opt = findConfigOption(this.session.configOptions, "thinking");
        if (!opt) {
          this.appendNotice("agent does not expose an effort/thinking config option", "dim");
          return true;
        }
        await this.applyConfigOption(opt.id, args, "effort");
        return true;
      }

      case "mode": {
        if (!this.ensureConnectedForAction()) return true;
        if (!args) {
          this.openModeDropdown();
          return true;
        }
        await this.applyMode(args);
        return true;
      }

      case "config": {
        if (!this.ensureConnectedForAction()) return true;
        if (!args) {
          this.openConfigDropdown();
          return true;
        }
        const [configId, ...rest] = args.split(/\s+/);
        const rawValue = rest.join(" ").trim();
        if (!configId || !rawValue) {
          this.appendNotice("usage: /config <id> <value>", "warning");
          return true;
        }
        const value = rawValue === "true" ? true : rawValue === "false" ? false : rawValue;
        await this.applyConfigOption(configId, value);
        return true;
      }

      case "sessions": {
        await this.openSessionsDropdown();
        return true;
      }

      case "resume": {
        if (!args) {
          await this.openSessionsDropdown();
          return true;
        }
        await this.resumeSession(args);
        return true;
      }

      case "new": {
        const client = this.ensureConnectedForAction();
        if (!client) return true;
        if (this.session.busy) {
          this.appendNotice("agent is busy — press Ctrl+C to cancel first", "warning");
          return true;
        }
        if (!this.beginPendingOp("starting new session…")) return true;
        try {
          const next = await client.newSession({
            cwd: this.session.cwd,
            systemPromptAppend: this.systemPromptAppend || undefined,
          });
          this.turnToken++;
          if (this.queuedPrompts.length > 0) {
            const dropped = this.queuedPrompts.length;
            this.queuedPrompts = [];
            this.appendNotice(
              `cleared ${dropped} queued prompt${dropped === 1 ? "" : "s"} after starting new session`,
              "dim",
            );
          }
          this.drainPermissionQueue("new session");
          this.session = next;
          this.needsPromptPrefix = !client.supportsSystemPrompt();
          this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);
          this.toolComponents.clear();
          this.clearTranscriptView();
          this.endCurrentAssistantBlocks();
          this.resetConversationLog();
          this.setBusy(false);
          this.tabTitle = new TabTitleController(
            this.session.sessionId,
            sanitizeTerminalText(this.session.title ?? path.basename(this.session.cwd), {
              multiline: false,
            }),
          );
          this.tabTitle.write();
          this.syncFooter();
          this.appendNotice(`started new session ${next.sessionId}`, "success");
        } catch (err) {
          this.appendNotice(`new session failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        } finally {
          this.endPendingOp();
        }
        return true;
      }

      case "rename": {
        const client = this.ensureConnectedForAction();
        if (!client) return true;
        if (!args) {
          this.appendNotice("usage: /rename <title>", "warning");
          return true;
        }
        const safeTitle = sanitizeTerminalText(args, { multiline: false }).trim();
        if (!safeTitle) {
          this.appendNotice("usage: /rename <title>", "warning");
          return true;
        }
        try {
          await client.setTitle(this.session.sessionId, safeTitle);
          this.session.title = safeTitle;
          this.tabTitle.setName(safeTitle);
          this.tabTitle.write();
          this.appendNotice(`renamed to "${safeTitle}"`, "success");
        } catch (err) {
          this.appendNotice(`rename failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "theme": {
        const available = listThemeNames(this.compat.pileHome, this.compat.extraConfigDir);
        this.compat.themes = available;
        if (!args) {
          this.openThemeDropdown();
          return true;
        }
        const matched = available.find((t) => t === args) ??
          available.find((t) => t.toLowerCase() === args.toLowerCase());
        if (!matched) {
          this.appendNotice(
            `unknown theme: ${args} (available: ${available.join(", ")})`,
            "error",
          );
          return true;
        }
        const nextTheme = loadTheme(matched, this.compat.pileHome, this.compat.extraConfigDir);
        this.applyThemeObject(nextTheme);
        this.appendNotice(`theme set to ${nextTheme.name}`, "success");
        return true;
      }

      case "skills": {
        if (this.compat.skills.length === 0) {
          this.appendNotice("no skills discovered", "dim");
          return true;
        }
        const query = args.trim().toLowerCase();
        if (query) {
          const matches = this.compat.skills.filter(
            (s) =>
              s.name.toLowerCase().includes(query) ||
              s.description.toLowerCase().includes(query),
          );
          if (matches.length === 0) {
            this.appendNotice(`no skills matching "${args.trim()}"`, "dim");
            return true;
          }
          const lines = matches.map((s) => {
            const desc = s.description ? ` — ${s.description}` : "";
            return `  ${s.name} (${s.source})${desc}`;
          });
          this.appendNotice(lines.join("\n"), "dim");
          return true;
        }
        this.openSkillsDropdown();
        return true;
      }

      case "profiles": {
        if (this.compat.agents.length === 0) {
          this.appendNotice("no subagent profiles discovered in ~/.pile/agents/", "dim");
          return true;
        }
        const query = args.trim().toLowerCase();
        if (query) {
          const matches = this.compat.agents.filter(
            (p) =>
              p.name.toLowerCase().includes(query) ||
              p.description.toLowerCase().includes(query),
          );
          if (matches.length === 0) {
            this.appendNotice(`no profiles matching "${args.trim()}"`, "dim");
            return true;
          }
          const lines = matches.map((p) => {
            const meta = [p.model, p.thinking].filter(Boolean).join(" · ");
            return `  ${p.name}${meta ? ` (${meta})` : ""}${p.description ? ` — ${p.description}` : ""}`;
          });
          this.appendNotice(lines.join("\n"), "dim");
          return true;
        }
        this.openProfilesDropdown();
        return true;
      }

      case "subagent":
        this.launchSubagent(args);
        return true;

      case "swarm":
        this.launchSwarm(args);
        return true;

      case "board":
        this.openBoardView(args);
        return true;

      case "msg":
        await this.handleMsgCommand(args);
        return true;

      case "kill":
        await this.handleKillCommand(args);
        return true;

      case "subagents":
        this.openSubagentsDropdown();
        return true;

      case "copy": {
        const text =
          this.currentTurnAssistantText.trim() ||
          this.activeMarkdownText.trim() ||
          this.lastAssistantMessage;
        if (!text) {
          this.appendNotice("nothing to copy yet", "dim");
          return true;
        }
        const method = await copyToClipboard(text, this.outputStream);
        if (method === "none") {
          this.appendNotice("clipboard unavailable (no native clipboard tool or TTY)", "warning");
        } else {
          const label = method === "native" ? "native clipboard" : "OSC 52";
          this.appendNotice(`copied last assistant message (${text.length} chars via ${label})`, "success");
        }
        return true;
      }

      case "export": {
        const exportEntries: TranscriptEntry[] =
          this.activeMarkdown && this.activeMarkdownText.trim()
            ? [...this.conversationLog, { role: "assistant", text: this.activeMarkdownText }]
            : this.conversationLog;
        if (exportEntries.length === 0) {
          this.appendNotice("nothing to export yet", "dim");
          return true;
        }
        try {
          const outPath = exportTranscriptMarkdown({
            title: this.session.title ?? path.basename(this.session.cwd),
            agentName: this.session.agentName,
            model: getConfigOptionValue(this.session.configOptions, "model"),
            cwd: this.session.cwd,
            entries: exportEntries,
            ...(args.trim() ? { outPath: args.trim() } : {}),
          });
          this.appendNotice(`exported transcript to ${outPath}`, "success");
        } catch (err) {
          this.appendNotice(
            `export failed: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
        return true;
      }

      case "status":
      case "usage":
        this.renderStatusCard();
        return true;

      case "default": {
        const target = args.trim().toLowerCase();
        const patch: { defaultAgent?: string; defaultModel?: string; theme?: string } = {};
        const saved: string[] = [];
        if (!target || target === "all") {
          patch.defaultAgent = this.session.agentId;
          saved.push(`agent=${this.session.agentId}`);
          const curModel = getConfigOptionValue(this.session.configOptions, "model");
          if (curModel) {
            patch.defaultModel = curModel;
            saved.push(`model=${curModel}`);
          }
          patch.theme = this.theme.name;
          saved.push(`theme=${this.theme.name}`);
        } else if (target === "agent") {
          patch.defaultAgent = this.session.agentId;
          saved.push(`agent=${this.session.agentId}`);
        } else if (target === "model") {
          const curModel = getConfigOptionValue(this.session.configOptions, "model");
          if (!curModel) {
            this.appendNotice("agent does not expose a model config option", "warning");
            return true;
          }
          patch.defaultModel = curModel;
          saved.push(`model=${curModel}`);
        } else if (target === "theme") {
          patch.theme = this.theme.name;
          saved.push(`theme=${this.theme.name}`);
        } else {
          this.appendNotice("usage: /default [agent|model|theme]", "warning");
          return true;
        }
        try {
          const savedPath = saveSettings(patch, this.compat.pileHome);
          this.appendNotice(`saved defaults (${saved.join(", ")}) -> ${savedPath}`, "success");
        } catch (err) {
          this.appendNotice(
            `failed to save defaults: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
        return true;
      }

      case "compact":
      case "fork": {
        if (!this.ensureConnectedForAction()) return true;
        const isAgentCmd = this.session.availableCommands.some(
          (c) => c.name.replace(/^\/+/, "").toLowerCase() === name,
        );
        if (isAgentCmd) {
          return false;
        }
        this.appendNotice(`agent '${this.session.agentId}' does not advertise /${name}`, "dim");
        return true;
      }

      case "tools": {
        if (this.session.tools.size === 0) {
          this.appendNotice("no tool calls yet", "dim");
          return true;
        }
        const snapshot = Array.from(this.session.tools.values());
        this.addTranscriptChild(
          new PlainLinesComponent((width) => {
            const lines: string[] = [];
            for (const tool of snapshot) {
              lines.push(...renderToolLine(tool, this.theme, width, false));
            }
            return lines;
          }),
        );
        this.tui.requestRender();
        return true;
      }

      case "expand":
        this.setExpanded(true);
        return true;

      case "collapse":
        this.setExpanded(false);
        return true;

      case "clear":
        this.clearTranscriptView();
        this.toolComponents.clear();
        this.endCurrentAssistantBlocks();
        this.tui.resetScreen();
        return true;

      case "quit":
      case "exit":
        await this.stop();
        return true;

      default: {
        // Forward unknown slash command to ACP agent if advertised.
        const isAgentCmd = this.session.availableCommands.some(
          (c) => c.name.replace(/^\/+/, "").toLowerCase() === name,
        );
        if (isAgentCmd) {
          return false;
        }
        this.appendNotice(`unknown command: /${name} (try /help)`, "warning");
        return true;
      }
    }
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    if (!this.historyLoaded) {
      this.historyLoaded = true;
      for (const entry of loadPromptHistory(this.compat.pileHome)) {
        this.editor.addToHistory(entry);
      }
    }
    this.tabTitle.write();
    this.tui.start();
    // Kick off non-blocking file index warm-up if empty
    if (this.fileIndex.size === 0) {
      void this.fileIndex.refresh().catch(() => {});
    }
    if (this.connecting && this.connectFn && !this.connectStarted) {
      this.connectStarted = true;
      this.startConnectTimer();
      void this.runInitialConnect();
    }
    return new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.connectGeneration++;
    this.turnToken++;

    this.activeShellAbort?.abort();
    this.activeShellAbort = null;
    this.closeDropdown({ invokeCancel: false });
    this.stopConnectTimer();
    this.stopTitleSpinner();
    this.stopSwarmSpinner();
    this.unsubscribeSwarm?.();
    this.unsubscribeSwarm = undefined;
    this.drainPermissionQueue();
    this.tabTitle.reset();

    this.loader.stop();
    this.footer.dispose();
    this.unsubscribeClient?.();
    this.unsubscribeClient = undefined;
    this.removeInputListener?.();
    this.removeInputListener = undefined;

    await this.swarm.close().catch(() => {});

    try {
      this.tui.stop();
    } catch {
      // Ignore terminal teardown errors
    }

    const done = this.resolveDone;
    this.resolveDone = undefined;
    done?.();
    this.onQuit?.();
  }
}
