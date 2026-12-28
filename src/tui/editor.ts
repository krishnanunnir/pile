import { sanitizeControl, truncateToWidth, visibleWidth } from "./ansi.js";
import type { Component, TUI } from "./engine.js";
import { matchesKey } from "./keys.js";

export interface AutocompleteItem {
  value: string;
  label: string;
  description?: string;
  requiresArg?: boolean;
}

export interface AutocompleteSuggestions {
  items: AutocompleteItem[];
  prefix: string;
}

export interface AutocompleteProvider {
  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): AutocompleteSuggestions | null;
  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number };
}

export interface EditorTheme {
  borderColor: (s: string) => string;
  prompt?: (s: string) => string;
  placeholder?: (s: string) => string;
  selectList: {
    selectedPrefix: (s: string) => string;
    selectedText: (s: string) => string;
    description: (s: string) => string;
    scrollInfo: (s: string) => string;
    noMatch: (s: string) => string;
  };
}

export interface EditorOptions {
  paddingX?: number;
  autocompleteMaxVisible?: number;
  placeholder?: string;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PASTE_COLLAPSE_LINES = 4;
const PASTE_COLLAPSE_CHARS = 400;
const PASTE_TOKEN_RE = /\[Pasted #\d+ · \+\d+ lines\]/g;
const PASTE_TOKEN_END_RE = /\[Pasted #\d+ · \+\d+ lines\]$/;
const PROMPT_TEXT = "› ";
const CONTINUATION_TEXT = "  ";
const DEFAULT_AUTOCOMPLETE_MAX_VISIBLE = 6;
const MAX_HISTORY = 200;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const WHITESPACE_RE = /\s/u;

interface GraphemeSeg {
  segment: string;
  index: number;
}

function segmentGraphemes(str: string): GraphemeSeg[] {
  const out: GraphemeSeg[] = [];
  for (const seg of graphemeSegmenter.segment(str)) {
    out.push({ segment: seg.segment, index: seg.index });
  }
  return out;
}

function prevGraphemeOffset(line: string, col: number): number {
  if (col <= 0) return 0;
  const clamped = Math.min(col, line.length);
  const segs = segmentGraphemes(line);
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i].index < clamped) {
      return segs[i].index;
    }
  }
  return 0;
}

function nextGraphemeOffset(line: string, col: number): number {
  if (col >= line.length) return line.length;
  const clamped = Math.max(0, col);
  const segs = segmentGraphemes(line);
  for (let i = 0; i < segs.length; i++) {
    const end = segs[i].index + segs[i].segment.length;
    if (end > clamped) {
      return end;
    }
  }
  return line.length;
}

function clampToGraphemeBoundary(line: string, col: number): number {
  if (col <= 0) return 0;
  if (col >= line.length) return line.length;
  const segs = segmentGraphemes(line);
  for (let i = 0; i < segs.length; i++) {
    const start = segs[i].index;
    const end = start + segs[i].segment.length;
    if (col === start) return start;
    if (col < end) return start;
  }
  return line.length;
}

function prevWordOffset(line: string, col: number): number {
  const segs = segmentGraphemes(line);
  let i = segs.length;
  for (let k = 0; k < segs.length; k++) {
    if (segs[k].index >= col) {
      i = k;
      break;
    }
  }
  // Skip whitespace backward
  while (i > 0 && WHITESPACE_RE.test(segs[i - 1].segment)) {
    i--;
  }
  if (i === 0) return 0;
  const targetIsWord = WORD_CHAR_RE.test(segs[i - 1].segment);
  while (i > 0) {
    const ch = segs[i - 1].segment;
    if (WHITESPACE_RE.test(ch)) break;
    if (WORD_CHAR_RE.test(ch) !== targetIsWord) break;
    i--;
  }
  return segs[i].index;
}

function nextWordOffset(line: string, col: number): number {
  const segs = segmentGraphemes(line);
  let i = 0;
  while (i < segs.length && segs[i].index < col) {
    i++;
  }
  // Skip whitespace forward
  while (i < segs.length && WHITESPACE_RE.test(segs[i].segment)) {
    i++;
  }
  if (i >= segs.length) return line.length;
  const targetIsWord = WORD_CHAR_RE.test(segs[i].segment);
  while (i < segs.length) {
    const ch = segs[i].segment;
    if (WHITESPACE_RE.test(ch)) break;
    if (WORD_CHAR_RE.test(ch) !== targetIsWord) break;
    i++;
  }
  return i < segs.length ? segs[i].index : line.length;
}

function sanitizePasteText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  // Preserve literal tabs and newlines while stripping unsafe ANSI/control sequences.
  return normalized
    .split("\t")
    .map((part) => sanitizeControl(part, { multiline: true }))
    .join("\t");
}

function isEscapeSequence(data: string): boolean {
  return data.startsWith("\x1b") || data.startsWith("\x9b") || data.startsWith("\x9d");
}

function isKittyReleaseEvent(data: string): boolean {
  return /^\x1b\[[0-9;]*:3u$/.test(data) || /^\x1b\[[0-9;]*:3[~A-Za-z]$/.test(data);
}

interface VisualRow {
  text: string;
  startCol: number;
  endCol: number;
  lineIndex: number;
  isFirstOfLine: boolean;
}

function wrapLogicalLine(
  line: string,
  lineIndex: number,
  maxWidth: number,
  hasCursor: boolean,
  cursorCol: number,
): VisualRow[] {
  const safeWidth = Math.max(1, maxWidth);
  if (line.length === 0) {
    return [
      {
        text: "",
        startCol: 0,
        endCol: 0,
        lineIndex,
        isFirstOfLine: true,
      },
    ];
  }

  const segs = segmentGraphemes(line);
  const rows: VisualRow[] = [];
  let rowStart = 0;
  let rowWidth = 0;
  let rowText = "";
  let first = true;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const segW = visibleWidth(seg.segment);
    const colStart = seg.index;
    const colEnd = seg.index + seg.segment.length;

    if (rowText.length > 0 && rowWidth + segW > safeWidth) {
      rows.push({
        text: rowText,
        startCol: rowStart,
        endCol: colStart,
        lineIndex,
        isFirstOfLine: first,
      });
      first = false;
      rowStart = colStart;
      rowText = seg.segment;
      rowWidth = segW;
    } else {
      rowText += seg.segment;
      rowWidth += segW;
    }

    // If this was the last grapheme and the cursor sits at end-of-line on a completely full row,
    // spill an empty row so the end-of-line block cursor still fits inside safeWidth.
    if (i === segs.length - 1 && hasCursor && cursorCol >= line.length && rowWidth >= safeWidth) {
      rows.push({
        text: rowText,
        startCol: rowStart,
        endCol: colEnd,
        lineIndex,
        isFirstOfLine: first,
      });
      rows.push({
        text: "",
        startCol: line.length,
        endCol: line.length,
        lineIndex,
        isFirstOfLine: false,
      });
      return rows;
    }
  }

  rows.push({
    text: rowText,
    startCol: rowStart,
    endCol: line.length,
    lineIndex,
    isFirstOfLine: first,
  });

  return rows;
}

function renderRowWithCursor(text: string, startCol: number, cursorCol: number): string {
  const relCol = Math.max(0, Math.min(text.length, cursorCol - startCol));
  if (relCol >= text.length) {
    return `${text}\x1b[7m \x1b[27m`;
  }
  const nextCol = nextGraphemeOffset(text, relCol);
  const before = text.slice(0, relCol);
  const at = text.slice(relCol, nextCol);
  const after = text.slice(nextCol);
  return `${before}\x1b[7m${at}\x1b[27m${after}`;
}

export class Editor implements Component {
  private tui: TUI;
  private themeInput: EditorTheme | (() => EditorTheme);
  private paddingX: number;
  private autocompleteMaxVisible: number;
  private placeholder?: string;

  public onSubmit?: (text: string) => void;
  public onChange?: (text: string) => void;

  private lines: string[] = [""];
  private cursorLine = 0;
  private cursorCol = 0;
  private preferredCol: number | null = null;

  private history: string[] = [];
  private historyIndex = -1;
  private draft = "";

  private stashedText: string | null = null;
  private stashedPastes: Map<string, string> | null = null;

  private pastes = new Map<string, string>();
  private pasteCounter = 0;
  private inBracketedPaste = false;
  private pasteBuffer = "";

  private autocompleteProvider: AutocompleteProvider | null = null;
  private autocompleteItems: AutocompleteItem[] = [];
  private autocompletePrefix = "";
  private autocompleteSelected = 0;

  constructor(
    tui: TUI,
    theme: EditorTheme | (() => EditorTheme),
    options?: EditorOptions,
  ) {
    this.tui = tui;
    this.themeInput = theme;
    this.paddingX = Math.max(0, options?.paddingX ?? 0);
    this.autocompleteMaxVisible = Math.max(
      1,
      options?.autocompleteMaxVisible ?? DEFAULT_AUTOCOMPLETE_MAX_VISIBLE,
    );
    this.placeholder = options?.placeholder;
  }

  private getTheme(): EditorTheme {
    return typeof this.themeInput === "function" ? this.themeInput() : this.themeInput;
  }

  setAutocompleteProvider(p: AutocompleteProvider | null): void {
    this.autocompleteProvider = p;
    if (!p) {
      this.dismissAutocomplete();
    } else {
      this.updateAutocomplete();
    }
  }

  setPlaceholder(text?: string): void {
    this.placeholder = text;
    this.tui.requestRender();
  }

  setText(text: string): void {
    const normalized = text.replace(/\r\n?/g, "\n");
    this.lines = normalized.split("\n");
    if (this.lines.length === 0) this.lines = [""];
    this.cursorLine = this.lines.length - 1;
    this.cursorCol = this.lines[this.cursorLine].length;
    this.preferredCol = null;
    this.historyIndex = -1;
    this.draft = "";
    this.pruneOrphanPastes();
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  getText(): string {
    return this.lines.join("\n");
  }

  getExpandedText(): string {
    const raw = this.getText();
    if (this.pastes.size === 0) return raw;
    return raw.replace(PASTE_TOKEN_RE, (token) => this.pastes.get(token) ?? token);
  }

  addToHistory(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.history.length > 0 && this.history[this.history.length - 1] === text) {
      return;
    }
    this.history.push(text);
    if (this.history.length > MAX_HISTORY) {
      this.history.splice(0, this.history.length - MAX_HISTORY);
    }
  }

  isShowingAutocomplete(): boolean {
    return this.autocompleteItems.length > 0;
  }

  invalidate(): void {
    // Nothing cached that needs clearing; theme is resolved dynamically on render.
  }

  handlePaste(raw: string): void {
    const sanitized = sanitizePasteText(raw);
    if (!sanitized) return;

    const lineCount = sanitized.split("\n").length;
    if (lineCount > PASTE_COLLAPSE_LINES || sanitized.length > PASTE_COLLAPSE_CHARS) {
      this.pasteCounter += 1;
      const token = `[Pasted #${this.pasteCounter} · +${lineCount} lines]`;
      this.pastes.set(token, sanitized);
      this.insertText(token);
    } else {
      this.insertText(sanitized);
    }

    this.exitHistoryBrowse();
    this.preferredCol = null;
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (!data) return;

    // Handle active or embedded bracketed paste chunks synchronously.
    let remaining = data;
    while (remaining.length > 0) {
      if (this.inBracketedPaste) {
        const endIdx = remaining.indexOf(PASTE_END);
        if (endIdx === -1) {
          this.pasteBuffer += remaining;
          return;
        }
        this.pasteBuffer += remaining.slice(0, endIdx);
        const content = this.pasteBuffer;
        this.pasteBuffer = "";
        this.inBracketedPaste = false;
        this.handlePaste(content);
        remaining = remaining.slice(endIdx + PASTE_END.length);
        continue;
      }

      const startIdx = remaining.indexOf(PASTE_START);
      if (startIdx !== -1) {
        if (startIdx > 0) {
          this.processKeyData(remaining.slice(0, startIdx));
        }
        this.inBracketedPaste = true;
        this.pasteBuffer = "";
        remaining = remaining.slice(startIdx + PASTE_START.length);
        continue;
      }

      this.processKeyData(remaining);
      return;
    }
  }

  private processKeyData(data: string): void {
    if (!data) return;
    if (isKittyReleaseEvent(data)) return;

    // Autocomplete modal keys first
    if (this.isShowingAutocomplete()) {
      if (matchesKey(data, "escape")) {
        this.dismissAutocomplete();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "up")) {
        const len = this.autocompleteItems.length;
        this.autocompleteSelected = (this.autocompleteSelected - 1 + len) % len;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "down")) {
        const len = this.autocompleteItems.length;
        this.autocompleteSelected = (this.autocompleteSelected + 1) % len;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "tab")) {
        this.applySelectedAutocomplete(false);
        return;
      }
      if (
        matchesKey(data, "enter") &&
        !matchesKey(data, "shift+enter") &&
        !matchesKey(data, "alt+enter")
      ) {
        this.applySelectedAutocomplete(true);
        return;
      }
    }

    // Multiline newline triggers
    if (
      matchesKey(data, "shift+enter") ||
      matchesKey(data, "alt+enter") ||
      matchesKey(data, "ctrl+j")
    ) {
      this.insertNewline();
      return;
    }

    // Enter (submit, or newline when preceded by trailing backslash)
    if (matchesKey(data, "enter")) {
      const line = this.lines[this.cursorLine] ?? "";
      const before = line.slice(0, this.cursorCol);
      if (before.endsWith("\\")) {
        this.lines[this.cursorLine] = `${before.slice(0, -1)}${line.slice(this.cursorCol)}`;
        this.cursorCol -= 1;
        this.insertNewline();
        return;
      }
      this.submit();
      return;
    }

    // Stash / restore draft
    if (matchesKey(data, "ctrl+s")) {
      this.toggleStash();
      return;
    }

    // Word navigation
    if (matchesKey(data, "alt+left") || matchesKey(data, "alt+b")) {
      this.moveWordLeft();
      return;
    }
    if (matchesKey(data, "alt+right") || matchesKey(data, "alt+f")) {
      this.moveWordRight();
      return;
    }

    // Word kill
    if (matchesKey(data, "ctrl+w") || matchesKey(data, "alt+backspace")) {
      this.killWordBack();
      return;
    }

    // Kill to start / end of line
    if (matchesKey(data, "ctrl+u")) {
      this.killToLineStart();
      return;
    }
    if (matchesKey(data, "ctrl+k")) {
      this.killToLineEnd();
      return;
    }

    // Line start / end
    if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
      this.cursorCol = 0;
      this.preferredCol = null;
      this.updateAutocomplete();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
      this.preferredCol = null;
      this.updateAutocomplete();
      this.tui.requestRender();
      return;
    }

    // Vertical navigation + history at edges
    if (matchesKey(data, "up")) {
      this.moveUpOrHistory();
      return;
    }
    if (matchesKey(data, "down")) {
      this.moveDownOrHistory();
      return;
    }

    // Horizontal grapheme navigation
    if (matchesKey(data, "left")) {
      this.moveLeft();
      return;
    }
    if (matchesKey(data, "right")) {
      this.moveRight();
      return;
    }

    // Backspace / Delete
    if (matchesKey(data, "backspace")) {
      this.backspace();
      return;
    }
    if (matchesKey(data, "delete")) {
      this.deleteForward();
      return;
    }

    // Ignore unrecognized escape sequences and bare control bytes.
    if (isEscapeSequence(data)) return;
    if (matchesKey(data, "tab") || matchesKey(data, "escape")) return;

    const printable = this.extractPrintable(data);
    if (!printable) return;

    this.insertText(printable);
    this.exitHistoryBrowse();
    this.preferredCol = null;
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private extractPrintable(data: string): string {
    let out = "";
    for (const ch of data) {
      const code = ch.codePointAt(0) ?? 0;
      if (code === 0x09) {
        out += ch;
      } else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
        continue;
      } else {
        out += ch;
      }
    }
    return out;
  }

  private exitHistoryBrowse(): void {
    if (this.historyIndex !== -1) {
      this.historyIndex = -1;
      this.draft = "";
    }
  }

  private insertText(text: string): void {
    const parts = text.split("\n");
    const line = this.lines[this.cursorLine] ?? "";
    const before = line.slice(0, this.cursorCol);
    const after = line.slice(this.cursorCol);

    if (parts.length === 1) {
      this.lines[this.cursorLine] = `${before}${parts[0]}${after}`;
      this.cursorCol = before.length + parts[0].length;
    } else {
      const inserted = [
        `${before}${parts[0]}`,
        ...parts.slice(1, -1),
        `${parts[parts.length - 1]}${after}`,
      ];
      this.lines.splice(this.cursorLine, 1, ...inserted);
      this.cursorLine += parts.length - 1;
      this.cursorCol = parts[parts.length - 1].length;
    }
  }

  private insertNewline(): void {
    this.insertText("\n");
    this.exitHistoryBrowse();
    this.preferredCol = null;
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private submit(): void {
    const expanded = this.getExpandedText();
    this.lines = [""];
    this.cursorLine = 0;
    this.cursorCol = 0;
    this.preferredCol = null;
    this.historyIndex = -1;
    this.draft = "";
    this.pastes.clear();
    this.dismissAutocomplete();
    this.onChange?.("");
    this.onSubmit?.(expanded);
    this.tui.requestRender();
  }

  private applySelectedAutocomplete(fromEnter: boolean): void {
    const item = this.autocompleteItems[this.autocompleteSelected];
    const provider = this.autocompleteProvider;
    const prefix = this.autocompletePrefix;
    if (!item || !provider) {
      this.dismissAutocomplete();
      return;
    }

    const result = provider.applyCompletion(
      [...this.lines],
      this.cursorLine,
      this.cursorCol,
      item,
      prefix,
    );

    this.lines = result.lines.length > 0 ? result.lines : [""];
    this.cursorLine = Math.max(0, Math.min(this.lines.length - 1, result.cursorLine));
    this.cursorCol = Math.max(
      0,
      Math.min((this.lines[this.cursorLine] ?? "").length, result.cursorCol),
    );

    // Ensure commands requiring an argument leave a trailing space ready for typing.
    if (item.requiresArg) {
      const curLine = this.lines[this.cursorLine] ?? "";
      const before = curLine.slice(0, this.cursorCol);
      if (!before.endsWith(" ")) {
        const after = curLine.slice(this.cursorCol);
        this.lines[this.cursorLine] = `${before} ${after}`;
        this.cursorCol += 1;
      }
    }

    this.preferredCol = null;
    this.exitHistoryBrowse();
    this.dismissAutocomplete();

    const shouldSubmit =
      fromEnter &&
      prefix.startsWith("/") &&
      !item.requiresArg &&
      !prefix.startsWith("@");

    if (shouldSubmit) {
      this.submit();
      return;
    }

    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private updateAutocomplete(): void {
    if (!this.autocompleteProvider) {
      this.dismissAutocomplete();
      return;
    }
    const res = this.autocompleteProvider.getSuggestions(
      this.lines,
      this.cursorLine,
      this.cursorCol,
    );
    if (!res || res.items.length === 0) {
      this.dismissAutocomplete();
      return;
    }
    this.autocompleteItems = res.items;
    this.autocompletePrefix = res.prefix;
    if (this.autocompleteSelected >= res.items.length) {
      this.autocompleteSelected = 0;
    }
  }

  private dismissAutocomplete(): void {
    this.autocompleteItems = [];
    this.autocompletePrefix = "";
    this.autocompleteSelected = 0;
  }

  private moveLeft(): void {
    if (this.cursorCol > 0) {
      this.cursorCol = prevGraphemeOffset(this.lines[this.cursorLine] ?? "", this.cursorCol);
    } else if (this.cursorLine > 0) {
      this.cursorLine -= 1;
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
    }
    this.preferredCol = null;
    this.updateAutocomplete();
    this.tui.requestRender();
  }

  private moveRight(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < line.length) {
      this.cursorCol = nextGraphemeOffset(line, this.cursorCol);
    } else if (this.cursorLine < this.lines.length - 1) {
      this.cursorLine += 1;
      this.cursorCol = 0;
    }
    this.preferredCol = null;
    this.updateAutocomplete();
    this.tui.requestRender();
  }

  private moveWordLeft(): void {
    if (this.cursorCol > 0) {
      this.cursorCol = prevWordOffset(this.lines[this.cursorLine] ?? "", this.cursorCol);
    } else if (this.cursorLine > 0) {
      this.cursorLine -= 1;
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
    }
    this.preferredCol = null;
    this.updateAutocomplete();
    this.tui.requestRender();
  }

  private moveWordRight(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < line.length) {
      this.cursorCol = nextWordOffset(line, this.cursorCol);
    } else if (this.cursorLine < this.lines.length - 1) {
      this.cursorLine += 1;
      this.cursorCol = 0;
    }
    this.preferredCol = null;
    this.updateAutocomplete();
    this.tui.requestRender();
  }

  private moveUpOrHistory(): void {
    if (this.cursorLine > 0) {
      const targetCol = this.preferredCol ?? this.cursorCol;
      this.cursorLine -= 1;
      const targetLine = this.lines[this.cursorLine] ?? "";
      this.cursorCol = clampToGraphemeBoundary(
        targetLine,
        Math.min(targetCol, targetLine.length),
      );
      this.preferredCol = targetCol;
      this.updateAutocomplete();
      this.tui.requestRender();
      return;
    }

    if (this.history.length === 0) return;

    if (this.historyIndex === -1) {
      this.draft = this.getText();
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex -= 1;
    } else {
      return;
    }

    const entry = this.history[this.historyIndex];
    this.lines = entry.split("\n");
    this.cursorLine = 0;
    this.cursorCol = (this.lines[0] ?? "").length;
    this.preferredCol = null;
    this.dismissAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private moveDownOrHistory(): void {
    if (this.cursorLine < this.lines.length - 1) {
      const targetCol = this.preferredCol ?? this.cursorCol;
      this.cursorLine += 1;
      const targetLine = this.lines[this.cursorLine] ?? "";
      this.cursorCol = clampToGraphemeBoundary(
        targetLine,
        Math.min(targetCol, targetLine.length),
      );
      this.preferredCol = targetCol;
      this.updateAutocomplete();
      this.tui.requestRender();
      return;
    }

    if (this.historyIndex === -1) return;

    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      const entry = this.history[this.historyIndex];
      this.lines = entry.split("\n");
    } else {
      this.lines = this.draft.split("\n");
      this.historyIndex = -1;
      this.draft = "";
    }

    this.cursorLine = this.lines.length - 1;
    this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
    this.preferredCol = null;
    this.dismissAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private matchPasteTokenBeforeCursor(): string | null {
    const before = (this.lines[this.cursorLine] ?? "").slice(0, this.cursorCol);
    const match = PASTE_TOKEN_END_RE.exec(before);
    if (!match) return null;
    return this.pastes.has(match[0]) ? match[0] : null;
  }

  private backspace(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol > 0) {
      const token = this.matchPasteTokenBeforeCursor();
      if (token) {
        const start = this.cursorCol - token.length;
        this.lines[this.cursorLine] = `${line.slice(0, start)}${line.slice(this.cursorCol)}`;
        this.cursorCol = start;
        this.pruneOrphanPastes();
      } else {
        const prev = prevGraphemeOffset(line, this.cursorCol);
        this.lines[this.cursorLine] = `${line.slice(0, prev)}${line.slice(this.cursorCol)}`;
        this.cursorCol = prev;
      }
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
      return;
    }

    if (this.cursorLine > 0) {
      const prevLine = this.lines[this.cursorLine - 1] ?? "";
      this.cursorCol = prevLine.length;
      this.lines[this.cursorLine - 1] = `${prevLine}${line}`;
      this.lines.splice(this.cursorLine, 1);
      this.cursorLine -= 1;
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
    }
  }

  private deleteForward(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < line.length) {
      const next = nextGraphemeOffset(line, this.cursorCol);
      this.lines[this.cursorLine] = `${line.slice(0, this.cursorCol)}${line.slice(next)}`;
      this.pruneOrphanPastes();
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
      return;
    }

    if (this.cursorLine < this.lines.length - 1) {
      const nextLine = this.lines[this.cursorLine + 1] ?? "";
      this.lines[this.cursorLine] = `${line}${nextLine}`;
      this.lines.splice(this.cursorLine + 1, 1);
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
    }
  }

  private killWordBack(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol > 0) {
      const token = this.matchPasteTokenBeforeCursor();
      if (token) {
        const start = this.cursorCol - token.length;
        this.lines[this.cursorLine] = `${line.slice(0, start)}${line.slice(this.cursorCol)}`;
        this.cursorCol = start;
        this.pruneOrphanPastes();
      } else {
        const start = prevWordOffset(line, this.cursorCol);
        this.lines[this.cursorLine] = `${line.slice(0, start)}${line.slice(this.cursorCol)}`;
        this.cursorCol = start;
      }
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
      return;
    }
    if (this.cursorLine > 0) {
      this.backspace();
    }
  }

  private killToLineStart(): void {
    if (this.cursorCol === 0) return;
    const line = this.lines[this.cursorLine] ?? "";
    this.lines[this.cursorLine] = line.slice(this.cursorCol);
    this.cursorCol = 0;
    this.pruneOrphanPastes();
    this.exitHistoryBrowse();
    this.preferredCol = null;
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private killToLineEnd(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < line.length) {
      this.lines[this.cursorLine] = line.slice(0, this.cursorCol);
      this.pruneOrphanPastes();
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
    } else if (this.cursorLine < this.lines.length - 1) {
      this.deleteForward();
    }
  }

  private toggleStash(): void {
    const current = this.getText();
    if (current.length > 0) {
      this.stashedText = current;
      this.stashedPastes = new Map(this.pastes);
      this.lines = [""];
      this.cursorLine = 0;
      this.cursorCol = 0;
      this.pastes.clear();
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.dismissAutocomplete();
      this.onChange?.("");
      this.tui.requestRender();
    } else if (this.stashedText !== null) {
      this.lines = this.stashedText.split("\n");
      this.pastes = this.stashedPastes ? new Map(this.stashedPastes) : new Map();
      this.stashedText = null;
      this.stashedPastes = null;
      this.cursorLine = this.lines.length - 1;
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
      this.exitHistoryBrowse();
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
    }
  }

  private pruneOrphanPastes(): void {
    if (this.pastes.size === 0) return;
    const text = this.getText();
    for (const token of this.pastes.keys()) {
      if (!text.includes(token)) {
        this.pastes.delete(token);
      }
    }
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    const theme = this.getTheme();
    const out: string[] = [];

    const padX = width >= 6 ? Math.min(this.paddingX, Math.floor((width - 4) / 2)) : 0;
    const padStr = " ".repeat(padX);
    const innerWidth = Math.max(1, width - padX * 2);
    const showPrompt = innerWidth >= 3;
    const prefixWidth = showPrompt ? 2 : 0;
    const contentWidth = Math.max(1, innerWidth - prefixWidth);

    const promptStyled = showPrompt
      ? theme.prompt
        ? theme.prompt(PROMPT_TEXT)
        : PROMPT_TEXT
      : "";
    const indentStyled = showPrompt ? CONTINUATION_TEXT : "";

    const border = theme.borderColor("─".repeat(width));
    out.push(this.fitLine(border, width));

    const isEmpty = this.lines.length === 1 && this.lines[0].length === 0;
    if (isEmpty && this.placeholder) {
      const stylePlaceholder = theme.placeholder ?? theme.borderColor;
      const availableForPlaceholder = Math.max(0, contentWidth - 1);
      const placeholderText =
        availableForPlaceholder > 0
          ? stylePlaceholder(truncateToWidth(this.placeholder, availableForPlaceholder, "…"))
          : "";
      out.push(this.fitLine(`${padStr}${promptStyled}\x1b[7m \x1b[27m${placeholderText}`, width));
    } else {
      let visualIndex = 0;
      for (let li = 0; li < this.lines.length; li++) {
        const line = this.lines[li];
        const hasCursor = li === this.cursorLine;
        const rows = wrapLogicalLine(line, li, contentWidth, hasCursor, this.cursorCol);

        for (let ri = 0; ri < rows.length; ri++) {
          const row = rows[ri];
          const prefix = visualIndex === 0 ? promptStyled : indentStyled;
          const isCursorRow =
            hasCursor &&
            this.cursorCol >= row.startCol &&
            (this.cursorCol < row.endCol || ri === rows.length - 1);

          const body = isCursorRow
            ? renderRowWithCursor(row.text, row.startCol, this.cursorCol)
            : row.text;

          out.push(this.fitLine(`${padStr}${prefix}${body}`, width));
          visualIndex++;
        }
      }
    }

    // Inline autocomplete popup directly below composer content
    if (this.isShowingAutocomplete()) {
      const popupLines = this.renderAutocomplete(theme, width, padStr, prefixWidth);
      for (const line of popupLines) {
        out.push(this.fitLine(line, width));
      }
    }

    out.push(this.fitLine(border, width));
    return out;
  }

  private renderAutocomplete(
    theme: EditorTheme,
    width: number,
    padStr: string,
    prefixWidth: number,
  ): string[] {
    const items = this.autocompleteItems;
    const total = items.length;
    if (total === 0) return [];

    const maxVis = this.autocompleteMaxVisible;
    let start = 0;
    if (total > maxVis) {
      start = Math.max(0, Math.min(total - maxVis, this.autocompleteSelected - Math.floor(maxVis / 2)));
    }
    const end = Math.min(total, start + maxVis);

    const padX = padStr.length;
    const usable = Math.max(1, width - padX * 2);
    const leftIndent = prefixWidth > 0 && usable > 4 ? " ".repeat(Math.max(0, prefixWidth - 2)) : "";
    const rowWidth = Math.max(1, usable - visibleWidth(leftIndent));

    const maxLabelWidth = Math.min(
      Math.max(8, Math.floor(rowWidth * 0.45)),
      items.slice(start, end).reduce((m, it) => Math.max(m, visibleWidth(it.label)), 0),
    );

    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      const item = items[i];
      const selected = i === this.autocompleteSelected;
      const marker = selected ? theme.selectList.selectedPrefix("▸ ") : "  ";
      const markerW = 2;

      const labelRaw = truncateToWidth(item.label, Math.max(1, rowWidth - markerW), "…");
      const labelW = visibleWidth(labelRaw);
      const labelStyled = selected ? theme.selectList.selectedText(labelRaw) : labelRaw;

      let descPart = "";
      if (item.description) {
        const gap = Math.max(2, maxLabelWidth - labelW + 2);
        const remainingForDesc = rowWidth - markerW - labelW - gap;
        if (remainingForDesc >= 4) {
          const descRaw = truncateToWidth(item.description, remainingForDesc, "…");
          descPart = `${" ".repeat(gap)}${theme.selectList.description(descRaw)}`;
        }
      }

      lines.push(`${padStr}${leftIndent}${marker}${labelStyled}${descPart}`);
    }

    if (total > maxVis) {
      const info = `(${start + 1}-${end}/${total})`;
      const infoStyled = theme.selectList.scrollInfo(`  ${info}`);
      lines.push(`${padStr}${leftIndent}${infoStyled}`);
    }

    return lines;
  }

  private fitLine(line: string, width: number): string {
    if (visibleWidth(line) <= width) return line;
    return truncateToWidth(line, width, "…");
  }
}
