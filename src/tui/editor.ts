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
const TAB_DISPLAY_WIDTH = 4;
const TAB_DISPLAY = " ".repeat(TAB_DISPLAY_WIDTH);
const PROMPT_TEXT = "❯ ";
const CONTINUATION_TEXT = "  ";
const DEFAULT_AUTOCOMPLETE_MAX_VISIBLE = 6;
const MAX_HISTORY = 200;
const MAX_UNDO = 100;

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

function expandTabsForDisplay(text: string): string {
  return text.includes("\t") ? text.replace(/\t/g, TAB_DISPLAY) : text;
}

function isKittyReleaseEvent(data: string): boolean {
  return /^\x1b\[[0-9:]*;[0-9]*:3(?:;[0-9:]*)?[uA-Z~]$/.test(data);
}

function tokenizeKeyData(data: string): string[] {
  if (data.length <= 1) return data ? [data] : [];
  if (!/[\x00-\x1f\x7f-\x9f]/.test(data)) return [data];

  const tokens: string[] = [];
  let i = 0;
  while (i < data.length) {
    const ch = data[i];
    const code = ch.charCodeAt(0);

    if (code === 0x1b) {
      if (i + 1 >= data.length) {
        tokens.push("\x1b");
        i += 1;
        continue;
      }
      const next = data[i + 1];
      if (next === "\x1b" && data[i + 2] === "[") {
        const m = /^\x1b\x1b\[[0-?]*[ -/]*[@-~]/.exec(data.slice(i));
        if (m) {
          tokens.push(m[0]);
          i += m[0].length;
          continue;
        }
      }
      if (next === "[") {
        const m = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(data.slice(i));
        if (m) {
          tokens.push(m[0]);
          i += m[0].length;
          continue;
        }
        tokens.push("\x1b");
        i += 1;
        continue;
      }
      if (next === "]" || next === "P" || next === "_" || next === "^" || next === "X") {
        const termRe =
          next === "]"
            ? /^\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)/
            : /^\x1b[P_^X][\s\S]*?(?:\x1b\\|\x9c)/;
        const m = termRe.exec(data.slice(i));
        if (m) {
          // Drop embedded terminated OSC/DCS/APC/PM/SOS sequences cleanly.
          i += m[0].length;
          continue;
        }
      }
      if (next === "O" && i + 2 < data.length) {
        tokens.push(data.slice(i, i + 3));
        i += 3;
        continue;
      }
      const cp = data.codePointAt(i + 1);
      const len = cp !== undefined && cp > 0xffff ? 3 : 2;
      tokens.push(data.slice(i, i + len));
      i += len;
      continue;
    }

    if (code === 0x9b) {
      const m = /^\x9b[0-?]*[ -/]*[@-~]/.exec(data.slice(i));
      if (m) {
        tokens.push(m[0]);
        i += m[0].length;
        continue;
      }
      tokens.push(ch);
      i += 1;
      continue;
    }

    // Preserve CRLF line endings from non-bracketed multiline chunks as newlines (not Enter submit).
    if (code === 0x0d && data[i + 1] === "\n") {
      tokens.push("\n");
      i += 2;
      continue;
    }

    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      tokens.push(ch);
      i += 1;
      continue;
    }

    let j = i;
    while (j < data.length) {
      const c = data.charCodeAt(j);
      if (c === 0x09) {
        j += 1;
        continue;
      }
      if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) break;
      j += 1;
    }
    tokens.push(data.slice(i, j));
    i = j;
  }
  return tokens;
}

interface PasteSpan {
  id: number;
  line: number;
  start: number;
  end: number;
  content: string;
}

interface EditorSnapshot {
  lines: string[];
  pasteSpans: PasteSpan[];
}

interface UndoSnapshot extends EditorSnapshot {
  cursorLine: number;
  cursorCol: number;
  stashedText: string | null;
  stashedPasteSpans: PasteSpan[] | null;
}

function cloneSpans(spans: PasteSpan[]): PasteSpan[] {
  return spans.map((s) => ({ ...s }));
}

function offsetToDisplayCol(line: string, offset: number): number {
  const clamped = Math.max(0, Math.min(line.length, offset));
  let col = 0;
  for (const seg of segmentGraphemes(line.slice(0, clamped))) {
    col += seg.segment === "\t" ? TAB_DISPLAY_WIDTH : visibleWidth(seg.segment);
  }
  return col;
}

function displayColToOffset(line: string, targetDisplayCol: number): number {
  if (targetDisplayCol <= 0 || line.length === 0) return 0;
  const segs = segmentGraphemes(line);
  let col = 0;
  for (const seg of segs) {
    const w = seg.segment === "\t" ? TAB_DISPLAY_WIDTH : visibleWidth(seg.segment);
    if (col + w > targetDisplayCol) {
      return seg.index;
    }
    col += w;
    if (col === targetDisplayCol) {
      return seg.index + seg.segment.length;
    }
  }
  return line.length;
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
    const segW = seg.segment === "\t" ? TAB_DISPLAY_WIDTH : visibleWidth(seg.segment);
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
  const before = expandTabsForDisplay(text.slice(0, relCol));
  if (relCol >= text.length) {
    return `${before}\x1b[7m \x1b[27m`;
  }
  const nextCol = nextGraphemeOffset(text, relCol);
  const atRaw = text.slice(relCol, nextCol);
  const at = atRaw === "\t" ? TAB_DISPLAY : atRaw;
  const after = expandTabsForDisplay(text.slice(nextCol));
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
  private lastContentWidth = 80;
  private scrollOffset = 0;

  private history: EditorSnapshot[] = [];
  private historyIndex = -1;
  private savedDraft: EditorSnapshot | null = null;

  private undoStack: UndoSnapshot[] = [];

  private stashedText: string | null = null;
  private stashedPasteSpans: PasteSpan[] | null = null;

  private pasteSpans: PasteSpan[] = [];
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
    const sanitized = sanitizePasteText(text);
    this.lines = sanitized.split("\n");
    if (this.lines.length === 0) this.lines = [""];
    this.cursorLine = this.lines.length - 1;
    this.cursorCol = this.lines[this.cursorLine].length;
    this.preferredCol = null;
    this.scrollOffset = 0;
    this.historyIndex = -1;
    this.savedDraft = null;
    this.undoStack = [];
    this.pasteSpans = [];
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  hasStash(): boolean {
    return this.stashedText !== null;
  }

  getText(): string {
    return this.lines.join("\n");
  }

  getExpandedText(): string {
    if (this.pasteSpans.length === 0) return this.getText();
    const outLines: string[] = [];
    for (let li = 0; li < this.lines.length; li++) {
      const line = this.lines[li];
      const spans = this.pasteSpans
        .filter((s) => s.line === li)
        .sort((a, b) => a.start - b.start);
      if (spans.length === 0) {
        outLines.push(line);
        continue;
      }
      let expanded = "";
      let pos = 0;
      for (const span of spans) {
        if (span.start < pos || span.end > line.length) continue;
        expanded += line.slice(pos, span.start);
        expanded += span.content;
        pos = span.end;
      }
      expanded += line.slice(pos);
      outLines.push(expanded);
    }
    return outLines.join("\n");
  }

  resetPaste(): void {
    this.inBracketedPaste = false;
    this.pasteBuffer = "";
  }

  addToHistory(text: string, pasteSpans?: PasteSpan[]): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const spans = pasteSpans ? cloneSpans(pasteSpans) : [];
    const last = this.history[this.history.length - 1];
    if (last && last.lines.join("\n") === text && last.pasteSpans.length === spans.length) {
      return;
    }
    this.history.push({ lines: text.split("\n"), pasteSpans: spans });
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

    this.pushUndo();
    const lineCount = sanitized.split("\n").length;
    if (lineCount > PASTE_COLLAPSE_LINES || sanitized.length > PASTE_COLLAPSE_CHARS) {
      this.pasteCounter += 1;
      const token = `[Pasted #${this.pasteCounter} · +${lineCount} lines]`;
      const spanLine = this.cursorLine;
      const spanStart = this.cursorCol;
      this.insertText(token);
      this.pasteSpans.push({
        id: this.pasteCounter,
        line: spanLine,
        start: spanStart,
        end: spanStart + token.length,
        content: sanitized,
      });
    } else {
      this.insertText(sanitized);
    }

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
        this.pasteBuffer += remaining;
        const endIdx = this.pasteBuffer.indexOf(PASTE_END);
        if (endIdx === -1) {
          return;
        }
        const content = this.pasteBuffer.slice(0, endIdx);
        const after = this.pasteBuffer.slice(endIdx + PASTE_END.length);
        this.pasteBuffer = "";
        this.inBracketedPaste = false;
        this.handlePaste(content);
        remaining = after;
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
    const tokens = tokenizeKeyData(data);
    for (const tok of tokens) {
      this.processSingleKey(tok);
    }
  }

  private processSingleKey(data: string): void {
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
        this.pushUndo();
        this.replaceRangeInLine(this.cursorLine, this.cursorCol - 1, this.cursorCol, "");
        this.cursorCol -= 1;
        this.insertNewline();
        return;
      }
      this.submit();
      return;
    }

    // Undo
    if (matchesKey(data, "ctrl+_")) {
      this.undo();
      return;
    }

    // Stash / swap / restore draft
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

    this.pushUndo();
    this.insertText(printable);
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

  private pushUndo(): void {
    const snap: UndoSnapshot = {
      lines: [...this.lines],
      cursorLine: this.cursorLine,
      cursorCol: this.cursorCol,
      pasteSpans: cloneSpans(this.pasteSpans),
      stashedText: this.stashedText,
      stashedPasteSpans: this.stashedPasteSpans ? cloneSpans(this.stashedPasteSpans) : null,
    };
    const top = this.undoStack[this.undoStack.length - 1];
    if (
      top &&
      top.cursorLine === snap.cursorLine &&
      top.cursorCol === snap.cursorCol &&
      top.stashedText === snap.stashedText &&
      top.lines.length === snap.lines.length &&
      top.lines.every((l, i) => l === snap.lines[i])
    ) {
      return;
    }
    this.undoStack.push(snap);
    if (this.undoStack.length > MAX_UNDO) {
      this.undoStack.shift();
    }
  }

  private undo(): void {
    const snap = this.undoStack.pop();
    if (!snap) return;
    this.lines = snap.lines.length > 0 ? snap.lines : [""];
    this.cursorLine = Math.max(0, Math.min(this.lines.length - 1, snap.cursorLine));
    this.cursorCol = Math.max(
      0,
      Math.min((this.lines[this.cursorLine] ?? "").length, snap.cursorCol),
    );
    this.pasteSpans = snap.pasteSpans;
    this.stashedText = snap.stashedText;
    this.stashedPasteSpans = snap.stashedPasteSpans ? cloneSpans(snap.stashedPasteSpans) : null;
    this.preferredCol = null;
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private buildVisualRows(contentWidth: number): {
    rows: VisualRow[];
    cursorVisualIdx: number;
  } {
    const rows: VisualRow[] = [];
    let cursorVisualIdx = 0;
    for (let li = 0; li < this.lines.length; li++) {
      const line = this.lines[li];
      const hasCursor = li === this.cursorLine;
      const wrapped = wrapLogicalLine(line, li, contentWidth, hasCursor, this.cursorCol);
      for (let ri = 0; ri < wrapped.length; ri++) {
        const row = wrapped[ri];
        if (
          hasCursor &&
          this.cursorCol >= row.startCol &&
          (this.cursorCol < row.endCol || ri === wrapped.length - 1)
        ) {
          cursorVisualIdx = rows.length;
        }
        rows.push(row);
      }
    }
    return { rows, cursorVisualIdx };
  }

  private insertText(text: string): void {
    const parts = text.split("\n");
    const lineIdx = this.cursorLine;
    const col = this.cursorCol;
    const line = this.lines[lineIdx] ?? "";
    const before = line.slice(0, col);
    const after = line.slice(col);

    if (parts.length === 1) {
      const insertLen = parts[0].length;
      this.lines[lineIdx] = `${before}${parts[0]}${after}`;
      for (const span of this.pasteSpans) {
        if (span.line === lineIdx && span.start >= col) {
          span.start += insertLen;
          span.end += insertLen;
        } else if (span.line === lineIdx && span.start < col && col < span.end) {
          // Should not occur while cursor hops over spans, but drop torn span defensively.
          span.end = -1;
        }
      }
      this.pasteSpans = this.pasteSpans.filter((s) => s.end >= 0);
      this.cursorCol = before.length + insertLen;
    } else {
      const lineDelta = parts.length - 1;
      const tailOffset = parts[parts.length - 1].length;
      const inserted = [
        `${before}${parts[0]}`,
        ...parts.slice(1, -1),
        `${parts[parts.length - 1]}${after}`,
      ];
      this.lines.splice(lineIdx, 1, ...inserted);
      for (const span of this.pasteSpans) {
        if (span.line > lineIdx) {
          span.line += lineDelta;
        } else if (span.line === lineIdx && span.start >= col) {
          const shift = tailOffset - col;
          span.line = lineIdx + lineDelta;
          span.start += shift;
          span.end += shift;
        } else if (span.line === lineIdx && span.start < col && col < span.end) {
          span.end = -1;
        }
      }
      this.pasteSpans = this.pasteSpans.filter((s) => s.end >= 0);
      this.cursorLine += lineDelta;
      this.cursorCol = tailOffset;
    }
  }

  private replaceRangeInLine(
    lineIdx: number,
    delStart: number,
    delEnd: number,
    replacement: string,
  ): void {
    const line = this.lines[lineIdx] ?? "";
    const start = Math.max(0, Math.min(line.length, delStart));
    const end = Math.max(start, Math.min(line.length, delEnd));
    this.lines[lineIdx] = `${line.slice(0, start)}${replacement}${line.slice(end)}`;
    const delta = replacement.length - (end - start);

    const surviving: PasteSpan[] = [];
    for (const span of this.pasteSpans) {
      if (span.line !== lineIdx) {
        surviving.push(span);
        continue;
      }
      if (span.end <= start) {
        surviving.push(span);
      } else if (span.start >= end) {
        span.start += delta;
        span.end += delta;
        surviving.push(span);
      }
      // Spans overlapping [start, end) are removed atomically with the range.
    }
    this.pasteSpans = surviving;
  }

  private mergeWithPrevLine(lineIdx: number): void {
    const prevLine = this.lines[lineIdx - 1] ?? "";
    const curLine = this.lines[lineIdx] ?? "";
    const joinCol = prevLine.length;
    this.lines[lineIdx - 1] = `${prevLine}${curLine}`;
    this.lines.splice(lineIdx, 1);
    for (const span of this.pasteSpans) {
      if (span.line === lineIdx) {
        span.line = lineIdx - 1;
        span.start += joinCol;
        span.end += joinCol;
      } else if (span.line > lineIdx) {
        span.line -= 1;
      }
    }
    this.cursorLine = lineIdx - 1;
    this.cursorCol = joinCol;
  }

  private findSpanBefore(lineIdx: number, col: number): PasteSpan | null {
    for (const span of this.pasteSpans) {
      if (span.line === lineIdx && col > span.start && col <= span.end) {
        return span;
      }
    }
    return null;
  }

  private findSpanAtOrInside(lineIdx: number, col: number): PasteSpan | null {
    for (const span of this.pasteSpans) {
      if (span.line === lineIdx && col >= span.start && col < span.end) {
        return span;
      }
    }
    return null;
  }

  private findSpanStrictlyContaining(lineIdx: number, col: number): PasteSpan | null {
    for (const span of this.pasteSpans) {
      if (span.line === lineIdx && col > span.start && col < span.end) {
        return span;
      }
    }
    return null;
  }

  private snapCursorOutsideSpan(lineIdx: number, col: number): number {
    const span = this.findSpanStrictlyContaining(lineIdx, col);
    if (!span) return col;
    return col - span.start <= span.end - col ? span.start : span.end;
  }

  private insertNewline(): void {
    this.pushUndo();
    this.insertText("\n");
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
    this.scrollOffset = 0;
    this.historyIndex = -1;
    this.savedDraft = null;
    this.undoStack = [];
    this.pasteSpans = [];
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

    // For / completions on Enter, accept only exact or prefix matches so fuzzy
    // false-positives (e.g. /qt -> /quit, /nw -> /new) never execute the wrong command.
    if (fromEnter && prefix.startsWith("/")) {
      const query = prefix.toLowerCase();
      const rawQuery = prefix.slice(1).toLowerCase();
      if (rawQuery.length > 0) {
        const isExactOrPrefix = (candidate: string): boolean => {
          const c = candidate.toLowerCase();
          const stripped = c.startsWith("/") ? c.slice(1) : c;
          return c.startsWith(query) || stripped.startsWith(rawQuery);
        };
        if (!isExactOrPrefix(item.label) && !isExactOrPrefix(item.value)) {
          this.dismissAutocomplete();
          this.submit();
          return;
        }
      }
    }

    // For @ completions on Enter, accept only if item value/label contains the query substring;
    // otherwise dismiss the popup and submit so fuzzy false-positives never hijack Enter.
    // Tab always accepts full fuzzy matches.
    if (fromEnter && prefix.startsWith("@")) {
      const query = prefix.slice(1).toLowerCase();
      if (query.length > 0) {
        const matchesSub =
          item.value.toLowerCase().includes(query) ||
          item.label.toLowerCase().includes(query);
        if (!matchesSub) {
          this.dismissAutocomplete();
          this.submit();
          return;
        }
      }
    }

    this.pushUndo();
    const oldLine = this.lines[this.cursorLine] ?? "";
    const result = provider.applyCompletion(
      [...this.lines],
      this.cursorLine,
      this.cursorCol,
      item,
      prefix,
    );

    const nextLines = result.lines.length > 0 ? result.lines : [""];
    const nextLineIdx = Math.max(0, Math.min(nextLines.length - 1, result.cursorLine));
    const nextLine = nextLines[nextLineIdx] ?? "";
    if (nextLines.length === this.lines.length && nextLineIdx === this.cursorLine) {
      const editStart = Math.max(0, this.cursorCol - prefix.length);
      const editEnd = this.cursorCol;
      const delta = nextLine.length - oldLine.length;
      this.pasteSpans = this.pasteSpans.filter((span) => {
        if (span.line !== nextLineIdx) return true;
        if (span.end <= editStart) return true;
        if (span.start >= editEnd) {
          span.start += delta;
          span.end += delta;
          return true;
        }
        return false;
      });
    } else {
      this.pasteSpans = [];
    }

    this.lines = nextLines;
    this.cursorLine = nextLineIdx;
    this.cursorCol = Math.max(0, Math.min(nextLine.length, result.cursorCol));

    // Ensure commands requiring an argument leave a trailing space ready for typing.
    if (item.requiresArg) {
      const curLine = this.lines[this.cursorLine] ?? "";
      const before = curLine.slice(0, this.cursorCol);
      if (!before.endsWith(" ")) {
        this.replaceRangeInLine(this.cursorLine, this.cursorCol, this.cursorCol, " ");
        this.cursorCol += 1;
      }
    }

    this.preferredCol = null;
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
    if (res.prefix !== this.autocompletePrefix || this.autocompleteSelected >= res.items.length) {
      this.autocompleteSelected = 0;
    }
    this.autocompleteItems = res.items;
    this.autocompletePrefix = res.prefix;
  }

  private dismissAutocomplete(): void {
    this.autocompleteItems = [];
    this.autocompletePrefix = "";
    this.autocompleteSelected = 0;
  }

  private moveLeft(): void {
    if (this.cursorCol > 0) {
      const span = this.findSpanBefore(this.cursorLine, this.cursorCol);
      if (span) {
        this.cursorCol = span.start;
      } else {
        this.cursorCol = prevGraphemeOffset(this.lines[this.cursorLine] ?? "", this.cursorCol);
      }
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
      const span = this.findSpanAtOrInside(this.cursorLine, this.cursorCol);
      if (span) {
        this.cursorCol = span.end;
      } else {
        this.cursorCol = nextGraphemeOffset(line, this.cursorCol);
      }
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
      const spanBefore = this.findSpanBefore(this.cursorLine, this.cursorCol);
      if (spanBefore) {
        this.cursorCol = spanBefore.start;
      } else {
        const target = prevWordOffset(this.lines[this.cursorLine] ?? "", this.cursorCol);
        const inside = this.findSpanStrictlyContaining(this.cursorLine, target);
        this.cursorCol = inside ? inside.start : target;
      }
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
      const spanAt = this.findSpanAtOrInside(this.cursorLine, this.cursorCol);
      if (spanAt) {
        this.cursorCol = spanAt.end;
      } else {
        const target = nextWordOffset(line, this.cursorCol);
        const inside = this.findSpanStrictlyContaining(this.cursorLine, target);
        this.cursorCol = inside ? inside.end : target;
      }
    } else if (this.cursorLine < this.lines.length - 1) {
      this.cursorLine += 1;
      this.cursorCol = 0;
    }
    this.preferredCol = null;
    this.updateAutocomplete();
    this.tui.requestRender();
  }

  private moveToVisualRow(
    rows: VisualRow[],
    targetIdx: number,
    targetDisplayCol: number,
  ): void {
    const targetRow = rows[targetIdx];
    let relOffset = displayColToOffset(targetRow.text, targetDisplayCol);
    const hasNextSameLine = rows[targetIdx + 1]?.lineIndex === targetRow.lineIndex;
    if (hasNextSameLine && relOffset >= targetRow.text.length && targetRow.text.length > 0) {
      relOffset = prevGraphemeOffset(targetRow.text, targetRow.text.length);
    }
    const absCol = Math.min(targetRow.endCol, targetRow.startCol + relOffset);
    this.cursorLine = targetRow.lineIndex;
    this.cursorCol = this.snapCursorOutsideSpan(this.cursorLine, absCol);
    this.preferredCol = targetDisplayCol;
    this.updateAutocomplete();
    this.tui.requestRender();
  }

  private moveUpOrHistory(): void {
    const { rows, cursorVisualIdx } = this.buildVisualRows(this.lastContentWidth);
    if (cursorVisualIdx > 0) {
      const curRow = rows[cursorVisualIdx];
      const targetDisplayCol =
        this.preferredCol ??
        offsetToDisplayCol(curRow.text, Math.max(0, this.cursorCol - curRow.startCol));
      this.moveToVisualRow(rows, cursorVisualIdx - 1, targetDisplayCol);
      return;
    }

    if (this.history.length === 0) return;

    if (this.historyIndex === -1) {
      this.savedDraft = {
        lines: [...this.lines],
        pasteSpans: cloneSpans(this.pasteSpans),
      };
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex -= 1;
    } else {
      return;
    }

    const entry = this.history[this.historyIndex];
    this.lines = [...entry.lines];
    this.pasteSpans = cloneSpans(entry.pasteSpans);
    this.cursorLine = 0;
    this.cursorCol = (this.lines[0] ?? "").length;
    this.preferredCol = null;
    this.dismissAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private moveDownOrHistory(): void {
    const { rows, cursorVisualIdx } = this.buildVisualRows(this.lastContentWidth);
    if (cursorVisualIdx < rows.length - 1) {
      const curRow = rows[cursorVisualIdx];
      const targetDisplayCol =
        this.preferredCol ??
        offsetToDisplayCol(curRow.text, Math.max(0, this.cursorCol - curRow.startCol));
      this.moveToVisualRow(rows, cursorVisualIdx + 1, targetDisplayCol);
      return;
    }

    if (this.historyIndex === -1) return;

    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      const entry = this.history[this.historyIndex];
      this.lines = [...entry.lines];
      this.pasteSpans = cloneSpans(entry.pasteSpans);
    } else {
      const draft = this.savedDraft ?? { lines: [""], pasteSpans: [] };
      this.lines = [...draft.lines];
      this.pasteSpans = cloneSpans(draft.pasteSpans);
      this.historyIndex = -1;
      this.savedDraft = null;
    }

    this.cursorLine = this.lines.length - 1;
    this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
    this.preferredCol = null;
    this.dismissAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private backspace(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol > 0) {
      this.pushUndo();
      const span = this.findSpanBefore(this.cursorLine, this.cursorCol);
      if (span) {
        this.replaceRangeInLine(this.cursorLine, span.start, span.end, "");
        this.cursorCol = span.start;
      } else {
        const prev = prevGraphemeOffset(line, this.cursorCol);
        this.replaceRangeInLine(this.cursorLine, prev, this.cursorCol, "");
        this.cursorCol = prev;
      }
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
      return;
    }

    if (this.cursorLine > 0) {
      this.pushUndo();
      this.mergeWithPrevLine(this.cursorLine);
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
    }
  }

  private deleteForward(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < line.length) {
      this.pushUndo();
      const span = this.findSpanAtOrInside(this.cursorLine, this.cursorCol);
      if (span) {
        this.replaceRangeInLine(this.cursorLine, span.start, span.end, "");
        this.cursorCol = span.start;
      } else {
        const next = nextGraphemeOffset(line, this.cursorCol);
        this.replaceRangeInLine(this.cursorLine, this.cursorCol, next, "");
      }
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
      return;
    }

    if (this.cursorLine < this.lines.length - 1) {
      this.pushUndo();
      this.mergeWithPrevLine(this.cursorLine + 1);
      this.preferredCol = null;
      this.updateAutocomplete();
      this.onChange?.(this.getText());
      this.tui.requestRender();
    }
  }

  private killWordBack(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol > 0) {
      this.pushUndo();
      const span = this.findSpanBefore(this.cursorLine, this.cursorCol);
      if (span) {
        this.replaceRangeInLine(this.cursorLine, span.start, span.end, "");
        this.cursorCol = span.start;
      } else {
        let start = prevWordOffset(line, this.cursorCol);
        const inside = this.findSpanStrictlyContaining(this.cursorLine, start);
        if (inside) start = inside.start;
        this.replaceRangeInLine(this.cursorLine, start, this.cursorCol, "");
        this.cursorCol = start;
      }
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
    this.pushUndo();
    let delEnd = this.cursorCol;
    const inside = this.findSpanStrictlyContaining(this.cursorLine, this.cursorCol);
    if (inside) delEnd = inside.end;
    this.replaceRangeInLine(this.cursorLine, 0, delEnd, "");
    this.cursorCol = 0;
    this.preferredCol = null;
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  private killToLineEnd(): void {
    const line = this.lines[this.cursorLine] ?? "";
    if (this.cursorCol < line.length) {
      this.pushUndo();
      let delStart = this.cursorCol;
      const inside = this.findSpanStrictlyContaining(this.cursorLine, this.cursorCol);
      if (inside) delStart = inside.start;
      this.replaceRangeInLine(this.cursorLine, delStart, line.length, "");
      this.cursorCol = delStart;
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
    const currentSpans = cloneSpans(this.pasteSpans);
    const prevStashText = this.stashedText;
    const prevStashSpans = this.stashedPasteSpans ? cloneSpans(this.stashedPasteSpans) : null;

    if (current.length > 0 && prevStashText !== null) {
      // Swap current draft with existing stash instead of discarding it.
      this.pushUndo();
      this.stashedText = current;
      this.stashedPasteSpans = currentSpans;
      this.lines = prevStashText.split("\n");
      this.pasteSpans = prevStashSpans ?? [];
      this.cursorLine = this.lines.length - 1;
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
    } else if (current.length > 0) {
      this.pushUndo();
      this.stashedText = current;
      this.stashedPasteSpans = currentSpans;
      this.lines = [""];
      this.cursorLine = 0;
      this.cursorCol = 0;
      this.pasteSpans = [];
    } else if (prevStashText !== null) {
      this.pushUndo();
      this.lines = prevStashText.split("\n");
      this.pasteSpans = prevStashSpans ?? [];
      this.stashedText = null;
      this.stashedPasteSpans = null;
      this.cursorLine = this.lines.length - 1;
      this.cursorCol = (this.lines[this.cursorLine] ?? "").length;
    } else {
      return;
    }

    this.historyIndex = -1;
    this.savedDraft = null;
    this.preferredCol = null;
    this.dismissAutocomplete();
    this.updateAutocomplete();
    this.onChange?.(this.getText());
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (!Number.isFinite(width) || width <= 0) return [];
    const safeWidth = Math.floor(width);
    if (safeWidth <= 0) return [];
    const theme = this.getTheme();
    const out: string[] = [];

    const padX = safeWidth >= 6 ? Math.min(this.paddingX, Math.floor((safeWidth - 4) / 2)) : 0;
    const boxed = padX >= 2;
    const padStr = " ".repeat(padX);
    const leftFrame = boxed ? `${theme.borderColor("│")}${" ".repeat(padX - 1)}` : padStr;
    const rightFrame = boxed ? `${" ".repeat(padX - 1)}${theme.borderColor("│")}` : "";
    const innerWidth = Math.max(1, safeWidth - padX * 2);
    const showPrompt = innerWidth >= 3;
    const prefixWidth = showPrompt ? 2 : 0;
    const contentWidth = Math.max(1, innerWidth - prefixWidth);
    this.lastContentWidth = contentWidth;

    const promptStyled = showPrompt
      ? theme.prompt
        ? theme.prompt(PROMPT_TEXT)
        : PROMPT_TEXT
      : "";
    const promptActualWidth = visibleWidth(promptStyled);
    const indentStyled = showPrompt ? CONTINUATION_TEXT : "";

    const wrapRow = (content: string): string => {
      if (!boxed) {
        return this.fitLine(`${padStr}${content}`, safeWidth);
      }
      const fitted =
        visibleWidth(content) > innerWidth
          ? truncateToWidth(content, innerWidth, "…")
          : content;
      const trail = " ".repeat(Math.max(0, innerWidth - visibleWidth(fitted)));
      return this.fitLine(`${leftFrame}${fitted}${trail}${rightFrame}`, safeWidth);
    };

    const topBorder = boxed
      ? theme.borderColor(`╭${"─".repeat(Math.max(0, safeWidth - 2))}╮`)
      : theme.borderColor("─".repeat(safeWidth));
    out.push(this.fitLine(topBorder, safeWidth));

    const isEmpty = this.lines.length === 1 && this.lines[0].length === 0;
    if (isEmpty && this.placeholder) {
      this.scrollOffset = 0;
      const stylePlaceholder = theme.placeholder ?? theme.borderColor;
      const availableForPlaceholder = Math.max(0, innerWidth - promptActualWidth - 1);
      const placeholderText =
        availableForPlaceholder > 0
          ? stylePlaceholder(truncateToWidth(this.placeholder, availableForPlaceholder, "…"))
          : "";
      out.push(wrapRow(`${promptStyled}\x1b[7m \x1b[27m${placeholderText}`));
    } else {
      const { rows: allVisualRows, cursorVisualIdx } = this.buildVisualRows(contentWidth);
      const termRows = this.tui?.terminal?.rows ?? 24;
      const maxInputRows = Math.max(
        5,
        Math.floor((Number.isFinite(termRows) ? termRows : 24) * 0.3),
      );

      let winStart = 0;
      let winEnd = allVisualRows.length;
      if (allVisualRows.length > maxInputRows) {
        const computeCap = (s: number): number => {
          let cap = maxInputRows;
          if (s > 0) cap -= 1;
          if (s + cap < allVisualRows.length) cap -= 1;
          return Math.max(1, cap);
        };
        let s = Math.max(0, Math.min(this.scrollOffset, allVisualRows.length - 1));
        let cap = computeCap(s);
        if (cursorVisualIdx < s) {
          s = cursorVisualIdx;
        } else if (cursorVisualIdx >= s + cap) {
          s = cursorVisualIdx - cap + 1;
        }
        cap = computeCap(s);
        if (s + cap > allVisualRows.length) {
          s = Math.max(0, allVisualRows.length - cap);
        }
        if (cursorVisualIdx < s) s = cursorVisualIdx;
        if (cursorVisualIdx >= s + cap) s = cursorVisualIdx - cap + 1;
        this.scrollOffset = s;
        winStart = s;
        winEnd = Math.min(allVisualRows.length, s + cap);
      } else {
        this.scrollOffset = 0;
      }

      if (winStart > 0) {
        out.push(
          wrapRow(`${indentStyled}${theme.selectList.scrollInfo(`↑ ${winStart} more`)}`),
        );
      }

      for (let vi = winStart; vi < winEnd; vi++) {
        const row = allVisualRows[vi];
        const prefix = vi === 0 ? promptStyled : indentStyled;
        const body =
          vi === cursorVisualIdx
            ? renderRowWithCursor(row.text, row.startCol, this.cursorCol)
            : expandTabsForDisplay(row.text);
        out.push(wrapRow(`${prefix}${body}`));
      }

      const below = allVisualRows.length - winEnd;
      if (below > 0) {
        out.push(
          wrapRow(`${indentStyled}${theme.selectList.scrollInfo(`↓ ${below} more`)}`),
        );
      }
    }

    // Inline autocomplete popup directly below composer content
    if (this.isShowingAutocomplete()) {
      const divider = boxed
        ? theme.borderColor(`├${"─".repeat(Math.max(0, safeWidth - 2))}┤`)
        : theme.borderColor("─".repeat(safeWidth));
      out.push(this.fitLine(divider, safeWidth));
      const popupLines = this.renderAutocomplete(theme, innerWidth, prefixWidth);
      for (const line of popupLines) {
        out.push(wrapRow(line));
      }
    }

    if (this.hasStash() && safeWidth >= 14) {
      const hint = " stashed ";
      const hintW = visibleWidth(hint);
      if (boxed) {
        const fill = Math.max(0, safeWidth - 2 - hintW - 1);
        const bottomBorder =
          theme.borderColor(`╰${"─".repeat(fill)}`) +
          theme.selectList.scrollInfo(hint) +
          theme.borderColor("─╯");
        out.push(this.fitLine(bottomBorder, safeWidth));
      } else {
        const fill = Math.max(0, safeWidth - hintW - 1);
        const bottomBorder =
          theme.borderColor("─".repeat(fill)) +
          theme.selectList.scrollInfo(hint) +
          theme.borderColor("─");
        out.push(this.fitLine(bottomBorder, safeWidth));
      }
    } else {
      const bottomBorder = boxed
        ? theme.borderColor(`╰${"─".repeat(Math.max(0, safeWidth - 2))}╯`)
        : theme.borderColor("─".repeat(safeWidth));
      out.push(this.fitLine(bottomBorder, safeWidth));
    }
    return out;
  }

  private renderAutocomplete(
    theme: EditorTheme,
    usable: number,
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

    const leftIndent = prefixWidth > 0 && usable > 4 ? " ".repeat(Math.max(0, prefixWidth - 2)) : "";
    const rowWidth = Math.max(1, usable - visibleWidth(leftIndent));

    const labelCap = Math.max(8, Math.floor(rowWidth * 0.45));
    const maxLabelWidth = Math.min(
      labelCap,
      items.slice(start, end).reduce((m, it) => Math.max(m, visibleWidth(it.label)), 0),
    );

    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      const item = items[i];
      const selected = i === this.autocompleteSelected;
      const marker = selected ? theme.selectList.selectedPrefix("▸ ") : "  ";
      const markerW = 2;

      const labelMax = item.description
        ? Math.max(1, Math.min(maxLabelWidth, labelCap, rowWidth - markerW))
        : Math.max(1, rowWidth - markerW);
      const labelRaw = truncateToWidth(item.label, labelMax, "…");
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

      lines.push(`${leftIndent}${marker}${labelStyled}${descPart}`);
    }

    if (total > maxVis) {
      const arrows = `${start > 0 ? "↑ " : ""}${end < total ? "↓ " : ""}`;
      const info = `${arrows}(${start + 1}-${end}/${total})`;
      const infoStyled = theme.selectList.scrollInfo(`  ${info}`);
      lines.push(`${leftIndent}${infoStyled}`);
    }

    return lines;
  }

  private fitLine(line: string, width: number): string {
    if (visibleWidth(line) <= width) return line;
    return truncateToWidth(line, width, "…");
  }
}
