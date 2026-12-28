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
import { isPathDeniedRead } from "../acp/handlers.js";
import { T3_FALLBACK_REGISTRY_PATH, findAgent, refreshRegistry, resolveAgents } from "../acp/registry.js";
import type { FileIndex } from "../env/files.js";
import { TabTitleController, notifyTurnComplete, sessionEmoji } from "../env/notify.js";
import { listThemeNames, loadTheme } from "../env/theme.js";
import type {
  AcpEvent,
  AgentDriver,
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
import { FooterBar } from "./footer.js";
import {
  formatDuration,
  renderPermissionPrompt,
  renderToolLine,
  sanitizeTerminalText,
} from "./tool-view.js";

export interface PileAppOptions {
  client: AgentDriver;
  session: SessionState;
  compat: PileContext;
  theme: ThemeFns;
  fileIndex: FileIndex;
  availableAgents: ResolvedAgent[];
  needsPromptPrefix?: boolean;
  systemPromptAppend?: string;
  onSwitchAgent?: (
    agent: ResolvedAgent,
  ) => Promise<{ client: AgentDriver; session: SessionState; needsPromptPrefix?: boolean }>;
  onQuit?: () => void;
  terminal?: Terminal;
}

const MAX_ATTACH_BYTES = 200 * 1024;
const BINARY_SNIFF_BYTES = 8192;
const DOUBLE_CTRL_C_MS = 1500;
const TITLE_SPINNER_MS = 120;

function makeMarkdownTheme(getTheme: () => ThemeFns): MarkdownTheme {
  return {
    heading: (s) => getTheme().bold(getTheme().accent(s)),
    link: (s) => getTheme().accent(s),
    linkUrl: (s) => getTheme().dim(s),
    code: (s) => getTheme().accent(s),
    codeBlock: (s) => getTheme().text(s),
    codeBlockBorder: (s) => getTheme().border(s),
    quote: (s) => getTheme().muted(s),
    quoteBorder: (s) => getTheme().border(s),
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

function optionChoices(opt: SessionConfigOption): Array<{ value: string; name: string }> {
  if (!("options" in opt) || !Array.isArray(opt.options)) return [];
  const out: Array<{ value: string; name: string }> = [];
  for (const entry of opt.options) {
    if ("value" in entry && typeof entry.value === "string") {
      out.push({ value: entry.value, name: "name" in entry && typeof entry.name === "string" ? entry.name : entry.value });
    } else if ("options" in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if ("value" in nested && typeof nested.value === "string") {
          out.push({
            value: nested.value,
            name: "name" in nested && typeof nested.name === "string" ? nested.name : nested.value,
          });
        }
      }
    }
  }
  return out;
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

  constructor(tool: ToolCallState, getTheme: () => ThemeFns, isExpanded: () => boolean) {
    this.tool = tool;
    this.getTheme = getTheme;
    this.isExpanded = isExpanded;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return renderToolLine(this.tool, this.getTheme(), width, this.isExpanded());
  }
}

class ThoughtComponent implements Component {
  text = "";
  private readonly startedAt = Date.now();
  private finishedAt?: number;
  private finished = false;
  private getTheme: () => ThemeFns;
  private isExpanded: () => boolean;

  constructor(getTheme: () => ThemeFns, isExpanded: () => boolean) {
    this.getTheme = getTheme;
    this.isExpanded = isExpanded;
  }

  append(chunk: string): void {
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
    const elapsedMs = Math.max(0, (this.finishedAt ?? Date.now()) - this.startedAt);
    const elapsed = formatDuration(elapsedMs);
    if (!this.isExpanded()) {
      const line = this.finished
        ? theme.dim(`◇ Thought · ${elapsed}  (Ctrl+O)`)
        : theme.dim(`◌ Thinking… ${elapsed}`);
      return [visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line];
    }
    const header = this.finished
      ? theme.dim(`◇ Thought · ${elapsed}`)
      : theme.dim(`◌ Thinking… ${elapsed}`);
    const wrapped = wrapTextWithAnsi(theme.dim(this.text.trim()), Math.max(1, width - 2)).map(
      (l) => `  ${l}`,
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

    // Slash command completion at start of first line
    if (cursorLine === 0 && /^\/[^\s]*$/.test(before)) {
      const query = before.slice(1);
      const matches = matchSlashCommands(query, this.getSession().availableCommands);
      if (matches.length === 0) return null;
      const items: AutocompleteItem[] = matches.slice(0, 12).map((cmd) => ({
        value: `/${cmd.name}`,
        label: `/${cmd.name}`,
        description: cmd.hint ? `${cmd.description} (${cmd.hint})` : cmd.description,
        requiresArg: commandRequiresArg(cmd),
      }));
      return { items, prefix: before };
    }

    // @ file fuzzy completion
    const atMatch = /(?:^|\s)(@([^\s]*))$/.exec(before);
    if (atMatch) {
      const token = atMatch[1];
      const query = atMatch[2];
      const hits = this.fileIndex.search(query, 12);
      if (hits.length === 0) return null;
      const items: AutocompleteItem[] = hits.map((filePath) => ({
        value: `@${filePath}`,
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
  private client: AgentDriver;
  private session: SessionState;
  private compat: PileContext;
  private theme: ThemeFns;
  private fileIndex: FileIndex;
  private availableAgents: ResolvedAgent[];
  private onSwitchAgent?: (
    agent: ResolvedAgent,
  ) => Promise<{ client: AgentDriver; session: SessionState; needsPromptPrefix?: boolean }>;
  private onQuit?: () => void;

  private terminal: Terminal;
  private tui: TuiMainScreen;
  private transcript: Container;
  private header: PlainLinesComponent;
  private emptyHint: PlainLinesComponent;
  private statusContainer: Container;
  private permissionContainer: Container;
  private editor: Editor;
  private footer: FooterBar;
  private loader: Loader;
  private tabTitle: TabTitleController;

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
    this.client = opts.client;
    this.session = opts.session;
    this.compat = opts.compat;
    this.theme = opts.theme;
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
        paddingX: 1,
        autocompleteMaxVisible: 6,
      },
    );
    this.editor.setAutocompleteProvider(
      new PileAutocompleteProvider(this.fileIndex, () => this.session),
    );
    this.editor.onSubmit = (text) => {
      void this.handleSubmit(text);
    };

    this.footer = new FooterBar(this.buildFooterInfo(), this.theme, () => {
      this.tui.requestRender();
    });

    this.tui.addChild(this.header);
    this.tui.addChild(this.emptyHint);
    this.tui.addChild(this.transcript);
    this.tui.addChild(this.statusContainer);
    this.tui.addChild(this.permissionContainer);
    this.tui.addChild(this.editor);
    this.tui.addChild(this.footer);
    this.tui.setFocus(this.editor);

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
    return {
      cwd: this.session.cwd,
      dirty: false,
      agentId: this.session.agentId,
      model: getConfigOptionValue(this.session.configOptions, "model"),
      thinking: getConfigOptionValue(this.session.configOptions, "thinking"),
      usedTokens: this.session.usage?.used,
      maxTokens: this.session.usage?.size,
      costAmount: this.session.usage?.costAmount,
      costCurrency: this.session.usage?.costCurrency,
      mode: this.session.currentModeId,
      busy: this.session.busy,
      elapsedMs:
        this.session.busy && this.busyStartedAt != null
          ? Math.max(0, Date.now() - this.busyStartedAt)
          : undefined,
    };
  }

  private renderEmptyHint(width: number): string[] {
    if (!this.transcriptEmpty || width <= 0) return [];
    const hint = this.theme.dim("Ask anything · / commands · @ files · Ctrl+O details");
    return [visibleWidth(hint) > width ? truncateToWidth(hint, width, "…") : hint];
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
    const modePart = mode ? this.theme.dim(`mode:${mode}`) : undefined;
    const skillsLabel =
      skillsCount > 0 ? `[${skillsCount} skill${skillsCount === 1 ? "" : "s"}]` : undefined;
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

    const rule = this.theme.border("─".repeat(Math.max(0, width)));
    return [summary, rule];
  }

  private appendNotice(text: string, style: "dim" | "warning" | "error" | "success" = "dim"): void {
    const safe = sanitizeTerminalText(text, { multiline: true });
    if (!safe) return;
    const styled = () => this.theme[style](safe);
    this.addTranscriptChild(new PlainLinesComponent((width) => wrapLines(styled(), width)));
    this.tui.requestRender();
  }

  private appendUserMessage(text: string): void {
    const safe = sanitizeTerminalText(text, { multiline: true });
    if (!safe) return;
    const needsLeadBlank = !this.transcriptEmpty;
    this.addTranscriptChild(
      new PlainLinesComponent((width) => {
        const prefix = this.theme.accent("❯ ");
        const wrapped = wrapTextWithAnsi(safe, Math.max(1, width - 2));
        const body = wrapped.map((line, i) =>
          i === 0 ? `${prefix}${this.theme.bold(line)}` : `  ${this.theme.bold(line)}`,
        );
        return needsLeadBlank ? ["", ...body] : body;
      }),
    );
    this.tui.requestRender();
  }

  private endCurrentAssistantBlocks(): void {
    this.activeThought?.finish();
    this.activeThought = null;
    this.activeMarkdown = null;
    this.activeMarkdownText = "";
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

  private setBusy(busy: boolean, message?: string): void {
    this.session.busy = busy;
    this.busyStartedAt = busy ? Date.now() : undefined;
    this.editor.setPlaceholder(busy ? "Queue follow-up…" : undefined);
    if (busy) {
      this.statusContainer.clear();
      this.loader.setMessage(message ?? "thinking…");
      this.loader.start();
      this.statusContainer.addChild(this.loader);
      if (this.permissionQueue.length > 0) {
        this.stopTitleSpinner();
        this.tabTitle.setState("blocked");
      } else {
        this.tabTitle.setState("busy");
        this.startTitleSpinner();
      }
    } else {
      this.stopTitleSpinner();
      this.loader.stop();
      this.statusContainer.clear();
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

  private bindClientEvents(): void {
    if (this.unsubscribeClient) {
      this.unsubscribeClient();
      this.unsubscribeClient = undefined;
    }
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
        this.activeThought?.finish();
        this.activeThought = null;
        if (!this.activeMarkdown) {
          this.activeMarkdownText = safe;
          this.activeMarkdown = new Markdown(
            this.activeMarkdownText,
            0,
            0,
            () => makeMarkdownTheme(() => this.theme),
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
          this.permissionIndex = 0;
          // Prevent any in-progress bracketed paste in Editor from wedging when modal steals focus.
          (this.editor as { resetPaste?: () => void }).resetPaste?.();
        }
        this.stopTitleSpinner();
        this.tabTitle.setState("blocked");
        this.tabTitle.write();
        this.tui.requestRender();
        break;
      }

      case "error": {
        this.appendNotice(`error: ${ev.error.message}`, "error");
        break;
      }

      case "exit": {
        if (!this.stopped) {
          const detail = ev.signal ? `signal ${ev.signal}` : `code ${ev.code ?? 0}`;
          this.endCurrentAssistantBlocks();
          this.drainPermissionQueue("agent exited");
          this.appendNotice(`agent exited (${detail})`, "warning");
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
    for (const req of pending) {
      req.resolve(null);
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
    this.permissionIndex = 0;
    if (this.permissionQueue.length > 0) {
      this.stopTitleSpinner();
      this.tabTitle.setState("blocked");
    } else if (this.session.busy) {
      this.tabTitle.setState("busy");
      this.startTitleSpinner();
    } else {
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
        this.resolvePermission(opts[this.permissionIndex]?.optionId ?? null);
        return { consume: true };
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        this.resolvePermission(null);
        return { consume: true };
      }
      if (/^[1-9]$/.test(data)) {
        const idx = Number(data) - 1;
        if (idx < opts.length) {
          this.resolvePermission(opts[idx].optionId);
        }
        return { consume: true };
      }
      const lower = data.toLowerCase();
      if (lower === "y") {
        const opt = opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind.startsWith("allow"));
        this.resolvePermission(opt?.optionId ?? opts[0]?.optionId ?? null);
        return { consume: true };
      }
      if (lower === "a") {
        const opt = opts.find((o) => o.kind === "allow_always") ?? opts.find((o) => o.kind.startsWith("allow"));
        this.resolvePermission(opt?.optionId ?? null);
        return { consume: true };
      }
      if (lower === "n") {
        const opt = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => o.kind.startsWith("reject"));
        this.resolvePermission(opt?.optionId ?? null);
        return { consume: true };
      }
      return { consume: true };
    }

    // 2. Ctrl+O (or configured app.tools.expand) toggles expand/collapse of tool details and thoughts.
    if (this.matchesExpandKey(data)) {
      this.setExpanded(!this.toolsExpanded);
      return { consume: true };
    }

    // 3. Ctrl+C cancels active turn when busy; exits on double Ctrl+C or when idle.
    if (matchesKey(data, Key.ctrl("c"))) {
      const now = Date.now();
      if (this.session.busy && now - this.lastCtrlCAt > DOUBLE_CTRL_C_MS) {
        this.lastCtrlCAt = now;
        void this.client.cancel(this.session.sessionId).catch(() => {});
        this.appendNotice("cancelling turn… (Ctrl+C again to quit)", "warning");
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

    const matches = text.matchAll(/(?:^|\s)@([^\s]+)/g);

    for (const m of matches) {
      const rel = m[1];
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

    const cmd = parseSlashCommand(text);
    if (cmd) {
      const handled = await this.handleSlashCommand(cmd.name, cmd.args, text);
      if (handled) return;
    }

    if (this.session.busy) {
      this.appendNotice("agent is busy — press Ctrl+C to cancel first", "warning");
      return;
    }

    this.appendUserMessage(text);
    this.endCurrentAssistantBlocks();
    const resources = this.resolveAttachedResources(text);
    await this.runPrompt(text, resources.length > 0 ? resources : undefined);
  }

  private async runPrompt(
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<void> {
    const myToken = ++this.turnToken;
    const mySessionId = this.session.sessionId;
    const startedAt = Date.now();
    let wireText = text;
    if (this.promptPrefixPending && this.systemPromptAppend) {
      wireText = `${this.systemPromptAppend}\n\n---\n\n${text}`;
      this.promptPrefixPending = false;
    }

    this.setBusy(true, "thinking…");
    try {
      await this.client.prompt(mySessionId, wireText, resources);
    } catch (err) {
      if (myToken === this.turnToken && !this.stopped) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendNotice(`prompt failed: ${msg}`, "error");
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
        if (elapsed >= 1000) {
          this.appendNotice(`done in ${formatDuration(elapsed)}`, "dim");
        }
      }
    }
  }

  private async handleSlashCommand(name: string, args: string, rawText: string): Promise<boolean> {
    switch (name) {
      case "help": {
        const lines = [
          "Commands:",
          ...BUILTIN_COMMANDS.map((c) => `  /${c.name}${c.hint ? " " + c.hint : ""}  — ${c.description}`),
          "Shortcuts: Ctrl+O expand/collapse · Ctrl+C cancel/quit · @file attach",
        ];
        this.appendNotice(lines.join("\n"), "dim");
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
        if (sub) {
          this.appendNotice("usage: /registry [refresh]", "warning");
          return true;
        }
        const primaryPath = path.join(this.compat.pileHome, "registry.json");
        const cachePath = fs.existsSync(primaryPath)
          ? primaryPath
          : fs.existsSync(T3_FALLBACK_REGISTRY_PATH)
            ? T3_FALLBACK_REGISTRY_PATH
            : primaryPath;
        const cached = fs.existsSync(cachePath);
        const totalCount = this.availableAgents.length;
        const availableCount = this.availableAgents.filter((a) => a.available).length;
        const lines = [
          `ACP registry: ${cachePath}${cached ? "" : " (not cached yet)"}`,
          `agents: ${totalCount} total · ${availableCount} available`,
          "run /registry refresh to update from the official CDN",
        ];
        this.appendNotice(lines.join("\n"), "dim");
        return true;
      }

      case "agent": {
        if (!args) {
          await this.handleSlashCommand("agents", "", rawText);
          return true;
        }
        if (!this.onSwitchAgent) {
          this.appendNotice("agent switching is not configured", "warning");
          return true;
        }
        const target = findAgent(args, this.availableAgents);
        if (!target) {
          this.appendNotice(`unknown agent: ${args}`, "error");
          return true;
        }
        if (!target.available) {
          this.appendNotice(`agent unavailable: ${target.launchHint}`, "error");
          return true;
        }
        this.appendNotice(`switching to ${target.name}…`, "dim");
        try {
          const prevClient = this.client;
          const prevSessionId = this.session.sessionId;
          const wasBusy = this.session.busy;
          const next = await this.onSwitchAgent(target);

          this.turnToken++;
          if (wasBusy) {
            await prevClient.cancel(prevSessionId).catch(() => {});
          }
          this.drainPermissionQueue("switched agent");
          this.unsubscribeClient?.();
          await prevClient.close().catch(() => {});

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
          this.appendNotice(`connected to ${target.name}`, "success");
        } catch (err) {
          this.appendNotice(`switch failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "model": {
        const opt = findConfigOption(this.session.configOptions, "model");
        if (!opt) {
          this.appendNotice("agent does not expose a model config option", "dim");
          return true;
        }
        if (!args) {
          const choices = optionChoices(opt);
          const cur = "currentValue" in opt ? String(opt.currentValue ?? "") : "";
          const list = choices.length
            ? choices.map((c) => `${c.value === cur ? "▸" : " "} ${c.value} (${c.name})`).join("\n")
            : `current: ${cur || "default"}`;
          this.appendNotice(`model:\n${list}`, "dim");
          return true;
        }
        try {
          const updated = await this.client.setConfigOption(this.session.sessionId, opt.id, args);
          this.session.configOptions = updated;
          this.syncFooter();
          this.appendNotice(`model set to ${args}`, "success");
        } catch (err) {
          this.appendNotice(`failed to set model: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "mode": {
        if (!args) {
          if (this.session.availableModes.length === 0) {
            this.appendNotice(`mode: ${this.session.currentModeId ?? "default"}`, "dim");
            return true;
          }
          const lines = this.session.availableModes.map(
            (m) => `${m.id === this.session.currentModeId ? "▸" : " "} ${m.id} — ${m.name}`,
          );
          this.appendNotice(lines.join("\n"), "dim");
          return true;
        }
        try {
          this.modeEventReceived = false;
          await this.client.setMode(this.session.sessionId, args);
          if (!this.modeEventReceived) {
            this.session.currentModeId = args;
          }
          this.syncFooter();
          this.appendNotice(`mode set to ${this.session.currentModeId ?? args}`, "success");
        } catch (err) {
          this.appendNotice(`failed to set mode: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "config": {
        if (!args) {
          if (this.session.configOptions.length === 0) {
            this.appendNotice("no session config options", "dim");
            return true;
          }
          const lines = this.session.configOptions.map((opt) => {
            const val = "currentValue" in opt ? String(opt.currentValue ?? "") : "";
            return `  ${opt.id} = ${val}  (${opt.name})`;
          });
          this.appendNotice(lines.join("\n"), "dim");
          return true;
        }
        const [configId, ...rest] = args.split(/\s+/);
        const rawValue = rest.join(" ").trim();
        if (!configId || !rawValue) {
          this.appendNotice("usage: /config <id> <value>", "warning");
          return true;
        }
        const value = rawValue === "true" ? true : rawValue === "false" ? false : rawValue;
        try {
          const updated = await this.client.setConfigOption(this.session.sessionId, configId, value);
          this.session.configOptions = updated;
          this.syncFooter();
          this.appendNotice(`${configId} = ${rawValue}`, "success");
        } catch (err) {
          this.appendNotice(`config failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "sessions": {
        try {
          const caps = this.client.getCapabilities?.();
          if (caps !== undefined && caps.sessionCapabilities?.list == null) {
            this.appendNotice("agent does not support listing sessions", "dim");
            return true;
          }
          const sessions = await this.client.listSessions(this.session.cwd);
          if (sessions.length === 0) {
            this.appendNotice("no saved sessions", "dim");
            return true;
          }
          const lines = sessions.map((s) => `  ${s.sessionId}  ${s.title ?? "(untitled)"}`);
          this.appendNotice(lines.join("\n"), "dim");
        } catch (err) {
          this.appendNotice(`sessions failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "resume": {
        if (!args) {
          this.appendNotice("usage: /resume <sessionId>", "warning");
          return true;
        }
        const caps = this.client.getCapabilities?.();
        if (caps !== undefined && caps.loadSession !== true) {
          this.appendNotice("agent does not support resuming sessions", "warning");
          return true;
        }

        const prevSessionId = this.session.sessionId;
        const wasBusy = this.session.busy;
        const buffered: AcpEvent[] = [];
        this.loadingSessionId = args;
        this.replayBuffer = buffered;
        try {
          const next = await this.client.loadSession({
            sessionId: args,
            cwd: this.session.cwd,
            systemPromptAppend: this.systemPromptAppend || undefined,
          });
          this.replayBuffer = null;

          this.turnToken++;
          if (wasBusy) {
            await this.client.cancel(prevSessionId).catch(() => {});
          }
          this.drainPermissionQueue("resuming session");
          this.setBusy(false);
          this.toolComponents.clear();
          this.clearTranscriptView();
          this.endCurrentAssistantBlocks();
          this.session = next;
          this.needsPromptPrefix = !this.client.supportsSystemPrompt();
          this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);

          // Replay buffered history events into the freshly cleared transcript.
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
          this.appendNotice(`resumed session ${next.sessionId}`, "success");
        } catch (err) {
          this.replayBuffer = null;
          this.appendNotice(`resume failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        } finally {
          this.replayBuffer = null;
          this.loadingSessionId = null;
        }
        return true;
      }

      case "new": {
        try {
          const prevSessionId = this.session.sessionId;
          const wasBusy = this.session.busy;
          if (wasBusy) {
            await this.client.cancel(prevSessionId).catch(() => {});
          }
          const next = await this.client.newSession({
            cwd: this.session.cwd,
            systemPromptAppend: this.systemPromptAppend || undefined,
          });
          this.turnToken++;
          this.drainPermissionQueue("new session");
          this.session = next;
          this.needsPromptPrefix = !this.client.supportsSystemPrompt();
          this.promptPrefixPending = Boolean(this.needsPromptPrefix && this.systemPromptAppend);
          this.toolComponents.clear();
          this.clearTranscriptView();
          this.endCurrentAssistantBlocks();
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
        }
        return true;
      }

      case "rename": {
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
          await this.client.setTitle(this.session.sessionId, safeTitle);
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
          const items = available.map((t) => `${t === this.theme.name ? "▸ " : ""}${t}`);
          this.appendNotice(`themes (${available.length}): ${items.join(" · ")}`, "dim");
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
        this.theme = nextTheme;
        this.compat.themeName = nextTheme.name;
        this.footer.setTheme(nextTheme);
        this.tui.invalidate();
        this.tui.requestRender();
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
        const names = this.compat.skills.map((s) =>
          s.source === "pile" ? s.name : `${s.name} [${s.source}]`,
        );
        this.appendNotice(`skills (${names.length}): ${names.join(" · ")}`, "dim");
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
        this.tui.requestRender();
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
    this.tabTitle.write();
    this.tui.start();
    // Kick off non-blocking file index warm-up if empty
    if (this.fileIndex.size === 0) {
      void this.fileIndex.refresh().catch(() => {});
    }
    return new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.turnToken++;

    this.stopTitleSpinner();
    this.drainPermissionQueue();
    this.tabTitle.reset();

    this.loader.stop();
    this.footer.dispose();
    this.unsubscribeClient?.();
    this.unsubscribeClient = undefined;
    this.removeInputListener?.();
    this.removeInputListener = undefined;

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
