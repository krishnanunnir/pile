import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type Component,
  Container,
  Editor,
  type EditorTheme,
  Key,
  Loader,
  Markdown,
  type MarkdownTheme,
  ProcessTerminal,
  TuiMainScreen,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AcpClient } from "../acp/client.js";
import { findAgent } from "../acp/registry.js";
import type { FileIndex } from "../pi-compat/files.js";
import { TabTitleController, notifyTurnComplete, sessionEmoji } from "../pi-compat/notify.js";
import { loadTheme } from "../pi-compat/theme.js";
import type {
  AcpEvent,
  PermissionRequestEvent,
  PiCompatContext,
  ResolvedAgent,
  SessionConfigOption,
  SessionState,
  ThemeFns,
  ToolCallState,
} from "../types.js";
import {
  BUILTIN_COMMANDS,
  matchSlashCommands,
  parseSlashCommand,
} from "./commands.js";
import { FooterBar } from "./footer.js";
import {
  formatDuration,
  renderPermissionPrompt,
  renderToolLine,
} from "./tool-view.js";

export interface PiLiteAppOptions {
  client: AcpClient;
  session: SessionState;
  compat: PiCompatContext;
  theme: ThemeFns;
  fileIndex: FileIndex;
  availableAgents: ResolvedAgent[];
  onSwitchAgent?: (agent: ResolvedAgent) => Promise<{ client: AcpClient; session: SessionState }>;
  onQuit?: () => void;
}

const MAX_ATTACH_BYTES = 200 * 1024;
const DOUBLE_CTRL_C_MS = 1500;

function makeMarkdownTheme(theme: ThemeFns): MarkdownTheme {
  return {
    heading: (s) => theme.bold(theme.accent(s)),
    link: (s) => theme.accent(s),
    linkUrl: (s) => theme.dim(s),
    code: (s) => theme.accent(s),
    codeBlock: (s) => theme.text(s),
    codeBlockBorder: (s) => theme.border(s),
    quote: (s) => theme.muted(s),
    quoteBorder: (s) => theme.border(s),
    hr: (s) => theme.dim(s),
    listBullet: (s) => theme.accent(s),
    bold: (s) => theme.bold(s),
    italic: (s) => theme.italic(s),
    strikethrough: (s) => theme.dim(s),
    underline: (s) => s,
    codeBlockIndent: "  ",
  };
}

function makeEditorTheme(theme: ThemeFns): EditorTheme {
  return {
    borderColor: (s) => theme.border(s),
    selectList: {
      selectedPrefix: (s) => theme.accent(s),
      selectedText: (s) => theme.bold(theme.accent(s)),
      description: (s) => theme.muted(s),
      scrollInfo: (s) => theme.dim(s),
      noMatch: (s) => theme.dim(s),
    },
  };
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
  private getTheme: () => ThemeFns;
  private isExpanded: () => boolean;

  constructor(getTheme: () => ThemeFns, isExpanded: () => boolean) {
    this.getTheme = getTheme;
    this.isExpanded = isExpanded;
  }

  append(chunk: string): void {
    this.text += chunk;
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (width <= 0 || !this.text.trim()) return [];
    const theme = this.getTheme();
    if (!this.isExpanded()) {
      const charCount = this.text.trim().length;
      const line = theme.dim(`▸ thought · ${charCount} chars (Ctrl+O)`);
      return [visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line];
    }
    const header = theme.dim("▾ thought");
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

class PiLiteAutocompleteProvider implements AutocompleteProvider {
  triggerCharacters = ["@"];
  private fileIndex: FileIndex;
  private getSession: () => SessionState;

  constructor(fileIndex: FileIndex, getSession: () => SessionState) {
    this.fileIndex = fileIndex;
    this.getSession = getSession;
  }

  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
    return /(?:^|\s)@[^\s]*$/.test(before);
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    if (options.signal.aborted) return null;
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

export class PiLiteApp {
  private client: AcpClient;
  private session: SessionState;
  private compat: PiCompatContext;
  private theme: ThemeFns;
  private fileIndex: FileIndex;
  private availableAgents: ResolvedAgent[];
  private onSwitchAgent?: (agent: ResolvedAgent) => Promise<{ client: AcpClient; session: SessionState }>;
  private onQuit?: () => void;

  private terminal: ProcessTerminal;
  private tui: TuiMainScreen;
  private transcript: Container;
  private header: PlainLinesComponent;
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
  private activeThought: ThoughtComponent | null = null;
  private activeMarkdown: Markdown | null = null;
  private activeMarkdownText = "";
  private toolComponents = new Map<string, ToolCallComponent>();
  private pendingPermission: PermissionRequestEvent | null = null;
  private permissionIndex = 0;
  private lastCtrlCAt = 0;
  private turnStartedAt: number | null = null;
  private resolveDone?: () => void;

  constructor(opts: PiLiteAppOptions) {
    this.client = opts.client;
    this.session = opts.session;
    this.compat = opts.compat;
    this.theme = opts.theme;
    this.fileIndex = opts.fileIndex;
    this.availableAgents = opts.availableAgents;
    this.onSwitchAgent = opts.onSwitchAgent;
    this.onQuit = opts.onQuit;

    this.terminal = new ProcessTerminal();
    this.tui = new TuiMainScreen(this.terminal);

    this.tabTitle = new TabTitleController(
      this.session.sessionId,
      this.session.title ?? path.basename(this.session.cwd),
    );

    this.header = new PlainLinesComponent((width) => this.renderHeader(width));
    this.transcript = new Container();
    this.statusContainer = new Container();
    this.permissionContainer = new Container();

    this.loader = new Loader(
      this.tui,
      (s) => this.theme.accent(s),
      (s) => this.theme.dim(s),
      "thinking…",
    );

    this.editor = new Editor(this.tui, makeEditorTheme(this.theme), {
      paddingX: 1,
      autocompleteMaxVisible: 8,
    });
    this.editor.setAutocompleteProvider(
      new PiLiteAutocompleteProvider(this.fileIndex, () => this.session),
    );
    this.editor.onSubmit = (text) => {
      void this.handleSubmit(text);
    };

    this.footer = new FooterBar(this.buildFooterInfo(), this.theme, () => {
      this.tui.requestRender();
    });

    this.tui.addChild(this.header);
    this.tui.addChild(this.transcript);
    this.tui.addChild(this.statusContainer);
    this.tui.addChild(this.permissionContainer);
    this.tui.addChild(this.editor);
    this.tui.addChild(this.footer);
    this.tui.setFocus(this.editor);

    this.permissionContainer.addChild(
      new PlainLinesComponent((width) => {
        if (!this.pendingPermission) return [];
        return renderPermissionPrompt(
          this.pendingPermission,
          this.permissionIndex,
          this.theme,
          width,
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
    };
  }

  private syncFooter(): void {
    this.footer.update(this.buildFooterInfo());
    this.tui.requestRender();
  }

  private renderHeader(width: number): string[] {
    const version = this.session.agentVersion ? ` v${this.session.agentVersion}` : "";
    const model = getConfigOptionValue(this.session.configOptions, "model");
    const mode = this.session.currentModeId;
    const skillsCount = this.compat.skills.length;

    const line1Parts = [
      `${this.theme.bold(this.theme.accent("pi-lite"))} ${this.theme.dim("·")} ${this.theme.text(this.session.agentName + version)}`,
    ];
    if (model) line1Parts.push(this.theme.muted(model));
    if (mode) line1Parts.push(this.theme.dim(`mode:${mode}`));

    const line2Parts = [
      this.theme.dim(this.session.cwd),
      this.theme.dim(`${skillsCount} skill${skillsCount === 1 ? "" : "s"}`),
      this.theme.dim("/help · @file · Ctrl+O expand"),
    ];

    const rule = this.theme.border("─".repeat(Math.max(0, width)));
    return [
      line1Parts.join(this.theme.dim(" · ")),
      line2Parts.join(this.theme.dim(" · ")),
      rule,
    ];
  }

  private appendNotice(text: string, style: "dim" | "warning" | "error" | "success" = "dim"): void {
    const styled = () => this.theme[style](text);
    this.transcript.addChild(new PlainLinesComponent((width) => wrapLines(styled(), width)));
    this.tui.requestRender();
  }

  private appendUserMessage(text: string): void {
    this.transcript.addChild(
      new PlainLinesComponent((width) => {
        const prefix = this.theme.accent("› ");
        const wrapped = wrapTextWithAnsi(text, Math.max(1, width - 2));
        return wrapped.map((line, i) => (i === 0 ? `${prefix}${this.theme.bold(line)}` : `  ${this.theme.bold(line)}`));
      }),
    );
    this.tui.requestRender();
  }

  private endCurrentAssistantBlocks(): void {
    this.activeThought = null;
    this.activeMarkdown = null;
    this.activeMarkdownText = "";
  }

  private setBusy(busy: boolean, message?: string): void {
    this.session.busy = busy;
    if (busy) {
      this.statusContainer.clear();
      this.loader.setMessage(message ?? "thinking…");
      this.loader.start();
      this.statusContainer.addChild(this.loader);
      this.tabTitle.setState(this.pendingPermission ? "blocked" : "busy");
    } else {
      this.loader.stop();
      this.statusContainer.clear();
      this.tabTitle.setState(this.pendingPermission ? "blocked" : "idle");
    }
    this.tabTitle.write();
    this.syncFooter();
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

    switch (ev.type) {
      case "agent_chunk": {
        if (ev.sessionId !== this.session.sessionId) return;
        this.activeThought = null;
        if (!this.activeMarkdown) {
          this.activeMarkdownText = ev.text;
          this.activeMarkdown = new Markdown(
            this.activeMarkdownText,
            0,
            0,
            makeMarkdownTheme(this.theme),
          );
          this.transcript.addChild(this.activeMarkdown);
        } else {
          this.activeMarkdownText += ev.text;
          this.activeMarkdown.setText(this.activeMarkdownText);
        }
        this.tui.requestRender();
        break;
      }

      case "thought_chunk": {
        if (ev.sessionId !== this.session.sessionId) return;
        if (!this.activeThought) {
          this.activeThought = new ThoughtComponent(
            () => this.theme,
            () => this.toolsExpanded,
          );
          this.transcript.addChild(this.activeThought);
        }
        this.activeThought.append(ev.text);
        this.tui.requestRender();
        break;
      }

      case "tool_call": {
        if (ev.sessionId !== this.session.sessionId) return;
        this.session.tools.set(ev.tool.toolCallId, ev.tool);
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
          this.transcript.addChild(comp);
        }
        this.tui.requestRender();
        break;
      }

      case "usage": {
        if (ev.sessionId !== this.session.sessionId) return;
        this.session.usage = ev.usage;
        this.syncFooter();
        break;
      }

      case "mode": {
        if (ev.sessionId !== this.session.sessionId) return;
        this.session.currentModeId = ev.modeId;
        this.syncFooter();
        break;
      }

      case "config_options": {
        if (ev.sessionId !== this.session.sessionId) return;
        this.session.configOptions = ev.options;
        this.syncFooter();
        break;
      }

      case "commands": {
        if (ev.sessionId !== this.session.sessionId) return;
        this.session.availableCommands = ev.commands;
        break;
      }

      case "session_info": {
        if (ev.sessionId !== this.session.sessionId) return;
        if (ev.title) {
          this.session.title = ev.title;
          this.tabTitle.setName(ev.title);
          this.tabTitle.write();
        }
        break;
      }

      case "notice": {
        if (ev.sessionId !== this.session.sessionId) return;
        const style =
          ev.severity === "error" ? "error" : ev.severity === "warning" ? "warning" : "dim";
        const msg = ev.description ? `${ev.title}: ${ev.description}` : ev.title;
        this.appendNotice(msg, style);
        break;
      }

      case "permission_request": {
        this.pendingPermission = ev.request;
        this.permissionIndex = 0;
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
          this.appendNotice(`agent exited (${detail})`, "warning");
          this.setBusy(false);
        }
        break;
      }

      default:
        break;
    }
  }

  private resolvePermission(optionId: string | null): void {
    const req = this.pendingPermission;
    if (!req) return;
    this.pendingPermission = null;
    this.permissionIndex = 0;
    this.tabTitle.setState(this.session.busy ? "busy" : "idle");
    this.tabTitle.write();
    req.resolve(optionId);
    const chosen = optionId ? req.options.find((o) => o.optionId === optionId)?.name : "cancelled";
    this.appendNotice(`permission: ${chosen ?? "cancelled"}`, optionId ? "dim" : "warning");
    this.tui.requestRender();
  }

  private handleGlobalInput(data: string): { consume?: boolean } | undefined {
    // 1. Permission modal captures all keyboard input when active.
    if (this.pendingPermission) {
      const opts = this.pendingPermission.options;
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

    // 2. Ctrl+O toggles expand/collapse of tool details and thoughts.
    if (matchesKey(data, Key.ctrl("o"))) {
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
    const matches = text.matchAll(/(?:^|\s)@([^\s]+)/g);

    for (const m of matches) {
      const rel = m[1];
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      const abs = path.resolve(cwdResolved, rel);
      if (abs !== cwdResolved && !abs.startsWith(cwdResolved + path.sep)) continue;
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size > MAX_ATTACH_BYTES) continue;
        const content = fs.readFileSync(abs, "utf8");
        resources.push({ uri: pathToFileURL(abs).href, text: content });
      } catch {
        // Ignore non-existent or unreadable @tokens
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
    this.turnStartedAt = Date.now();
    this.setBusy(true, "thinking…");
    try {
      await this.client.prompt(this.session.sessionId, text, resources);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendNotice(`prompt failed: ${msg}`, "error");
    } finally {
      const elapsed = this.turnStartedAt != null ? Date.now() - this.turnStartedAt : 0;
      this.turnStartedAt = null;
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
        const lines = this.availableAgents.map((a) => {
          const mark = a.id === this.session.agentId ? "▸" : " ";
          const state = a.available ? a.source : "unavailable";
          return `${mark} ${a.id} (${state}) — ${a.launchHint}`;
        });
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
        if (this.session.busy) {
          await this.client.cancel(this.session.sessionId).catch(() => {});
        }
        this.appendNotice(`switching to ${target.name}…`, "dim");
        try {
          const prevClient = this.client;
          const next = await this.onSwitchAgent(target);
          this.unsubscribeClient?.();
          await prevClient.close().catch(() => {});
          this.client = next.client;
          this.session = next.session;
          this.toolComponents.clear();
          this.endCurrentAssistantBlocks();
          this.bindClientEvents();
          this.tabTitle = new TabTitleController(
            this.session.sessionId,
            this.session.title ?? path.basename(this.session.cwd),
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
          await this.client.setMode(this.session.sessionId, args);
          this.session.currentModeId = args;
          this.syncFooter();
          this.appendNotice(`mode set to ${args}`, "success");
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
        try {
          const next = await this.client.loadSession({ sessionId: args, cwd: this.session.cwd });
          this.session = next;
          this.toolComponents.clear();
          this.transcript.clear();
          this.endCurrentAssistantBlocks();
          this.tabTitle = new TabTitleController(
            this.session.sessionId,
            this.session.title ?? path.basename(this.session.cwd),
          );
          this.tabTitle.write();
          this.syncFooter();
          this.appendNotice(`resumed session ${next.sessionId}`, "success");
        } catch (err) {
          this.appendNotice(`resume failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "new": {
        try {
          const next = await this.client.newSession({
            cwd: this.session.cwd,
            systemPromptAppend: this.compat.systemPromptAppend || undefined,
          });
          this.session = next;
          this.toolComponents.clear();
          this.transcript.clear();
          this.endCurrentAssistantBlocks();
          this.tabTitle = new TabTitleController(
            this.session.sessionId,
            this.session.title ?? path.basename(this.session.cwd),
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
        try {
          await this.client.setTitle(this.session.sessionId, args);
          this.session.title = args;
          this.tabTitle.setName(args);
          this.tabTitle.write();
          this.appendNotice(`renamed to "${args}"`, "success");
        } catch (err) {
          this.appendNotice(`rename failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return true;
      }

      case "theme": {
        if (!args) {
          const list = this.compat.themes
            .map((t) => `${t === this.theme.name ? "▸" : " "} ${t}`)
            .join("\n");
          this.appendNotice(`themes:\n${list}`, "dim");
          return true;
        }
        const nextTheme = loadTheme(args, this.compat.piAgentDir, this.compat.piLiteDir);
        this.theme = nextTheme;
        this.footer.setTheme(nextTheme);
        this.editor.borderColor = (s) => nextTheme.border(s);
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
        const lines = this.compat.skills.map((s) => `  ${s.name} (${s.source}) — ${s.description}`);
        this.appendNotice(lines.join("\n"), "dim");
        return true;
      }

      case "tools": {
        if (this.session.tools.size === 0) {
          this.appendNotice("no tool calls yet", "dim");
          return true;
        }
        const lines: string[] = [];
        for (const tool of this.session.tools.values()) {
          lines.push(...renderToolLine(tool, this.theme, 100, false));
        }
        this.appendNotice(lines.join("\n"), "dim");
        return true;
      }

      case "expand":
        this.setExpanded(true);
        return true;

      case "collapse":
        this.setExpanded(false);
        return true;

      case "clear":
        this.transcript.clear();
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

    if (this.pendingPermission) {
      const req = this.pendingPermission;
      this.pendingPermission = null;
      req.resolve(null);
    }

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
