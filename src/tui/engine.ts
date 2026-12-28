import { sanitizeControl, truncateToWidth, visibleWidth } from "./ansi.js";
export { InputDecoder, type InputDecoderOptions, type InputEvent } from "./keys.js";

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";
const KITTY_PUSH_DISAMBIGUATE = "\x1b[>1u";
const KITTY_POP = "\x1b[<u";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";
const ERASE_LINE = "\x1b[2K";
const ERASE_TO_END = "\x1b[J";

const RENDER_THROTTLE_MS = 16;
const LOADER_INTERVAL_MS = 80;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// Exact single Kitty key-release event sequence (event type 3), allowing alternate keycodes (`:`) and optional associated text param
const KITTY_KEY_RELEASE_RE = /^\x1b\[[0-9:]*;[0-9]*:3(?:;[0-9:]*)?[uA-Z~]$/;

export interface Component {
  render(width: number): string[];
  handleInput?(data: string): void;
  invalidate?(): void;
  wantsKeyRelease?: boolean;
}

export class Container implements Component {
  children: Component[] = [];

  addChild(component: Component): void {
    this.children.push(component);
  }

  removeChild(component: Component): void {
    const index = this.children.indexOf(component);
    if (index !== -1) {
      this.children.splice(index, 1);
    }
  }

  clear(): void {
    this.children = [];
  }

  invalidate(): void {
    for (const child of this.children) {
      child.invalidate?.();
    }
  }

  render(width: number): string[] {
    const lines: string[] = [];
    for (const child of this.children) {
      lines.push(...child.render(width));
    }
    return lines;
  }
}

export interface Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive: boolean;
  start(onInput: (data: string) => void, onResize: () => void): void;
  stop(): void;
  drainInput?(maxMs?: number, idleMs?: number): Promise<void>;
  write(data: string): void;
  moveBy(lines: number): void;
  hideCursor(): void;
  showCursor(): void;
  clearLine(): void;
  clearFromCursor(): void;
  clearScreen(): void;
  setTitle(title: string): void;
  setProgress?(state: number, percent?: number): void;
  setProgramStatus?(text?: string): void;
}

function sanitizeOscTitle(title: string): string {
  // Strip C0 controls, DEL, and BEL/ESC so untrusted titles cannot break out of OSC 0
  return title.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

export class ProcessTerminal implements Terminal {
  columns: number;
  rows: number;
  kittyProtocolActive = false;

  private started = false;
  private wasRaw = false;
  private modesEnabled = false;
  private isInputTTY = false;
  private isOutputTTY = false;
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  private readonly handleData = (chunk: Buffer | string): void => {
    if (!this.onInput) return;
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.onInput(text);
  };

  private readonly handleResize = (): void => {
    this.columns = process.stdout.columns ?? 80;
    this.rows = process.stdout.rows ?? 24;
    this.onResize?.();
  };

  private readonly handleExit = (): void => {
    this.restoreTerminal();
  };

  private readonly handleUncaughtException = (): void => {
    this.restoreTerminal();
  };

  private readonly handleSigint = (): void => {
    this.stop();
    if (process.listenerCount("SIGINT") === 0) {
      process.kill(process.pid, "SIGINT");
    }
  };

  private readonly handleSigterm = (): void => {
    this.stop();
    if (process.listenerCount("SIGTERM") === 0) {
      process.kill(process.pid, "SIGTERM");
    }
  };

  private readonly handleSighup = (): void => {
    this.stop();
    if (process.listenerCount("SIGHUP") === 0) {
      process.kill(process.pid, "SIGHUP");
    }
  };

  constructor() {
    this.columns = process.stdout.columns ?? 80;
    this.rows = process.stdout.rows ?? 24;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
    if (this.started) return;
    this.started = true;

    this.isInputTTY = Boolean(process.stdin.isTTY);
    this.isOutputTTY = Boolean(process.stdout.isTTY);
    this.columns = process.stdout.columns ?? 80;
    this.rows = process.stdout.rows ?? 24;

    if (this.isInputTTY && typeof process.stdin.setRawMode === "function") {
      this.wasRaw = Boolean(process.stdin.isRaw);
      try {
        process.stdin.setRawMode(true);
      } catch {
        // Ignore raw mode errors in unusual PTY environments
      }
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", this.handleData);
      process.stdin.resume();
    }

    if (this.isOutputTTY) {
      process.stdout.write(BRACKETED_PASTE_ENABLE + KITTY_PUSH_DISAMBIGUATE);
      this.kittyProtocolActive = true;
      this.modesEnabled = true;
      process.on("SIGWINCH", this.handleResize);
    }

    process.on("exit", this.handleExit);
    process.on("uncaughtExceptionMonitor", this.handleUncaughtException);
    process.on("SIGINT", this.handleSigint);
    process.on("SIGTERM", this.handleSigterm);
    process.on("SIGHUP", this.handleSighup);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;

    process.off("exit", this.handleExit);
    process.off("uncaughtExceptionMonitor", this.handleUncaughtException);
    process.off("SIGINT", this.handleSigint);
    process.off("SIGTERM", this.handleSigterm);
    process.off("SIGHUP", this.handleSighup);
    process.off("SIGWINCH", this.handleResize);

    if (this.isInputTTY) {
      process.stdin.off("data", this.handleData);
      if (typeof process.stdin.pause === "function") {
        process.stdin.pause();
      }
    }

    this.restoreTerminal();

    this.onInput = undefined;
    this.onResize = undefined;
  }

  private restoreTerminal(): void {
    if (this.modesEnabled) {
      this.modesEnabled = false;
      this.kittyProtocolActive = false;
      if (process.stdout.isTTY) {
        try {
          process.stdout.write(BRACKETED_PASTE_DISABLE + KITTY_POP + CURSOR_SHOW + "\x1b]0;\x07");
        } catch {
          // Ignore EPIPE / closed stdout during teardown
        }
      }
    }

    if (this.isInputTTY && process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(this.wasRaw);
      } catch {
        // Ignore teardown errors
      }
    }
  }

  async drainInput(maxMs = 200, idleMs = 20): Promise<void> {
    if (!this.isInputTTY || !process.stdin.isTTY) return;
    const start = Date.now();
    let lastByteAt = start;
    const onDrainChunk = (): void => {
      lastByteAt = Date.now();
    };
    process.stdin.on("data", onDrainChunk);
    try {
      while (Date.now() - start < maxMs) {
        if (Date.now() - lastByteAt >= idleMs) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, 10)));
      }
    } finally {
      process.stdin.off("data", onDrainChunk);
    }
  }

  write(data: string): void {
    if (!data) return;
    process.stdout.write(data);
  }

  moveBy(lines: number): void {
    if (!this.isOutputTTY || lines === 0) return;
    if (lines > 0) {
      process.stdout.write(`\x1b[${lines}B`);
    } else {
      process.stdout.write(`\x1b[${-lines}A`);
    }
  }

  hideCursor(): void {
    if (!this.isOutputTTY) return;
    process.stdout.write(CURSOR_HIDE);
  }

  showCursor(): void {
    if (!this.isOutputTTY) return;
    process.stdout.write(CURSOR_SHOW);
  }

  clearLine(): void {
    if (!this.isOutputTTY) return;
    process.stdout.write(`\r${ERASE_LINE}`);
  }

  clearFromCursor(): void {
    if (!this.isOutputTTY) return;
    process.stdout.write(ERASE_TO_END);
  }

  clearScreen(): void {
    if (!this.isOutputTTY) return;
    process.stdout.write("\x1b[H\x1b[J");
  }

  setTitle(title: string): void {
    if (!this.isOutputTTY) return;
    const safe = sanitizeOscTitle(title);
    process.stdout.write(`\x1b]0;${safe}\x07`);
  }

  setProgress(state: number, percent?: number): void {
    if (!this.isOutputTTY) return;
    const clamped =
      percent !== undefined ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
    process.stdout.write(`\x1b]9;4;${state};${clamped}\x07`);
  }

  setProgramStatus(_text?: string): void {
    // Optional terminal extension hook; no-op by default for broad terminal compatibility
  }
}

export type InputListener = (data: string) => { consume?: boolean; data?: string } | undefined;

export class TuiMainScreen extends Container {
  public readonly terminal: Terminal;
  private readonly showHardwareCursor: boolean;

  private focusedComponent: Component | null = null;
  private inputListeners = new Set<InputListener>();

  private started = false;
  private stopped = false;
  private cursorHidden = false;

  private previousLines: string[] = [];
  private cursorRow = 0;
  private viewportTop = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private lineClampCacheWidth = 0;
  private lineClampCache = new Map<string, string>();
  private lastRenderAt = 0;
  private pendingFullClear = false;
  private invalidatedForResize = false;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(terminal: Terminal, showHardwareCursor = false) {
    super();
    this.terminal = terminal;
    this.showHardwareCursor = showHardwareCursor;
  }

  setFocus(component: Component | null): void {
    this.focusedComponent = component;
  }

  addInputListener(fn: InputListener): () => void {
    this.inputListeners.add(fn);
    return () => {
      this.inputListeners.delete(fn);
    };
  }

  override invalidate(): void {
    super.invalidate();
  }

  start(): void {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    this.previousLines = [];
    this.cursorRow = 0;
    this.viewportTop = 0;
    this.lastWidth = 0;
    this.lastHeight = 0;
    this.lineClampCacheWidth = 0;
    this.lineClampCache = new Map();
    this.pendingFullClear = false;
    this.invalidatedForResize = false;

    this.terminal.start(
      (data) => this.handleInput(data),
      () => this.handleResize(),
    );

    if (!this.showHardwareCursor && !this.isPlainNonTty()) {
      this.terminal.hideCursor();
      this.cursorHidden = true;
    }

    this.doRender();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;

    if (this.renderTimer !== undefined) {
      clearTimeout(this.renderTimer);
      this.renderTimer = undefined;
    }

    if (this.started) {
      // Park cursor neatly below the live region before handing control back to the shell
      if (!this.isPlainNonTty() && this.previousLines.length > 0) {
        const dy = this.previousLines.length - 1 - this.cursorRow;
        const moveDown = dy > 0 ? `\x1b[${dy}B` : "";
        this.terminal.write(`${moveDown}\r\n`);
        this.cursorRow = this.previousLines.length;
      }

      if (this.cursorHidden) {
        this.terminal.showCursor();
        this.cursorHidden = false;
      }

      this.terminal.stop();
      this.started = false;
    }
  }

  /**
   * Clear the physical terminal viewport and reset diff tracking so the next
   * render paints cleanly from the top (used by /clear).
   */
  resetScreen(): void {
    this.previousLines = [];
    this.cursorRow = 0;
    this.viewportTop = 0;
    this.pendingFullClear = false;
    this.invalidate();
    if (!this.isPlainNonTty() && this.started) {
      this.terminal.write("\x1b[2J\x1b[H");
    }
    this.requestRender(true);
  }

  requestRender(force = false): void {
    if (this.stopped || !this.started) return;
    if (force) {
      this.pendingFullClear = true;
    }
    if (this.renderTimer !== undefined) return;

    const elapsed = Date.now() - this.lastRenderAt;
    const delay =
      this.lastRenderAt === 0 || elapsed >= RENDER_THROTTLE_MS
        ? 0
        : RENDER_THROTTLE_MS - elapsed;

    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (!this.stopped && this.started) {
        this.doRender();
      }
    }, delay);
    if (typeof this.renderTimer.unref === "function") {
      this.renderTimer.unref();
    }
  }

  override render(width?: number): string[] {
    const targetWidth = Math.max(0, width ?? this.terminal.columns);
    if (targetWidth <= 0) return [];
    const raw = super.render(targetWidth);
    const shouldUpdateCache = width === undefined || targetWidth === this.terminal.columns;
    const prevCache = this.lineClampCacheWidth === targetWidth ? this.lineClampCache : undefined;
    const nextCache = shouldUpdateCache ? new Map<string, string>() : undefined;
    const out = new Array<string>(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const line = raw[i];
      let clamped = prevCache?.get(line) ?? nextCache?.get(line);
      if (clamped === undefined) {
        clamped = visibleWidth(line) > targetWidth ? truncateToWidth(line, targetWidth, "") : line;
      }
      nextCache?.set(line, clamped);
      out[i] = clamped;
    }
    if (nextCache) {
      this.lineClampCacheWidth = targetWidth;
      this.lineClampCache = nextCache;
    }
    return out;
  }

  private isPlainNonTty(): boolean {
    return this.terminal instanceof ProcessTerminal && !process.stdout.isTTY;
  }

  private shouldUseSyncOutput(): boolean {
    if (process.env.ZELLIJ) return false;
    if (this.isPlainNonTty()) return false;
    return true;
  }

  private handleInput(data: string): void {
    if (this.stopped) return;
    let current = data;
    for (const listener of this.inputListeners) {
      const result = listener(current);
      if (result?.consume) {
        return;
      }
      if (result?.data !== undefined) {
        current = result.data;
      }
    }

    const focused = this.focusedComponent;
    if (!focused?.handleInput) return;
    if (!focused.wantsKeyRelease && KITTY_KEY_RELEASE_RE.test(current)) {
      return;
    }
    focused.handleInput(current);
  }

  private handleResize(): void {
    if (this.stopped) return;
    this.invalidate();
    this.invalidatedForResize = true;
    this.pendingFullClear = true;
    this.requestRender(true);
  }

  private wrapSync(payload: string): string {
    if (!payload) return "";
    if (!this.shouldUseSyncOutput()) return payload;
    return `${SYNC_START}${payload}${SYNC_END}`;
  }

  private doRender(): void {
    if (this.stopped) return;

    const width = Math.max(0, this.terminal.columns);
    const viewportHeight = Math.max(
      1,
      Number.isFinite(this.terminal.rows) ? Math.floor(this.terminal.rows) : 24,
    );
    const maxCursorMove = viewportHeight - 1;
    const widthChanged = this.lastWidth !== 0 && this.lastWidth !== width;
    const heightChanged = this.lastHeight !== 0 && this.lastHeight !== viewportHeight;

    if (widthChanged && !this.invalidatedForResize) {
      this.invalidate();
    }
    this.invalidatedForResize = false;

    const nextLines = this.render(width);
    const prevLines = this.previousLines;
    this.lastRenderAt = Date.now();

    if (this.isPlainNonTty()) {
      const changed =
        nextLines.length !== prevLines.length ||
        nextLines.some((line, i) => line !== prevLines[i]);
      if (changed && nextLines.length > 0) {
        this.terminal.write(`${nextLines.join("\n")}\n`);
      }
      this.previousLines = nextLines;
      this.lastWidth = width;
      this.lastHeight = viewportHeight;
      return;
    }

    // First paint: draw directly with no \x1b[2J clear
    if (prevLines.length === 0) {
      this.pendingFullClear = false;
      if (nextLines.length > 0) {
        this.terminal.write(this.wrapSync(nextLines.join("\r\n")));
        this.cursorRow = nextLines.length - 1;
        this.viewportTop = Math.max(0, nextLines.length - viewportHeight);
      } else {
        this.cursorRow = 0;
        this.viewportTop = 0;
      }
      this.previousLines = nextLines;
      this.lastWidth = width;
      this.lastHeight = viewportHeight;
      return;
    }

    // Width/height change / SIGWINCH / forced redraw: clear visible viewport from viewportTop
    // with ED0 (\x1b[J) and repaint only the visible tail so scrollback is never duplicated.
    if (widthChanged || heightChanged || this.pendingFullClear) {
      this.pendingFullClear = false;
      let out = "";
      const up = Math.min(Math.max(0, this.cursorRow - this.viewportTop), maxCursorMove);
      if (up > 0) {
        out += `\x1b[${up}A`;
      }
      out += `\r${ERASE_TO_END}`;
      const visibleStart = Math.max(0, nextLines.length - viewportHeight);
      const visibleSlice = nextLines.slice(visibleStart);
      if (visibleSlice.length > 0) {
        out += visibleSlice.join("\r\n");
        this.cursorRow = nextLines.length - 1;
        this.viewportTop = visibleStart;
      } else {
        this.cursorRow = 0;
        this.viewportTop = 0;
      }
      this.terminal.write(this.wrapSync(out));
      this.previousLines = nextLines;
      this.lastWidth = width;
      this.lastHeight = viewportHeight;
      return;
    }

    // Normal incremental diff repaint
    const prevLen = prevLines.length;
    const nextLen = nextLines.length;
    const viewportTop = Math.max(this.viewportTop, Math.max(0, prevLen - viewportHeight));
    let changedRows: number[] = [];
    for (let i = 0; i < nextLen; i++) {
      if (i >= prevLen || nextLines[i] !== prevLines[i]) {
        changedRows.push(i);
      }
    }
    const shrunk = nextLen < prevLen;

    if (changedRows.length === 0 && !shrunk) {
      this.lastWidth = width;
      this.lastHeight = viewportHeight;
      return;
    }

    // Rows above viewportTop are already in scrollback; never emit CUU past viewportTop.
    const hasScrollbackChange = changedRows.length > 0 && changedRows[0] < viewportTop;
    const shrunkIntoScrollback = shrunk && nextLen < viewportTop;
    if (shrunkIntoScrollback) {
      let out = "";
      const up = Math.min(Math.max(0, this.cursorRow - viewportTop), maxCursorMove);
      if (up > 0) {
        out += `\x1b[${up}A`;
      }
      out += `\r${ERASE_TO_END}`;
      const visibleStart = Math.max(0, nextLen - viewportHeight);
      const visibleSlice = nextLines.slice(visibleStart);
      if (visibleSlice.length > 0) {
        out += visibleSlice.join("\r\n");
        this.cursorRow = nextLen - 1;
        this.viewportTop = visibleStart;
      } else {
        this.cursorRow = 0;
        this.viewportTop = 0;
      }
      this.previousLines = nextLines;
      this.lastWidth = width;
      this.lastHeight = viewportHeight;
      this.terminal.write(this.wrapSync(out));
      return;
    }

    if (hasScrollbackChange) {
      changedRows = changedRows.filter((row) => row >= viewportTop);
      if (changedRows.length === 0 && !shrunk) {
        this.previousLines = nextLines;
        this.lastWidth = width;
        this.lastHeight = viewportHeight;
        return;
      }
    }

    let out = "";
    let cur = this.cursorRow;
    let maxKnownRow = prevLen - 1;

    const moveTo = (target: number): void => {
      const dy = target - cur;
      if (dy < 0) {
        const up = Math.min(-dy, maxCursorMove);
        if (up > 0) out += `\x1b[${up}A`;
      } else if (dy > 0) {
        const down = Math.min(dy, maxCursorMove);
        if (down > 0) out += `\x1b[${down}B`;
      }
      out += "\r";
      cur = target;
    };

    for (const row of changedRows) {
      if (row > maxKnownRow) {
        // Use \r\n to advance past the previous bottom row so the viewport scrolls if needed
        moveTo(maxKnownRow);
        out += "\r\n".repeat(row - maxKnownRow);
        cur = row;
        maxKnownRow = row;
        out += `${ERASE_LINE}${nextLines[row]}`;
      } else {
        moveTo(row);
        out += `${ERASE_LINE}${nextLines[row]}`;
      }
    }

    if (shrunk) {
      if (nextLen === 0) {
        moveTo(0);
        out += ERASE_TO_END;
      } else {
        moveTo(nextLen);
        out += ERASE_TO_END;
        moveTo(nextLen - 1);
      }
    } else if (nextLen > 0 && cur !== nextLen - 1) {
      moveTo(nextLen - 1);
    }

    this.cursorRow = cur;
    this.viewportTop =
      nextLen === 0
        ? 0
        : Math.max(this.viewportTop, Math.max(0, nextLen - viewportHeight));
    this.previousLines = nextLines;
    this.lastWidth = width;
    this.lastHeight = viewportHeight;
    this.terminal.write(this.wrapSync(out));
  }
}

export type TUI = TuiMainScreen;

export class Loader implements Component {
  private tui: TUI;
  private spinnerColorFn: (s: string) => string;
  private textColorFn: (s: string) => string;
  private message: string;
  private frameIndex = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    tui: TUI,
    spinnerColorFn: (s: string) => string,
    textColorFn: (s: string) => string,
    message = "Loading...",
  ) {
    this.tui = tui;
    this.spinnerColorFn = spinnerColorFn;
    this.textColorFn = textColorFn;
    this.message = sanitizeControl(message, { multiline: false });
  }

  setMessage(message: string): void {
    this.message = sanitizeControl(message, { multiline: false });
    this.tui.requestRender();
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      this.frameIndex = (this.frameIndex + 1) % SPINNER_FRAMES.length;
      this.tui.requestRender();
    }, LOADER_INTERVAL_MS);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
    this.tui.requestRender();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (width <= 0) return [];
    const frame = SPINNER_FRAMES[this.frameIndex];
    const raw = this.message
      ? `${this.spinnerColorFn(frame)} ${this.textColorFn(this.message)}`
      : this.spinnerColorFn(frame);
    const line = visibleWidth(raw) > width ? truncateToWidth(raw, width, "…") : raw;
    return [line];
  }
}
