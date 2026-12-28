import {
  sanitizeControl,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ansi.js";
import type { Component } from "./engine.js";

export interface MarkdownTheme {
  heading: (s: string) => string;
  link: (s: string) => string;
  linkUrl: (s: string) => string;
  code: (s: string) => string;
  codeBlock: (s: string) => string;
  codeBlockBorder: (s: string) => string;
  quote: (s: string) => string;
  quoteBorder: (s: string) => string;
  hr: (s: string) => string;
  listBullet: (s: string) => string;
  bold: (s: string) => string;
  italic: (s: string) => string;
  strikethrough: (s: string) => string;
  underline?: (s: string) => string;
  text?: (s: string) => string;
  codeBlockIndent?: string;
}

export interface MarkdownCacheStats {
  blocksParsed: number;
  cacheHits: number;
  cacheMisses: number;
  closedBlocks: number;
  lastRenderBlockCount: number;
}

interface CachedBlock {
  raw: string;
  width: number;
  themeVersion: number;
  theme: MarkdownTheme;
  lines: string[];
}

type TableAlign = "left" | "center" | "right";

const IDENTITY = (s: string): string => s;

const DEFAULT_THEME: MarkdownTheme = {
  heading: IDENTITY,
  link: IDENTITY,
  linkUrl: IDENTITY,
  code: IDENTITY,
  codeBlock: IDENTITY,
  codeBlockBorder: IDENTITY,
  quote: IDENTITY,
  quoteBorder: IDENTITY,
  hr: IDENTITY,
  listBullet: IDENTITY,
  bold: IDENTITY,
  italic: IDENTITY,
  strikethrough: IDENTITY,
  underline: IDENTITY,
  text: IDENTITY,
  codeBlockIndent: "  ",
};

const FENCE_OPEN_RE = /^( *)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const BULLET_RE = /^( *)([-*+])[ \t]+(.*)$/;
const ORDERED_RE = /^( *)(\d+)([.)])[ \t]+(.*)$/;
const TABLE_DELIM_RE =
  /^\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+(.*)$/;

const BULLET_GLYPHS = ["•", "◦", "▪"];
const MAX_PROSE_WIDTH = 100;
const codeGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function isFenceOpen(line: string): { char: string; len: number; info: string; indent: number } | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const indent = m[1].length;
  const marker = m[2];
  const info = m[3];
  // CommonMark: backtick fence info strings cannot contain backticks
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], len: marker.length, info: info.trim(), indent };
}

function isFenceClose(line: string, char: string, minLen: number, openIndent = 0): boolean {
  const maxIndent = openIndent + 3;
  let lead = 0;
  while (lead < line.length && line[lead] === " ") lead++;
  if (lead > maxIndent) return false;
  const trimmed = line.slice(lead);
  if (trimmed.length < minLen || trimmed[0] !== char) return false;
  let i = 0;
  while (i < trimmed.length && trimmed[i] === char) i++;
  if (i < minLen) return false;
  for (let j = i; j < trimmed.length; j++) {
    const ch = trimmed[j];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function stripLeadingSpaces(line: string, count: number): string {
  if (count <= 0) return line;
  let i = 0;
  while (i < line.length && i < count && line[i] === " ") i++;
  return line.slice(i);
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const header = lines[idx];
  const delim = lines[idx + 1];
  if (!header.includes("|")) return false;
  if (!TABLE_DELIM_RE.test(delim.trim())) return false;
  const trimmedDelim = delim.trim();
  // Single-column table requires explicit outer pipes on delimiter row
  if (!trimmedDelim.includes("|")) return false;
  const headerCells = splitTableRow(header);
  const delimCells = splitTableRow(delim);
  return headerCells.length > 0 && headerCells.length === delimCells.length;
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !isEscaped(s, s.length - 1)) s = s.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) {
      if (s[i + 1] === "|") {
        current += "|";
        i += 2;
        continue;
      }
      current += ch + s[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < s.length && s[i + run] === "`") run++;
      const close = findBacktickClose(s, i + run, run);
      if (close !== -1) {
        current += s.slice(i, close + run);
        i = close + run;
        continue;
      }
      current += s.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(delimLine: string): TableAlign[] {
  return splitTableRow(delimLine).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isEscaped(str: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === "\\"; i--) {
    backslashes++;
  }
  return (backslashes & 1) === 1;
}

function findBacktickClose(str: string, start: number, runLen: number): number {
  let i = start;
  while (i < str.length) {
    if (str[i] === "`") {
      let len = 0;
      while (i + len < str.length && str[i + len] === "`") len++;
      if (len === runLen) return i;
      i += len;
      continue;
    }
    i++;
  }
  return -1;
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[\p{L}\p{M}\p{N}]/u.test(ch);
}

function findClosingDelimiter(
  str: string,
  start: number,
  delim: string,
  requireWordBoundary: boolean,
  preferInnermost = false,
): number {
  const dLen = delim.length;
  const dChar = delim[0];
  let i = start;
  while (i <= str.length - dLen) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < str.length && str[i + run] === "`") run++;
      const close = findBacktickClose(str, i + run, run);
      if (close !== -1) {
        i = close + run;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === dChar) {
      let run = 0;
      while (i + run < str.length && str[i + run] === dChar) run++;
      if (run >= dLen) {
        // Closing delimiter must not immediately follow whitespace
        const prev = i > start ? str[i - 1] : undefined;
        if (prev !== undefined && prev !== " " && prev !== "\t" && prev !== "\n") {
          const closePos =
            dLen === 2
              ? preferInnermost && run >= 3
                ? i
                : i + run - 2
              : i + run - 1;
          // If closing single * or _, avoid matching strictly inside a double run
          // unless it's an odd run like *** (which closes inner * leaving **)
          if (dLen === 1 && run === 2) {
            i += run;
            continue;
          }
          if (requireWordBoundary) {
            const after = str[closePos + dLen];
            if (!isWordChar(after)) return closePos;
          } else {
            return closePos;
          }
        }
      }
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function parseLinkAt(
  str: string,
  start: number,
): { label: string; url: string; end: number } | null {
  if (str[start] !== "[") return null;
  // Find matching ] allowing nested [] and skipping inline code / escapes
  let depth = 0;
  let i = start;
  let labelEnd = -1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < str.length && str[i + run] === "`") run++;
      const close = findBacktickClose(str, i + run, run);
      if (close !== -1) {
        i = close + run;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        labelEnd = i;
        break;
      }
    }
    i++;
  }
  if (labelEnd === -1 || str[labelEnd + 1] !== "(") return null;

  const urlStart = labelEnd + 2;
  let pDepth = 1;
  let j = urlStart;
  while (j < str.length) {
    const ch = str[j];
    if (ch === "\\" && j + 1 < str.length) {
      j += 2;
      continue;
    }
    if (ch === "(") pDepth++;
    else if (ch === ")") {
      pDepth--;
      if (pDepth === 0) {
        const label = str.slice(start + 1, labelEnd);
        const url = str.slice(urlStart, j).trim();
        if (!url) return null;
        return { label, url, end: j + 1 };
      }
    } else if (ch === "\n") {
      return null;
    }
    j++;
  }
  return null;
}

function isEscapableChar(ch: string): boolean {
  return "\\`*_{}[]()#+-.!~|<>".includes(ch);
}

function parseInline(input: string, theme: MarkdownTheme): string {
  const textFn = theme.text ?? IDENTITY;
  let out = "";
  let plain = "";
  let i = 0;

  const flushPlain = (): void => {
    if (plain.length > 0) {
      out += textFn(plain);
      plain = "";
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // Backslash escape
    if (ch === "\\" && i + 1 < input.length && isEscapableChar(input[i + 1])) {
      plain += input[i + 1];
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      let run = 0;
      while (i + run < input.length && input[i + run] === "`") run++;
      const close = findBacktickClose(input, i + run, run);
      if (close !== -1) {
        flushPlain();
        let code = input.slice(i + run, close);
        // CommonMark: strip one matching leading+trailing space if non-empty
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        out += theme.code(code);
        i = close + run;
        continue;
      }
      // Unclosed backtick while streaming: emit literally
      plain += input.slice(i, i + run);
      i += run;
      continue;
    }

    // Link [label](url)
    if (ch === "[") {
      const link = parseLinkAt(input, i);
      if (link) {
        flushPlain();
        if (link.label === link.url) {
          out += theme.link(link.label);
        } else {
          const renderedLabel = parseInline(link.label, { ...theme, text: IDENTITY });
          out += renderedLabel
            ? `${theme.link(renderedLabel)} ${theme.linkUrl(`(${link.url})`)}`
            : theme.linkUrl(`(${link.url})`);
        }
        i = link.end;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && input[i + 1] === "~") {
      const after = input[i + 2];
      if (after !== undefined && after !== " " && after !== "\t" && after !== "\n") {
        const close = findClosingDelimiter(input, i + 2, "~~", false);
        if (close !== -1) {
          flushPlain();
          const inner = parseInline(input.slice(i + 2, close), {
            ...theme,
            text: IDENTITY,
          });
          out += theme.strikethrough(textFn(inner));
          i = close + 2;
          continue;
        }
      }
      plain += "~~";
      i += 2;
      continue;
    }

    // Bold (**...** or __...__) and Italic (*...* or _..._)
    if (ch === "*" || ch === "_") {
      const isUnderscore = ch === "_";
      const prev = i > 0 ? input[i - 1] : undefined;
      const canOpen = !isUnderscore || !isWordChar(prev);

      if (canOpen) {
        let run = 0;
        while (i + run < input.length && input[i + run] === ch) run++;

        if (run >= 2) {
          const delim = ch + ch;
          const after = input[i + 2];
          if (after !== undefined && after !== " " && after !== "\t" && after !== "\n") {
            const close = findClosingDelimiter(input, i + 2, delim, isUnderscore, run === 2);
            if (close !== -1) {
              flushPlain();
              const inner = parseInline(input.slice(i + 2, close), {
                ...theme,
                text: IDENTITY,
              });
              out += theme.bold(textFn(inner));
              i = close + 2;
              continue;
            }
          }
        }

        // Try single emphasis (*...* or _..._)
        if (run === 1 || run >= 3) {
          const after = input[i + 1];
          if (after !== undefined && after !== " " && after !== "\t" && after !== "\n") {
            const close = findClosingDelimiter(input, i + 1, ch, isUnderscore);
            if (close !== -1) {
              flushPlain();
              const inner = parseInline(input.slice(i + 1, close), {
                ...theme,
                text: IDENTITY,
              });
              out += theme.italic(textFn(inner));
              i = close + 1;
              continue;
            }
          }
        }

        // Unclosed marker while streaming: emit literal run
        plain += input.slice(i, i + run);
        i += run;
        continue;
      }
    }

    plain += ch;
    i++;
  }

  flushPlain();
  return out;
}

function alignCell(text: string, targetWidth: number, align: TableAlign): string {
  const w = visibleWidth(text);
  const gap = Math.max(0, targetWidth - w);
  if (gap === 0) return text;
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    const right = gap - left;
    return " ".repeat(left) + text + " ".repeat(right);
  }
  return text + " ".repeat(gap);
}

function computeColumnWidths(
  naturalWidths: number[],
  available: number,
): number[] {
  const cols = naturalWidths.length;
  if (cols === 0) return [];
  const totalNatural = naturalWidths.reduce((a, b) => a + b, 0);
  if (totalNatural <= available) {
    return naturalWidths.map((w) => Math.max(1, w));
  }

  const target = Math.max(cols, available);
  const minWidth = Math.min(3, Math.floor(target / cols));
  const safeMin = Math.max(1, minWidth);

  const widths = new Array<number>(cols).fill(safeMin);
  const remainingBudget = target - safeMin * cols;

  if (remainingBudget > 0) {
    const excess = naturalWidths.map((w) => Math.max(0, w - safeMin));
    const totalExcess = excess.reduce((a, b) => a + b, 0);

    if (totalExcess > 0) {
      let assigned = 0;
      const fractions: Array<{ idx: number; frac: number }> = [];
      for (let c = 0; c < cols; c++) {
        const share = (excess[c] / totalExcess) * remainingBudget;
        const whole = Math.min(excess[c], Math.floor(share));
        widths[c] += whole;
        assigned += whole;
        fractions.push({ idx: c, frac: share - whole });
      }
      // Distribute rounding remainder to columns with largest fractional share
      fractions.sort((a, b) => b.frac - a.frac);
      let rem = remainingBudget - assigned;
      for (const item of fractions) {
        if (rem <= 0) break;
        if (widths[item.idx] < naturalWidths[item.idx]) {
          widths[item.idx]++;
          rem--;
        }
      }
      // If still remaining (rare rounding edge), spread across columns
      for (let c = 0; rem > 0; c = (c + 1) % cols) {
        widths[c]++;
        rem--;
      }
    }
  }

  return widths;
}

function renderTable(
  headerCells: string[],
  alignments: TableAlign[],
  bodyRows: string[][],
  contentWidth: number,
  theme: MarkdownTheme,
): string[] {
  const cols = headerCells.length;
  const normalizedRows = bodyRows.map((row) => {
    const out = new Array<string>(cols);
    for (let c = 0; c < cols; c++) out[c] = row[c] ?? "";
    return out;
  });

  const styledHeader = headerCells.map((cell) =>
    theme.bold(parseInline(cell, { ...theme, text: IDENTITY })),
  );
  const styledBody = normalizedRows.map((row) =>
    row.map((cell) => parseInline(cell, theme)),
  );

  const naturalWidths = new Array<number>(cols).fill(1);
  for (let c = 0; c < cols; c++) {
    naturalWidths[c] = Math.max(naturalWidths[c], visibleWidth(styledHeader[c]));
    for (const row of styledBody) {
      naturalWidths[c] = Math.max(naturalWidths[c], visibleWidth(row[c]));
    }
  }

  // Standard box border overhead: "│ " + " │ "*(cols-1) + " │" = 3*cols + 1
  const boxedOverhead = 3 * cols + 1;
  const useBoxed = contentWidth >= boxedOverhead + cols;
  const overhead = useBoxed ? boxedOverhead : Math.max(0, cols - 1);
  const available = Math.max(cols, contentWidth - overhead);

  // If even compact mode overflows contentWidth (ultra narrow e.g. width < cols),
  // fall back to simple stacked rows clamped to contentWidth.
  if (contentWidth < cols + Math.max(0, cols - 1)) {
    const out: string[] = [];
    out.push(truncateToWidth(styledHeader.join(" │ "), contentWidth));
    out.push(theme.codeBlockBorder("─".repeat(Math.max(1, contentWidth))));
    for (const row of styledBody) {
      out.push(truncateToWidth(row.join(" │ "), contentWidth));
    }
    return out;
  }

  const colWidths = computeColumnWidths(naturalWidths, available);
  const border = theme.codeBlockBorder;
  const out: string[] = [];

  const renderRowLines = (cells: string[]): string[] => {
    const wrapped = cells.map((cell, c) => {
      const lines = wrapTextWithAnsi(cell, colWidths[c]);
      return lines.length > 0 ? lines : [""];
    });
    const maxHeight = wrapped.reduce((m, ls) => Math.max(m, ls.length), 1);
    const rowLines: string[] = [];
    for (let r = 0; r < maxHeight; r++) {
      const parts = wrapped.map((ls, c) => {
        const line = ls[r] ?? "";
        const clamped =
          visibleWidth(line) > colWidths[c]
            ? truncateToWidth(line, colWidths[c], "…")
            : line;
        return alignCell(clamped, colWidths[c], alignments[c] ?? "left");
      });
      if (useBoxed) {
        rowLines.push(
          `${border("│")} ${parts.join(` ${border("│")} `)} ${border("│")}`,
        );
      } else {
        rowLines.push(parts.join(border("│")));
      }
    }
    return rowLines;
  };

  const bodyRowLines = styledBody.map((row) => renderRowLines(row));
  const hasWrappedBodyRow = bodyRowLines.some((ls) => ls.length > 1);

  if (useBoxed) {
    const sepLine = border(`├${colWidths.map((w) => "─".repeat(w + 2)).join("┼")}┤`);
    out.push(
      border(`┌${colWidths.map((w) => "─".repeat(w + 2)).join("┬")}┐`),
    );
    out.push(...renderRowLines(styledHeader));
    out.push(sepLine);
    for (let r = 0; r < bodyRowLines.length; r++) {
      if (hasWrappedBodyRow && r > 0) {
        out.push(sepLine);
      }
      out.push(...bodyRowLines[r]);
    }
    out.push(
      border(`└${colWidths.map((w) => "─".repeat(w + 2)).join("┴")}┘`),
    );
  } else {
    const sepLine = border(colWidths.map((w) => "─".repeat(w)).join("┼"));
    out.push(...renderRowLines(styledHeader));
    out.push(sepLine);
    for (let r = 0; r < bodyRowLines.length; r++) {
      if (hasWrappedBodyRow && r > 0) {
        out.push(sepLine);
      }
      out.push(...bodyRowLines[r]);
    }
  }

  return out;
}

function hardWrapCodeLine(
  line: string,
  firstWidth: number,
  contWidth: number,
): string[] {
  const parts: string[] = [];
  let current = "";
  let used = 0;
  let limit = Math.max(1, firstWidth);

  for (const { segment } of codeGraphemeSegmenter.segment(line)) {
    const w = visibleWidth(segment);
    if (current.length > 0 && used + w > limit) {
      parts.push(current);
      current = segment;
      used = w;
      limit = Math.max(1, contWidth);
    } else {
      current += segment;
      used += w;
    }
  }
  if (current.length > 0 || parts.length === 0) {
    parts.push(current);
  }
  return parts;
}

function renderCodeFence(
  codeLines: string[],
  lang: string,
  closed: boolean,
  contentWidth: number,
  theme: MarkdownTheme,
  borderWidth = contentWidth,
): string[] {
  const out: string[] = [];
  const indent = theme.codeBlockIndent ?? "  ";
  const indentWidth = visibleWidth(indent);
  const safeIndent = indentWidth < contentWidth ? indent : "";
  const safeIndentWidth = safeIndent.length > 0 ? indentWidth : 0;
  const codeWidth = Math.max(1, contentWidth - safeIndentWidth);
  const showWrapMarker = codeWidth > 3;
  const wrapMarker = showWrapMarker ? theme.codeBlockBorder("↪ ") : "";
  const contCodeWidth = showWrapMarker ? Math.max(1, codeWidth - 2) : codeWidth;
  const ruleWidth = Math.max(1, Math.min(borderWidth, contentWidth));

  const langToken = lang ? lang.split(/\s+/)[0] : "";
  const label = langToken ? ` ${langToken} ` : "";
  const labelW = visibleWidth(label);
  if (langToken && ruleWidth >= labelW + 4) {
    const left = 2;
    const right = Math.max(1, ruleWidth - left - labelW);
    out.push(
      `${theme.codeBlockBorder("─".repeat(left))}${theme.linkUrl(label)}${theme.codeBlockBorder("─".repeat(right))}`,
    );
  } else if (langToken) {
    out.push(
      `${theme.codeBlockBorder("─ ")}${theme.linkUrl(truncateToWidth(langToken, Math.max(1, ruleWidth - 2)))}`,
    );
  } else {
    out.push(theme.codeBlockBorder("─".repeat(ruleWidth)));
  }

  for (const rawLine of codeLines) {
    if (rawLine.length === 0) {
      out.push("");
      continue;
    }
    const wrapped = hardWrapCodeLine(rawLine, codeWidth, contCodeWidth);
    for (let idx = 0; idx < wrapped.length; idx++) {
      const prefix = idx === 0 ? safeIndent : `${safeIndent}${wrapMarker}`;
      out.push(`${prefix}${theme.codeBlock(wrapped[idx])}`);
    }
  }

  if (closed) {
    out.push(theme.codeBlockBorder("─".repeat(ruleWidth)));
  }

  return out;
}

function isSpecialLineStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  return (
    isFenceOpen(line) !== null ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    BULLET_RE.test(line) ||
    ORDERED_RE.test(line) ||
    isTableStart(lines, idx)
  );
}

function renderBlockLines(
  lines: string[],
  contentWidth: number,
  theme: MarkdownTheme,
): string[] {
  const proseWidth = Math.max(1, Math.min(contentWidth, MAX_PROSE_WIDTH));
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line inside a nested block (e.g. blockquote)
    if (line.trim() === "") {
      if (out.length > 0 && out[out.length - 1] !== "") {
        out.push("");
      }
      i++;
      continue;
    }

    // 1. Fenced code block (including 4+-space indented & unclosed streaming fences)
    const fence = isFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        if (isFenceClose(lines[i], fence.char, fence.len, fence.indent)) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(stripLeadingSpaces(lines[i], fence.indent));
        i++;
      }
      out.push(
        ...renderCodeFence(codeLines, fence.info, closed, contentWidth, theme, proseWidth),
      );
      continue;
    }

    // 2. ATX Heading (# - ######)
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      if (out.length > 0 && out[out.length - 1] !== "") {
        out.push("");
      }
      const level = headingMatch[1].length;
      const rawHeading = (headingMatch[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      const inlineHeading = parseInline(rawHeading, { ...theme, text: IDENTITY });
      if (level === 1) {
        const styled = theme.heading(theme.bold(inlineHeading));
        const wrapped = wrapTextWithAnsi(styled, proseWidth);
        out.push(...wrapped);
        const titleW = wrapped.reduce((m, l) => Math.max(m, visibleWidth(l)), 0);
        if (titleW > 0) {
          out.push(theme.hr("─".repeat(Math.min(titleW, proseWidth))));
        }
      } else if (level === 2) {
        const styled = theme.heading(theme.bold(inlineHeading));
        out.push(...wrapTextWithAnsi(styled, proseWidth));
      } else {
        const styled = theme.bold(inlineHeading);
        out.push(...wrapTextWithAnsi(styled, proseWidth));
      }
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      out.push(theme.hr("─".repeat(proseWidth)));
      i++;
      continue;
    }

    // 4. GFM table (always full contentWidth)
    if (isTableStart(lines, i)) {
      const headerCells = splitTableRow(lines[i]);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      out.push(...renderTable(headerCells, alignments, bodyRows, contentWidth, theme));
      continue;
    }

    // 5. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const innerLines: string[] = [];
      while (i < lines.length) {
        const bm = BLOCKQUOTE_RE.exec(lines[i]);
        if (!bm) break;
        innerLines.push(bm[1]);
        i++;
      }
      const quotePrefix = proseWidth > 1 ? theme.quoteBorder("│ ") : theme.quoteBorder("│");
      const prefixW = proseWidth > 1 ? 2 : 1;
      const innerWidth = Math.max(1, proseWidth - prefixW);
      const quoteTheme: MarkdownTheme = {
        ...theme,
        text: (s) => theme.quote(s),
      };
      const renderedInner = renderBlockLines(innerLines, innerWidth, quoteTheme);
      if (renderedInner.length === 0) {
        out.push(quotePrefix.trimEnd());
      } else {
        for (const innerLine of renderedInner) {
          out.push(`${quotePrefix}${innerLine}`);
        }
      }
      continue;
    }

    // 6. Bullet / Task / Numbered list
    const bulletMatch = BULLET_RE.exec(line);
    const orderedMatch = !bulletMatch ? ORDERED_RE.exec(line) : null;
    if (bulletMatch || orderedMatch) {
      const listStack: Array<{ indent: number; textCol: number; orderedWidth: number }> = [];

      const scanOrderedWidth = (startIdx: number, targetIndent: number): number => {
        let maxDigits = 0;
        let k = startIdx;
        while (k < lines.length) {
          const l = lines[k];
          if (l.trim() === "") {
            k++;
            continue;
          }
          const omScan = ORDERED_RE.exec(l);
          const bmScan = !omScan ? BULLET_RE.exec(l) : null;
          if (!omScan && !bmScan) {
            const leadSpaces = /^ */.exec(l)![0].length;
            if (leadSpaces > targetIndent) {
              const f = isFenceOpen(l);
              if (f) {
                k++;
                while (k < lines.length && !isFenceClose(lines[k], f.char, f.len, f.indent)) k++;
                k++;
                continue;
              }
              k++;
              continue;
            }
            break;
          }
          const scanIndent = (omScan ? omScan[1] : bmScan![1]).length;
          if (scanIndent < targetIndent) break;
          if (scanIndent === targetIndent) {
            if (omScan) {
              maxDigits = Math.max(maxDigits, omScan[2].length);
            } else {
              break;
            }
          }
          k++;
        }
        return maxDigits;
      };

      while (i < lines.length) {
        const bm = BULLET_RE.exec(lines[i]);
        const om = !bm ? ORDERED_RE.exec(lines[i]) : null;
        if (!bm && !om) break;

        const leadingSpaces = (bm ? bm[1] : om![1]).length;
        // Maintain nesting depth stack from indentation widths and parent text columns
        while (listStack.length > 0 && leadingSpaces < listStack[listStack.length - 1].indent) {
          listStack.pop();
        }
        if (listStack.length === 0 || leadingSpaces > listStack[listStack.length - 1].indent) {
          const parentTextCol =
            listStack.length > 0 ? listStack[listStack.length - 1].textCol : 0;
          listStack.push({
            indent: leadingSpaces,
            textCol: parentTextCol,
            orderedWidth: om ? scanOrderedWidth(i, leadingSpaces) : 0,
          });
        }
        const depth = Math.max(0, listStack.length - 1);
        const frame = listStack[listStack.length - 1];
        const parentTextCol =
          listStack.length >= 2 ? listStack[listStack.length - 2].textCol : 0;
        const padDepth = " ".repeat(parentTextCol);

        let markerRaw: string;
        let itemText = bm ? bm[3] : om![4];

        if (bm) {
          frame.orderedWidth = 0;
          const task = TASK_PREFIX_RE.exec(itemText);
          if (task) {
            markerRaw = task[1].toLowerCase() === "x" ? "☑ " : "☐ ";
            itemText = task[2];
          } else {
            const glyph = BULLET_GLYPHS[Math.min(depth, BULLET_GLYPHS.length - 1)];
            markerRaw = `${glyph} `;
          }
        } else {
          if (frame.orderedWidth === 0) {
            frame.orderedWidth = scanOrderedWidth(i, leadingSpaces);
          }
          const numStr = om![2].padStart(Math.max(1, frame.orderedWidth), " ");
          markerRaw = `${numStr}${om![3]} `;
        }

        const fullPrefixWidth = visibleWidth(padDepth) + visibleWidth(markerRaw);
        frame.textCol = fullPrefixWidth;

        // Gather continuation lines belonging to this list item
        i++;
        const contParts: string[] = [itemText];
        while (i < lines.length && lines[i].trim() !== "") {
          if (isSpecialLineStart(lines, i)) break;
          contParts.push(lines[i].trim());
          i++;
        }

        const fullItemText = contParts.join(" ");
        const renderedItem = parseInline(fullItemText, theme);

        const prefixWidth = visibleWidth(padDepth) + visibleWidth(markerRaw);
        const safePrefixWidth = prefixWidth < proseWidth ? prefixWidth : 0;
        const firstPrefix =
          safePrefixWidth > 0 ? `${padDepth}${theme.listBullet(markerRaw)}` : "";
        const contPrefix = " ".repeat(safePrefixWidth);
        const itemWidth = Math.max(1, proseWidth - safePrefixWidth);

        const wrapped = wrapTextWithAnsi(renderedItem, itemWidth);
        if (wrapped.length === 0) {
          out.push(firstPrefix.trimEnd());
        } else {
          for (let w = 0; w < wrapped.length; w++) {
            out.push(`${w === 0 ? firstPrefix : contPrefix}${wrapped[w]}`);
          }
        }

        // Step over blank lines / indented continuation blocks (paragraphs or fences)
        // belonging to this list item or separating loose list items.
        while (i < lines.length) {
          let sawBlank = false;
          let j = i;
          while (j < lines.length && lines[j].trim() === "") {
            sawBlank = true;
            j++;
          }
          if (j >= lines.length) {
            i = j;
            break;
          }
          const nextLine = lines[j];
          // Next item in the list
          if (BULLET_RE.test(nextLine) || ORDERED_RE.test(nextLine)) {
            if (sawBlank && out.length > 0 && out[out.length - 1] !== "") {
              out.push("");
            }
            i = j;
            break;
          }
          // Indented code fence attached to this list item
          const nextFence = isFenceOpen(nextLine);
          if (nextFence && nextFence.indent > leadingSpaces) {
            if (sawBlank && out.length > 0 && out[out.length - 1] !== "") {
              out.push("");
            }
            i = j + 1;
            const codeLines: string[] = [];
            let closed = false;
            while (i < lines.length) {
              if (isFenceClose(lines[i], nextFence.char, nextFence.len, nextFence.indent)) {
                closed = true;
                i++;
                break;
              }
              codeLines.push(stripLeadingSpaces(lines[i], nextFence.indent));
              i++;
            }
            const fenceContentW = Math.max(1, contentWidth - safePrefixWidth);
            const fenceBorderW = Math.max(1, proseWidth - safePrefixWidth);
            const fenceLines = renderCodeFence(
              codeLines,
              nextFence.info,
              closed,
              fenceContentW,
              theme,
              fenceBorderW,
            );
            for (const fl of fenceLines) {
              out.push(fl.length === 0 ? "" : `${contPrefix}${fl}`);
            }
            continue;
          }
          // Indented continuation paragraph inside this list item
          if (sawBlank && /^ +/.test(nextLine) && !isSpecialLineStart(lines, j)) {
            if (out.length > 0 && out[out.length - 1] !== "") {
              out.push("");
            }
            i = j;
            const pLines: string[] = [];
            while (i < lines.length && lines[i].trim() !== "") {
              if (isSpecialLineStart(lines, i)) break;
              pLines.push(lines[i].trim());
              i++;
            }
            const renderedCont = parseInline(pLines.join(" "), theme);
            const wrappedCont = wrapTextWithAnsi(renderedCont, itemWidth);
            for (const wc of wrappedCont) {
              out.push(`${contPrefix}${wc}`);
            }
            continue;
          }
          // Not a list continuation; let the outer loop handle the next block
          if (sawBlank) {
            i = j;
          }
          break;
        }
      }
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") {
      if (paraLines.length > 0 && isSpecialLineStart(lines, i)) break;
      paraLines.push(lines[i]);
      i++;
    }

    // Join soft wraps with single space, preserve hard breaks (2+ trailing spaces or trailing \)
    const hardSegments: string[] = [];
    let currentSeg = "";
    for (let p = 0; p < paraLines.length; p++) {
      const rawLine = paraLines[p];
      const hasHardBreak =
        p < paraLines.length - 1 && (rawLine.endsWith("  ") || (rawLine.endsWith("\\") && !isEscaped(rawLine, rawLine.length - 1)));
      const cleaned = hasHardBreak
        ? rawLine.endsWith("\\")
          ? rawLine.slice(0, -1).trimEnd()
          : rawLine.trimEnd()
        : rawLine.trim();
      if (currentSeg.length === 0) {
        currentSeg = cleaned;
      } else {
        currentSeg += ` ${cleaned}`;
      }
      if (hasHardBreak) {
        hardSegments.push(currentSeg);
        currentSeg = "";
      }
    }
    if (currentSeg.length > 0 || hardSegments.length === 0) {
      hardSegments.push(currentSeg);
    }

    for (const seg of hardSegments) {
      const rendered = parseInline(seg, theme);
      const wrapped = wrapTextWithAnsi(rendered, proseWidth);
      out.push(...(wrapped.length > 0 ? wrapped : [""]));
    }
  }

  return out;
}

export class Markdown implements Component {
  private rawText = "";
  private sanitizedText = "";
  private readonly paddingX: number;
  private readonly paddingY: number;
  private readonly getTheme: () => MarkdownTheme;

  // Incremental block cache state
  private themeVersion = 0;
  private closedRawBlocks: string[] = [];
  private closedPrefixEnd = 0;
  private cachedBlocks: CachedBlock[] = [];
  private lastSanitizedLen = 0;

  private readonly _stats: MarkdownCacheStats = {
    blocksParsed: 0,
    cacheHits: 0,
    cacheMisses: 0,
    closedBlocks: 0,
    lastRenderBlockCount: 0,
  };

  constructor(
    text: string,
    paddingX = 0,
    paddingY = 0,
    theme?: MarkdownTheme | (() => MarkdownTheme),
  ) {
    this.paddingX = Math.max(0, Math.floor(paddingX));
    this.paddingY = Math.max(0, Math.floor(paddingY));
    if (typeof theme === "function") {
      this.getTheme = theme;
    } else if (theme) {
      this.getTheme = () => theme;
    } else {
      this.getTheme = () => DEFAULT_THEME;
    }
    this.setText(text);
  }

  get stats(): Readonly<MarkdownCacheStats> {
    return this._stats;
  }

  setText(text: string): void {
    this.rawText = text;
    const nextSanitized = sanitizeControl(text, { multiline: true });

    // Fast path for append-only streaming: keep closed blocks prefix intact
    if (
      this.closedPrefixEnd > 0 &&
      nextSanitized.length >= this.lastSanitizedLen &&
      nextSanitized.startsWith(this.sanitizedText)
    ) {
      this.sanitizedText = nextSanitized;
      this.lastSanitizedLen = nextSanitized.length;
      return;
    }

    // Non-append edit: reset splitter prefix (block cache entries still compare raw/width/themeVersion)
    this.sanitizedText = nextSanitized;
    this.lastSanitizedLen = nextSanitized.length;
    this.closedRawBlocks = [];
    this.closedPrefixEnd = 0;
    this._stats.closedBlocks = 0;
  }

  getText(): string {
    return this.rawText;
  }

  /**
   * Clear cached rendered blocks. Call this after mutating a theme object in place;
   * replacing the theme object reference returned by a theme getter invalidates automatically.
   */
  invalidate(): void {
    this.cachedBlocks = [];
    this.themeVersion++;
  }

  private splitIncremental(): string[] {
    const tail = this.sanitizedText.slice(this.closedPrefixEnd);
    const lines = tail.split("\n");

    let inFence: { char: string; len: number; indent: number } | null = null;
    let inList = false;
    let current: string[] = [];
    let offset = this.closedPrefixEnd;
    let newClosedPrefixEnd = this.closedPrefixEnd;
    const activeBlocks: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hasNewline = i < lines.length - 1;
      const lineEnd = offset + line.length + (hasNewline ? 1 : 0);

      if (inFence) {
        current.push(line);
        if (isFenceClose(line, inFence.char, inFence.len, inFence.indent)) {
          inFence = null;
        }
      } else if (line.trim() === "" && hasNewline) {
        // Keep a list block open across blank lines when the next non-blank line
        // is another list item or an indented continuation (paragraph or code fence).
        if (inList && current.length > 0) {
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === "") j++;
          const nextNonBlank = j < lines.length ? lines[j] : undefined;
          const continuesList =
            nextNonBlank !== undefined &&
            (BULLET_RE.test(nextNonBlank) ||
              ORDERED_RE.test(nextNonBlank) ||
              /^ +/.test(nextNonBlank));
          if (continuesList) {
            current.push(line);
            offset = lineEnd;
            continue;
          }
        }
        // Real blank line outside fence/continuing list closes the preceding block permanently
        if (current.length > 0) {
          this.closedRawBlocks.push(current.join("\n"));
          current = [];
        }
        inList = false;
        newClosedPrefixEnd = lineEnd;
      } else if (line.trim() === "" && !hasNewline) {
        // Trailing newline/whitespace at EOF — not yet a closing blank line
        if (current.length > 0) {
          // Keep current active; do not commit blank line
        }
      } else {
        if (current.length === 0) {
          inList = BULLET_RE.test(line) || ORDERED_RE.test(line);
        }
        current.push(line);
        const opened = isFenceOpen(line);
        if (opened) {
          inFence = { char: opened.char, len: opened.len, indent: opened.indent };
        }
      }

      offset = lineEnd;
    }

    if (current.length > 0) {
      activeBlocks.push(current.join("\n"));
    }

    this.closedPrefixEnd = newClosedPrefixEnd;
    this._stats.closedBlocks = this.closedRawBlocks.length;

    return activeBlocks.length === 0
      ? this.closedRawBlocks
      : [...this.closedRawBlocks, ...activeBlocks];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(0, Math.floor(width));
    if (safeWidth === 0 || this.sanitizedText.trim().length === 0) {
      this._stats.lastRenderBlockCount = 0;
      return [];
    }

    const padX = Math.max(0, Math.min(this.paddingX, Math.floor((safeWidth - 1) / 2)));
    const padStr = padX > 0 ? " ".repeat(padX) : "";
    const contentWidth = Math.max(1, safeWidth - padX * 2);

    const blocks = this.splitIncremental();
    const theme = this.getTheme();
    const result: string[] = [];

    for (let i = 0; i < blocks.length; i++) {
      const rawBlock = blocks[i];
      const cached = this.cachedBlocks[i];
      let blockLines: string[];

      if (
        cached &&
        cached.raw === rawBlock &&
        cached.width === safeWidth &&
        cached.themeVersion === this.themeVersion &&
        cached.theme === theme
      ) {
        this._stats.cacheHits++;
        blockLines = cached.lines;
      } else {
        this._stats.cacheMisses++;
        this._stats.blocksParsed++;
        const rawLines = renderBlockLines(rawBlock.split("\n"), contentWidth, theme);
        blockLines = rawLines.map((line) => {
          const padded = padStr ? `${padStr}${line}` : line;
          return visibleWidth(padded) > safeWidth
            ? truncateToWidth(padded, safeWidth)
            : padded;
        });
        this.cachedBlocks[i] = {
          raw: rawBlock,
          width: safeWidth,
          themeVersion: this.themeVersion,
          theme,
          lines: blockLines,
        };
      }

      if (i > 0) {
        result.push("");
      }
      result.push(...blockLines);
    }

    this.cachedBlocks.length = blocks.length;
    this._stats.lastRenderBlockCount = blocks.length;

    if (this.paddingY > 0 && result.length > 0) {
      const vPad = Array.from({ length: this.paddingY }, () => "");
      return [...vPad, ...result, ...vPad];
    }

    return result;
  }
}
